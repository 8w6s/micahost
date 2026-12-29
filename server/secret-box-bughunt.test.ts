import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { createCipheriv, randomBytes } from 'node:crypto';
import { decryptSecret, encryptSecret } from './secret-box';

const KEY = 'a'.repeat(64);
const keys = ['MICAHOST_CONFIG_ENCRYPTION_KEY', 'MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS', 'MICAHOST_SESSION_SECRET'] as const;
const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function useConfigKey() {
  process.env.MICAHOST_CONFIG_ENCRYPTION_KEY = KEY;
  delete process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS;
}

test('round-trips and rejects a truncated auth tag', () => {
  useConfigKey();
  const stored = encryptSecret('s3cr3t-value', 'setting:test:field');
  expect(decryptSecret(stored, 'setting:test:field')).toBe('s3cr3t-value');
  const [iv, tag, data] = stored.slice('enc:v1:'.length).split(':');
  const shortTag = Buffer.from(tag, 'base64url').subarray(0, 8).toString('base64url');
  expect(() => decryptSecret(`enc:v1:${iv}:${shortTag}:${data}`, 'setting:test:field')).toThrow();
});

test('rejects non-12-byte IVs even when the GCM tag is valid', () => {
  useConfigKey();
  const key = Buffer.from(KEY, 'hex');
  const iv = randomBytes(8);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from('setting:test:field', 'utf8'));
  const data = Buffer.concat([cipher.update('s3cr3t-value', 'utf8'), cipher.final()]);
  const stored = `enc:v1:${iv.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${data.toString('base64url')}`;
  expect(() => decryptSecret(stored, 'setting:test:field')).toThrow();
});

test('rejects non-canonical base64url segments', () => {
  useConfigKey();
  const stored = encryptSecret('s3cr3t-value', 'setting:test:field');
  const [iv, tag, data] = stored.slice('enc:v1:'.length).split(':');
  expect(() => decryptSecret(`enc:v1:${iv}!:${tag}:${data}`, 'setting:test:field')).toThrow();
  expect(() => decryptSecret(`enc:v1:${iv}:${tag}:${data}=`, 'setting:test:field')).toThrow();
});

test('PREVIOUS without a current key fails closed instead of falling back', () => {
  delete process.env.MICAHOST_CONFIG_ENCRYPTION_KEY;
  process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS = KEY;
  process.env.MICAHOST_SESSION_SECRET = 'x'.repeat(48);
  expect(() => encryptSecret('s3cr3t-value', 'setting:test:field')).toThrow(/PREVIOUS/);
});
