/**
 * Pin Docker image theo digest cho egg (docs/image-pinning.md).
 *
 * Chỉ đọc metadata registry qua Docker Registry HTTP API v2 / OCI
 * distribution spec: HEAD/GET manifest theo tag để lấy
 * `Docker-Content-Digest` (manifest list/index nếu multi-arch — pin
 * digest của list, không pin từng arch), token ẩn danh theo
 * WWW-Authenticate challenge (Docker Hub, GHCR và registry OCI công
 * khai khác). KHÔNG pull layer, KHÔNG dùng credential: registry
 * private/không rõ mà token ẩn danh không qua được thì báo
 * unresolved kèm lý do, tuyệt đối không đoán digest.
 *
 * Dùng bởi `bun run images:pin` (scripts/pin-images.ts) và màn hình
 * Admin → Xuất bản (trạng thái pin + ngày resolve từ
 * eggs/image-pins.json).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isMetadataOrLinkLocalHost, isNonPublicIpAddress } from './ip-ranges';

export const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

export interface ImageReference {
  /** Nguyên văn trong egg, vd `ghcr.io/parkervcp/yolks:debian`. */
  original: string;
  /** Registry logic: `docker.io`, `ghcr.io`, hoặc host tự khai. */
  registry: string;
  /** Host gọi API: docker.io → registry-1.docker.io. */
  registryHost: string;
  /** Repository đầy đủ cho API: `library/debian`, `parkervcp/yolks`. */
  repository: string;
  /** Tag (mặc định `latest` khi ref không có tag lẫn digest). */
  tag: string | null;
  /** Digest đã pin sẵn trong ref, nếu có. */
  digest: string | null;
  /** `repo:tag` không kèm digest — khóa tra cứu manifest pin. */
  taggedRef: string;
}

/** Parse image reference theo luật Docker (registry detection). */
export function parseImageReference(ref: string): ImageReference | null {
  const original = ref.trim();
  if (!original || /[\s\0]/.test(original)) return null;
  const [namePart, digestPart, ...rest] = original.split('@');
  if (rest.length || (digestPart !== undefined && !DIGEST_RE.test(digestPart))) return null;
  const digest = digestPart ?? null;

  const lastSlash = namePart.lastIndexOf('/');
  const lastColon = namePart.lastIndexOf(':');
  let name = namePart;
  let tag: string | null = null;
  if (lastColon > lastSlash) {
    tag = namePart.slice(lastColon + 1);
    name = namePart.slice(0, lastColon);
    if (!tag || !/^[\w][\w.-]{0,127}$/.test(tag)) return null;
  }
  if (!name) return null;

  const first = name.split('/')[0];
  const hasRegistry = name.includes('/')
    && (first.includes('.') || first.includes(':') || first === 'localhost');
  let registry = 'docker.io';
  let repository = name;
  if (hasRegistry) {
    registry = first.toLowerCase();
    repository = name.slice(first.length + 1);
  } else if (!name.includes('/')) {
    repository = `library/${name}`;
  }
  if (!repository || repository !== repository.toLowerCase()
    || !/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/.test(repository)) {
    return null;
  }
  if (!tag && !digest) tag = 'latest';
  const registryHost = registry === 'docker.io' ? 'registry-1.docker.io' : registry;
  const displayRepo = registry === 'docker.io'
    ? (repository.startsWith('library/') ? repository.slice('library/'.length) : repository)
    : `${registry}/${repository}`;
  return {
    original,
    registry,
    registryHost,
    repository,
    tag,
    digest,
    taggedRef: tag ? `${displayRepo}:${tag}` : displayRepo,
  };
}

/** Ref đã pin digest (`repo:tag@sha256:…` hoặc `repo@sha256:…`). */
export function hasDigestPin(image: string): boolean {
  return /@sha256:[a-f0-9]{64}$/i.test(image.trim());
}

