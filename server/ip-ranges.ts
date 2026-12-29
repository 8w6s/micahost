/**
 * Non-public IP detection for SSRF guards (SMTP host, recipe artifact
 * hosts) — bughunt4 M9.
 *
 * Covers, for IPv4: this-host 0/8, private 10/8 + 172.16/12 +
 * 192.168/16, CGNAT 100.64/10, loopback 127/8, link-local 169.254/16,
 * IETF special 192.0.0/24, documentation 192.0.2/24 + 198.51.100/24 +
 * 203.0.113/24, 6to4 relay anycast 192.88.99/24, benchmarking
 * 198.18/15, multicast 224/4 and reserved 240/4 (incl. broadcast).
 * For IPv6 (parsed to bytes, so expanded forms and hex-mapped
 * `::ffff:7f00:1` cannot slip through): unspecified, loopback,
 * IPv4-mapped/NAT64/6to4 with a non-public embedded IPv4, discard
 * 100::/64, benchmarking 2001:2::/48, documentation 2001:db8::/32,
 * ORCHID 2001::/23-ish special ranges, unique-local fc00::/7,
 * link-local fe80::/10 and multicast ff00::/8.
 */
import { isIP } from 'node:net';

function ipv4Bytes(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const bytes = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255) ? bytes : null;
}

function isNonPublicIpv4Bytes([a, b, c]: number[]): boolean {
  return a === 0
    || a === 10
    || (a === 100 && b >= 64 && b <= 127)
    || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 192 && b === 88 && c === 99)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
    || a >= 224;
}

/** Parse an IPv6 literal (with optional embedded IPv4) to 16 bytes. */
export function parseIpv6Bytes(ip: string): number[] | null {
  let clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const zone = clean.indexOf('%');
  if (zone !== -1) clean = clean.slice(0, zone);
  if (clean.includes('.')) {
    const lastColon = clean.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = ipv4Bytes(clean.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    clean = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = clean.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (text: string): number[] | null => {
    if (!text) return [];
    const groups: number[] = [];
    for (const group of text.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      groups.push(Number.parseInt(group, 16));
    }
    return groups;
  };
  const head = parseGroups(halves[0]);
  const tail = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (!head || !tail) return null;
  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...Array(missing).fill(0), ...tail];
  } else {
    if (head.length !== 8) return null;
    groups = head;
  }
  const bytes: number[] = [];
  for (const group of groups) bytes.push(group >> 8, group & 0xff);
  return bytes;
}

