import { lookup } from 'node:dns/promises';
import net from 'node:net';

/**
 * Guards outbound fetches. Company domains come from imported CSV/JSON, so a
 * URL is untrusted input: without this check, an import could make the server
 * fetch `http://localhost:4000/...`, cloud metadata (169.254.169.254) or other
 * internal hosts (server-side request forgery). Every redirect hop is checked
 * again by the fetcher.
 */

const ipv4ToInt = (ip: string) => ip.split('.').reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
const inV4Range = (ip: string, base: string, bits: number) => {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
};

const PRIVATE_V4: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

/** True for loopback, private, link-local, reserved and multicast addresses. */
export const isPrivateAddress = (ip: string): boolean => {
  if (net.isIPv4(ip)) return PRIVATE_V4.some(([base, bits]) => inV4Range(ip, base, bits));
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return (
      v === '::' || v === '::1' ||
      v.startsWith('fc') || v.startsWith('fd') ||             // unique local fc00::/7
      /^fe[89ab]/.test(v) ||                                    // link-local fe80::/10
      v.startsWith('ff') ||                                     // multicast
      v.startsWith('2001:db8')                                  // documentation
    );
  }
  return true; // not an IP at all: refuse
};

export class UnsafeUrlError extends Error {
  constructor(url: string, reason: string) {
    super(`Refusing to fetch ${url}: ${reason}`);
    this.name = 'UnsafeUrlError';
  }
}

/** Throws unless the URL is http(s), on a default port, and resolves only to public addresses. */
export const assertPublicUrl = async (raw: string): Promise<URL> => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError(raw, 'not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UnsafeUrlError(raw, 'only http(s) is allowed');
  if (url.username || url.password) throw new UnsafeUrlError(raw, 'credentials in URLs are not allowed');
  if (url.port && !['80', '443'].includes(url.port)) throw new UnsafeUrlError(raw, `port ${url.port} is not allowed`);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new UnsafeUrlError(raw, 'internal host name');
  }
  const addresses = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0) throw new UnsafeUrlError(raw, 'host did not resolve');
  const blocked = addresses.find((a) => isPrivateAddress(a.address));
  if (blocked) throw new UnsafeUrlError(raw, `resolves to a non-public address (${blocked.address})`);
  return url;
};
