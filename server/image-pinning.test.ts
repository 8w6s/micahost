import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  RegistryClient,
  collectEggImageRefs,
  isAllowedTokenRealm,
  emptyPinManifest,
  hasDigestPin,
  imagePinStatus,
  mergePinManifest,
  parseAuthChallenge,
  parseImageReference,
  rewriteEggImage,
} from './image-pinning';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const NOW = new Date('2026-12-26T00:00:00.000Z');
const noSleep = async () => {};

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
const clientWith = (handler: Handler, extra = {}) => new RegistryClient({
  fetchFn: (async (input: string | URL | Request, init: RequestInit = {}) =>
    handler(String(input), init)) as typeof fetch,
  sleep: noSleep,
  now: () => NOW,
  lookupFn: async () => [{ address: '93.184.216.34' }],
  ...extra,
});

test('pin: parse image reference theo luật Docker', () => {
  expect(parseImageReference('debian:bookworm-slim')).toMatchObject({
    registry: 'docker.io', registryHost: 'registry-1.docker.io',
    repository: 'library/debian', tag: 'bookworm-slim',
    taggedRef: 'debian:bookworm-slim',
  });
  expect(parseImageReference('oven/bun:1')).toMatchObject({
    registry: 'docker.io', repository: 'oven/bun', taggedRef: 'oven/bun:1',
  });
  expect(parseImageReference('ghcr.io/parkervcp/yolks:debian')).toMatchObject({
    registry: 'ghcr.io', registryHost: 'ghcr.io',
    repository: 'parkervcp/yolks', taggedRef: 'ghcr.io/parkervcp/yolks:debian',
  });
  expect(parseImageReference(`node:22-slim@${DIGEST}`)).toMatchObject({
    tag: '22-slim', digest: DIGEST, taggedRef: 'node:22-slim',
  });
  expect(parseImageReference('itzg/minecraft-server')?.tag).toBe('latest');
  expect(parseImageReference('localhost:5000/app:v1')).toMatchObject({
    registry: 'localhost:5000', repository: 'app',
  });
  expect(parseImageReference('Bad/Name:tag')).toBeNull();
  expect(parseImageReference('app@sha256:xyz')).toBeNull();
  expect(parseImageReference('')).toBeNull();
  expect(hasDigestPin(`app:v1@${DIGEST}`)).toBe(true);
  expect(hasDigestPin('app:v1')).toBe(false);
});

test('pin: parse WWW-Authenticate challenge', () => {
  expect(parseAuthChallenge(
    'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/debian:pull"',
  )).toEqual({
    realm: 'https://auth.docker.io/token',
    service: 'registry.docker.io',
    scope: 'repository:library/debian:pull',
  });
  expect(parseAuthChallenge('Basic realm="x"')).toBeNull();
  expect(parseAuthChallenge(null)).toBeNull();
});

test('pin: Docker Hub token flow + manifest list digest', async () => {
  const calls: string[] = [];
  const client = clientWith((url, init) => {
    calls.push(`${init.method ?? 'GET'} ${url}`);
    if (url.startsWith('https://auth.docker.io/token')) {
      expect(url).toContain('service=registry.docker.io');
      expect(url).toContain('scope=repository:library/debian:pull');
      return Response.json({ token: 'anon-token' });
    }
    const headers = init.headers as Record<string, string>;
    if (!headers.authorization) {
      return new Response(null, {
        status: 401,
        headers: {
          'www-authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/debian:pull"',
        },
      });
    }
    expect(headers.authorization).toBe('Bearer anon-token');
    expect(headers.accept).toContain('manifest.list');
    return new Response(null, {
      status: 200,
      headers: {
        'docker-content-digest': DIGEST,
        'content-type': 'application/vnd.docker.distribution.manifest.list.v2+json',
      },
    });
  });
  const result = await client.resolveDigest('debian:bookworm-slim');
  expect(result.ok).toBe(true);
  expect(result.digest).toBe(DIGEST);
  expect(result.pinnedRef).toBe(`debian:bookworm-slim@${DIGEST}`);
  expect(result.manifestList).toBe(true);
  expect(result.resolvedAt).toBe(NOW.toISOString());
  expect(calls[0]).toContain('registry-1.docker.io/v2/library/debian/manifests/bookworm-slim');
});