function isNonPublicIpv6Bytes(bytes: number[]): boolean {
  const embeddedV4 = (offset: number) => isNonPublicIpv4Bytes(bytes.slice(offset, offset + 4));
  const prefix = (expected: number[], bits: number) => {
    const fullBytes = Math.floor(bits / 8);
    for (let i = 0; i < fullBytes; i++) if (bytes[i] !== expected[i]) return false;
    const rest = bits % 8;
    if (!rest) return true;
    const mask = (0xff << (8 - rest)) & 0xff;
    return (bytes[fullBytes] & mask) === (expected[fullBytes] & mask);
  };
  if (bytes.every((b) => b === 0)) return true; // :: unspecified
  if (bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1) return true; // ::1
  // IPv4-mapped ::ffff:a.b.c.d and NAT64 64:ff9b::/96, 64:ff9b:1::/48.
  if (prefix([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 96)) return embeddedV4(12);
  if (prefix([0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0], 96)) return embeddedV4(12);
  // RFC 6052 /48: IPv4 sits in bytes 6-7 and 9-10 (byte 8 is reserved).
  if (prefix([0x00, 0x64, 0xff, 0x9b, 0x00, 0x01], 48)) {
    return isNonPublicIpv4Bytes([bytes[6], bytes[7], bytes[9], bytes[10]]);
  }
  // 6to4 2002::/16 embeds the IPv4 relay in bytes 2..5.
  if (prefix([0x20, 0x02], 16)) return embeddedV4(2);
  // Teredo 2001:0000::/32 embeds a (possibly private) server IPv4.
  if (prefix([0x20, 0x01, 0x00, 0x00], 32)) return true;
  return prefix([0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], 64) // discard-only 100::/64
    || prefix([0x20, 0x01, 0x00, 0x02, 0x00, 0x00], 48) // benchmarking
    || prefix([0x20, 0x01, 0x0d, 0xb8], 32) // documentation
    || prefix([0x3f, 0xff, 0x00], 20) // documentation 3fff::/20 (RFC 9637)
    || prefix([0x20, 0x01, 0x00, 0x10], 28) // ORCHID (deprecated)
    || prefix([0x20, 0x01, 0x00, 0x20], 28) // ORCHIDv2
    || prefix([0x5f, 0x00], 16) // SRv6 SIDs
    || prefix([0xfc], 7) // unique-local
    || prefix([0xfe, 0x80], 10) // link-local
    || prefix([0xff], 8); // multicast
}

/** Cloud-metadata / link-local / unspecified host, in any spelling a
 *  URL parser can produce: 169.254.0.0/16 (not just .169.254),
 *  fe80::/10, fd00:ec2::254, IPv4-mapped forms (::ffff:a9fe:a9fe),
 *  0.0.0.0/8 + ::, and the metadata DNS names (trailing dot too).
 *  Infra endpoints must never point here even though private LAN
 *  addresses are legitimate node endpoints. */
export function isMetadataOrLinkLocalHost(hostRaw: string): boolean {
  const host = hostRaw.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'metadata' || host === 'metadata.google.internal') return true;
  const family = isIP(host);
  if (family === 4) {
    const bytes = ipv4Bytes(host);
    return !bytes || bytes[0] === 0 || (bytes[0] === 169 && bytes[1] === 254);
  }
  if (family === 6) {
    const bytes = parseIpv6Bytes(host);
    if (!bytes) return true;
    if (bytes.every((b) => b === 0)) return true; // :: unspecified
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10
    // fd00:ec2::254 (EC2 IPv6 metadata), any expanded spelling.
    if (bytes[0] === 0xfd && bytes[1] === 0x00 && bytes[2] === 0x0e && bytes[3] === 0xc2
      && bytes.slice(4, 14).every((b) => b === 0) && bytes[14] === 0x02 && bytes[15] === 0x54) {
      return true;
    }
    // IPv4-mapped ::ffff:a.b.c.d — judge the embedded IPv4.
    if (bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
      const v4 = bytes.slice(12);
      return v4[0] === 0 || (v4[0] === 169 && v4[1] === 254);
    }
  }
  return false;
}

/** Loopback host in any spelling: localhost (+ trailing dot /
 *  *.localhost), 127.0.0.0/8, ::1 (incl. IPv4-mapped ::ffff:127.x). */
export function isLoopbackHost(hostRaw: string): boolean {
  const host = hostRaw.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const family = isIP(host);
  if (family === 4) {
    const bytes = ipv4Bytes(host);
    return !!bytes && bytes[0] === 127;
  }
  if (family === 6) {
    const bytes = parseIpv6Bytes(host);
    if (!bytes) return true;
    if (bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1) return true;
    if (bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
      return bytes[12] === 127;
    }
  }
  return false;
}

/** Hosts where a plain-http infra endpoint (agent/docker bearer token
 *  in cleartext) is acceptable: private/loopback IP literals, ULA
 *  IPv6 literals, and internal-only DNS suffixes. Round-3 fix: the
 *  old `/^f[cd]/` test meant to catch ULA fc00::/7 also matched
 *  public DNS names (fc.evil.example, fd123.example.com, fda.gov),
 *  silently allowing cleartext bearer tokens to public hosts. ULA is
 *  now judged on the parsed IPv6 bytes, never on a name prefix. */
export function isPlainHttpPrivateHost(hostRaw: string): boolean {
  const host = hostRaw.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || isMetadataOrLinkLocalHost(host)) return false;
  if (isLoopbackHost(host)) return true;
  const family = isIP(host);
  if (family === 4) {
    const bytes = ipv4Bytes(host);
    if (!bytes) return false;
    const [a, b] = bytes;
    return a === 10
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168);
  }
  if (family === 6) {
    const bytes = parseIpv6Bytes(host);
    // fc00::/7 unique-local only (link-local fe80::/10 is metadata
    // territory and already refused above).
    return !!bytes && (bytes[0] & 0xfe) === 0xfc;
  }
  return /\.(?:local|internal|lan|home\.arpa)$/.test(host);
}

/** True for any non-public IP literal. Non-IP input returns false. */
export function isNonPublicIpAddress(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const family = isIP(clean);
  if (family === 4) {
    const bytes = ipv4Bytes(clean);
    return bytes ? isNonPublicIpv4Bytes(bytes) : true;
  }
  if (family === 6) {
    const bytes = parseIpv6Bytes(clean);
    return bytes ? isNonPublicIpv6Bytes(bytes) : true;
  }
  return false;
}
