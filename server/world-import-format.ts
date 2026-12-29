import {
  createReadStream, createWriteStream, openSync, closeSync, readSync, statSync,
} from 'node:fs';
import { createGzip, createInflateRaw, gunzipSync } from 'node:zlib';
import {
  canonicalSnapPath, isForbiddenPayloadPath, isNestedPackPath,
  isSecretSnapPath, paxPathHeaderChunks, snapPathFold, tarEntryHeader,
  validateNestedZipBytes,
} from './micasnap-format';

/**
 * Minecraft world .zip import format work (docs/world-import.md).
 *
 * A world zip from another host (Aternos, a friend's server, a
 * singleplayer save) is untrusted input. This module is pure
 * file/format work — no DB, no node calls — so crafted-zip cases are
 * unit-testable; service wiring (safety backup, agent restore,
 * rollback) lives in server/world-import.ts.
 *
 * Trust rules, checked before the target server is touched:
 * - central directory + local headers must agree; zip64 is supported,
 *   multi-disk / encrypted / non-deflate entries are refused;
 * - no traversal, absolute/drive paths, backslash tricks, duplicates,
 *   case-fold collisions, file/dir conflicts, symlinks or special
 *   files anywhere in the archive;
 * - only the detected world directories are imported — everything
 *   else (plugins, jars, server.properties, …) is ignored and counted
 *   for the preview, never extracted;
 * - inside the world: no jars, scripts or executables, no secret
 *   files; datapack .zip files under datapacks/ are normal world
 *   content and stay;
 * - declared sizes, entry counts, depth and compression ratio are
 *   capped up front, and conversion re-counts actual inflated bytes
 *   and verifies every CRC32 before anything is written to the node,
 *   so a zip bomb or a lying header fails on the panel, untouched.
 *
 * Layouts detected (level.dat is the anchor):
 * - level.dat at the zip root (world contents zipped directly);
 * - one world folder `X/level.dat`, optionally with Bukkit-style
 *   siblings `X_nether/` and `X_the_end/`;
 * - a whole-server zip: the shallowest world folder wins (a folder
 *   literally named like the target is preferred), the rest ignored.
 * Vanilla DIM-1/DIM1 folders inside the world are kept as-is.
 * Bedrock worlds (raw level.dat + db/) are refused with a plain
 * message — Java first.
 */

export type WorldImportErrorCode =
  | 'not-found' | 'unsupported' | 'inactive' | 'forbidden' | 'conflict'
  | 'invalid' | 'too-large' | 'no-world' | 'bedrock' | 'failed';

export class WorldImportError extends Error {
  constructor(
    public code: WorldImportErrorCode,
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

const invalid = (message: string) => new WorldImportError('invalid', message, 400);
const tooLarge = (message: string) => new WorldImportError('too-large', message, 413);

export interface WorldZipCaps {
  /** Whole uploaded .zip (compressed) cap. */
  maxFileBytes: number;
  /** Sum of uncompressed bytes of the imported world entries. */
  maxTotalBytes: number;
  maxEntries: number;
  maxDepth: number;
}

export const DEFAULT_WORLD_ZIP_CAPS: WorldZipCaps = {
  maxFileBytes: 4 * 1024 ** 3,
  maxTotalBytes: 16 * 1024 ** 3,
  maxEntries: 200_000,
  maxDepth: 64,
};

/* ------------------------------------------------------------------ */
/* CRC32 (zip entries + test fixtures share the table)                  */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32Update(crc: number, chunk: Uint8Array): number {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < chunk.length; i += 1) {
    c = CRC_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export const crc32 = (data: Uint8Array): number => crc32Update(0, data);

/* ------------------------------------------------------------------ */
/* Zip central directory parsing                                       */
/* ------------------------------------------------------------------ */

interface ZipEntry {
  /** Normalized relative path, no trailing slash. */
  path: string;
  type: 'file' | 'dir';
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  dataOffset: number;
  mtimeMs: number;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

function readRange(fd: number, start: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const n = readSync(fd, buf, read, length - read, start + read);
    if (n === 0) throw invalid('File .zip bị cắt ngắn hoặc hỏng.');
    read += n;
  }
  return buf;
}

const u16 = (buf: Buffer, off: number) => buf.readUInt16LE(off);
const u32 = (buf: Buffer, off: number) => buf.readUInt32LE(off);
function u64(buf: Buffer, off: number): number {
  const value = buf.readBigUInt64LE(off);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw tooLarge('File .zip khai báo kích thước quá lớn.');
  }
  return Number(value);
}

/** DOS date/time (2s resolution, no timezone) read as UTC. */
function dosToMs(time: number, date: number): number {
  const sec = (time & 0x1f) * 2;
  const min = (time >> 5) & 0x3f;
  const hour = (time >> 11) & 0x1f;
  const day = date & 0x1f;
  const month = ((date >> 5) & 0x0f) - 1;
  const year = ((date >> 9) & 0x7f) + 1980;
  if (month < 0 || month > 11 || day < 1 || day > 31) return 0;
  const ms = Date.UTC(year, month, day, hour, min, sec);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function decodeName(raw: Buffer, flags: number): string {
  if (flags & 0x800) return raw.toString('utf8');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    /* Pre-UTF8 writers (old Windows tools): bytes map 1:1 so the
       path checks still see every separator/control character. */
    return raw.toString('latin1');
  }
}

/**
 * Normalize a zip entry name to a canonical relative path or throw.
 * Backslashes become separators first (some Windows tools write
 * them), then `..`/absolute/drive/control/reserved segments refuse
 * the whole archive — an ignored entry with a traversal path is
 * still a crafted archive, not a world.
 */
function normalizeZipPath(rawName: string): { path: string; isDirName: boolean } {
  const isDirName = rawName.endsWith('/') || rawName.endsWith('\\');
  const slashed = rawName.replace(/\\/g, '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) {
    throw invalid(`File .zip chứa đường dẫn tuyệt đối không an toàn: ${rawName.slice(0, 80)}`);
  }
  const segments: string[] = [];
  for (const segment of slashed.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw invalid(`File .zip chứa đường dẫn thoát thư mục (..): ${rawName.slice(0, 80)}`);
    }
    segments.push(segment);
  }
  const path = canonicalSnapPath(segments.join('/'));
  if (!path) {
    throw invalid(`File .zip chứa đường dẫn không an toàn: ${rawName.slice(0, 80)}`);
  }
  return { path, isDirName };
}

interface CentralDirectory {
  entries: ZipEntry[];
  cdOffset: number;
}

function parseCentralDirectory(fd: number, fileSize: number, caps: WorldZipCaps): CentralDirectory {
  if (fileSize < 22) throw invalid('File không phải .zip hợp lệ (quá nhỏ).');
  const tailLength = Math.min(fileSize, 65_536 + 22);
  const tail = readRange(fd, fileSize - tailLength, tailLength);
  let eocdAt = -1;
  for (let i = tailLength - 22; i >= 0; i -= 1) {
    if (u32(tail, i) === SIG_EOCD && i + 22 + u16(tail, i + 20) === tailLength) {
      eocdAt = i;
      break;
    }
  }
  if (eocdAt < 0) {
    throw invalid('File không phải .zip hợp lệ (không tìm thấy mục lục cuối file). Hãy nén lại world thành .zip rồi thử lại.');
  }
  const eocdOffset = fileSize - tailLength + eocdAt;
  let entryCount = u16(tail, eocdAt + 10);
  let cdSize = u32(tail, eocdAt + 12);
  let cdOffset = u32(tail, eocdAt + 16);
  const disk = u16(tail, eocdAt + 4);
  const cdDisk = u16(tail, eocdAt + 6);
  if (disk !== 0 || cdDisk !== 0) {
    throw invalid('File .zip nhiều đĩa (multi-disk) không được hỗ trợ. Hãy nén thành một file .zip duy nhất.');
  }

  /* Zip64: locator sits immediately before the EOCD. */
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff
    || (eocdOffset >= 20 && u32(readRange(fd, eocdOffset - 20, 4), 0) === SIG_ZIP64_LOCATOR)) {
    if (eocdOffset < 20) throw invalid('File .zip64 bị hỏng.');
    const locator = readRange(fd, eocdOffset - 20, 20);
    if (u32(locator, 0) !== SIG_ZIP64_LOCATOR || u32(locator, 4) !== 0) {
      throw invalid('File .zip64 bị hỏng (thiếu locator).');
    }
    const zip64Offset = u64(locator, 8);
    if (zip64Offset + 56 > eocdOffset - 20) throw invalid('File .zip64 bị hỏng.');
    const record = readRange(fd, zip64Offset, 56);
    if (u32(record, 0) !== SIG_ZIP64_EOCD) throw invalid('File .zip64 bị hỏng.');
    if (u32(record, 16) !== 0 || u32(record, 20) !== 0) {
      throw invalid('File .zip nhiều đĩa (multi-disk) không được hỗ trợ.');
    }
    entryCount = u64(record, 32);
    cdSize = u64(record, 40);
    cdOffset = u64(record, 48);
  }
  if (entryCount > caps.maxEntries) {
    throw tooLarge(`File .zip có quá nhiều mục (tối đa ${caps.maxEntries}).`);
  }
  if (cdOffset + cdSize > eocdOffset || cdOffset < 0) {
    throw invalid('File .zip bị hỏng (mục lục nằm ngoài file).');
  }
  /* The directory is read into memory: bound it well above any real
     world (200k entries with long names is ~25 MiB) so a crafted
     header cannot make the panel allocate gigabytes. */
  if (cdSize > 64 * 1024 * 1024) {
    throw tooLarge('File .zip có mục lục quá lớn bất thường.');
  }