test('pin: GHCR access_token + token cache dùng lại', async () => {
  let tokenCalls = 0;
  const client = clientWith((url, init) => {
    if (url.startsWith('https://ghcr.io/token')) {
      tokenCalls++;
      return Response.json({ access_token: 'ghcr-token' });
    }
    const headers = init.headers as Record<string, string>;
    if (!headers.authorization) {
      return new Response(null, {
        status: 401,
        headers: {
          'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:parkervcp/yolks:pull"',
        },
      });
    }
    return new Response(null, {
      status: 200,
      headers: {
        'docker-content-digest': DIGEST,
        'content-type': 'application/vnd.oci.image.index.v1+json',
      },
    });
  });
  const first = await client.resolveDigest('ghcr.io/parkervcp/yolks:debian');
  const second = await client.resolveDigest('ghcr.io/parkervcp/yolks:debian');
  expect(first.ok && second.ok).toBe(true);
  expect(first.manifestList).toBe(true);
  expect(tokenCalls).toBe(1);
});

test('pin: HEAD không digest → GET manifest, digest = sha256 body', async () => {
  const body = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json' });
  const client = clientWith((_url, init) => init.method === 'HEAD'
    ? new Response(null, { status: 200 })
    : new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
    }));
  const result = await client.resolveDigest('oven/bun:1');
  const expected = `sha256:${createHash('sha256').update(body).digest('hex')}`;
  expect(result.ok).toBe(true);
  expect(result.digest).toBe(expected);
  expect(result.manifestList).toBe(false);
});

test('pin: 404 / private / rate-limit không đoán digest', async () => {
  const notFound = clientWith(() => new Response(null, { status: 404 }));
  const missing = await notFound.resolveDigest('jammsen/nope:latest');
  expect(missing.ok).toBe(false);
  expect(missing.failure).toBe('not-found');
  expect(missing.digest).toBeNull();

  const priv = clientWith((url) => url.includes('/token')
    ? new Response(null, { status: 403 })
    : new Response(null, {
      status: 401,
      headers: {
        'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:secret/app:pull"',
      },
    }));
  const denied = await priv.resolveDigest('ghcr.io/secret/app:v1');
  expect(denied.ok).toBe(false);
  expect(denied.failure).toBe('unauthorized');

  // Registry nội bộ: không gọi mạng, báo cần quyết định build/push.
  let called = false;
  const local = clientWith(() => { called = true; return new Response(null); });
  const localResult = await local.resolveDigest('localhost:5000/mica/wine:v1');
  expect(localResult.failure).toBe('private-or-unknown-registry');
  expect(called).toBe(false);
});

