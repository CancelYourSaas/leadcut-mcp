/** Reads a company's own site: contact emails with their source page, text for finding people, and site-quality facts. */
import { resolve4, resolveMx } from "node:dns/promises";
import { ROBOTS_TOKEN, safeFetch, type Fetched } from "./fetch.ts";
import { isAllowed, parseRobots, type Robots } from "./robots.ts";

export type FoundEmail = {
  email: string;
  /** found_on_site: on the company's pages. listed: only in the map data. Never guessed. */
  status: "found_on_site" | "listed";
  source: string;
  also_listed?: boolean;
  /** true/false = the domain does or doesn't accept mail; null = the lookup failed. Says nothing about the mailbox itself. */
  domain_accepts_mail: boolean | null;
  warning?: string;
};
export type Research = {
  website: string; reached: boolean; error?: string; final_url?: string; emails: FoundEmail[];
  site?: { https: boolean; mobile_viewport: boolean; copyright_year: number | null; generator: string | null; title: string | null; redirected_to_other_domain: boolean };
  pages: Array<{ url: string; text: string }>;
};

const FREEMAIL = /^(gmail|googlemail|yahoo|hotmail|outlook|live|icloud|me|aol|msn|proton|protonmail|gmx|comcast|att|sbcglobal|verizon)\.[a-z.]+$/;
const JUNK = /\.(png|jpe?g|gif|svg|webp|avif|js|css|woff2?)$|@(sentry|.*\.sentry|.*wixpress|example|exemple|exempel|beispiel|domain|email|yourdomain|mysite|company)\.|^(your|you|vous|votre|din|namn|name|user|username|email|example|john\.?doe|jane\.?doe)@|^[0-9a-f]{24,}@/;
// The lookbehind rejects the tail of an address we can't read whole: björn@ must not become rn@, nor o'brien@ brien@.
const EMAIL = /(?<![\p{L}\p{N}\p{M}._%+-]|\p{L}['’]|&[a-z]{2,8};)[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,4}\.[a-z]{2,24}/giu;

export const bareHost = (u: string) => new URL(u).hostname.replace(/^www\./, "").toLowerCase();

/** Cloudflare "email protection": first byte is the XOR key. */
function decodeCf(hex: string): string {
  const b = Buffer.from(hex, "hex");
  return Buffer.from(b.subarray(1).map((x) => x ^ b[0])).toString("utf8");
}

/**
 * Index of the > that ends the tag whose inside starts at `i`. A > in a quoted value doesn't count (class="[&>svg]:w-4").
 * Stops at a stray < (returns its index, so callers check the character); returns -1 if the page ends first.
 */
function tagEnd(s: string, i: number): number {
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === ">" || c === "<") return i;
    if (c !== "=") continue;
    let q = i + 1;
    while (q < s.length && /\s/.test(s[q])) q++;
    if (s[q] === '"' || s[q] === "'") {
      q = s.indexOf(s[q], q + 1);
      if (q < 0) return -1;
      i = q;
    } else i = q - 1;
  }
  return -1;
}

/** Every tag in order. Each character is read once: after a broken tag it resumes where that scan stopped, and an unfinished one ends it. */
function* tags(s: string): Generator<{ start: number; end: number; name: string; attrs: string }> {
  const open = /<(\/?[a-z][a-z0-9:-]{0,40}|!)/gi;
  for (let m = open.exec(s); m; m = open.exec(s)) {
    const end = tagEnd(s, open.lastIndex);
    if (end < 0) return;
    if (s[end] === ">") yield { start: m.index, end: end + 1, name: m[1].toLowerCase(), attrs: s.slice(open.lastIndex, end) };
    open.lastIndex = s[end] === ">" ? end + 1 : end;
  }
}

/**
 * One pass over the page: drops comments, styles, svg and template (they hold font and theme authors' addresses, or nothing
 * readable) and splits scripts into structured data and code. Whichever opens first wins, so a script inside a comment is just
 * a comment. Linear on purpose: lazy regexes and DOM parsers go quadratic on hostile markup.
 */