  const cd = readRange(fd, cdOffset, cdSize);
  const entries: ZipEntry[] = [];
  let off = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (off + 46 > cd.length || u32(cd, off) !== SIG_CENTRAL) {
      throw invalid('File .zip bị hỏng (mục lục không khớp số mục đã khai báo).');
    }
    const versionMadeBy = u16(cd, off + 4);
    const flags = u16(cd, off + 8);
    const method = u16(cd, off + 10);
    const mtimeMs = dosToMs(u16(cd, off + 12), u16(cd, off + 14));
    const crc = u32(cd, off + 16);
    let compressedSize = u32(cd, off + 20);
    let size = u32(cd, off + 24);
    const nameLength = u16(cd, off + 28);
    const extraLength = u16(cd, off + 30);
    const commentLength = u16(cd, off + 32);
    let diskStart = u16(cd, off + 34);
    const externalAttrs = u32(cd, off + 38);
    let localOffset = u32(cd, off + 42);
    const nameStart = off + 46;
    const extraStart = nameStart + nameLength;
    const next = extraStart + extraLength + commentLength;
    if (next > cd.length) throw invalid('File .zip bị hỏng (mục lục bị cắt ngắn).');
    const rawName = cd.subarray(nameStart, extraStart);

    /* Zip64 extra field carries the real values for 0xFFFF… fields,
       in size/compressed/offset/disk order. */
    let extraOff = extraStart;
    const extraEnd = extraStart + extraLength;
    while (extraOff + 4 <= extraEnd) {
      const tag = u16(cd, extraOff);
      const length = u16(cd, extraOff + 2);
      const dataAt = extraOff + 4;
      if (dataAt + length > extraEnd) throw invalid('File .zip bị hỏng (extra field).');
      if (tag === 0x0001) {
        let p = dataAt;
        const take = () => {
          if (p + 8 > dataAt + length) throw invalid('File .zip64 bị hỏng (extra field).');
          const value = u64(cd, p);
          p += 8;
          return value;
        };
        if (size === 0xffffffff) size = take();
        if (compressedSize === 0xffffffff) compressedSize = take();
        if (localOffset === 0xffffffff) localOffset = take();
        if (diskStart === 0xffff) {
          if (p + 4 > dataAt + length) throw invalid('File .zip64 bị hỏng (extra field).');
          diskStart = u32(cd, p);
        }
      }
      extraOff = dataAt + length;
    }
    if (diskStart !== 0) {
      throw invalid('File .zip nhiều đĩa (multi-disk) không được hỗ trợ.');
    }
    if (flags & 0x1) {
      throw invalid('File .zip có mật khẩu/mã hóa nên không nhập được. Hãy giải nén rồi nén lại không mật khẩu.');
    }

