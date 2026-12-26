import { createHash } from 'node:crypto';
import {
  createReadStream, createWriteStream, statSync,
} from 'node:fs';
import { createGunzip, createGzip } from 'node:zlib';

/**
 * .micasnap portable server snapshot format v1 (docs/micasnap.md).
 *
 * Layout: magic "MICASNAP" + u16 version + u32 manifest length +
 * manifest JSON + payload tar.gz + 32-byte sha256 of everything before
 * it. This module is pure file/format work (no DB, no node calls) so
 * the round-trip and tamper cases are unit-testable; service wiring
 * (agent archive/restore, Modrinth re-download, lifecycle) lives in
 * server/micasnap.ts.
 *
 * Trust model: a .micasnap is untrusted input on import. Everything is
 * validated here before the service layer touches the target server:
 * magic/version, whole-file + payload + per-entry checksums, manifest
 * schema, path traversal, entry types (regular file/dir only), caps,
 * secret-file denylist, and no payload jars/executables (addon
 * binaries only ever come back through the Modrinth installer).
 */

export const SNAP_MAGIC = 'MICASNAP';
export const SNAP_FORMAT_VERSION = 1;
export const SNAP_HEADER_BYTES = 14; // magic(8) + version u16 + manifest len u32
export const SNAP_TRAILER_BYTES = 32;

export interface SnapCaps {
  /** Whole .micasnap file (compressed) cap. */
  maxFileBytes: number;
  maxManifestBytes: number;
  maxEntries: number;
  /** Sum of uncompressed payload file sizes. */
  maxTotalBytes: number;
  maxDepth: number;
}

export const DEFAULT_SNAP_CAPS: SnapCaps = {
  maxFileBytes: 4 * 1024 ** 3,
  maxManifestBytes: 8 * 1024 * 1024,
  maxEntries: 200_000,
  maxTotalBytes: 16 * 1024 ** 3,
  maxDepth: 64,
};

export type SnapErrorCode =
  | 'not-found' | 'unsupported' | 'inactive' | 'forbidden' | 'conflict'
  | 'invalid' | 'too-large' | 'checksum' | 'egg-mismatch' | 'failed';

export class SnapError extends Error {
  constructor(
    public code: SnapErrorCode,
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

const invalid = (message: string) => new SnapError('invalid', message, 400);

/* ------------------------------------------------------------------ */
/* Path + denylist rules (shared by export filtering and import)       */
/* ------------------------------------------------------------------ */

/** Canonical relative path or null: no absolute, `..`, backslash, NUL,
 *  empty/dot segments. Dirs lose their trailing slash. */
export function canonicalSnapPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 1024) return null;
  if (raw.includes('\\') || raw.includes('\0') || raw.startsWith('/')) return null;
  const trimmed = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  if (!trimmed) return null;
  const segments = trimmed.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return null;
  return segments.join('/');
}

const SECRET_BASENAME_RE = /^(\.env($|\.(?!example$|sample$|template$))|forwarding\.secret|velocity\.toml|paper-global\.yml|user_jvm_args\.txt|id_rsa.*|.*\.(pem|key|p12|pfx))$/i;
const SECRET_WORD_RE = /(secret|token|password|passwd|credential)/i;

/** Files that must never ride in a snapshot, on export or import.
 *  Extends the agent backup rules (.env* skipped, egg denylist) with
 *  the proxy/velocity secrets a portable file must not carry. */
export function isSecretSnapPath(path: string): boolean {
  const segments = path.split('/');
  const base = segments[segments.length - 1];
  if (SECRET_BASENAME_RE.test(base)) return true;
  if (SECRET_WORD_RE.test(base)) return true;
  if (segments.some((s) => s === '.git')) return true;
  if (segments.some((s) => s.startsWith('.mica-modpack-staging-')
    || s.startsWith('.mica-modpack-prev-'))) return true;
  return false;
}

const EXECUTABLE_RE = /\.(sh|bash|zsh|exe|dll|so|dylib|bat|cmd|ps1|com|msi|appimage)$/i;

/** Payload binaries are never trusted: jars come back only via the
 *  Modrinth manifest, executables/scripts are refused outright. */
export function isForbiddenPayloadPath(path: string): boolean {
  const base = path.split('/').pop() ?? '';
  return /\.jar$/i.test(base) || EXECUTABLE_RE.test(base);
}

export function isAddonJarPath(path: string): boolean {
  return /^(plugins|mods)\/[^/]+\.jar$/i.test(path);
}