test('pin: 429 retry theo Retry-After rồi thành công; hết retry thì unresolved', async () => {
  const waits: number[] = [];
  let attempts = 0;
  const flaky = clientWith(() => {
    attempts++;
    return attempts < 3
      ? new Response(null, { status: 429, headers: { 'retry-after': '2' } })
      : new Response(null, {
        status: 200,
        headers: { 'docker-content-digest': DIGEST, 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
      });
  }, { sleep: async (ms: number) => { waits.push(ms); } });
  const recovered = await flaky.resolveDigest('node:22-slim');
  expect(recovered.ok).toBe(true);
  expect(waits).toEqual([2000, 2000]);

  const limited = clientWith(
    () => new Response(null, { status: 429, headers: { 'retry-after': '60' } }),
    { maxRetries: 2 },
  );
  const exhausted = await limited.resolveDigest('node:22-slim');
  expect(exhausted.ok).toBe(false);
  expect(exhausted.failure).toBe('rate-limited');
});

test('pin: Docker Hub API fallback khi manifest lỗi mạng (proxy chặn)', async () => {
  const client = clientWith((url) => {
    if (url.startsWith('https://hub.docker.com/v2/repositories/library/debian/tags/')) {
      return Response.json({
        name: 'bookworm-slim', digest: DIGEST,
        media_type: 'application/vnd.oci.image.index.v1+json',
      });
    }
    throw new Error('The operation timed out.');
  });
  const result = await client.resolveDigest('debian:bookworm-slim');
  expect(result.ok).toBe(true);
  expect(result.digest).toBe(DIGEST);
  expect(result.manifestList).toBe(true);
  expect(result.detail).toContain('Docker Hub API');

  // GHCR không có fallback: lỗi mạng vẫn unresolved, không đoán.
  const ghcr = await client.resolveDigest('ghcr.io/parkervcp/yolks:debian');
  expect(ghcr.ok).toBe(false);
  expect(ghcr.failure).toBe('network-error');
});

test('pin: check mode — digest còn / mất / chưa pin', async () => {
  const exists = clientWith((url) => {
    expect(url).toContain(`/manifests/${DIGEST}`);
    return new Response(null, { status: 200, headers: { 'docker-content-digest': DIGEST } });
  });
  expect((await exists.checkDigest(`node:22-slim@${DIGEST}`)).exists).toBe(true);

  const gone = clientWith(() => new Response(null, { status: 404 }));
  expect((await gone.checkDigest(`node:22-slim@${DIGEST}`)).exists).toBe(false);

  const unpinned = await gone.checkDigest('node:22-slim');
  expect(unpinned.exists).toBeNull();
  expect(unpinned.failure).toBe('invalid-reference');
});

test('pin: quét egg + rewrite giữ format, round-trip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'micahost-pin-eggs-'));
  try {
    const egg = `{\n  "schema": "mica-egg/1",\n  "id": "demo",\n  "dockerImages": {\n    "Java 21": "ghcr.io/pterodactyl/yolks:java_21"\n  },\n  "installContainer": "debian:bookworm-slim",\n  "mica": { "category": "game", "tags": ["tier:top"] }\n}\n`;
    writeFileSync(join(dir, 'demo.mica.json'), egg);
    writeFileSync(join(dir, 'image-pins.json'), '{}');
    const refs = collectEggImageRefs(dir);
    expect(refs).toEqual([
      expect.objectContaining({ eggId: 'demo', field: 'dockerImages.Java 21', tier: 'top' }),
      expect.objectContaining({ eggId: 'demo', field: 'installContainer', image: 'debian:bookworm-slim' }),
    ]);
    const pinned = `ghcr.io/pterodactyl/yolks:java_21@${DIGEST}`;
    const { content, replacements } = rewriteEggImage(
      egg, 'ghcr.io/pterodactyl/yolks:java_21', pinned,
    );
    expect(replacements).toBe(1);
    // Chỉ dòng image đổi; parse lại đúng và format còn lại nguyên vẹn.
    expect(JSON.parse(content).dockerImages['Java 21']).toBe(pinned);
    expect(content.replace(pinned, 'ghcr.io/pterodactyl/yolks:java_21')).toBe(egg);
    // Rewrite ngược (rollback) trả về nguyên văn.
    expect(rewriteEggImage(content, pinned, 'ghcr.io/pterodactyl/yolks:java_21').content).toBe(egg);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pin: manifest merge giữ resolvedAt khi digest không đổi + status UI', async () => {
  const client = clientWith(() => new Response(null, {
    status: 200,
    headers: { 'docker-content-digest': DIGEST, 'content-type': 'application/vnd.oci.image.index.v1+json' },
  }));
  const result = await client.resolveDigest('oven/bun:1');
  const manifest = mergePinManifest(emptyPinManifest(), [result]);
  expect(manifest.pins['oven/bun:1']).toMatchObject({
    digest: DIGEST, resolvedAt: NOW.toISOString(), manifestList: true,
  });
  const later = { ...result, resolvedAt: '2027-01-15T00:00:00.000Z' };
  const remerged = mergePinManifest(manifest, [later]);
  expect(remerged.pins['oven/bun:1'].resolvedAt).toBe(NOW.toISOString());
  expect(remerged.pins['oven/bun:1'].lastCheckedAt).toBe('2027-01-15T00:00:00.000Z');

  expect(imagePinStatus(`oven/bun:1@${DIGEST}`, manifest)).toMatchObject({
    kind: 'digest', resolvedAt: NOW.toISOString(),
  });
  expect(imagePinStatus('python:3.12-slim', manifest)?.kind).toBe('version-tag');
  expect(imagePinStatus('oven/bun:1', manifest)?.kind).toBe('floating');
  expect(imagePinStatus('jammsen/x:latest', manifest)?.kind).toBe('floating');
  expect(imagePinStatus('', manifest)).toBeNull();
});

test('pin: mọi fetch redirect error; realm lạ/metadata/http bị chặn không fetch token', async () => {
  const redirects: unknown[] = [];
  const okClient = clientWith((url, init) => {
    redirects.push(init.redirect);
    if (url.startsWith('https://auth.docker.io/token')) {
      return Response.json({ token: 'anon-token' });
    }
    const headers = init.headers as Record<string, string>;
    if (!headers.authorization) {
      return new Response(null, {
        status: 401,
        headers: {
          'www-authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/debian:pull"',
        },
      });
    }
    return new Response(null, {
      status: 200,
      headers: { 'docker-content-digest': DIGEST, 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
    });
  });
  expect((await okClient.resolveDigest('debian:bookworm-slim')).ok).toBe(true);
  expect(redirects.length).toBeGreaterThan(0);
  expect(redirects.every((r) => r === 'error')).toBe(true);

  // Realm allowlist unit checks.
  expect(isAllowedTokenRealm('https://auth.docker.io/token', 'registry-1.docker.io')).toBe(true);
  expect(isAllowedTokenRealm('https://ghcr.io/token', 'ghcr.io')).toBe(true);
  expect(isAllowedTokenRealm('https://auth.example.com/token', 'registry.example.com')).toBe(true);
  expect(isAllowedTokenRealm('https://evil.example.net/token', 'ghcr.io')).toBe(false);
  expect(isAllowedTokenRealm('https://169.254.169.254/token', 'ghcr.io')).toBe(false);
  expect(isAllowedTokenRealm('https://metadata.google.internal/token', 'ghcr.io')).toBe(false);
  expect(isAllowedTokenRealm('http://ghcr.io/token', 'ghcr.io')).toBe(false);
  expect(isAllowedTokenRealm('https://user:pass@ghcr.io/token', 'ghcr.io')).toBe(false);
  expect(isAllowedTokenRealm('https://192.168.1.10/token', 'ghcr.io')).toBe(false);
  expect(isAllowedTokenRealm('https://9.9.3.4/token', '1.2.3.4')).toBe(false);

  // A hostile challenge realm is never fetched.
  for (const realm of ['https://evil.example.net/token', 'https://169.254.169.254/token', 'http://ghcr.io/token']) {
    const fetched: string[] = [];
    const client = clientWith((url) => {
      fetched.push(url);
      return new Response(null, {
        status: 401,
        headers: {
          'www-authenticate': `Bearer realm="${realm}",service="ghcr.io",scope="repository:parkervcp/yolks:pull"`,
        },
      });
    });
    const result = await client.resolveDigest('ghcr.io/parkervcp/yolks:debian');
    expect(result.ok).toBe(false);
    expect(result.failure).toBe('unauthorized');
    expect(fetched.some((u) => u.startsWith(realm))).toBe(false);
  }
});

test('pin: body manifest/token quá cap bị chặn, không đoán digest', async () => {
  // Token response over cap -> unauthorized, manifest never retried with it.
  const bigToken = clientWith((url, init) => {
    if (url.startsWith('https://ghcr.io/token')) {
      return new Response(JSON.stringify({ token: 'x'.repeat(300 * 1024) }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
    return new Response(null, {
      status: 401,
      headers: {
        'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:parkervcp/yolks:pull"',
      },
    });
  });
  const denied = await bigToken.resolveDigest('ghcr.io/parkervcp/yolks:debian');
  expect(denied.ok).toBe(false);
  expect(denied.failure).toBe('unauthorized');

  // Manifest GET body over cap (no digest header) -> registry-error.
  const bigManifest = clientWith((_url, init) => init.method === 'HEAD'
    ? new Response(null, { status: 200 })
    : new Response('x'.repeat(4 * 1024 * 1024 + 1), {
      status: 200,
      headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
    }));
  const result = await bigManifest.resolveDigest('oven/bun:1');
  expect(result.ok).toBe(false);
  expect(result.failure).toBe('registry-error');
  expect(result.digest).toBeNull();
});
