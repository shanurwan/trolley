import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

/**
 * Node net.BlockList covering all loopback, private, link-local, CGNAT, multicast,
 * and reserved IPv4/IPv6 ranges (prevents SSRF against localhost/LAN/cloud metadata).
 */
const PRIVATE_BLOCKLIST = new BlockList();

// IPv4 non-public ranges
PRIVATE_BLOCKLIST.addSubnet("0.0.0.0", 8, "ipv4");          // "This" network (0.0.0.0)
PRIVATE_BLOCKLIST.addSubnet("10.0.0.0", 8, "ipv4");         // RFC 1918
PRIVATE_BLOCKLIST.addSubnet("100.64.0.0", 10, "ipv4");      // RFC 6598 CGNAT (100.64.0.1)
PRIVATE_BLOCKLIST.addSubnet("127.0.0.0", 8, "ipv4");        // Loopback (127.0.0.1, 127.0.0.2, ...)
PRIVATE_BLOCKLIST.addSubnet("169.254.0.0", 16, "ipv4");     // Link-local & cloud metadata
PRIVATE_BLOCKLIST.addSubnet("172.16.0.0", 12, "ipv4");      // RFC 1918
PRIVATE_BLOCKLIST.addSubnet("192.0.0.0", 24, "ipv4");       // IETF protocol assignments
PRIVATE_BLOCKLIST.addSubnet("192.0.2.0", 24, "ipv4");       // TEST-NET-1
PRIVATE_BLOCKLIST.addSubnet("192.168.0.0", 16, "ipv4");     // RFC 1918
PRIVATE_BLOCKLIST.addSubnet("198.18.0.0", 15, "ipv4");      // Benchmarking
PRIVATE_BLOCKLIST.addSubnet("198.51.100.0", 24, "ipv4");    // TEST-NET-2
PRIVATE_BLOCKLIST.addSubnet("203.0.113.0", 24, "ipv4");     // TEST-NET-3
PRIVATE_BLOCKLIST.addSubnet("224.0.0.0", 4, "ipv4");        // Multicast
PRIVATE_BLOCKLIST.addSubnet("240.0.0.0", 4, "ipv4");        // Reserved / broadcast

// IPv6 non-public ranges
PRIVATE_BLOCKLIST.addAddress("::", "ipv6");                 // Unspecified
PRIVATE_BLOCKLIST.addAddress("::1", "ipv6");                // Loopback
PRIVATE_BLOCKLIST.addSubnet("64:ff9b::", 96, "ipv6");       // RFC 6052 Well-Known NAT64 prefix
PRIVATE_BLOCKLIST.addSubnet("64:ff9b:1::", 48, "ipv6");     // RFC 8215 Local-Use NAT64 prefix
PRIVATE_BLOCKLIST.addSubnet("100::", 64, "ipv6");           // RFC 6666 Discard-Only prefix
PRIVATE_BLOCKLIST.addSubnet("fc00::", 7, "ipv6");           // Unique local (fc00::/7, fd00::1)
PRIVATE_BLOCKLIST.addSubnet("fe80::", 10, "ipv6");          // Link-local
PRIVATE_BLOCKLIST.addSubnet("ff00::", 8, "ipv6");           // Multicast

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

/**
 * Normalizes IPv4-mapped IPv6 addresses such as "::ffff:10.0.0.1" or "::ffff:7f00:1"
 * and checks both IPv4 and IPv6 ranges against PRIVATE_BLOCKLIST.
 */
export function isBlockedIp(rawIp: string): boolean {
  const ip = stripBrackets(rawIp.trim().toLowerCase());
  const family = isIP(ip);
  if (family === 4) {
    return PRIVATE_BLOCKLIST.check(ip, "ipv4");
  }
  if (family === 6) {
    if (PRIVATE_BLOCKLIST.check(ip, "ipv6")) return true;
    // Check IPv4-mapped IPv6 forms (e.g. ::ffff:10.0.0.1 or ::ffff:a00:1).
    const dottedV4 = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (dottedV4?.[1] && isIP(dottedV4[1]) === 4) {
      return PRIVATE_BLOCKLIST.check(dottedV4[1], "ipv4");
    }
    const hexV4 = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (hexV4?.[1] && hexV4[2]) {
      const hi = parseInt(hexV4[1], 16);
      const lo = parseInt(hexV4[2], 16);
      const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      return PRIVATE_BLOCKLIST.check(v4, "ipv4");
    }
    return false;
  }
  return false;
}

/**
 * Synchronous URL safety check covering protocol, trailing-dot localhost, local suffixes,
 * and IPv4/IPv6 literal addresses via net.BlockList.
 */