/* ------------------------------------------------------------------ */
/* Manifest                                                            */
/* ------------------------------------------------------------------ */

export interface SnapFileEntry {
  path: string;
  type: 'file' | 'dir';
  size: number;
  sha256: string | null;
  mode: number;
}

export interface SnapArtifact {
  source: 'modrinth';
  kind: 'plugin' | 'mod' | 'datapack' | 'resourcepack';
  projectId: string;
  projectSlug: string;
  projectName: string;
  versionId: string;
  versionName: string;
  fileName: string;
  targetDir: string;
  sha256: string;
  sha512: string | null;
  sizeBytes: number;
}

export interface SnapModpack {
  source: 'modrinth';
  projectId: string;
  projectSlug: string;
  projectName: string;
  versionId: string;
  versionName: string;
}

export interface SnapManifest {
  format: 'micasnap';
  version: 1;
  createdAt: string;
  egg: { id: string; category: string | null };
  game: { version: string; loader: string } | null;
  variables: Record<string, string>;
  paths: string[];
  includedPaths: string[];
  worldIncluded: boolean;
  files: SnapFileEntry[];
  artifacts: SnapArtifact[];
  modpack: SnapModpack | null;
  excluded: { secretFiles: number; unmanagedJars: string[] };
  payload: {
    codec: 'tar+gzip';
    sizeBytes: number;
    sha256: string;
    entries: number;
    totalBytes: number;
  };
  service: { panelType: string; productName: string };
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const SHA512_RE = /^[0-9a-f]{128}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function str(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}

function nonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value : null;
}

