import { lookup as dnsLookup } from "node:dns";
import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { Agent, fetch, type Response } from "undici";

/** Crawler identity. Hosts can brand it: LEADCUT_BOT_NAME (robots.txt token) + LEADCUT_BOT_URL (info page). */
export const ROBOTS_TOKEN = process.env.LEADCUT_BOT_NAME || "LeadcutBot";
export const CRAWLER_UA = `Mozilla/5.0 (compatible; ${ROBOTS_TOKEN}/1.0; +${process.env.LEADCUT_BOT_URL || "https://cancelyoursaas.com"})`;

/** Expand an IPv6 address to 8 hex groups (handles :: and embedded dotted IPv4). */
function ipv6Groups(ip: string): number[] {
  let v = ip.toLowerCase().split("%")[0];
  const dotted = v.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted[1].split(".").map(Number);
    v = v.slice(0, -dotted[1].length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = v.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail ? tail.split(":") : [];
  const fill = tail !== undefined ? Array(8 - h.length - t.length).fill("0") : [];
  return [...h, ...fill, ...t].map((g) => parseInt(g || "0", 16));
}

function privateIp(ip: string): boolean {
  if (isIP(ip) === 6) {
    const g = ipv6Groups(ip);
    const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    const zeros5 = g.slice(0, 5).every((x) => x === 0);
    if (zeros5 && g[5] === 0xffff) return privateIp(v4(g[6], g[7])); // ::ffff:a.b.c.d (any notation)
    if (zeros5 && g[5] === 0) return true; // ::, ::1, deprecated ::a.b.c.d
    if (g[0] === 0x64 && g[1] === 0xff9b) return true; // NAT64 64:ff9b::/96 can reach internal v4
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
    if ((g[0] & 0xff00) === 0xff00) return true; // multicast
    if (g[0] === 0x2002) return privateIp(v4(g[1], g[2])); // 6to4 wraps a v4 address
    return false;
  }
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 10 || a === 127 || a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

/**
 * SSRF guard: public http(s) only, every resolved address must be public.
 * This gives a clear early error; publicLookup below checks the address the socket really connects to.
 */
export async function assertPublicUrl(raw: string) {
  const u = new URL(raw);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`Refusing ${u.protocol} URL`);
  if (u.username || u.password) throw new Error("Refusing URL with credentials");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => privateIp(a.address))) throw new Error(`Refusing private/internal host ${host}`);
}

/** DNS lookup used by the socket itself, so a name can't resolve to a public address first and an internal one later. */
export const publicLookup: LookupFunction = (hostname, options, cb) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return cb(err, "", 0);
    if (!addrs.length || addrs.some((a) => privateIp(a.address))) return cb(new Error(`Refusing private/internal host ${hostname}`), "", 0);
    if (options.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  });
};
const agent = new Agent({ connect: { lookup: publicLookup } });

export type Fetched = {
  url: string;
  finalUrl: string;
  status: number;
  redirects: number;
  contentType: string;
  xRobotsTag: string | null;
  body: string;
  ms: number;
};

const MAX_BODY = 2_000_000;

/** Read at most MAX_BODY bytes, then cancel the stream (don't buffer a huge response first). */
async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < MAX_BODY) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  if (size >= MAX_BODY) await reader.cancel().catch(() => {});
  return Buffer.concat(chunks).subarray(0, MAX_BODY).toString("utf8");
}

/**
 * Follows redirects manually (max 5) so each hop passes the SSRF guard. Body capped at 2 MB.
 * timeoutMs bounds the whole call (all hops + body), not each hop.
 */
export async function safeFetch(url: string, opts: { timeoutMs?: number; accept?: string; onHop?: (url: string) => Promise<void> } = {}): Promise<Fetched> {
  const started = Date.now();
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
  let current = url;
  for (let hop = 0; hop <= 5; hop++) {
    await assertPublicUrl(current);
    await opts.onHop?.(current); // throws to stop, e.g. robots.txt on a redirect target
    const res = await fetch(current, {
      dispatcher: agent,
      redirect: "manual",
      headers: { "User-Agent": CRAWLER_UA, Accept: opts.accept || "text/html,application/xhtml+xml,*/*;q=0.5" },
      signal,
    });
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      current = new URL(loc, current).toString();
      continue;
    }
    const contentType = res.headers.get("content-type") || "";
    let body = "";
    if (/text|xml|json|html/i.test(contentType) || !contentType) {
      body = await readCapped(res);
    } else {
      await res.body?.cancel();
    }
    return {
      url,
      finalUrl: current,
      status: res.status,
      redirects: hop,
      contentType,
      xRobotsTag: res.headers.get("x-robots-tag"),
      body,
      ms: Date.now() - started,
    };
  }
  throw new Error(`Too many redirects from ${url}`);
}