/**
 * Provision-time image gate (supply chain): game/code services only
 * ever run digest-pinned images from an allowlisted registry — a
 * version tag is NOT enough at provision time, because the tag can be
 * repointed between publish review and a customer's provision.
 * Web/custom images may float (the shop resolves+pin a digest when
 * the registry answers) but the registry allowlist still applies.
 * Operators extend the allowlist with
 * MICAHOST_IMAGE_REGISTRY_ALLOWLIST=registry.example.com,ghcr.io
 * (comma-separated hosts; docker.io/ghcr.io always allowed).
 */
export function allowedImageRegistries(
  env: Record<string, string | undefined> = process.env,
): Set<string> {
  const allowed = new Set(['docker.io', 'ghcr.io']);
  for (const host of (env.MICAHOST_IMAGE_REGISTRY_ALLOWLIST ?? '').split(',')) {
    const clean = host.trim().toLowerCase();
    if (/^[a-z0-9.-]+(?::\d+)?$/.test(clean)) allowed.add(clean);
  }
  return allowed;
}

export function normalizeRegistryHost(registry: string): string {
  const host = registry.trim().toLowerCase();
  return ['index.docker.io', 'registry-1.docker.io', 'registry.docker.io'].includes(host)
    ? 'docker.io' : host;
}

export function assertProvisionImageAllowed(
  image: string,
  options: {
    requireDigest?: boolean;
    env?: Record<string, string | undefined>;
  } = {},
): void {
  const ref = parseImageReference(image);
  if (!ref) throw new Error(`invalid Docker image reference: ${image}`);
  const registry = normalizeRegistryHost(ref.registry);
  if (!allowedImageRegistries(options.env).has(registry)) {
    throw new Error(
      `Docker image registry ${registry} is not allowlisted for provisioning `
      + '(docker.io/ghcr.io, or MICAHOST_IMAGE_REGISTRY_ALLOWLIST)');
  }
  if (options.requireDigest && !ref.digest) {
    throw new Error(
      `unpinned Docker image: ${image} — game/code provisioning requires `
      + 'a digest pin (@sha256:…); a version tag is not enough');
  }
}

export type ResolveFailure =
  | 'invalid-reference'
  | 'private-or-unknown-registry'
  | 'not-found'
  | 'unauthorized'
  | 'rate-limited'
  | 'registry-error'
  | 'network-error';

export interface ResolveResult {
  ok: boolean;
  ref: ImageReference | null;
  /** Digest resolve được (manifest list nếu multi-arch). */
  digest: string | null;
  /** `repo:tag@sha256:…` sẵn sàng ghi vào egg. */
  pinnedRef: string | null;
  mediaType: string | null;
  manifestList: boolean;
  resolvedAt: string | null;
  failure: ResolveFailure | null;
  detail: string;
}

export interface RegistryClientOptions {
  fetchFn?: typeof fetch;
  /** DNS resolver for the public-host SSRF guard (tests inject). */
  lookupFn?: (host: string) => Promise<Array<{ address: string }>>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** Số lần thử lại khi 429/503 (mặc định 3). */
  maxRetries?: number;
  timeoutMs?: number;
}

const isPrivateHost = (host: string) =>
  host === 'localhost' || host.startsWith('localhost:')
  || /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(host)
  || host.startsWith('[') || host.endsWith('.local') || host.endsWith('.internal');

/* SSRF guard (fetchArtifactCapped pattern): the registry host comes
   from an egg ref and the token realm from a server-controlled
   WWW-Authenticate header, so both must resolve to public addresses
   only — a DNS name pointing at 169.254.169.254 / RFC1918, or a realm
   on an internal host, must never be fetched. Redirects are errors
   (a 30x could bounce to an internal host) and bodies are capped. */
export const TOKEN_BODY_CAP_BYTES = 64 * 1024;
export const HUB_BODY_CAP_BYTES = 256 * 1024;
export const MANIFEST_BODY_CAP_BYTES = 4 * 1024 * 1024;