/** Strict manifest schema validation; unknown fields are dropped. */
export function validateSnapManifest(raw: unknown, caps: SnapCaps): SnapManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid('Manifest trong file .micasnap không hợp lệ.');
  }
  const m = raw as Record<string, unknown>;
  if (m.format !== 'micasnap' || m.version !== SNAP_FORMAT_VERSION) {
    throw invalid('File .micasnap có phiên bản định dạng chưa được hỗ trợ.');
  }
  const createdAt = str(m.createdAt, 40);
  if (!createdAt || Number.isNaN(Date.parse(createdAt))) {
    throw invalid('Manifest thiếu thời gian tạo hợp lệ.');
  }
  const eggRaw = (m.egg ?? {}) as Record<string, unknown>;
  const eggId = str(eggRaw.id, 80);
  if (!eggId || !/^[a-z0-9][a-z0-9-]*$/i.test(eggId)) {
    throw invalid('Manifest thiếu egg hợp lệ.');
  }
  const category = eggRaw.category === null ? null : str(eggRaw.category, 40);
  let game: SnapManifest['game'] = null;
  if (m.game !== null && m.game !== undefined) {
    const g = m.game as Record<string, unknown>;
    const version = str(g.version, 20);
    const loader = str(g.loader, 20);
    if (!version || !loader || !/^[0-9][0-9A-Za-z._-]{0,19}$/.test(version)
      || !/^[a-z]+$/.test(loader)) {
      throw invalid('Manifest có thông tin phiên bản game không hợp lệ.');
    }
    game = { version, loader };
  }
  const variables: Record<string, string> = {};
  if (m.variables !== undefined) {
    if (!m.variables || typeof m.variables !== 'object' || Array.isArray(m.variables)) {
      throw invalid('Manifest có biến cấu hình không hợp lệ.');
    }
    const entries = Object.entries(m.variables as Record<string, unknown>);
    if (entries.length > 64) throw invalid('Manifest có quá nhiều biến cấu hình.');
    for (const [key, value] of entries) {
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || typeof value !== 'string'
        || value.length > 512 || /[\0-\x1f\x7f]/.test(value)) {
        throw invalid('Manifest có biến cấu hình không hợp lệ.');
      }
      variables[key] = value;
    }
  }
  const pathList = (value: unknown, label: string): string[] => {
    if (!Array.isArray(value) || value.length > 64) {
      throw invalid(`Manifest có danh sách ${label} không hợp lệ.`);
    }
    const out: string[] = [];
    for (const entry of value) {
      const canonical = canonicalSnapPath(entry);
      if (!canonical) throw invalid(`Manifest có đường dẫn ${label} không hợp lệ.`);
      if (!out.includes(canonical)) out.push(canonical);
    }
    return out;
  };
  const paths = pathList(m.paths, 'đường dẫn');
  if (!paths.length) throw invalid('Manifest không khai báo đường dẫn nào.');
  const includedPaths = pathList(m.includedPaths ?? [], 'đường dẫn đã gồm');

  if (!Array.isArray(m.files) || m.files.length > caps.maxEntries) {
    throw new SnapError('too-large', 'File .micasnap có quá nhiều tệp.', 413);
  }
  const files: SnapFileEntry[] = [];
  const seen = new Map<string, 'file' | 'dir'>();
  let totalBytes = 0;
  for (const entry of m.files as unknown[]) {
    const e = (entry ?? {}) as Record<string, unknown>;
    const path = canonicalSnapPath(e.path);
    const type = e.type === 'dir' ? 'dir' : e.type === 'file' ? 'file' : null;
    const size = nonNegInt(e.size);
    const mode = nonNegInt(e.mode);
    if (!path || !type || size === null || mode === null || mode > 0o777) {
      throw invalid('Manifest có mục tệp không hợp lệ.');
    }
    if (path.split('/').length > caps.maxDepth) {
      throw new SnapError('too-large', 'File .micasnap có đường dẫn quá sâu.', 413);
    }
    if (seen.has(path)) throw invalid('Manifest có đường dẫn trùng lặp.');
    for (let i = 1; i < path.split('/').length; i++) {
      if (seen.get(path.split('/').slice(0, i).join('/')) === 'file') {
        throw invalid('Manifest có đường dẫn nằm dưới một tệp.');
      }
    }
    seen.set(path, type);
    if (type === 'dir' && size !== 0) throw invalid('Manifest có thư mục khai báo kích thước.');
    const sha256 = type === 'file' ? str(e.sha256, 64) : null;
    if (type === 'file' && (!sha256 || !SHA256_RE.test(sha256))) {
      throw invalid('Manifest thiếu checksum của một tệp.');
    }
    if (isSecretSnapPath(path)) {
      throw invalid('File .micasnap chứa tệp bí mật, đã từ chối để bảo vệ server.');
    }
    if (type === 'file' && isForbiddenPayloadPath(path)) {
      throw invalid('File .micasnap chứa jar/chương trình chạy được; plugin/mod chỉ được cài lại từ Modrinth.');
    }
    totalBytes += size;
    if (totalBytes > caps.maxTotalBytes) {
      throw new SnapError('too-large', 'File .micasnap vượt quá dung lượng cho phép.', 413);
    }
    files.push({ path, type, size, sha256, mode });
  }

  if (!Array.isArray(m.artifacts) || m.artifacts.length > 200) {
    throw invalid('Manifest có danh sách plugin/mod không hợp lệ.');
  }
  const artifacts: SnapArtifact[] = [];
  for (const entry of m.artifacts as unknown[]) {
    const a = (entry ?? {}) as Record<string, unknown>;
    const kind = ['plugin', 'mod', 'datapack', 'resourcepack'].includes(String(a.kind))
      ? a.kind as SnapArtifact['kind'] : null;
    const projectId = str(a.projectId, 64);
    const versionId = str(a.versionId, 64);
    const fileName = str(a.fileName, 255);
    const targetDir = canonicalSnapPath(a.targetDir);
    const sha256 = str(a.sha256, 64);
    const sha512 = a.sha512 === null || a.sha512 === undefined ? null : str(a.sha512, 128);
    const sizeBytes = nonNegInt(a.sizeBytes);
    if (a.source !== 'modrinth' || !kind || !projectId || !ID_RE.test(projectId)
      || !versionId || !ID_RE.test(versionId) || !fileName
      || fileName.includes('/') || fileName.includes('\\')
      || !targetDir || !sha256 || !SHA256_RE.test(sha256)
      || (sha512 !== null && !SHA512_RE.test(sha512)) || sizeBytes === null) {
      throw invalid('Manifest có plugin/mod không hợp lệ.');
    }
    artifacts.push({
      source: 'modrinth', kind, projectId, versionId, fileName, targetDir,
      sha256, sha512, sizeBytes,
      projectSlug: str(a.projectSlug, 120) ?? '',
      projectName: str(a.projectName, 160) ?? '',
      versionName: str(a.versionName, 160) ?? '',
    });
  }

  let modpack: SnapModpack | null = null;
  if (m.modpack !== null && m.modpack !== undefined) {
    const p = m.modpack as Record<string, unknown>;
    const projectId = str(p.projectId, 64);
    const versionId = str(p.versionId, 64);
    if (p.source !== 'modrinth' || !projectId || !ID_RE.test(projectId)
      || !versionId || !ID_RE.test(versionId)) {
      throw invalid('Manifest có modpack không hợp lệ.');
    }
    modpack = {
      source: 'modrinth', projectId, versionId,
      projectSlug: str(p.projectSlug, 120) ?? '',
      projectName: str(p.projectName, 160) ?? '',
      versionName: str(p.versionName, 160) ?? '',
    };
  }

  const excludedRaw = (m.excluded ?? {}) as Record<string, unknown>;
  const secretFiles = nonNegInt(excludedRaw.secretFiles) ?? 0;
  const unmanagedJars = Array.isArray(excludedRaw.unmanagedJars)
    ? excludedRaw.unmanagedJars
      .filter((v): v is string => typeof v === 'string' && v.length <= 255
        && !v.includes('/') && !v.includes('\\'))
      .slice(0, 200)
    : [];

  const payloadRaw = (m.payload ?? {}) as Record<string, unknown>;
  const payloadSize = nonNegInt(payloadRaw.sizeBytes);
  const payloadSha = str(payloadRaw.sha256, 64);
  const payloadEntries = nonNegInt(payloadRaw.entries);
  const payloadTotal = nonNegInt(payloadRaw.totalBytes);
  if (payloadRaw.codec !== 'tar+gzip' || payloadSize === null
    || !payloadSha || !SHA256_RE.test(payloadSha)
    || payloadEntries === null || payloadTotal === null) {
    throw invalid('Manifest thiếu thông tin payload hợp lệ.');
  }
  if (payloadEntries !== files.length || payloadTotal !== totalBytes) {
    throw new SnapError('checksum',
      'Manifest không khớp với danh sách tệp, file có thể đã bị sửa.', 400);
  }

  const serviceRaw = (m.service ?? {}) as Record<string, unknown>;
  return {
    format: 'micasnap',
    version: 1,
    createdAt,
    egg: { id: eggId, category },
    game,
    variables,
    paths,
    includedPaths,
    worldIncluded: m.worldIncluded === true,
    files,
    artifacts,
    modpack,
    excluded: { secretFiles, unmanagedJars },
    payload: {
      codec: 'tar+gzip', sizeBytes: payloadSize, sha256: payloadSha,
      entries: payloadEntries, totalBytes: payloadTotal,
    },
    service: {
      panelType: str(serviceRaw.panelType, 20) ?? '',
      productName: str(serviceRaw.productName, 120) ?? '',
    },
  };
}

