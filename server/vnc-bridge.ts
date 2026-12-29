import { createCipheriv } from 'node:crypto';
import { isProductionEnv } from './env-validation';

/**
 * M11: server-side RFB (VNC) authentication bridge.
 *
 * The Proxmox VNC ticket is the RFB password; it must never reach the
 * browser. This bridge presents the client with security type None (1),
 * answers the upstream VNC-auth (type 2) DES challenge itself using the
 * ticket, forwards the SecurityResult, then becomes a raw passthrough.
 */

export function vncAuthResponse(password: string, challenge: Buffer): Buffer {
  if (challenge.length !== 16) throw new Error('invalid VNC challenge');
  const key = Buffer.alloc(8);
  Buffer.from(password, 'utf8').copy(key, 0, 0, 8);
  // VNC DES keys use bit-reversed bytes.
  for (let i = 0; i < 8; i += 1) {
    let byte = key[i];
    byte = ((byte & 0x55) << 1) | ((byte & 0xaa) >> 1);
    byte = ((byte & 0x33) << 2) | ((byte & 0xcc) >> 2);
    byte = ((byte & 0x0f) << 4) | ((byte & 0xf0) >> 4);
    key[i] = byte;
  }
  const cipher = createCipheriv('des-ecb', key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(challenge), cipher.final()]);
}

const HANDSHAKE_CAP = 64 * 1024;

type Phase =
  | 'server-version'
  | 'security-types'
  | 'client-handshake'
  | 'challenge'
  | 'security-result'
  | 'passthrough'
  | 'failed';

export interface RfbBridgeCallbacks {
  toClient: (data: Buffer) => void;
  toUpstream: (data: Buffer) => void;
  close: (reason: string) => void;
}

export class RfbAuthBridge {
  private phase: Phase = 'server-version';
  private upstreamBuf = Buffer.alloc(0);
  private clientBuf = Buffer.alloc(0);
  private serverVersion: Buffer | null = null;
  private upstreamWantsAuth = false;
  private handshakeMessages = 0;

  constructor(
    private readonly password: string,
    private readonly cb: RfbBridgeCallbacks,
  ) {}

  get done(): boolean {
    return this.phase === 'passthrough' || this.phase === 'failed';
  }

  private fail(reason: string): void {
    if (this.phase === 'failed') return;
    this.phase = 'failed';
    this.cb.close(reason);
  }

  onUpstreamData(chunk: Buffer): void {
    if (this.phase === 'passthrough') {
      this.cb.toClient(chunk);
      return;
    }
    if (this.phase === 'failed') return;
    // Bound message count + check size before concat: thousands of
    // 1-byte frames would otherwise make Buffer.concat quadratic.
    if (++this.handshakeMessages > 1024) return this.fail('VNC handshake too fragmented');
    if (this.upstreamBuf.length + chunk.length > HANDSHAKE_CAP) return this.fail('VNC handshake too large');
    this.upstreamBuf = Buffer.concat([this.upstreamBuf, chunk]);
    this.pumpUpstream();
  }

  onClientData(chunk: Buffer): void {
    if (this.phase === 'passthrough') {
      this.cb.toUpstream(chunk);
      return;
    }
    if (this.phase === 'failed') return;
    if (++this.handshakeMessages > 1024) return this.fail('VNC handshake too fragmented');
    if (this.clientBuf.length + chunk.length > HANDSHAKE_CAP) return this.fail('VNC handshake too large');
    this.clientBuf = Buffer.concat([this.clientBuf, chunk]);
    this.pumpClient();
  }

