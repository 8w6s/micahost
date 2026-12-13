import { Buffer } from 'node:buffer';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  assertSafeTargetFile,
  compressMicaupPackage,
  computeMicaupChecksum,
  decodeMicaupBuffer,
  ensureEd25519Keypair,
  normalizeUpdatePath,
  signMicaupChecksum,
  type MicaupFileEntry,
  type MicaupPackage,
  type ModularUiConfig,
} from './updates';

const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

function parseArgs(argv: string[]) {
  const out: Record<string, string> = {};
  const fileList: string[] = [];
  const deleteList: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      if (key === 'file') fileList.push(next);
      else if (key === 'del') deleteList.push(next);
      else out[key] = next;
      i++;
    } else {
      out[key] = '1';
    }
  }
  if (out.files) {
    fileList.push(...out.files.split(',').map((s) => s.trim()).filter(Boolean));
  }
  if (out.delete) {
    deleteList.push(...out.delete.split(',').map((s) => s.trim()).filter(Boolean));
  }
  return { out, fileList, deleteList };
}

const { out: args, fileList, deleteList } = parseArgs(process.argv.slice(2));
const name = (args.name ?? '').trim();
const version = (args.version ?? '').trim();
const description = (args.desc ?? '').trim();
const uiConfigArg = (args['ui-config'] ?? '').trim();
const uiConfigFile = (args['ui-config-file'] ?? '').trim();
const forceOverwrite = args.force === '1';

if (!name || !version) {
  console.error('Usage: bun run pack:update --name "My Update" --version "1.0.1" [--desc "..."] [--files "a,b"] [--file a] [--delete "c,d"] [--ui-config \'{...}\'] [--ui-config-file path.json] [--out path.micaup] [--force]');
  process.exit(1);
}

if (!SEMVER_RE.test(version)) {
  console.error(`Invalid SemVer version "${version}". Expected format like 1.0.1 (no leading zeroes).`);
  process.exit(1);
}

const files: MicaupFileEntry[] = [];
for (const raw of fileList) {
  const safePath = normalizeUpdatePath(raw);
  const info = assertSafeTargetFile(safePath);
  if (!info.exists) {
    throw new Error(`Source file does not exist: ${safePath}`);
  }
  const buf = readFileSync(info.abs);
  const text = buf.toString('utf8');
  const isBinary = buf.includes(0) || !Buffer.from(text, 'utf8').equals(buf);
  files.push({
    path: safePath,
    encoding: isBinary ? 'base64' : 'utf8',
    content: isBinary ? buf.toString('base64') : text,
    action: 'upsert',
  });
}

for (const raw of deleteList) {
  const safePath = normalizeUpdatePath(raw);
  assertSafeTargetFile(safePath);
  files.push({
    path: safePath,
    encoding: 'utf8',
    content: '',
    action: 'delete',
  });
}

let uiConfig: Partial<ModularUiConfig> | undefined;
if (uiConfigFile) {
  uiConfig = JSON.parse(readFileSync(resolve(process.cwd(), uiConfigFile), 'utf8')) as Partial<ModularUiConfig>;
} else if (uiConfigArg) {
  uiConfig = JSON.parse(uiConfigArg) as Partial<ModularUiConfig>;
}

const { privateKeyPem, keyId } = ensureEd25519Keypair();
const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'update';
const safeVersionSlug = version.replace(/[^0-9A-Za-z.-]/g, '_');

const manifestBase = {
  id: `${slug}-${version}`,
  version,
  name,
  description,
  createdAt: new Date().toISOString(),
  keyId,
};
const checksum = computeMicaupChecksum({ manifest: manifestBase, uiConfig, files });
const signature = signMicaupChecksum(checksum, privateKeyPem);

const pkg: MicaupPackage = {
  format: 'micaup-v1',
  manifest: {
    ...manifestBase,
    checksum,
    signature,
  },
  ...(uiConfig ? { uiConfig } : {}),
  ...(files.length ? { files } : {}),
};

const compressed = compressMicaupPackage(pkg);
/*
 * Self-verify before writing: guarantee that the packed output passes every
 * schema, size, path, checksum, and Ed25519 signature check in decodeMicaupBuffer.
 */
decodeMicaupBuffer(compressed);

const outPath = resolve(process.cwd(), args.out || `dist-updates/${slug}-${safeVersionSlug}.micaup`);
if (existsSync(outPath) && !forceOverwrite) {
  console.error(`Output file already exists: ${outPath} (pass --force to overwrite)`);
  process.exit(1);
}
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, compressed);
console.log(`Packed & verified (Ed25519 keyId=${keyId}) ${outPath} (${compressed.byteLength} bytes, ${files.length} file(s), sha256=${checksum.slice(0, 12)}...)`);