/* ------------------------------------------------------------------ */
/* Streaming tar.gz scan / filter                                      */
/* ------------------------------------------------------------------ */

interface TarHead {
  name: string;
  size: number;
  mode: number;
  mtimeMs: number;
  typeflag: string;
}

/** Pull-based byte reader over an async chunk source (gunzip stream). */
class ChunkReader {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private done = false;
  constructor(private iterator: AsyncIterator<Buffer>) {}

  async readExact(length: number): Promise<Buffer | null> {
    while (this.buffered < length && !this.done) {
      const { done, value } = await this.iterator.next();
      if (done) { this.done = true; break; }
      this.chunks.push(value);
      this.buffered += value.length;
    }
    if (this.buffered < length) return null;
    const out = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const head = this.chunks[0];
      const take = Math.min(head.length, length - offset);
      head.copy(out, offset, 0, take);
      offset += take;
      this.buffered -= take;
      if (take === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(take);
    }
    return out;
  }

  /** Stream `length` bytes to sink (or discard), hashing when asked. */
  async copy(
    length: number,
    sink: ((chunk: Buffer) => Promise<void>) | null,
    hash: ReturnType<typeof createHash> | null,
  ): Promise<void> {
    let remaining = length;
    while (remaining > 0) {
      const chunk = await this.readExact(Math.min(256 * 1024, remaining));
      if (!chunk) throw invalid('Payload trong file .micasnap bị cắt ngắn.');
      hash?.update(chunk);
      if (sink) await sink(chunk);
      remaining -= chunk.length;
    }
    const pad = (512 - (length % 512)) % 512;
    if (pad && !(await this.readExact(pad))) {
      throw invalid('Payload trong file .micasnap bị cắt ngắn.');
    }
  }
}

function parseTarNumber(buf: Buffer, offset: number, length: number): number {
  if (buf[offset] & 0x80) {
    let value = 0n;
    for (let i = offset; i < offset + length; i++) {
      value = (value << 8n) | BigInt(i === offset ? buf[i] & 0x7f : buf[i]);
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new SnapError('too-large', 'Một tệp trong .micasnap quá lớn.', 413);
    }
    return Number(value);
  }
  const text = buf.toString('ascii', offset, offset + length)
    .replace(/\0.*$/, '').trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw invalid('Payload tar trong .micasnap bị hỏng.');
  return Number.parseInt(text, 8);
}