  private pumpUpstream(): void {
    for (;;) {
      if (this.phase === 'server-version') {
        if (this.upstreamBuf.length < 12) return;
        this.serverVersion = this.upstreamBuf.subarray(0, 12);
        if (!/^RFB \d{3}\.\d{3}\n$/.test(this.serverVersion.toString('latin1'))) {
          return this.fail('invalid RFB version');
        }
        this.upstreamBuf = this.upstreamBuf.subarray(12);
        this.phase = 'security-types';
        continue;
      }
      if (this.phase === 'security-types') {
        if (this.upstreamBuf.length < 1) return;
        const count = this.upstreamBuf[0];
        if (count === 0) return this.fail('VNC security negotiation failed');
        if (this.upstreamBuf.length < 1 + count) return;
        const types = [...this.upstreamBuf.subarray(1, 1 + count)];
        this.upstreamBuf = this.upstreamBuf.subarray(1 + count);
        if (types.includes(2)) {
          this.upstreamWantsAuth = true;
          // Present only None to the client; we answer auth upstream.
          this.cb.toClient(Buffer.concat([this.serverVersion!, Buffer.from([1, 1])]));
        } else if (types.includes(1)) {
          this.upstreamWantsAuth = false;
          this.cb.toClient(Buffer.concat([this.serverVersion!, Buffer.from([1, 1])]));
        } else {
          return this.fail('unsupported VNC security types');
        }
        this.phase = 'client-handshake';
        this.pumpClient();
        return;
      }
      if (this.phase === 'challenge') {
        if (this.upstreamBuf.length < 16) return;
        const challenge = this.upstreamBuf.subarray(0, 16);
        this.upstreamBuf = this.upstreamBuf.subarray(16);
        try {
          this.cb.toUpstream(vncAuthResponse(this.password, Buffer.from(challenge)));
        } catch {
          return this.fail('VNC auth failed');
        }
        this.phase = 'security-result';
        continue;
      }
      if (this.phase === 'security-result') {
        if (this.upstreamBuf.length < 4) return;
        const result = this.upstreamBuf.subarray(0, 4);
        this.upstreamBuf = this.upstreamBuf.subarray(4);
        this.cb.toClient(Buffer.from(result));
        if (result.readUInt32BE(0) !== 0) return this.fail('VNC authentication rejected');
        this.phase = 'passthrough';
        // Flush anything buffered during the handshake.
        if (this.clientBuf.length) {
          this.cb.toUpstream(this.clientBuf);
          this.clientBuf = Buffer.alloc(0);
        }
        if (this.upstreamBuf.length) {
          this.cb.toClient(this.upstreamBuf);
          this.upstreamBuf = Buffer.alloc(0);
        }
        return;
      }
      return;
    }
  }

  private pumpClient(): void {
    if (this.phase !== 'client-handshake') return;
    // Client sends 12-byte version + 1-byte security selection.
    if (this.clientBuf.length < 13) return;
    const clientVersion = this.clientBuf.subarray(0, 12);
    if (!/^RFB \d{3}\.\d{3}\n$/.test(clientVersion.toString('latin1'))) {
      return this.fail('invalid client RFB version');
    }
    const selection = this.clientBuf[12];
    if (selection !== 1) return this.fail('unexpected client security selection');
    this.clientBuf = this.clientBuf.subarray(13);
    if (this.upstreamWantsAuth) {
      this.cb.toUpstream(Buffer.concat([this.serverVersion!, Buffer.from([2])]));
      this.phase = 'challenge';
      this.pumpUpstream();
    } else {
      this.cb.toUpstream(Buffer.concat([this.serverVersion!, Buffer.from([1])]));
      // None upstream: SecurityResult (3.8) / ServerInit flows straight
      // through to the client from here.
      this.phase = 'passthrough';
      if (this.clientBuf.length) {
        this.cb.toUpstream(this.clientBuf);
        this.clientBuf = Buffer.alloc(0);
      }
      if (this.upstreamBuf.length) {
        this.cb.toClient(this.upstreamBuf);
        this.upstreamBuf = Buffer.alloc(0);
      }
    }
  }
}

/** Origin check for the VNC WebSocket (M11): browsers always send Origin. */
export function isAllowedVncOrigin(
  origin: string | null | undefined,
  host: string | null | undefined,
  configuredOrigin: string | undefined = process.env.MICAHOST_ORIGIN,
): boolean {
  if (!origin) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  // L8: when a public origin is configured it is the ONLY allowed origin;
  // the Host-header fallback is for unconfigured dev only.
  const configured = configuredOrigin?.trim();
  if (configured) return parsed.origin === configured.replace(/\/+$/, '');
  // Host header is client-controlled: never trust it as the origin
  // allowlist (DNS rebinding makes Origin === Host). Dev fallback is
  // loopback-only below; production without a configured origin fails
  // closed.
  if (isProductionEnv()) return false;
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'];
  if (loopback.includes(parsed.hostname) && host) {
    const hostName = host.replace(/:\d+$/, '');
    if (loopback.includes(hostName)) return true;
  }
  return false;
}

/**
 * Round11: periodic VNC session/service recheck failure budget.
 * One transient DB error fails open for a tick (never crash the API),
 * but repeated failures must close the bridge — otherwise a revoked
 * session keeps console control for the bridge's whole max age
 * whenever the recheck query keeps throwing.
 */
export const VNC_RECHECK_MAX_FAILURES = 3;
export function nextVncRecheckFailures(previous: number, recheckOk: boolean): number {
  return recheckOk ? 0 : previous + 1;
}
export function vncRecheckExhausted(consecutiveFailures: number): boolean {
  return consecutiveFailures >= VNC_RECHECK_MAX_FAILURES;
}