    const name = decodeName(Buffer.from(rawName), flags);
    const { path, isDirName } = normalizeZipPath(name);
    if (path.split('/').length > caps.maxDepth) {
      throw tooLarge('File .zip có đường dẫn quá sâu.');
    }

    /* Unix type bits when the writer was Unix: symlink/special files
       refuse the archive wherever they sit; the executable bit is
       simply never carried over. */
    let type: 'file' | 'dir' = isDirName ? 'dir' : 'file';
    if (versionMadeBy >> 8 === 3) {
      const mode = externalAttrs >>> 16;
      const kind = mode & 0o170000;
      if (kind === 0o120000) {
        throw invalid(`File .zip chứa liên kết tượng trưng (symlink) không an toàn: ${path.slice(0, 80)}`);
      }
      if (kind !== 0 && kind !== 0o100000 && kind !== 0o040000) {
        throw invalid(`File .zip chứa loại tệp đặc biệt không được phép: ${path.slice(0, 80)}`);
      }
      if (kind === 0o040000) type = 'dir';
    }
    if (externalAttrs & 0x10 && size === 0) type = type === 'file' && isDirName ? 'dir' : type;
    if (type === 'dir' && size !== 0) {
      throw invalid(`File .zip có thư mục khai báo dữ liệu: ${path.slice(0, 80)}`);
    }

    entries.push({
      path, type, method, flags, crc, compressedSize, size,
      localOffset, dataOffset: -1, mtimeMs,
    });
    off = next;
  }
  if (off !== cd.length) {
    throw invalid('File .zip bị hỏng (mục lục thừa dữ liệu).');
  }

  /* Local headers must agree with the central directory, and data
     ranges must sit before the directory without overlapping —
     otherwise the same bytes could be read as two different files. */
  const ranges: Array<[number, number]> = [];
  for (const entry of entries) {
    if (entry.localOffset + 30 > cdOffset) {
      throw invalid('File .zip bị hỏng (header cục bộ nằm ngoài vùng dữ liệu).');
    }
    const local = readRange(fd, entry.localOffset, 30);
    if (u32(local, 0) !== SIG_LOCAL) {
      throw invalid('File .zip bị hỏng (header cục bộ không khớp mục lục).');
    }
    const localFlags = u16(local, 6);
    const localMethod = u16(local, 8);
    const localNameLength = u16(local, 26);
    const localExtraLength = u16(local, 28);
    const dataOffset = entry.localOffset + 30 + localNameLength + localExtraLength;
    if (dataOffset > cdOffset || dataOffset + entry.compressedSize > cdOffset) {
      throw invalid('File .zip bị hỏng (dữ liệu mục nằm ngoài file).');
    }
    const localName = decodeName(
      readRange(fd, entry.localOffset + 30, localNameLength), localFlags);
    if (normalizeZipPath(localName).path !== entry.path
      || localMethod !== entry.method
      || (localFlags & 0x1) !== (entry.flags & 0x1)) {
      throw invalid('File .zip bị hỏng (header cục bộ không khớp mục lục).');
    }
    /* Without a data descriptor or zip64 placeholders, local sizes
       and CRC are final and must match the directory. */
    if (!(entry.flags & 0x8)) {
      const localCrc = u32(local, 14);
      const localCompressed = u32(local, 18);
      const localSize = u32(local, 22);
      const placeholder = localCompressed === 0xffffffff || localSize === 0xffffffff;
      if (!placeholder && (localCrc !== entry.crc
        || localCompressed !== entry.compressedSize
        || localSize !== entry.size)) {
        throw invalid('File .zip bị hỏng (kích thước header cục bộ không khớp mục lục).');
      }
    }
    entry.dataOffset = dataOffset;
    ranges.push([entry.localOffset, dataOffset + entry.compressedSize]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i += 1) {
    if (ranges[i][0] < ranges[i - 1][1]) {
      throw invalid('File .zip bị hỏng (các mục chồng dữ liệu lên nhau).');
    }
  }
  return { entries, cdOffset };
}

/* ------------------------------------------------------------------ */
/* World layout detection                                              */
/* ------------------------------------------------------------------ */

/** Top-level names that belong to a Java world folder. Used only for
 *  the level.dat-at-root layout, where the zip may also carry a whole
 *  server root (plugins/, jars, server.properties) that must stay
 *  out. Folder layouts import everything under the world folder. */
const WORLD_ROOT_NAMES = new Set([
  'level.dat', 'level.dat_old', 'session.lock', 'uid.dat', 'icon.png',
  'paper-world.yml', 'region', 'entities', 'poi', 'data', 'playerdata',
  'stats', 'advancements', 'datapacks', 'generated', 'dimensions',
  'dim-1', 'dim1', 'serverconfig', 'forcedchunks.dat',
]);

/** Security round5: canonical casing for known world folders.
 *  Minecraft on a case-sensitive filesystem only loads lowercase
 *  `region/`, `playerdata/`, `datapacks/`… (and uppercase DIM-1/
 *  DIM1); a zip carrying `REGION/` or `DATAPACKS/evil.zip` was
 *  counted in the preview as region/datapack content that would
 *  never load. Normalize the known segments so preview and server
 *  agree; unknown segments keep their casing. */
const WORLD_SEGMENT_CANONICAL = new Map<string, string>([
  ...[...WORLD_ROOT_NAMES].map((name) => [name, name] as const),
  ['dim-1', 'DIM-1'],
  ['dim1', 'DIM1'],
]);
function normalizeWorldTargetPath(targetPath: string): string {
  const segments = targetPath.split('/');
  /* segments[0] is the target world folder itself. */
  const rel = segments.slice(1);
  const canon = (idx: number) => {
    if (idx < rel.length) {
      const canonical = WORLD_SEGMENT_CANONICAL.get(rel[idx].toLowerCase());
      if (canonical) rel[idx] = canonical;
    }
  };
  canon(0);
  if (rel[0] === 'DIM-1' || rel[0] === 'DIM1') canon(1);
  if (rel[0] === 'dimensions') canon(3);
  return [segments[0], ...rel].join('/');
}