async function* tarEntries(
  reader: ChunkReader,
): AsyncGenerator<{ head: TarHead; copyData: ChunkReader['copy'] }> {
  let pendingName: string | null = null;
  for (;;) {
    const header = await reader.readExact(512);
    if (!header) return;
    if (header.every((byte) => byte === 0)) return;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i];
    if (sum !== parseTarNumber(header, 148, 8)) {
      throw invalid('Payload tar trong .micasnap bị hỏng (checksum header).');
    }
    const name = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
    const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/, '');
    const size = parseTarNumber(header, 124, 12);
    const mode = parseTarNumber(header, 100, 8) & 0o777;
    const mtimeMs = parseTarNumber(header, 136, 12) * 1000;
    const typeflag = String.fromCharCode(header[156] || 0x30);
    if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L') {
      if (size > 1024 * 1024) throw invalid('Payload tar có header mở rộng quá lớn.');
      const parts: Buffer[] = [];
      await reader.copy(size, async (chunk) => { parts.push(chunk); }, null);
      const data = Buffer.concat(parts);
      if (typeflag === 'L') {
        pendingName = data.toString('utf8').replace(/\0.*$/, '');
      } else if (typeflag === 'x') {
        const match = /(?:^|\n)\d+ path=([^\n]*)/.exec(data.toString('utf8'));
        if (match) pendingName = match[1];
      }
      continue;
    }
    const fullName = pendingName ?? (prefix ? `${prefix}/${name}` : name);
    pendingName = null;
    yield {
      head: { name: fullName, size, mode, mtimeMs, typeflag },
      copyData: reader.copy.bind(reader),
    };
  }
}

function gunzipReader(filePath: string, start = 0, end?: number): ChunkReader {
  const input = createReadStream(filePath, { start, ...(end !== undefined ? { end } : {}) });
  const gunzip = createGunzip();
  input.on('error', (error) => gunzip.destroy(error));
  input.pipe(gunzip);
  const iterator = (async function* () {
    try {
      for await (const chunk of gunzip) yield chunk as Buffer;
    } catch {
      throw invalid('Payload trong file .micasnap không giải nén được.');
    }
  })();
  return new ChunkReader(iterator);
}

/* --- minimal ustar writer (pax path for long names), same shape as
       the agent backup writer so the agent restore accepts it. --- */