async function readBodyCapped(response: Response, cap: number): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.length;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Parse `Bearer realm="…",service="…",scope="…"` từ WWW-Authenticate. */
export function parseAuthChallenge(header: string | null): {
  realm: string; service: string | null; scope: string | null;
} | null {
  if (!header || !/^Bearer\s/i.test(header)) return null;
  const params = new Map<string, string>();
  for (const match of header.matchAll(/(\w+)="([^"]*)"/g)) {
    params.set(match[1].toLowerCase(), match[2]);
  }
  const realm = params.get('realm');
  if (!realm) return null;
  return { realm, service: params.get('service') ?? null, scope: params.get('scope') ?? null };
}

async function readJsonCapped<T>(res: Response, maxBytes: number): Promise<T | null> {
  const bytes = await readBodyCapped(res, maxBytes);
  if (!bytes || !bytes.length) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

/** Known registry -> token-realm host pairs that differ from the
 *  registry host itself (Docker Hub, GitLab). Everything else must
 *  be the registry host or share its registrable domain
 *  (registry.example.com -> auth.example.com). */
const KNOWN_TOKEN_REALM_HOSTS: Record<string, string[]> = {
  'registry-1.docker.io': ['auth.docker.io'],
  'docker.io': ['auth.docker.io'],
  'index.docker.io': ['auth.docker.io'],
  'registry.gitlab.com': ['gitlab.com'],
};

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'com.au', 'net.au', 'co.nz', 'com.br', 'com.vn',
  'co.jp', 'co.kr', 'com.tw', 'com.hk', 'com.sg', 'co.in', 'com.mx',
]);

function registrableDomain(host: string): string {
  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) return host;
  const lastTwo = labels.slice(-2).join('.');
  return MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo)
    ? labels.slice(-3).join('.')
    : lastTwo;
}

function isPrivateOrMetadataHost(host: string): boolean {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return clean === 'localhost' || clean.endsWith('.localhost')
    || /\.(local|internal|lan|home\.arpa)$/.test(clean)
    || isMetadataOrLinkLocalHost(clean)
    || isNonPublicIpAddress(clean);
}

/**
 * A WWW-Authenticate realm is registry-controlled input: only fetch
 * it over https, with no userinfo, never at a private/metadata host,
 * and only when its host is the registry host, a known token host
 * for that registry, or under the same registrable domain. This
 * stops a challenge from turning the pinner into an SSRF client
 * against internal https services or an unrelated third party.
 */
export function isAllowedTokenRealm(realm: string, registryHost: string): boolean {
  let realmUrl: URL;
  let registryUrl: URL;
  try {
    realmUrl = new URL(realm);
    registryUrl = new URL(`https://${registryHost}`);
  } catch {
    return false;
  }
  if (realmUrl.protocol !== 'https:' || realmUrl.username || realmUrl.password) return false;
  const realmHost = realmUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const regHost = registryUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!realmHost || isPrivateOrMetadataHost(realmHost)) return false;
  // A non-default port is only trusted on the exact registry host.
  if (realmUrl.port && realmUrl.port !== '443' && realmHost !== regHost) return false;
  if (realmHost === regHost) return true;
  if ((KNOWN_TOKEN_REALM_HOSTS[regHost] ?? []).includes(realmHost)) return true;
  // IP literals have no registrable domain: exact match only (above).
  const ipLiteral = /^(?:\d{1,3}\.){3}\d{1,3}$/;
  if (ipLiteral.test(realmHost) || ipLiteral.test(regHost)
    || realmHost.includes(':') || regHost.includes(':')) return false;
  return registrableDomain(realmHost) === registrableDomain(regHost);
}