const basename = (path: string) => path.split('/').pop() ?? path;
const parentOf = (path: string) => {
  const at = path.lastIndexOf('/');
  return at < 0 ? '' : path.slice(0, at);
};
const isUnder = (path: string, root: string) =>
  root === '' ? true : path === root || path.startsWith(`${root}/`);

export interface WorldImportSummary {
  layout: 'root' | 'folder';
  /** World folder name inside the zip ('' for root layout). */
  sourceName: string;
  /** Folder the world lands in on the server (level-name). */
  targetName: string;
  targetPaths: string[];
  dimensions: {
    nether: boolean;
    end: boolean;
    /** DIM-1/DIM1 inside the overworld folder (vanilla style). */
    dimInside: boolean;
  };
  fileCount: number;
  totalBytes: number;
  compressedBytes: number;
  zipBytes: number;
  regionFiles: number;
  playerFiles: number;
  datapacks: number;
  levelName: string | null;
  minecraftVersion: string | null;
  dataVersion: number | null;
  lastPlayedAt: number | null;
  ignoredCount: number;
  ignoredBytes: number;
  /** Top-level names left out, capped for display. */
  ignoredTopLevel: string[];
  otherWorlds: string[];
  /** Warning codes the panel localizes: 'dim-both' | 'session-lock'
   *  | 'other-worlds' (names in otherWorlds). */
  warnings: string[];
}

export interface PlannedWorldEntry {
  source: ZipEntry;
  targetPath: string;
}

export interface WorldImportPlan {
  summary: WorldImportSummary;
  entries: PlannedWorldEntry[];
}

function isMacJunk(path: string): boolean {
  const segments = path.split('/');
  return segments.includes('__MACOSX')
    || basename(path).startsWith('._')
    || basename(path) === '.DS_Store'
    || basename(path) === 'Thumbs.db';
}

/* --- level.dat NBT peek (preview only; failure = null fields) --- */

interface LevelInfo {
  levelName: string | null;
  minecraftVersion: string | null;
  dataVersion: number | null;
  lastPlayedAt: number | null;
}