export function splitPage(html: string): { markup: string; data: string; code: string } {
  const low = html.replace(/[A-Z]+/g, (s) => s.toLowerCase()); // ASCII only, so offsets stay the same
  const open = /<!--|<(script|style|svg|template)(?=[\s>/])/g;
  const neverCloses = new Set<string>();
  const out = { markup: "", data: "", code: "" };
  let at = 0;
  for (let m = open.exec(low); m; m = open.exec(low)) {
    const tag = m[1];
    const optional = tag === "svg" || tag === "template";
    let from = open.lastIndex;
    if (optional) {
      if (neverCloses.has(tag)) continue;
      const end = tagEnd(low, open.lastIndex);
      if (end < 0) { neverCloses.add(tag); continue; }
      if (low[end] === ">" && low[end - 1] === "/") { open.lastIndex = end + 1; continue; } // <svg/> has no content
      from = end; // never reread the tag, and ignore a </svg inside its quotes
    }
    const close = tag ? `</${tag}` : "-->";
    const to = low.indexOf(close, from);
    if (to < 0 && optional) { neverCloses.add(tag); continue; } // keep the text rather than lose the page
    out.markup += html.slice(at, m.index) + " ";
    const body = html.slice(m.index, to < 0 ? undefined : to);
    if (tag === "script") out[/^[^>]{0,300}(?:ld\+json|application\/json)/i.test(body) ? "data" : "code"] += body + "\n";
    if (to < 0) return out; // unclosed script, style or comment runs to the end, as in a browser
    const end = tag ? low.indexOf(">", to) : to + 2;
    if (end < 0) return out;
    at = open.lastIndex = end + 1;
  }
  out.markup += html.slice(at);
  return out;
}