function tarOctal(buf: Buffer, offset: number, length: number, value: number) {
  const text = Math.max(0, Math.trunc(value)).toString(8).padStart(length - 1, '0');
  buf.write(text.slice(-(length - 1)), offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function tarHeader(name: string, size: number, mode: number, mtimeMs: number, typeflag: string): Buffer {
  const buf = Buffer.alloc(512);
  buf.write(name.slice(0, 100), 0, 100, 'utf8');
  tarOctal(buf, 100, 8, mode || 0o644);
  tarOctal(buf, 108, 8, 0);
  tarOctal(buf, 116, 8, 0);
  if (size < 0o77777777777) {
    tarOctal(buf, 124, 12, size);
  } else {
    buf.fill(0, 124, 136);
    buf[124] = 0x80;
    let remaining = BigInt(size);
    for (let i = 135; i > 124 && remaining > 0n; i--) {
      buf[i] = Number(remaining & 0xffn);
      remaining >>= 8n;
    }
  }
  tarOctal(buf, 136, 12, Math.floor(mtimeMs / 1000));
  buf.fill(0x20, 148, 156);
  buf.write(typeflag, 156, 1, 'ascii');
  buf.write('ustar\0', 257, 6, 'ascii');
  buf.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  buf[154] = 0;
  buf[155] = 0x20;
  return buf;
}

function paxPathChunks(name: string): Buffer[] {
  const record = ` path=${name}\n`;
  let length = record.length + String(record.length).length;
  while (String(length).length + record.length !== length) {
    length = String(length).length + record.length;
  }
  const data = Buffer.from(`${length}${record}`, 'utf8');
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return [tarHeader('pax-header', data.length, 0o644, 0, 'x'), padded];
}

export interface ScannedEntry extends SnapFileEntry {
  mtimeMs: number;
}

function checkEntryShape(
  head: TarHead,
  caps: SnapCaps,
  seen: Map<string, 'file' | 'dir'>,
): { path: string; type: 'file' | 'dir' } {
  if (head.typeflag !== '0' && head.typeflag !== '\0' && head.typeflag !== '5') {
    throw invalid('File .micasnap chứa loại mục không được phép (link/thiết bị).');
  }
  const path = canonicalSnapPath(head.name);
  if (!path) {
    throw invalid('File .micasnap chứa đường dẫn không an toàn, đã từ chối.');
  }
  if (path.split('/').length > caps.maxDepth) {
    throw new SnapError('too-large', 'File .micasnap có đường dẫn quá sâu.', 413);
  }
  const type = head.typeflag === '5' ? 'dir' : 'file';
  const prior = seen.get(path);
  if (prior && prior !== type) {
    throw invalid('File .micasnap có đường dẫn vừa là tệp vừa là thư mục.');
  }
  const segments = path.split('/');
  for (let i = 1; i < segments.length; i++) {
    if (seen.get(segments.slice(0, i).join('/')) === 'file') {
      throw invalid('File .micasnap có mục nằm dưới một tệp.');
    }
  }
  seen.set(path, type);
  return { path, type };
}

/**
 * Rewrite a tar.gz keeping only entries `keep` accepts, hashing kept
 * files. Used at export to strip secrets/jars/managed addon binaries
 * from the agent archive. Duplicate paths keep the first occurrence.
 */
export async function filterTarGz(
  inPath: string,
  outPath: string,
  keep: (entry: { path: string; type: 'file' | 'dir'; size: number }) => boolean,
  caps: SnapCaps,
): Promise<{ entries: ScannedEntry[]; totalBytes: number; dropped: string[] }> {
  const reader = gunzipReader(inPath);
  const gzip = createGzip({ level: 6 });
  const out = createWriteStream(outPath, { flags: 'wx', mode: 0o600 });
  gzip.pipe(out);
  const write = (chunk: Buffer) => new Promise<void>((resolveWrite, rejectWrite) => {
    gzip.write(chunk, (error) => (error ? rejectWrite(error) : resolveWrite()));
  });
  const entries: ScannedEntry[] = [];
  const dropped: string[] = [];
  const seen = new Map<string, 'file' | 'dir'>();
  const keptPaths = new Set<string>();
  let totalBytes = 0;
  try {
    for await (const { head, copyData } of tarEntries(reader)) {
      const { path, type } = checkEntryShape(head, caps, seen);
      const size = type === 'dir' ? 0 : head.size;
      if (keptPaths.has(path) || !keep({ path, type, size })) {
        dropped.push(path);
        await copyData(head.size, null, null);
        continue;
      }
      if (entries.length + 1 > caps.maxEntries) {
        throw new SnapError('too-large', 'Server có quá nhiều tệp để xuất .micasnap.', 413);
      }
      totalBytes += size;
      if (totalBytes > caps.maxTotalBytes) {
        throw new SnapError('too-large', 'Server vượt quá dung lượng xuất .micasnap.', 413);
      }
      keptPaths.add(path);
      const name = path + (type === 'dir' ? '/' : '');
      if (Buffer.byteLength(name) > 100) {
        for (const chunk of paxPathChunks(name)) await write(chunk);
      }
      await write(tarHeader(name, size, head.mode, head.mtimeMs, type === 'dir' ? '5' : '0'));
      const hash = type === 'file' ? createHash('sha256') : null;
      await copyData(head.size, async (chunk) => { await write(chunk); }, hash);
      const pad = (512 - (size % 512)) % 512;
      if (pad) await write(Buffer.alloc(pad));
      entries.push({
        path, type, size, mode: head.mode, mtimeMs: head.mtimeMs,
        sha256: hash ? hash.digest('hex') : null,
      });
    }
    await write(Buffer.alloc(1024));
    gzip.end();
    await new Promise<void>((resolveEnd, rejectEnd) => {
      out.on('error', rejectEnd);
      out.on('finish', () => resolveEnd());
    });
  } catch (error) {
    gzip.destroy();
    out.destroy();
    throw error;
  }
  return { entries, totalBytes, dropped };
}

/** Scan a payload tar.gz (or a slice of a .micasnap) and hash entries. */
export async function scanTarGz(
  filePath: string,
  caps: SnapCaps,
  range?: { start: number; size: number },
): Promise<{ entries: ScannedEntry[]; totalBytes: number }> {
  const reader = range
    ? gunzipReader(filePath, range.start, range.start + range.size - 1)
    : gunzipReader(filePath);
  const entries: ScannedEntry[] = [];
  const seen = new Map<string, 'file' | 'dir'>();
  let totalBytes = 0;
  for await (const { head, copyData } of tarEntries(reader)) {
    const { path, type } = checkEntryShape(head, caps, seen);
    if (entries.length + 1 > caps.maxEntries) {
      throw new SnapError('too-large', 'File .micasnap có quá nhiều tệp.', 413);
    }
    const size = type === 'dir' ? 0 : head.size;
    totalBytes += size;
    if (totalBytes > caps.maxTotalBytes) {
      throw new SnapError('too-large',
        'File .micasnap giải nén vượt quá dung lượng cho phép.', 413);
    }
    const hash = type === 'file' ? createHash('sha256') : null;
    await copyData(head.size, null, hash);
    entries.push({
      path, type, size, mode: head.mode, mtimeMs: head.mtimeMs,
      sha256: hash ? hash.digest('hex') : null,
    });
  }
  return { entries, totalBytes };
}

/* ------------------------------------------------------------------ */
/* Whole-file assembly / parsing                                       */
/* ------------------------------------------------------------------ */

async function hashFileRange(
  filePath: string, start: number, size: number,
): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath, { start, end: start + size - 1 });
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function readFileRange(
  filePath: string, start: number, size: number,
): Promise<Buffer> {
  const parts: Buffer[] = [];
  const stream = createReadStream(filePath, { start, end: start + size - 1 });
  for await (const chunk of stream) parts.push(chunk as Buffer);
  return Buffer.concat(parts);
}

export type SnapManifestDraft = Omit<SnapManifest, 'payload'> & {
  payload: Omit<SnapManifest['payload'], 'sizeBytes' | 'sha256'>;
};

/** Assemble header + manifest + payload + whole-file checksum trailer. */
export async function buildSnapFile(
  payloadPath: string,
  draft: SnapManifestDraft,
  outPath: string,
  caps: SnapCaps,
): Promise<{ manifest: SnapManifest; sizeBytes: number; sha256: string }> {
  const payloadSize = statSync(payloadPath).size;
  const payloadSha = await hashFileRange(payloadPath, 0, payloadSize);
  const manifest: SnapManifest = {
    ...draft,
    payload: { ...draft.payload, sizeBytes: payloadSize, sha256: payloadSha },
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
  if (manifestBytes.length > caps.maxManifestBytes) {
    throw new SnapError('too-large', 'Manifest .micasnap quá lớn.', 413);
  }
  const totalSize = SNAP_HEADER_BYTES + manifestBytes.length
    + payloadSize + SNAP_TRAILER_BYTES;
  if (totalSize > caps.maxFileBytes) {
    throw new SnapError('too-large',
      'File .micasnap vượt quá giới hạn dung lượng xuất.', 413);
  }
  const header = Buffer.alloc(SNAP_HEADER_BYTES);
  header.write(SNAP_MAGIC, 0, 'ascii');
  header.writeUInt16BE(SNAP_FORMAT_VERSION, 8);
  header.writeUInt32BE(manifestBytes.length, 10);

  const whole = createHash('sha256');
  const fileHash = createHash('sha256');
  const out = createWriteStream(outPath, { flags: 'wx', mode: 0o600 });
  const write = (chunk: Buffer) => new Promise<void>((resolveWrite, rejectWrite) => {
    whole.update(chunk);
    fileHash.update(chunk);
    if (!out.write(chunk)) out.once('drain', () => resolveWrite());
    else resolveWrite();
    out.once('error', rejectWrite);
  });
  try {
    await write(header);
    await write(manifestBytes);
    for await (const chunk of createReadStream(payloadPath)) {
      await write(chunk as Buffer);
    }
    const trailer = whole.digest();
    fileHash.update(trailer);
    await new Promise<void>((resolveEnd, rejectEnd) => {
      out.on('error', rejectEnd);
      out.end(trailer, () => resolveEnd());
    });
    return { manifest, sizeBytes: totalSize, sha256: fileHash.digest('hex') };
  } catch (error) {
    out.destroy();
    throw error;
  }
}

export interface ParsedSnap {
  manifest: SnapManifest;
  payloadOffset: number;
  payloadSize: number;
  sizeBytes: number;
  sha256: string;
}

/**
 * Full import-side validation of a .micasnap on disk: size, magic,
 * version, whole-file checksum, manifest schema, payload checksum,
 * and every payload entry against the manifest (path/type/size/sha).
 */
export async function parseSnapFile(
  filePath: string,
  caps: SnapCaps,
): Promise<ParsedSnap> {
  const sizeBytes = statSync(filePath).size;
  if (sizeBytes > caps.maxFileBytes) {
    throw new SnapError('too-large', 'File .micasnap vượt quá giới hạn dung lượng nhập.', 413);
  }
  if (sizeBytes < SNAP_HEADER_BYTES + 2 + SNAP_TRAILER_BYTES) {
    throw invalid('File không phải .micasnap hợp lệ.');
  }
  const header = await readFileRange(filePath, 0, SNAP_HEADER_BYTES);
  if (header.toString('ascii', 0, 8) !== SNAP_MAGIC) {
    throw invalid('File không phải .micasnap (thiếu dấu hiệu nhận dạng).');
  }
  const version = header.readUInt16BE(8);
  if (version !== SNAP_FORMAT_VERSION) {
    throw invalid(`File .micasnap phiên bản ${version} chưa được hỗ trợ.`);
  }
  const manifestLength = header.readUInt32BE(10);
  if (manifestLength < 2 || manifestLength > caps.maxManifestBytes) {
    throw new SnapError('too-large', 'Manifest trong file .micasnap quá lớn.', 413);
  }
  const payloadOffset = SNAP_HEADER_BYTES + manifestLength;
  if (payloadOffset + SNAP_TRAILER_BYTES > sizeBytes) {
    throw invalid('File .micasnap bị cắt ngắn.');
  }
  const trailer = await readFileRange(
    filePath, sizeBytes - SNAP_TRAILER_BYTES, SNAP_TRAILER_BYTES);
  const wholeSha = await hashFileRange(
    filePath, 0, sizeBytes - SNAP_TRAILER_BYTES);
  if (wholeSha !== trailer.toString('hex')) {
    throw new SnapError('checksum',
      'File .micasnap hỏng hoặc đã bị sửa (checksum toàn file không khớp).', 400);
  }
  let manifestRaw: unknown;
  try {
    manifestRaw = JSON.parse(
      (await readFileRange(filePath, SNAP_HEADER_BYTES, manifestLength))
        .toString('utf8'));
  } catch {
    throw invalid('Manifest trong file .micasnap không đọc được.');
  }
  const manifest = validateSnapManifest(manifestRaw, caps);
  const payloadSize = sizeBytes - SNAP_TRAILER_BYTES - payloadOffset;
  if (payloadSize !== manifest.payload.sizeBytes) {
    throw new SnapError('checksum',
      'Kích thước payload không khớp manifest, file có thể đã bị sửa.', 400);
  }
  const payloadSha = await hashFileRange(filePath, payloadOffset, payloadSize);
  if (payloadSha !== manifest.payload.sha256) {
    throw new SnapError('checksum',
      'Payload trong file .micasnap hỏng (checksum không khớp).', 400);
  }
  const scanned = await scanTarGz(filePath, caps, {
    start: payloadOffset, size: payloadSize,
  });
  if (scanned.entries.length !== manifest.files.length) {
    throw new SnapError('checksum',
      'Danh sách tệp trong payload không khớp manifest.', 400);
  }
  const byPath = new Map(manifest.files.map((f) => [f.path, f]));
  for (const entry of scanned.entries) {
    const expected = byPath.get(entry.path);
    if (!expected || expected.type !== entry.type
      || expected.size !== entry.size
      || expected.sha256 !== entry.sha256) {
      throw new SnapError('checksum',
        `Tệp ${entry.path.slice(0, 80)} không khớp checksum trong manifest.`, 400);
    }
    if (entry.type === 'file' && isForbiddenPayloadPath(entry.path)) {
      throw invalid('File .micasnap chứa jar/chương trình chạy được; plugin/mod chỉ được cài lại từ Modrinth.');
    }
    if (isSecretSnapPath(entry.path)) {
      throw invalid('File .micasnap chứa tệp bí mật, đã từ chối để bảo vệ server.');
    }
  }
  return {
    manifest,
    payloadOffset,
    payloadSize,
    sizeBytes,
    sha256: await hashFileRange(filePath, 0, sizeBytes),
  };
}

/** Copy the payload slice out as a standalone tar.gz for agent restore. */
export async function extractSnapPayload(
  snapPath: string,
  parsed: ParsedSnap,
  outPath: string,
): Promise<void> {
  const input = createReadStream(snapPath, {
    start: parsed.payloadOffset,
    end: parsed.payloadOffset + parsed.payloadSize - 1,
  });
  const out = createWriteStream(outPath, { flags: 'wx', mode: 0o600 });
  await new Promise<void>((resolveEnd, rejectEnd) => {
    input.on('error', rejectEnd);
    out.on('error', rejectEnd);
    out.on('finish', () => resolveEnd());
    input.pipe(out);
  });
}