function peekLevelDat(raw: Buffer): LevelInfo | null {
  let data: Buffer;
  try {
    data = gunzipSync(raw, { maxOutputLength: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
  const info: LevelInfo = {
    levelName: null, minecraftVersion: null, dataVersion: null, lastPlayedAt: null,
  };
  let off = 0;
  let tags = 0;
  const need = (n: number) => {
    if (off + n > data.length) throw new Error('nbt truncated');
  };
  const readName = (): string => {
    need(2);
    const length = data.readUInt16BE(off);
    off += 2;
    need(length);
    const name = data.toString('utf8', off, off + length);
    off += length;
    return name;
  };
  const skip = (type: number, depth: number): unknown => {
    tags += 1;
    if (tags > 1_000_000 || depth > 32) throw new Error('nbt too deep');
    switch (type) {
      case 1: need(1); { const v = data.readInt8(off); off += 1; return v; }
      case 2: need(2); { const v = data.readInt16BE(off); off += 2; return v; }
      case 3: need(4); { const v = data.readInt32BE(off); off += 4; return v; }
      case 4: need(8); { const v = data.readBigInt64BE(off); off += 8; return v; }
      case 5: need(4); off += 4; return null;
      case 6: need(8); off += 8; return null;
      case 7: {
        need(4); const n = data.readInt32BE(off); off += 4;
        if (n < 0) throw new Error('nbt bad length');
        need(n); off += n; return null;
      }
      case 8: return readName();
      case 9: {
        need(5);
        const itemType = data[off];
        const n = data.readInt32BE(off + 1);
        off += 5;
        if (n < 0 || n > 10_000_000) throw new Error('nbt bad list');
        for (let i = 0; i < n; i += 1) skip(itemType, depth + 1);
        return null;
      }
      case 10: {
        const out = new Map<string, unknown>();
        for (;;) {
          need(1);
          const childType = data[off];
          off += 1;
          if (childType === 0) break;
          const name = readName();
          out.set(name, skip(childType, depth + 1));
        }
        return out;
      }
      case 11: {
        need(4); const n = data.readInt32BE(off); off += 4;
        if (n < 0) throw new Error('nbt bad length');
        need(n * 4); off += n * 4; return null;
      }
      case 12: {
        need(4); const n = data.readInt32BE(off); off += 4;
        if (n < 0) throw new Error('nbt bad length');
        need(n * 8); off += n * 8; return null;
      }
      default: throw new Error('nbt bad type');
    }
  };
  try {
    need(1);
    if (data[0] !== 10) return null;
    off = 1;
    readName();
    const root = skip(10, 0) as Map<string, unknown>;
    const dataTag = root.get('Data');
    if (!(dataTag instanceof Map)) return info;
    const levelName = dataTag.get('LevelName');
    if (typeof levelName === 'string' && levelName.trim()) {
      info.levelName = levelName.trim().slice(0, 80);
    }
    const dataVersion = dataTag.get('DataVersion');
    if (typeof dataVersion === 'number') info.dataVersion = dataVersion;
    const lastPlayed = dataTag.get('LastPlayed');
    if (typeof lastPlayed === 'bigint'
      && lastPlayed > 0n && lastPlayed < BigInt(Date.UTC(2100, 0, 1))) {
      info.lastPlayedAt = Number(lastPlayed);
    }
    const version = dataTag.get('Version');
    if (version instanceof Map) {
      const name = version.get('Name');
      if (typeof name === 'string' && name.trim()) {
        info.minecraftVersion = name.trim().slice(0, 40);
      }
    }
    return info;
  } catch {
    return null;
  }
}

/** Read (and inflate when needed) one entry fully, capped. */
async function readEntryBytes(
  filePath: string, entry: ZipEntry, maxBytes: number,
): Promise<Buffer> {
  if (entry.compressedSize === 0) {
    if (entry.size !== 0 || entry.crc !== 0) {
      throw invalid(`File .zip bị hỏng (checksum không khớp): ${entry.path.slice(0, 80)}`);
    }
    return Buffer.alloc(0);
  }
  const parts: Buffer[] = [];
  let total = 0;
  const source = createReadStream(filePath, {
    start: entry.dataOffset,
    end: entry.dataOffset + entry.compressedSize - 1,
  });
  const stream = entry.method === 8 ? source.pipe(createInflateRaw()) : source;
  try {
    for await (const chunk of stream) {
      total += (chunk as Buffer).length;
      if (total > maxBytes) throw tooLarge('Một tệp trong world quá lớn.');
      parts.push(chunk as Buffer);
    }
  } catch (error) {
    if (error instanceof WorldImportError) throw error;
    /* Corrupt deflate must surface as a typed invalid zip, not a raw
       zlib error the route can only render as a generic 502. */
    throw invalid(`File .zip bị hỏng (không giải nén được): ${entry.path.slice(0, 80)}`);
  }
  const data = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  if (data.length !== entry.size || crc32(data) !== entry.crc) {
    throw invalid(`File .zip bị hỏng (checksum không khớp): ${entry.path.slice(0, 80)}`);
  }
  return data;
}

/**
 * Scan + validate a world zip and produce the import plan for
 * `targetName` (the server's level-name, usually "world"). Nothing
 * is extracted here; conversion re-verifies every byte.
 */
export async function scanWorldZip(
  filePath: string,
  caps: WorldZipCaps,
  targetName: string,
): Promise<WorldImportPlan> {
  const zipBytes = statSync(filePath).size;
  if (zipBytes === 0) throw invalid('File .zip rỗng.');
  if (zipBytes > caps.maxFileBytes) {
    throw tooLarge(`File .zip vượt quá giới hạn ${Math.round(caps.maxFileBytes / 1024 ** 3)} GiB.`);
  }
  const fd = openSync(filePath, 'r');
  let all: ZipEntry[];
  try {
    all = parseCentralDirectory(fd, zipBytes, caps).entries;
  } finally {
    closeSync(fd);
  }
  if (!all.length) throw invalid('File .zip trống, không có world nào bên trong.');

  /* Structural checks across the whole archive, ignored entries
     included: duplicates and case-fold collisions make any later
     reading ambiguous, file/dir conflicts break extraction. */
  const seen = new Map<string, 'file' | 'dir'>();
  const seenFold = new Map<string, string>();
  /* Every proper ancestor prefix of a seen entry: a file whose path
     is in this set would sit above an existing entry. Keeps the
     structural pass linear — scanning all seen paths per file made
     a crafted 50k-entry zip block the panel event loop for tens of
     seconds (bughunt20). */
  const ancestors = new Set<string>();
  const usable: ZipEntry[] = [];
  let junkCount = 0;
  for (const entry of all) {
    if (isMacJunk(entry.path)) { junkCount += 1; continue; }
    const prior = seen.get(entry.path);
    if (prior && prior !== entry.type) {
      throw invalid(`File .zip có đường dẫn vừa là tệp vừa là thư mục: ${entry.path.slice(0, 80)}`);
    }
    if (prior === entry.type && entry.type === 'file') {
      throw invalid(`File .zip có tệp trùng lặp: ${entry.path.slice(0, 80)}`);
    }
    const segments = entry.path.split('/');
    /* Case-fold collisions count at every level: world/Data/ and
       world/data/ are different folders here but the same folder on
       a case-insensitive filesystem, so the archive is ambiguous. */
    const prefixes: string[] = [];
    let prefix = '';
    for (const segment of segments) {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      prefixes.push(prefix);
      const foldPrior = seenFold.get(snapPathFold(prefix));
      if (foldPrior !== undefined && foldPrior !== prefix) {
        throw invalid(`File .zip có đường dẫn xung đột hoa/thường: ${entry.path.slice(0, 80)}`);
      }
    }
    for (let i = 0; i < prefixes.length - 1; i += 1) {
      if (seen.get(prefixes[i]) === 'file') {
        throw invalid(`File .zip có mục nằm dưới một tệp: ${entry.path.slice(0, 80)}`);
      }
    }
    if (entry.type === 'file' && ancestors.has(entry.path)) {
      throw invalid(`File .zip có mục nằm dưới một tệp: ${entry.path.slice(0, 80)}`);
    }
    seen.set(entry.path, entry.type);
    for (let i = 0; i < prefixes.length; i += 1) {
      seenFold.set(snapPathFold(prefixes[i]), prefixes[i]);
      if (i < prefixes.length - 1) ancestors.add(prefixes[i]);
    }
    if (prior === undefined) usable.push(entry);
  }

  /* Anchor: level.dat files whose parent is not a dimension folder. */
  const levelDats = usable.filter((e) => e.type === 'file'
    && basename(e.path).toLowerCase() === 'level.dat');
  if (!levelDats.length) {
    throw new WorldImportError('no-world',
      'Không tìm thấy level.dat trong file .zip nên đây chưa phải world Minecraft Java. Hãy nén thư mục world (chứa level.dat, region/…) rồi thử lại.',
      400);
  }
  const isDimensionRoot = (root: string) => {
    const name = basename(root).toLowerCase();
    return name.endsWith('_nether') || name.endsWith('_the_end')
      || name === 'dim-1' || name === 'dim1';
  };
  const candidates = levelDats
    .map((entry) => ({ entry, root: parentOf(entry.path) }))
    .filter(({ root }) => !isDimensionRoot(root))
    .sort((a, b) => a.root.split('/').filter(Boolean).length
      - b.root.split('/').filter(Boolean).length);
  if (!candidates.length) {
    throw new WorldImportError('no-world',
      'File .zip chỉ có world Nether/End (thiếu world chính chứa level.dat). Hãy nén cả thư mục world chính.',
      400);
  }
  const shallowDepth = candidates[0].root.split('/').filter(Boolean).length;
  const shallow = candidates.filter(
    ({ root }) => root.split('/').filter(Boolean).length === shallowDepth);
  let chosen = shallow[0];
  const otherWorlds: string[] = [];
  if (shallow.length > 1) {
    const named = shallow.find(
      ({ root }) => basename(root).toLowerCase() === targetName.toLowerCase());
    if (!named) {
      throw invalid(
        `File .zip chứa nhiều world (${shallow.map(({ root }) => root || '(gốc)').join(', ')}). Hãy nén riêng một world rồi thử lại.`);
    }
    chosen = named;
    for (const other of shallow) {
      if (other !== named) otherWorlds.push(other.root);
    }
  }
  const sourceRoot = chosen.root;
  const sourceName = sourceRoot ? basename(sourceRoot) : '';
  const layout: 'root' | 'folder' = sourceRoot ? 'folder' : 'root';

  /* Dimension siblings: X_nether / X_the_end next to the world
     folder (Bukkit/Paper style). Root layout looks for world_* and
     <target>_* at the top level. */
  /* A sibling counts only with real content: an empty world_nether/
     folder (or one holding just session.lock) in the zip must not
     replace — i.e. wipe — the server's existing Nether/End. */
  const dirExists = (root: string) => usable.some(
    (e) => e.type === 'file' && e.path.startsWith(`${root}/`)
      && basename(e.path).toLowerCase() !== 'session.lock');
  const sibling = (suffix: string): string | null => {
    /* Security round5: sibling matching is case-insensitive — a
       `World/` folder with a `world_nether/` sibling (zipped on a
       case-insensitive filesystem) used to lose its Nether. Return
       the actual in-zip root so entry mapping stays exact. */
    const findRoot = (parent: string, wantedName: string): string | null => {
      const depth = parent ? parent.split('/').length + 1 : 1;
      for (const entry of usable) {
        const segments = entry.path.split('/');
        if (segments.length <= depth) continue;
        const root = segments.slice(0, depth).join('/');
        if (parentOf(root) === parent
          && basename(root).toLowerCase() === wantedName.toLowerCase()
          && dirExists(root)) return root;
      }
      return null;
    };
    if (sourceRoot) {
      return findRoot(parentOf(sourceRoot), `${sourceName}${suffix}`);
    }
    for (const name of [`${targetName}${suffix}`, `world${suffix}`]) {
      const root = findRoot('', name);
      if (root) return root;
    }
    return null;
  };
  const netherRoot = sibling('_nether');
  const endRoot = sibling('_the_end');
  const dimInside = usable.some((e) => {
    const rel = sourceRoot ? e.path.slice(sourceRoot.length + 1) : e.path;
    return isUnder(e.path, sourceRoot)
      && (rel === 'DIM-1' || rel.startsWith('DIM-1/')
        || rel === 'DIM1' || rel.startsWith('DIM1/'));
  });

  /* Bedrock: raw (non-gzip) level.dat next to a db/ folder. Java
     level.dat is gzipped NBT; anything else is not importable here. */
  const levelEntry = chosen.entry;
  if (levelEntry.size === 0) {
    throw invalid('level.dat trong file .zip rỗng, world có thể đã hỏng.');
  }
  /* level.dat is inflated into panel RAM for the NBT peek; a real
     one is kilobytes-to-megabytes of gzipped NBT (peek output is
     itself capped at 64 MiB), so anything past that is a crafted
     memory spike, not a world. */
  if (levelEntry.size > 64 * 1024 * 1024) {
    throw tooLarge('level.dat trong file .zip quá lớn bất thường, world có thể đã hỏng.');
  }
  if (levelEntry.method !== 0 && levelEntry.method !== 8) {
    throw invalid('File .zip dùng cách nén không được hỗ trợ (chỉ nhận zip thường/deflate). Hãy nén lại bằng công cụ zip mặc định.');
  }
  const levelBytes = await readEntryBytes(
    filePath, levelEntry, 64 * 1024 * 1024);
  const isGzip = levelBytes.length >= 2
    && levelBytes[0] === 0x1f && levelBytes[1] === 0x8b;
  if (!isGzip) {
    const hasDb = usable.some((e) => {
      const rel = sourceRoot && isUnder(e.path, sourceRoot)
        ? e.path.slice(sourceRoot.length + 1) : e.path;
      return rel === 'db' || rel.startsWith('db/')
        || basename(e.path).toLowerCase() === 'levelname.txt';
    });
    if (hasDb) {
      throw new WorldImportError('bedrock',
        'Đây là world Minecraft Bedrock (level.dat + db/). Hiện Micahost chỉ nhập world Java; world Bedrock chưa hỗ trợ.',
        400);
    }
    throw invalid('level.dat trong file .zip không đúng định dạng world Java (có thể file đã hỏng).');
  }
  const levelInfo = peekLevelDat(levelBytes);

  /* Decide the imported set + target mapping. */
  const roots: Array<{ source: string; target: string }> = [
    { source: sourceRoot, target: targetName },
  ];
  if (netherRoot) roots.push({ source: netherRoot, target: `${targetName}_nether` });
  if (endRoot) roots.push({ source: endRoot, target: `${targetName}_the_end` });

  const planned: PlannedWorldEntry[] = [];
  const ignored: ZipEntry[] = [];
  let droppedLocks = 0;
  for (const entry of usable) {
    let targetPath: string | null = null;
    /* Dimension roots first: in root layout the overworld root is ''
       and would otherwise swallow world_nether/… entries. */
    for (const root of [...roots.slice(1), roots[0]]) {
      if (root.source === '') {
        /* Root layout: only known world names at the top level. */
        const top = entry.path.split('/')[0].toLowerCase();
        if (WORLD_ROOT_NAMES.has(top)) {
          targetPath = `${root.target}/${entry.path}`;
        }
        continue;
      }
      if (isUnder(entry.path, root.source)) {
        const rel = entry.path.slice(root.source.length + 1);
        targetPath = rel ? `${root.target}/${rel}` : root.target;
        break;
      }
    }
    if (targetPath === null) {
      ignored.push(entry);
      continue;
    }
    /* session.lock is dropped as a whole subtree: a crafted
       session.lock/ directory (or files under it) would otherwise
       land where Minecraft must create its lock file. */
    if (targetPath.split('/').some(
      (segment) => segment.toLowerCase() === 'session.lock')) {
      droppedLocks += 1;
      continue;
    }
    /* level.dat casing is normalized so the server actually loads it
       on a case-sensitive filesystem. */
    if (basename(targetPath).toLowerCase() === 'level.dat') {
      targetPath = `${parentOf(targetPath)}/level.dat`;
    }
    targetPath = normalizeWorldTargetPath(targetPath);
    planned.push({ source: entry, targetPath });
  }
  if (!planned.some((p) => p.source === levelEntry)) {
    throw invalid('Không đọc được world trong file .zip.');
  }

  /* Imported-set rules: compression method, no jars/scripts/
     executables/secrets, size + ratio caps (zip bomb guard; actual
     inflated bytes are re-counted during conversion). */
  let totalBytes = 0;
  let compressedBytes = 0;
  let fileCount = 0;
  let regionFiles = 0;
  let playerFiles = 0;
  let datapacks = 0;
  for (const { source, targetPath } of planned) {
    if (source.method !== 0 && source.method !== 8) {
      throw invalid('File .zip dùng cách nén không được hỗ trợ (chỉ nhận zip thường/deflate). Hãy nén lại bằng công cụ zip mặc định.');
    }
    if (source.type === 'file') {
      /* Host scripts beyond the shared jar/executable list: a .py/.js
         inside the world folder is not world data and must not land
         on the node (bughunt36 H3). Datapack .zip/.mcfunction stay:
         they are world data whose functions run on load, disclosed
         in panel/terms copy. */
      if (isForbiddenPayloadPath(source.path)
        || /\.(py|js|mjs|cjs|ts|mts|cts|php|rb|pl)$/i.test(source.path)) {
        throw invalid(
          `World chứa tệp jar/script/thực thi không được nhập: ${source.path.slice(0, 80)}. Chỉ nhập dữ liệu world; plugin/mod hãy cài qua mục Plugin/Mod.`);
      }
      if (isSecretSnapPath(targetPath)) {
        throw invalid(`World chứa tệp bí mật không được nhập: ${source.path.slice(0, 80)}`);
      }
      fileCount += 1;
      totalBytes += source.size;
      compressedBytes += source.compressedSize;
      const rel = targetPath.split('/').slice(1).join('/');
      if (/^region\/r\.-?\d+\.-?\d+\.mca$/i.test(rel)
        || /(^|\/)region\/r\.-?\d+\.-?\d+\.mca$/i.test(rel)) regionFiles += 1;
      if (rel.startsWith('playerdata/')) playerFiles += 1;
      if (/^datapacks\/[^/]+\.zip$/i.test(rel)) datapacks += 1;
      if (source.size > 16 * 1024 * 1024
        && source.compressedSize > 0
        && source.size / source.compressedSize > 1000) {
        throw tooLarge(`File .zip có dấu hiệu zip bomb (một tệp nén bất thường): ${source.path.slice(0, 80)}`);
      }
    }
  }
  if (totalBytes > caps.maxTotalBytes) {
    throw tooLarge(
      `World giải nén khoảng ${(totalBytes / 1024 ** 3).toFixed(1)} GiB, vượt quá dung lượng gói server này. Hãy nâng gói đĩa hoặc giảm world.`);
  }
  if (totalBytes > 256 * 1024 * 1024 && compressedBytes > 0
    && totalBytes / compressedBytes > 100) {
    throw tooLarge('File .zip có dấu hiệu zip bomb (tỉ lệ nén bất thường), đã từ chối để bảo vệ server.');
  }

  /* Round8 nested archive: a datapack .zip is inflated by the game
     at load, so its inner entries need the same bomb/traversal
     checks as the outer world zip — the outer caps only ever saw
     the small compressed pack file. */
  for (const { source, targetPath } of planned) {
    if (source.type !== 'file' || !isNestedPackPath(targetPath)) continue;
    if (source.size > 256 * 1024 * 1024) {
      throw tooLarge(`Datapack ${source.path.slice(0, 80)} quá lớn để kiểm chứng an toàn.`);
    }
    const packBytes = await readEntryBytes(filePath, source, source.size);
    const problem = validateNestedZipBytes(packBytes);
    if (problem) {
      throw invalid(
        `Datapack ${source.path.slice(0, 80)} không an toàn: ${problem}.`);
    }
  }

  /* The converted tar must fit the agent restore shape, checked at
     scan/preview time — otherwise these fail only after the safety
     backup and server stop, forcing a rollback: segment byte length
     (ENAMETOOLONG mid-extraction), target depth (root layout adds a
     level), and tar entry count including synthesized parent dirs. */
  const tarDirs = new Set<string>();
  for (const { source, targetPath } of planned) {
    const segments = targetPath.split('/');
    // Bughunt14: agent restore rejects depth > 32 / path > 1024; align
    // the preview caps so worlds fail here, not after the server stop.
    if (segments.length > 32 || Buffer.byteLength(targetPath) > 1024) {
      throw tooLarge('File .zip có đường dẫn quá sâu sau khi nhập vào thư mục world đích.');
    }
    for (const segment of segments) {
      if (Buffer.byteLength(segment) > 255) {
        throw invalid(`File .zip chứa tên tệp/thư mục quá dài: ${source.path.slice(0, 80)}`);
      }
    }
    const limit = source.type === 'dir' ? segments.length : segments.length - 1;
    let dirPrefix = '';
    for (let i = 0; i < limit; i += 1) {
      dirPrefix = dirPrefix ? `${dirPrefix}/${segments[i]}` : segments[i];
      tarDirs.add(dirPrefix);
    }
  }
  if (tarDirs.size + fileCount > caps.maxEntries) {
    throw tooLarge(`File .zip có quá nhiều mục sau khi chuyển đổi (tối đa ${caps.maxEntries}).`);
  }

  const ignoredTop = new Map<string, number>();
  let ignoredBytes = 0;
  for (const entry of ignored) {
    if (entry.type === 'file') ignoredBytes += entry.size;
    const top = entry.path.split('/')[0];
    ignoredTop.set(top, (ignoredTop.get(top) ?? 0) + 1);
  }
  const warnings: string[] = [];
  if (dimInside && (netherRoot || endRoot)) warnings.push('dim-both');
  if (droppedLocks) warnings.push('session-lock');
  if (otherWorlds.length) warnings.push('other-worlds');

  planned.sort((a, b) => a.targetPath.localeCompare(b.targetPath));
  return {
    entries: planned,
    summary: {
      layout,
      sourceName,
      targetName,
      targetPaths: roots.map((r) => r.target),
      dimensions: {
        nether: Boolean(netherRoot),
        end: Boolean(endRoot),
        dimInside,
      },
      fileCount,
      totalBytes,
      compressedBytes,
      zipBytes,
      regionFiles,
      playerFiles,
      datapacks,
      levelName: levelInfo?.levelName ?? null,
      minecraftVersion: levelInfo?.minecraftVersion ?? null,
      dataVersion: levelInfo?.dataVersion ?? null,
      lastPlayedAt: levelInfo?.lastPlayedAt ?? null,
      ignoredCount: ignored.filter((e) => e.type === 'file').length + junkCount,
      ignoredBytes,
      ignoredTopLevel: [...ignoredTop.keys()].slice(0, 12),
      otherWorlds,
      warnings,
    },
  };
}

/**
 * Convert the planned entries to a tar.gz the agent restore accepts
 * (same ustar shape as backup archives). Every file is inflated on
 * the panel with actual-byte counting + CRC32 verification, modes
 * are normalized (no executable bits), and parent directories are
 * synthesized — so a corrupt or lying zip fails here, before the
 * safety backup / stop / node write in the service layer.
 */
export async function convertWorldZipToTarGz(
  zipPath: string,
  plan: WorldImportPlan,
  outPath: string,
  caps: WorldZipCaps,
  onProgress?: (filesDone: number, filesTotal: number, bytesDone: number) => void,
): Promise<{ files: number; dirs: number; bytes: number }> {
  const gzip = createGzip({ level: 6 });
  const out = createWriteStream(outPath, { flags: 'wx', mode: 0o600 });
  /* Attach error handlers before the first write: an unhandled
     'error' event (ENOSPC on a full panel disk mid-conversion)
     crashes the whole panel process, not just this import
     (bughunt20). Every write/finish races this promise. */
  const streamFailed = new Promise<never>((_resolve, reject) => {
    const fail = () => reject(new WorldImportError('failed',
      'Không ghi được file tạm khi chuyển đổi world (đĩa máy chủ panel có thể đã đầy). Dữ liệu server chưa bị đụng.',
      502));
    out.on('error', fail);
    gzip.on('error', fail);
  });
  streamFailed.catch(() => { /* races below observe the rejection */ });
  gzip.pipe(out);
  const write = (chunk: Buffer) => Promise.race([
    new Promise<void>((resolveWrite, rejectWrite) => {
      gzip.write(chunk, (error) => (error ? rejectWrite(error) : resolveWrite()));
    }),
    streamFailed,
  ]);

  /* Full directory set: planned dirs + every synthesized parent. */
  const dirSet = new Set<string>();
  for (const { source, targetPath } of plan.entries) {
    const segments = targetPath.split('/');
    const limit = source.type === 'dir' ? segments.length : segments.length - 1;
    for (let i = 1; i <= limit; i += 1) {
      dirSet.add(segments.slice(0, i).join('/'));
    }
  }
  const files = plan.entries.filter((p) => p.source.type === 'file');
  let filesDone = 0;
  let bytesDone = 0;
  try {
    const writtenDirs = new Set<string>();
    const writeDir = async (dir: string) => {
      if (writtenDirs.has(dir)) return;
      writtenDirs.add(dir);
      const name = `${dir}/`;
      if (Buffer.byteLength(name) > 100) {
        for (const chunk of paxPathHeaderChunks(name)) await write(chunk);
      }
      await write(tarEntryHeader(name, 0, 0o755, Date.now(), '5'));
    };
    for (const dir of [...dirSet].sort()) await writeDir(dir);

    for (const { source, targetPath } of files) {
      if (Buffer.byteLength(targetPath) > 100) {
        for (const chunk of paxPathHeaderChunks(targetPath)) await write(chunk);
      }
      await write(tarEntryHeader(
        targetPath, source.size, 0o644, source.mtimeMs || Date.now(), '0'));
      let crc = 0;
      let actual = 0;
      if (source.compressedSize === 0) {
        if (source.size !== 0 || source.crc !== 0) {
          throw invalid(`File .zip bị hỏng (checksum không khớp): ${source.path.slice(0, 80)}`);
        }
        filesDone += 1;
        onProgress?.(filesDone, files.length, bytesDone);
        continue;
      }
      const raw = createReadStream(zipPath, {
        start: source.dataOffset,
        end: source.dataOffset + source.compressedSize - 1,
      });
      const stream = source.method === 8
        ? raw.pipe(createInflateRaw()) : raw;
      try {
        for await (const chunk of stream) {
          const buf = chunk as Buffer;
          actual += buf.length;
          if (actual > source.size) {
            throw invalid(`File .zip bị hỏng (tệp giải nén lớn hơn khai báo): ${source.path.slice(0, 80)}`);
          }
          crc = crc32Update(crc, buf);
          await write(buf);
        }
      } catch (error) {
        if (error instanceof WorldImportError) throw error;
        throw invalid(`File .zip bị hỏng (không giải nén được): ${source.path.slice(0, 80)}`);
      }
      if (actual !== source.size || crc !== source.crc) {
        throw invalid(`File .zip bị hỏng (checksum không khớp): ${source.path.slice(0, 80)}`);
      }
      bytesDone += actual;
      if (bytesDone > caps.maxTotalBytes) {
        throw tooLarge('World giải nén vượt quá dung lượng cho phép.');
      }
      const pad = (512 - (source.size % 512)) % 512;
      if (pad) await write(Buffer.alloc(pad));
      filesDone += 1;
      onProgress?.(filesDone, files.length, bytesDone);
    }
    await write(Buffer.alloc(1024));
    gzip.end();
    await Promise.race([
      new Promise<void>((resolveEnd) => {
        out.on('finish', () => resolveEnd());
      }),
      streamFailed,
    ]);
  } catch (error) {
    gzip.destroy();
    out.destroy();
    if (error instanceof WorldImportError) throw error;
    throw new WorldImportError('failed',
      'Chuyển đổi world thất bại trên máy chủ panel. Dữ liệu server chưa bị đụng.', 502);
  }
  return { files: filesDone, dirs: dirSet.size, bytes: bytesDone };
}