export function extractEmails(html: string): string[] {
  const out = new Set<string>();
  const add = (s: string) => { const e = s.toLowerCase(); if (!JUNK.test(e)) out.add(e); };
  for (const m of html.matchAll(/(?:data-cfemail="|email-protection#)([0-9a-f]{8,400})/gi)) for (const e of decodeCf(m[1]).matchAll(EMAIL)) add(e[0]);
  // Decode the usual hiding tricks; \u003e and %20 otherwise stick to the front of an address.
  const text = decode(html.replace(/%40|\\u0040/gi, "@").replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/%20/g, " ")).normalize("NFC");
  for (const m of text.matchAll(EMAIL)) add(m[0]);
  return [...out];
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", raquo: "»", laquo: "«", bull: "•", copy: "©",
  commat: "@", period: ".", aring: "å", auml: "ä", ouml: "ö", Aring: "Å", Auml: "Ä", Ouml: "Ö", eacute: "é", egrave: "è", uuml: "ü", Uuml: "Ü", oslash: "ø", aelig: "æ", szlig: "ß", ccedil: "ç", ntilde: "ñ",
};
const decode = (s: string) => s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (all, dec, hex, name) => {
  if (name) return ENTITIES[name] ?? all;
  const n = dec ? Number(dec) : parseInt(hex, 16);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
});
const BLOCK = /^\/?(p|div|br|li|ul|ol|h[1-6]|tr|td|section|article|header|footer|nav|main)$/;
function toText(markup: string): string {
  let out = "", at = 0;
  for (const t of tags(markup)) {
    out += markup.slice(at, t.start) + (BLOCK.test(t.name) ? "\n" : " ");
    at = t.end;
  }
  return decode(out + markup.slice(at)).replace(/\s+/g, (s) => (s.includes("\n") ? "\n" : " ")).trim();
}

export const visibleText = (html: string) => toText(splitPage(html).markup.replace(/<title\b[^<>]*>[^<]*/i, " "));

const LINK = /contact|kontakt|about|om-oss|team|staff|people|meet|doctor|owner|founder|our-story|impressum|imprint|medarbetare/i;

export function contactLinks(html: string, base: string, max: number): string[] {
  const host = bareHost(base);
  const out = new Map<string, number>();
  const { markup } = splitPage(html);
  let seen = 0;
  for (const a of tags(markup)) {
    if (a.name !== "a") continue;
    if (++seen > 2000) break;
    const href = /(?:^|\s)href\s{0,5}=\s{0,5}(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(a.attrs);
    let u: URL;
    try { u = new URL(decode(href![1] ?? href![2] ?? href![3]), base); } catch { continue; }
    u.hash = "";
    if (!/^https?:$/.test(u.protocol) || bareHost(u.href) !== host || /\.(pdf|jpe?g|png|zip|docx?)$/i.test(u.pathname)) continue;
    if (!LINK.test(u.pathname) && !LINK.test(toText(markup.slice(a.end, a.end + 600).split(/<\/a/i)[0]))) continue;
    // Contact first, then short paths (/about before /about/blog/post).
    out.set(u.href, (/contact|kontakt|impressum|imprint/i.test(u.pathname) ? 0 : 10) + u.pathname.split("/").filter(Boolean).length);
  }
  return [...out].filter(([u]) => u !== base).sort((a, b) => a[1] - b[1]).slice(0, max).map(([u]) => u);
}

export function siteFacts(html: string, url: string, askedFor: string): NonNullable<Research["site"]> {
  const { markup } = splitPage(html);
  const years = [...markup.matchAll(/(?:©|&copy;|&#169;|copyright)[^0-9<]{0,40}((?:19|20)\d\d)(?:\s{0,3}(?:-|–|&ndash;)\s{0,3}((?:19|20)\d\d))?/gi)].map((m) => Number(m[2] ?? m[1]));
  const metas = [...tags(markup)].filter((t) => t.name === "meta").map((t) => t.attrs);
  const meta = (name: string) => metas.find((a) => new RegExp(`name\\s?=\\s?["']?${name}\\b`, "i").test(a));
  return {
    https: url.startsWith("https:"),
    mobile_viewport: Boolean(meta("viewport")),
    copyright_year: years.reduce((a, b) => Math.max(a, b), 0) || null,
    generator: /content\s?=\s?["']([^"']{1,80})/i.exec(meta("generator") ?? "")?.[1] ?? null,
    title: toText(/<title\b[^<>]*>([^<]*)/i.exec(markup)?.[1] ?? "").slice(0, 160) || null,
    redirected_to_other_domain: bareHost(url) !== bareHost(askedFor),
  };
}

function reason(e: Error): string {
  const code = (e.cause as NodeJS.ErrnoException | undefined)?.code ?? (e as NodeJS.ErrnoException).code ?? "";
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) return "The website's domain does not resolve";
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return `The website has a broken security certificate (${code})`;
  if (/SOCKET|ECONN|TIMEOUT/.test(code)) return `The website refused or dropped the connection (${code})`;
  return e.message;
}

async function acceptsMail(domain: string): Promise<boolean | null> {
  try {
    return (await resolveMx(domain)).some((r) => r.exchange && r.exchange !== ".");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOTFOUND") return false;
    // No MX record: mail goes to the domain's own address, if it has one (RFC 5321).
    return code === "ENODATA" ? resolve4(domain).then((a) => a.length > 0, (x) => (["ENODATA", "ENOTFOUND"].includes(x.code) ? false : null)) : null;
  }
}

export function rankEmails(found: Map<string, string>, listed: string[], hosts: string[], onlyInCode = new Set<string>()): Omit<FoundEmail, "domain_accepts_mail">[] {
  const known = new Set(listed.map((e) => e.trim().toLowerCase()).filter((e) => /^[^@\s]+@[^@\s.]+(\.[^@\s.]+)+$/.test(e)));
  const domain = (e: string) => e.split("@")[1];
  // Own = the site's domain (before or after a redirect), a listed email's domain, or the same name under another ending (acme.se / acme.com).
  const mine = [...hosts, ...[...known].map(domain).filter((d) => !FREEMAIL.test(d))];
  const stem = (d: string) => { const p = d.split("."); return p.at(-2)!.length <= 3 && p.length > 2 ? p.at(-3)! : p.at(-2)!; };
  const own = (e: string) => { const d = domain(e); return mine.some((h) => d === h || d.endsWith(`.${h}`) || h.endsWith(`.${d}`) || (h.includes(".") && stem(d) === stem(h))); };
  const all: Array<Omit<FoundEmail, "domain_accepts_mail">> = [...found]
    // Addresses that only appear in code are often a plugin author's, so they must match the company.
    .filter(([e]) => !onlyInCode.has(e) || own(e) || known.has(e))
    .map(([email, source]) => ({
    email, status: "found_on_site", source,
    ...(known.has(email) ? { also_listed: true } : {}),
    ...(!own(email) && !FREEMAIL.test(domain(email)) ? { warning: "Different domain than the site: may belong to a web agency or vendor." } : {}),
  }));
  for (const email of known) if (!found.has(email)) all.push({ email, status: "listed", source: "Overture Maps" });
  const score = (e: (typeof all)[number]) => (e.warning ? 0 : e.status === "listed" ? 1 : 2) + (e.also_listed ? 1 : 0) + (own(e.email) ? 0.5 : 0) - (/^(privacy|legal|abuse|webmaster|careers|jobs|noreply|no-reply|dmca)@/.test(e.email) ? 2 : 0);
  return all.sort((a, b) => score(b) - score(a)).slice(0, 6);
}

export async function researchSite(website: string | null, listed: string[] = [], textBudget = 2400): Promise<Research> {
  const found = new Map<string, string>();
  const onlyInCode = new Set<string>();
  const out: Research = { website: website ?? "", reached: false, emails: [], pages: [] };
  const hosts: string[] = [];
  try {
    if (!website) throw new Error("No website listed");
    const start = /^https?:\/\//i.test(website) ? website : `https://${website}`;
    hosts.push(bareHost(start));
    const robotsByOrigin = new Map<string, Promise<Robots>>();
    const allowed = async (url: string) => {
      const u = new URL(url);
      let rules = robotsByOrigin.get(u.origin);
      if (!rules) {
        rules = safeFetch(`${u.origin}/robots.txt`, { timeoutMs: 6000 }).then((r) => {
          // RFC 9309: no file means allowed, a server error means keep out.
          if (r.status >= 500 || r.status === 429) throw new Error(`robots.txt is unavailable (HTTP ${r.status}), so the site was skipped`);
          return parseRobots(r.status === 200 && !/html/i.test(r.contentType) ? r.body : "");
        });
        robotsByOrigin.set(u.origin, rules);
      }
      if (!isAllowed(await rules, ROBOTS_TOKEN, u.pathname + u.search)) throw new Error("robots.txt does not allow reading this page");
    };
    const get = async (url: string): Promise<Fetched> => {
      const r = await safeFetch(url, { timeoutMs: 15_000, onHop: allowed });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      if (!/html/i.test(r.contentType)) throw new Error("Not a web page");
      return r;
    };
    const home = await get(start);
    out.reached = true;
    out.final_url = home.finalUrl;
    hosts.push(bareHost(home.finalUrl));
    out.site = siteFacts(home.body, home.finalUrl, start);
    const rest = await Promise.allSettled(contactLinks(home.body, home.finalUrl, 4).map(get));
    for (const p of [home, ...rest.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []))]) {
      const { markup, data, code } = splitPage(p.body);
      for (const e of extractEmails(`${markup}\n${data}`)) if (!found.has(e) || onlyInCode.delete(e)) found.set(e, p.finalUrl);
      for (const e of extractEmails(code)) if (!found.has(e)) { found.set(e, p.finalUrl); onlyInCode.add(e); }
    }
    // People are named on about/team pages, so those get most of the text budget; the contact page is mostly the address again.
    const subpages = rest.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])).sort((a, b) => Number(/contact|kontakt/i.test(a.finalUrl)) - Number(/contact|kontakt/i.test(b.finalUrl)));
    let left = textBudget;
    for (const p of [home, ...subpages]) {
      const text = visibleText(p.body).slice(0, Math.min(left, p === home ? 700 : 1000));
      if (text) out.pages.push({ url: p.finalUrl, text });
      left -= text.length;
      if (left <= 0) break;
    }
  } catch (e) {
    out.error = e instanceof Error ? (e.name === "TimeoutError" ? "Timed out" : reason(e)) : String(e);
  }
  out.emails = await Promise.all(rankEmails(found, listed, hosts, onlyInCode).map(async (e) => ({ ...e, domain_accepts_mail: await acceptsMail(e.email.split("@")[1]) })));
  return out;
}