export function assertSafeProductUrl(rawUrl: string, allowPrivateNetwork: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported URL protocol '${parsed.protocol}' (only http/https allowed).`);
  }

  if (allowPrivateNetwork) {
    return parsed;
  }

  const normalizedHost = stripBrackets(parsed.hostname.toLowerCase()).replace(/\.+$/, "");
  if (
    !normalizedHost ||
    normalizedHost === "localhost" ||
    normalizedHost.endsWith(".localhost") ||
    normalizedHost.endsWith(".local") ||
    normalizedHost.endsWith(".internal")
  ) {
    throw new Error(`Refusing private/loopback hostname '${parsed.hostname}' without allowPrivateNetwork=true.`);
  }

  if (isIP(normalizedHost) !== 0 && isBlockedIp(normalizedHost)) {
    throw new Error(`Refusing private/internal IP '${parsed.hostname}' without allowPrivateNetwork=true.`);
  }

  return parsed;
}

/**
 * Resolves a hostname and verifies EVERY returned A/AAAA address is non-private.
 * Returns the first validated IP address so callers can connect directly without DNS rebinding.
 */
export async function resolveSafeConnectIp(
  rawHost: string,
  port: number,
  protocol: "http:" | "https:",
  allowedTestOrigins?: ReadonlySet<string>,
): Promise<string> {
  const cleanHost = stripBrackets(rawHost.trim().toLowerCase()).replace(/\.+$/, "");
  if (!cleanHost) {
    throw new Error("Empty target host.");
  }

  if (allowedTestOrigins) {
    const defaultPort = protocol === "https:" ? 443 : 80;
    const origin =
      port === defaultPort ? `${protocol}//${rawHost.toLowerCase()}` : `${protocol}//${rawHost.toLowerCase()}:${port}`;
    if (allowedTestOrigins.has(origin)) {
      if (isIP(cleanHost) !== 0) return cleanHost;
      const records = await lookup(cleanHost, { all: true, verbatim: true });
      if (!records[0]) throw new Error(`DNS lookup returned no addresses for '${cleanHost}'.`);
      return records[0].address;
    }
  }

  if (
    cleanHost === "localhost" ||
    cleanHost.endsWith(".localhost") ||
    cleanHost.endsWith(".local") ||
    cleanHost.endsWith(".internal")
  ) {
    throw new Error(`Refusing private/loopback hostname '${rawHost}'.`);
  }

  if (isIP(cleanHost) !== 0) {
    if (isBlockedIp(cleanHost)) {
      throw new Error(`Refusing private/internal IP '${rawHost}'.`);
    }
    return cleanHost;
  }

  const addresses = await lookup(cleanHost, { all: true, verbatim: true });
  if (addresses.length === 0) {
    throw new Error(`DNS lookup returned no addresses for '${cleanHost}'.`);
  }
  for (const rec of addresses) {
    if (isBlockedIp(rec.address)) {
      throw new Error(`Refusing '${rawHost}': resolved to private/internal IP '${rec.address}'.`);
    }
  }
  return addresses[0]!.address;
}

/**
 * Full async SSRF guard: runs synchronous checks AND resolves all DNS A/AAAA records
 * to ensure no hostname or redirect resolves to a private/loopback/CGNAT/NAT64/metadata IP.
 */
export async function assertSafeUrlWithDns(
  rawUrl: string,
  allowPrivateNetwork: boolean,
  verifiedHostCache?: Set<string>,
  allowedTestOrigins?: ReadonlySet<string>,
): Promise<URL> {
  if (allowedTestOrigins) {
    try {
      const candidate = new URL(rawUrl);
      if (
        (candidate.protocol === "http:" || candidate.protocol === "https:") &&
        allowedTestOrigins.has(candidate.origin)
      ) {
        return candidate;
      }
    } catch {
      // Fall through to standard error handling.
    }
  }

  const parsed = assertSafeProductUrl(rawUrl, allowPrivateNetwork);
  if (allowPrivateNetwork) {
    return parsed;
  }

  const host = stripBrackets(parsed.hostname.toLowerCase()).replace(/\.+$/, "");
  if (isIP(host) !== 0) {
    // Already validated against PRIVATE_BLOCKLIST above.
    return parsed;
  }

  if (verifiedHostCache?.has(host)) {
    return parsed;
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`DNS lookup failed for '${host}': ${msg}`);
  }

  if (addresses.length === 0) {
    throw new Error(`DNS lookup returned no addresses for '${host}'.`);
  }

  for (const record of addresses) {
    if (isBlockedIp(record.address)) {
      throw new Error(
        `Refusing '${host}': resolved to private/internal IP '${record.address}' without allowPrivateNetwork=true.`,
      );
    }
  }

  verifiedHostCache?.add(host);
  return parsed;
}
