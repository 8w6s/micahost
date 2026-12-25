import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { createDecipheriv } from 'node:crypto';
import { isAllowedVncOrigin, RfbAuthBridge, vncAuthResponse } from './vnc-bridge';

test('M11 RFB bridge: client sees None, upstream DES challenge answered server-side', () => {
  const toClient: Buffer[] = [];
  const toUpstream: Buffer[] = [];
  let closed = '';
  const bridge = new RfbAuthBridge('PVEVNC:ticket-password', {
    toClient: (d) => toClient.push(Buffer.from(d)),
    toUpstream: (d) => toUpstream.push(Buffer.from(d)),
    close: (reason) => { closed = reason; },
  });
  // Upstream version + security types [VNC auth] in split chunks.
  bridge.onUpstreamData(Buffer.from('RFB 003.008\n'));
  bridge.onUpstreamData(Buffer.from([1]));
  expect(toClient).toHaveLength(0);
  bridge.onUpstreamData(Buffer.from([2]));
  // Client is offered only None (1).
  expect(Buffer.concat(toClient).toString('latin1')).toBe('RFB 003.008\n\x01\x01');
  // Client handshake split across chunks.
  bridge.onClientData(Buffer.from('RFB 003.008\n'));
  expect(toUpstream).toHaveLength(0);
  bridge.onClientData(Buffer.from([1]));
  expect(Buffer.concat(toUpstream).toString('latin1')).toBe('RFB 003.008\n\x02');
  // Challenge -> DES response decrypts back to the challenge.
  const challenge = Buffer.from('0123456789abcdef');
  bridge.onUpstreamData(challenge.subarray(0, 8));
  expect(toUpstream).toHaveLength(1);
  bridge.onUpstreamData(challenge.subarray(8));
  const response = toUpstream[1];
  expect(response).toHaveLength(16);
  expect(response.equals(vncAuthResponse('PVEVNC:ticket-password', challenge))).toBe(true);
  const key = Buffer.alloc(8);
  Buffer.from('PVEVNC:t').copy(key);
  for (let i = 0; i < 8; i += 1) {
    let b = key[i];
    b = ((b & 0x55) << 1) | ((b & 0xaa) >> 1);
    b = ((b & 0x33) << 2) | ((b & 0xcc) >> 2);
    b = ((b & 0x0f) << 4) | ((b & 0xf0) >> 4);
    key[i] = b;
  }
  const decipher = createDecipheriv('des-ecb', key, null);
  decipher.setAutoPadding(false);
  expect(Buffer.concat([decipher.update(response), decipher.final()]).equals(challenge)).toBe(true);
  // SecurityResult forwarded, then passthrough both ways.
  bridge.onUpstreamData(Buffer.from([0, 0, 0, 0]));
  expect(bridge.done).toBe(true);
  expect(closed).toBe('');
  bridge.onClientData(Buffer.from([1]));
  bridge.onUpstreamData(Buffer.from('server-init'));
  expect(toUpstream[toUpstream.length - 1]).toEqual(Buffer.from([1]));
  expect(toClient[toClient.length - 1].toString()).toBe('server-init');
});

test('M11 RFB bridge: unsupported security types fail closed; origin check', () => {
  let closed = '';
  const bridge = new RfbAuthBridge('x', {
    toClient: () => {},
    toUpstream: () => {},
    close: (reason) => { closed = reason; },
  });
  bridge.onUpstreamData(Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1, 19])]));
  expect(closed).toContain('unsupported');
  expect(isAllowedVncOrigin('https://micahost.vn', 'micahost.vn', 'https://micahost.vn')).toBe(true);
  expect(isAllowedVncOrigin('https://evil.example', 'micahost.vn', 'https://micahost.vn')).toBe(false);
  expect(isAllowedVncOrigin(null, 'micahost.vn')).toBe(false);
  expect(isAllowedVncOrigin('http://localhost:4328', 'localhost:3001', undefined)).toBe(true);
});