const retryAfterMs = (res: Response, now: Date): number | null => {
  const raw = res.headers.get('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? null : Math.max(0, at - now.getTime());
};

/**
 * Client registry chỉ-đọc, token ẩn danh, cache token theo scope.
 * Một instance dùng chung cho cả đợt pin để đỡ gọi token lặp.
 */
export class RegistryClient {
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly tokens = new Map<string, string>();
  /* Round9 memory bound: token/host caches keyed by registry-supplied
     realm/scope/host strings grew without limit in a long-lived
     client. FIFO-cap both; eviction only costs a re-fetch/re-lookup. */
  private static readonly CACHE_CAP = 512;
  private setTokenCapped(key: string, token: string): void {
    this.tokens.delete(key);
    while (this.tokens.size >= RegistryClient.CACHE_CAP) {
      const oldest = this.tokens.keys().next().value;
      if (oldest === undefined) break;
      this.tokens.delete(oldest);
    }
    this.tokens.set(key, token);
  }
  private addPublicHostCapped(host: string): void {
    this.publicHosts.delete(host);
    while (this.publicHosts.size >= RegistryClient.CACHE_CAP) {
      const oldest = this.publicHosts.values().next().value;
      if (oldest === undefined) break;
      this.publicHosts.delete(oldest);
    }
    this.publicHosts.add(host);
  }
  private readonly lookupFn: (host: string) => Promise<Array<{ address: string }>>;
  private readonly publicHosts = new Set<string>();

  constructor(options: RegistryClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.lookupFn = options.lookupFn
      ?? ((host) => lookup(host, { all: true }));
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = options.now ?? (() => new Date());
    this.maxRetries = options.maxRetries ?? 3;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  /** True only when `host` is a public DNS name / public IP literal. */
  private async isPublicHost(hostRaw: string): Promise<boolean> {
    const host = hostRaw.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!host || host === 'localhost' || host.endsWith('.localhost')
      || host.endsWith('.local') || host.endsWith('.internal')
      || host.endsWith('.lan') || host.endsWith('.home')) return false;
    if (this.publicHosts.has(host)) return true;
    if (isIP(host)) {
      if (isNonPublicIpAddress(host)) return false;
    } else {
      const addresses = await this.lookupFn(host).catch(() => []);
      if (!addresses.length
        || addresses.some((a) => !isIP(a.address) || isNonPublicIpAddress(a.address))) {
        return false;
      }
    }
    this.addPublicHostCapped(host);
    return true;
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password
      || !(await this.isPublicHost(parsed.hostname))) {
      throw new Error(`refusing non-public registry/auth host ${parsed.hostname}`);
    }
    // Bun fetch không tự đọc proxy env: node sau proxy công ty/egress
    // cần truyền tường minh (chuẩn HTTPS_PROXY/HTTP_PROXY).
    const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy
      ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
    return this.fetchFn(url, {
      ...init,
      // Never follow redirects: a registry/token endpoint redirecting
      // elsewhere (internal host, downgrade, credential-bearing URL)
      // is refused instead of re-validated hop by hop.
      redirect: 'error',
      ...(proxy ? { proxy } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: { 'user-agent': 'micahost-image-pin/1.0', ...(init.headers ?? {}) },
    } as RequestInit);
  }

  /** Lấy token ẩn danh theo challenge; null nếu registry đòi credential. */
  private async anonymousToken(
    challenge: { realm: string; service: string | null; scope: string | null },
    ref: ImageReference,
  ): Promise<string | null> {
    const scope = challenge.scope ?? `repository:${ref.repository}:pull`;
    const cacheKey = `${challenge.realm}|${challenge.service ?? ''}|${scope}`;
    const cached = this.tokens.get(cacheKey);
    if (cached) return cached;
    let realmUrl: URL;
    try {
      realmUrl = new URL(challenge.realm);
    } catch {
      return null;
    }
    if (!isAllowedTokenRealm(challenge.realm, ref.registryHost)) return null;
    // Scope giữ nguyên `repository:name:pull` không percent-encode
    // (như Docker client): một số WAF/proxy trả 403 cho scope encode.
    const query = [
      ...(challenge.service ? [`service=${encodeURIComponent(challenge.service)}`] : []),
      `scope=${scope.replace(/[^A-Za-z0-9:._\-/]/g, (c) => encodeURIComponent(c))}`,
    ].join('&');
    const separator = realmUrl.search ? '&' : '?';
    const res = await this.request(`${realmUrl.toString()}${separator}${query}`, { method: 'GET' });
    if (!res.ok) return null;
    const body = await readJsonCapped<{ token?: unknown; access_token?: unknown }>(
      res, TOKEN_BODY_CAP_BYTES);
    const rawToken = typeof body?.token === 'string' ? body.token
      : typeof body?.access_token === 'string' ? body.access_token : null;
    const token = rawToken && rawToken.length <= 16_384 ? rawToken : null;
    if (token) this.setTokenCapped(cacheKey, token);
    return token;
  }

  /**
   * HEAD (fallback GET) manifest theo tag hoặc digest, tự xử lý
   * challenge 401 + retry 429/503 theo Retry-After (cap 30s/lần).
   */
  private async manifestRequest(
    ref: ImageReference,
    reference: string,
  ): Promise<{ res: Response } | { failure: ResolveFailure; detail: string }> {
    const url = `https://${ref.registryHost}/v2/${ref.repository}/manifests/${reference}`;
    let token: string | null = null;
    let challenged = false;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.request(url, {
          method: 'HEAD',
          headers: {
            accept: MANIFEST_ACCEPT,
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
        });
        // Một số registry không hỗ trợ HEAD manifest hoặc không trả
        // digest header: GET manifest (metadata nhỏ, không phải layer).
        if (res.status === 405 || res.status === 501
          || (res.ok && !res.headers.get('docker-content-digest'))) {
          res = await this.request(url, {
            method: 'GET',
            headers: {
              accept: MANIFEST_ACCEPT,
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
          });
        }
      } catch (error) {
        return {
          failure: 'network-error',
          detail: error instanceof Error ? error.message : String(error),
        };
      }
      if (res.status === 401 && !challenged) {
        challenged = true;
        const challenge = parseAuthChallenge(res.headers.get('www-authenticate'));
        if (!challenge) {
          return { failure: 'unauthorized', detail: '401 không có Bearer challenge' };
        }
        try {
          token = await this.anonymousToken(challenge, ref);
        } catch (error) {
          return {
            failure: 'network-error',
            detail: error instanceof Error ? error.message : String(error),
          };
        }
        if (!token) {
          return {
            failure: 'unauthorized',
            detail: 'token ẩn danh bị từ chối — registry private hoặc cần credential',
          };
        }
        continue;
      }
      if ((res.status === 429 || res.status === 503) && attempt < this.maxRetries) {
        const wait = Math.min(retryAfterMs(res, this.now()) ?? 1000 * 2 ** attempt, 30_000);
        await this.sleep(wait);
        continue;
      }
      return { res };
    }
  }

  private async guard(ref: ImageReference | null, original: string): Promise<ResolveResult | null> {
    if (!ref) {
      return {
        ok: false, ref: null, digest: null, pinnedRef: null, mediaType: null,
        manifestList: false, resolvedAt: null, failure: 'invalid-reference',
        detail: `không parse được image reference "${original}"`,
      };
    }
    if (isPrivateHost(ref.registryHost)
      || !(await this.isPublicHost(ref.registryHost.replace(/:\d+$/, '')))) {
      return {
        ok: false, ref, digest: null, pinnedRef: null, mediaType: null,
        manifestList: false, resolvedAt: null,
        failure: 'private-or-unknown-registry',
        detail: `registry ${ref.registry} là host nội bộ/private — cần quyết định build/push, không tự đoán`,
      };
    }
    return null;
  }

  /**
   * Fallback Docker Hub: một số proxy egress chặn response manifest
   * thành công (treo tới timeout) trong khi Hub API công khai vẫn
   * qua được. Hub API trả digest của manifest list/index cho tag —
   * cùng digest mà registry trả ở Docker-Content-Digest. Chỉ dùng
   * khi đường registry lỗi mạng, không thay thế đường chuẩn.
   */
  private async dockerHubTagDigest(ref: ImageReference): Promise<{
    digest: string; mediaType: string | null;
  } | null> {
    if (ref.registry !== 'docker.io' || !ref.tag) return null;
    try {
      const res = await this.request(
        `https://hub.docker.com/v2/repositories/${ref.repository}/tags/${encodeURIComponent(ref.tag)}`,
        { method: 'GET', headers: { accept: 'application/json' } },
      );
      if (!res.ok) return null;
      const body = await readJsonCapped<{
        digest?: unknown; media_type?: unknown; content_type?: unknown;
      }>(res, TOKEN_BODY_CAP_BYTES);
      const digest = typeof body?.digest === 'string' ? body.digest.toLowerCase() : null;
      if (!digest || !DIGEST_RE.test(digest)) return null;
      const mediaType = typeof body?.media_type === 'string' ? body.media_type
        : typeof body?.content_type === 'string' ? body.content_type : null;
      return { digest, mediaType };
    } catch {
      return null;
    }
  }

  /** Resolve tag hiện tại → digest (manifest list nếu multi-arch). */
  async resolveDigest(image: string): Promise<ResolveResult> {
    const ref = parseImageReference(image);
    const blocked = await this.guard(ref, image);
    if (blocked || !ref) return blocked!;
    if (!ref.tag) {
      return {
        ok: false, ref, digest: ref.digest, pinnedRef: ref.original,
        mediaType: null, manifestList: false, resolvedAt: null,
        failure: 'invalid-reference',
        detail: 'ref chỉ có digest, không có tag để resolve lại (dùng --check)',
      };
    }
    const outcome = await this.manifestRequest(ref, ref.tag);
    if ('failure' in outcome) {
      if (outcome.failure === 'network-error' || outcome.failure === 'unauthorized') {
        const hub = await this.dockerHubTagDigest(ref);
        if (hub) {
          return {
            ok: true, ref, digest: hub.digest,
            pinnedRef: `${ref.taggedRef}@${hub.digest}`,
            mediaType: hub.mediaType,
            manifestList: Boolean(hub.mediaType && /index|manifest\.list/.test(hub.mediaType)),
            resolvedAt: this.now().toISOString(), failure: null,
            detail: 'resolved qua Docker Hub API (registry manifest lỗi mạng/proxy)',
          };
        }
      }
      return {
        ok: false, ref, digest: null, pinnedRef: null, mediaType: null,
        manifestList: false, resolvedAt: null,
        failure: outcome.failure, detail: outcome.detail,
      };
    }
    const { res } = outcome;
    if (!res.ok) {
      const failure: ResolveFailure = res.status === 404 ? 'not-found'
        : res.status === 401 || res.status === 403 ? 'unauthorized'
        : res.status === 429 ? 'rate-limited' : 'registry-error';
      return {
        ok: false, ref, digest: null, pinnedRef: null, mediaType: null,
        manifestList: false, resolvedAt: null, failure,
        detail: `registry trả HTTP ${res.status} cho ${ref.taggedRef}`,
      };
    }
    let digest = res.headers.get('docker-content-digest')?.toLowerCase() ?? null;
    if (!digest || !DIGEST_RE.test(digest)) {
      // GET fallback không có header: digest = sha256 của manifest
      // bytes, đọc có cap — manifest quá lớn coi như registry lỗi.
      const bytes = await readBodyCapped(res, MANIFEST_BODY_CAP_BYTES);
      if (!bytes) {
        return {
          ok: false, ref, digest: null, pinnedRef: null, mediaType: null,
          manifestList: false, resolvedAt: null, failure: 'registry-error',
          detail: `manifest vượt giới hạn ${MANIFEST_BODY_CAP_BYTES} bytes`,
        };
      }
      digest = bytes.length
        ? `sha256:${createHash('sha256').update(bytes).digest('hex')}`
        : null;
    }
    if (!digest || !DIGEST_RE.test(digest)) {
      return {
        ok: false, ref, digest: null, pinnedRef: null, mediaType: null,
        manifestList: false, resolvedAt: null, failure: 'registry-error',
        detail: 'registry không trả Docker-Content-Digest hợp lệ',
      };
    }
    const mediaType = res.headers.get('content-type')?.split(';')[0].trim() ?? null;
    return {
      ok: true,
      ref,
      digest,
      pinnedRef: `${ref.taggedRef}@${digest}`,
      mediaType,
      manifestList: Boolean(mediaType && /index|manifest\.list/.test(mediaType)),
      resolvedAt: this.now().toISOString(),
      failure: null,
      detail: 'ok',
    };
  }

  /** --check: digest đã pin còn tồn tại trên registry không. */
  async checkDigest(image: string): Promise<{
    exists: boolean | null; failure: ResolveFailure | null; detail: string;
  }> {
    const ref = parseImageReference(image);
    const blocked = await this.guard(ref, image);
    if (blocked || !ref) return { exists: null, failure: blocked!.failure, detail: blocked!.detail };
    if (!ref.digest) {
      return { exists: null, failure: 'invalid-reference', detail: 'ref chưa pin digest' };
    }
    const outcome = await this.manifestRequest(ref, ref.digest);
    if ('failure' in outcome) {
      if (outcome.failure === 'network-error' && ref.tag) {
        const hub = await this.dockerHubTagDigest(ref);
        if (hub?.digest === ref.digest) {
          return { exists: true, failure: null, detail: 'ok (Docker Hub API fallback)' };
        }
        if (hub) {
          return {
            exists: null, failure: 'network-error',
            detail: 'tag đã trỏ digest khác; không xác minh được digest cũ qua Hub API',
          };
        }
      }
      return { exists: null, failure: outcome.failure, detail: outcome.detail };
    }
    if (outcome.res.ok) return { exists: true, failure: null, detail: 'ok' };
    if (outcome.res.status === 404) {
      return { exists: false, failure: 'not-found', detail: 'digest không còn trên registry' };
    }
    return {
      exists: null,
      failure: outcome.res.status === 429 ? 'rate-limited' : 'registry-error',
      detail: `registry trả HTTP ${outcome.res.status}`,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Egg scanning + rewrite giữ nguyên format                            */
/* ------------------------------------------------------------------ */

export interface EggImageRef {
  eggId: string;
  file: string;
  /** `dockerImages.<label>` hoặc `installContainer`. */
  field: string;
  image: string;
  category: string;
  tier: string | null;
}

export function collectEggImageRefs(eggsDir: string): EggImageRef[] {
  const refs: EggImageRef[] = [];
  for (const file of readdirSync(eggsDir).filter((f) => f.endsWith('.mica.json')).sort()) {
    const egg = JSON.parse(readFileSync(join(eggsDir, file), 'utf8')) as {
      id?: string;
      dockerImages?: Record<string, string>;
      installContainer?: string;
      mica?: { category?: string; tags?: string[] };
    };
    const tier = egg.mica?.tags?.find((t) => t.startsWith('tier:'))?.slice(5) ?? null;
    const base = {
      eggId: egg.id ?? file.replace(/\.mica\.json$/, ''),
      file,
      category: egg.mica?.category ?? '',
      tier,
    };
    for (const [label, image] of Object.entries(egg.dockerImages ?? {})) {
      if (typeof image === 'string' && image) {
        refs.push({ ...base, field: `dockerImages.${label}`, image });
      }
    }
    if (typeof egg.installContainer === 'string' && egg.installContainer) {
      refs.push({ ...base, field: 'installContainer', image: egg.installContainer });
    }
  }
  return refs;
}

/**
 * Thay `"oldRef"` → `"newRef"` trong text egg, giữ nguyên mọi format
 * còn lại (không parse/re-stringify). Trả số chỗ đã thay.
 */
export function rewriteEggImage(
  content: string,
  oldRef: string,
  newRef: string,
): { content: string; replacements: number } {
  const needle = JSON.stringify(oldRef);
  const parts = content.split(needle);
  return {
    content: parts.join(JSON.stringify(newRef)),
    replacements: parts.length - 1,
  };
}

/* ------------------------------------------------------------------ */
/* Manifest eggs/image-pins.json (nguồn cho UI ngày resolve)           */
/* ------------------------------------------------------------------ */

export interface ImagePinRecord {
  /** `repo:tag` đã resolve. */
  image: string;
  digest: string;
  pinnedRef: string;
  registry: string;
  mediaType: string | null;
  manifestList: boolean;
  /** Lần đầu digest này được pin. */
  resolvedAt: string;
  /** Lần kiểm tra/resolve gần nhất. */
  lastCheckedAt: string;
}

export interface ImagePinManifest {
  schema: 'mica-image-pins/1';
  pins: Record<string, ImagePinRecord>;
}

export const emptyPinManifest = (): ImagePinManifest => ({
  schema: 'mica-image-pins/1',
  pins: {},
});

/** Gộp kết quả resolve vào manifest; digest không đổi thì giữ resolvedAt cũ. */
export function mergePinManifest(
  manifest: ImagePinManifest,
  results: ResolveResult[],
): ImagePinManifest {
  const pins = { ...manifest.pins };
  for (const result of results) {
    if (!result.ok || !result.ref || !result.digest || !result.pinnedRef || !result.resolvedAt) {
      continue;
    }
    const key = result.ref.taggedRef;
    const previous = pins[key];
    pins[key] = {
      image: key,
      digest: result.digest,
      pinnedRef: result.pinnedRef,
      registry: result.ref.registry,
      mediaType: result.mediaType,
      manifestList: result.manifestList,
      resolvedAt: previous?.digest === result.digest
        ? previous.resolvedAt : result.resolvedAt,
      lastCheckedAt: result.resolvedAt,
    };
  }
  const sorted = Object.fromEntries(
    Object.entries(pins).sort(([a], [b]) => a.localeCompare(b)),
  );
  return { schema: 'mica-image-pins/1', pins: sorted };
}

export function eggsDirCandidates(): string[] {
  const metaDir = (import.meta as { dir?: string }).dir;
  return [
    resolve(process.cwd(), 'eggs'),
    ...(metaDir ? [join(metaDir, '..', 'eggs'), join(metaDir, '..', '..', 'eggs')] : []),
  ];
}

let manifestCache: ImagePinManifest | null = null;

/** Đọc eggs/image-pins.json (cache; thiếu file = manifest rỗng). */
export function loadImagePinManifest(force = false): ImagePinManifest {
  if (manifestCache && !force) return manifestCache;
  for (const dir of eggsDirCandidates()) {
    const path = join(dir, 'image-pins.json');
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as ImagePinManifest;
      if (parsed?.schema === 'mica-image-pins/1' && parsed.pins) {
        manifestCache = parsed;
        return manifestCache;
      }
    } catch { /* manifest hỏng: UI coi như chưa có dữ liệu pin */ }
  }
  manifestCache = emptyPinManifest();
  return manifestCache;
}

export interface ImagePinStatus {
  ref: string;
  /** digest = pin @sha256; version-tag = tag major.minor; floating = trôi. */
  kind: 'digest' | 'version-tag' | 'floating';
  digest: string | null;
  /** Ngày resolve từ manifest, nếu digest khớp bản ghi. */
  resolvedAt: string | null;
}

/** Trạng thái pin của một image trong gói (cho Admin → Xuất bản). */
export function imagePinStatus(
  image: string,
  manifest: ImagePinManifest = loadImagePinManifest(),
): ImagePinStatus | null {
  const ref = image.trim();
  if (!ref) return null;
  const parsed = parseImageReference(ref);
  if (parsed?.digest) {
    const record = manifest.pins[parsed.taggedRef];
    return {
      ref,
      kind: 'digest',
      digest: parsed.digest,
      resolvedAt: record?.digest === parsed.digest ? record.resolvedAt : null,
    };
  }
  const tag = parsed?.tag ?? null;
  return {
    ref,
    kind: tag && tag.toLowerCase() !== 'latest' && /\d+\.\d+/.test(tag)
      ? 'version-tag' : 'floating',
    digest: null,
    resolvedAt: null,
  };
}
