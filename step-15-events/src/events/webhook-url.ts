// Is it safe to POST to this webhook address? The address comes from a client,
// so without a check someone could make our server call places only a server
// can reach: an internal admin page, a cloud's metadata address. That attack is
// called server-side request forgery (SSRF).
//
// We check it ourselves, before EVERY send and not only when the person
// subscribes, because a host name can be pointed somewhere else later:
// - https only, on the normal port, with no user name or password in the URL;
// - never a local name, or this server itself;
// - every address the name resolves to must be a public one.
// Redirects are the other way round this check, so the sender (webhook-send.ts)
// never follows them.
//
// KNOWN LIMIT: a Worker's fetch() looks the name up again itself, and can't be
// told "connect to the address I just checked". So a name that changes in the
// moment between the two lookups isn't caught here. See NOTES.md.

/** Looks a host name up. Returns every IPv4 and IPv6 address, or throws if the lookup itself failed. */
export type Resolver = (hostname: string, signal?: AbortSignal) => Promise<string[]>;

export type UrlCheck =
  | { ok: true }
  // "blocked": never allowed, so don't retry. "unresolved": the name gave no address just now.
  | { ok: false; kind: "blocked" | "unresolved"; reason: string };

// The IPv4 ranges that are not ordinary public addresses, from IANA's
// special-purpose registry, as [first address, prefix length].
const NOT_PUBLIC_V4: [string, number][] = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier NAT
  ["127.0.0.0", 8], // this machine
  ["169.254.0.0", 16], // link-local, including cloud metadata services
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // old 6to4 relays
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved and broadcast
];

function v4Number(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return null;
  return parts.reduce((n, p) => n * 256 + Number(p), 0);
}

// An IPv6 address as its eight 16-bit groups, or null if it isn't one.
function v6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase();
  // A dotted IPv4 tail (::ffff:10.0.0.1) becomes two ordinary groups.
  const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const n = v4Number(tail[2]!);
    if (n === null) return null;
    text = `${tail[1]}${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groups = halves.map((h) => (h === "" ? [] : h.split(":")));
  const given = groups.flat();
  if (!given.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  if (halves.length === 1 ? given.length !== 8 : given.length > 7) return null;
  const zeros = Array.from({ length: 8 - given.length }, () => "0");
  return [...groups[0]!, ...zeros, ...(groups[1] ?? [])].map((g) => parseInt(g, 16));
}

/** True only for an address on the public internet. Anything unreadable is not public. */
export function isPublicAddress(ip: string): boolean {
  const v4 = v4Number(ip);
  if (v4 !== null) {
    return !NOT_PUBLIC_V4.some(([first, bits]) => {
      const size = 2 ** (32 - bits);
      return Math.floor(v4 / size) === Math.floor(v4Number(first)! / size);
    });
  }
  const g = v6Groups(ip);
  if (!g) return false;
  // Public IPv6 is all inside 2000::/3. That alone rules out ::1, fc00::/7,
  // fe80::/10, multicast and IPv4 written as IPv6 (::ffff:10.0.0.1).
  if (g[0]! < 0x2000 || g[0]! > 0x3fff) return false;
  if (g[0] === 0x2001 && g[1]! < 0x200) return false; // 2001::/23, tunnels and other special uses
  if (g[0] === 0x2001 && g[1] === 0xdb8) return false; // documentation
  if (g[0] === 0x2002) return false; // 6to4, which can wrap a private IPv4 address
  if (g[0] === 0x3fff && g[1]! < 0x1000) return false; // documentation
  return true;
}

const LOCAL_NAMES = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|test|invalid|example|onion|home\.arpa)$/;

/** Looks a name up over HTTPS with Cloudflare's public resolver: a Worker has no other way to see a name's addresses. */
export const resolveHost: Resolver = async (hostname, signal) => {
  const lookups = await Promise.all(
    (["A", "AAAA"] as const).map(async (type) => {
      const url = new URL("https://cloudflare-dns.com/dns-query");
      url.search = new URLSearchParams({ name: hostname, type }).toString();
      const response = await fetch(url, { headers: { Accept: "application/dns-json" }, signal });
      if (!response.ok) throw new Error(`DNS lookup answered ${response.status}`);
      const { Answer = [] } = (await response.json()) as { Answer?: { type: number; data: string }[] };
      // 1 is an A record and 28 an AAAA record. CNAME steps on the way are skipped.
      return Answer.filter((a) => a.type === 1 || a.type === 28).map((a) => a.data);
    }),
  );
  return lookups.flat();
};

export type UrlCheckOptions = { resolve?: Resolver; ownHost?: string; signal?: AbortSignal };

export async function checkWebhookUrl(raw: string, { resolve = resolveHost, ownHost, signal }: UrlCheckOptions = {}): Promise<UrlCheck> {
  const blocked = (reason: string): UrlCheck => ({ ok: false, kind: "blocked", reason });
  let url: URL;
  try {
    // URL also turns odd spellings of an address (0x7f.1, 2130706433) into 127.0.0.1.
    url = new URL(raw);
  } catch {
    return blocked("not a URL");
  }
  if (url.protocol !== "https:") return blocked("not https");
  if (url.username || url.password) return blocked("has a user name or password in it");
  if (url.port !== "") return blocked("not on the normal https port");

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (ownHost && host === ownHost.toLowerCase()) return blocked("this server's own address");
  const literal = host.startsWith("[") ? host.slice(1, -1) : v4Number(host) !== null ? host : null;
  if (literal !== null) return isPublicAddress(literal) ? { ok: true } : blocked("not a public address");
  if (!host.includes(".") || LOCAL_NAMES.test(host)) return blocked("a local name");

  let addresses: string[];
  try {
    addresses = await resolve(host, signal);
  } catch {
    return { ok: false, kind: "unresolved", reason: "the name could not be looked up" };
  }
  if (addresses.length === 0) return { ok: false, kind: "unresolved", reason: "the name has no address" };
  // One private address among several is enough to refuse: we can't choose which one fetch uses.
  return addresses.every(isPublicAddress) ? { ok: true } : blocked("resolves to an address that isn't public");
}
