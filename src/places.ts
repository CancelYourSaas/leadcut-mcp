/** Business search over Overture Maps open data (parquet on S3, read remotely by DuckDB). No API key. */
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";

/** Errors meant for the caller, returned verbatim. */
export class LeadError extends Error {}

export type Box = { west: number; south: number; east: number; north: number };
export type Business = {
  id: string; name: string; category: string | null; website: string | null; phone: string | null;
  listed_emails: string[]; address: string | null; city: string | null; region: string | null; country: string | null;
  brand: string | null; confidence: number;
};

const BUCKET = "https://overturemaps-us-west-2.s3.amazonaws.com";
const UA = "leadcut-mcp (https://cancelyoursaas.com)";
const MAX_DEGREES = 3;

/** Overture deletes old releases, so the newest one is looked up instead of pinned. */
let release: Promise<string> | undefined;
export function placesSource(): Promise<string> {
  release ??= (async () => {
    const r = await fetch(`${BUCKET}/?list-type=2&prefix=release/&delimiter=/`, { signal: AbortSignal.timeout(20_000) });
    const newest = [...(await r.text()).matchAll(/<Prefix>(release\/\d{4}-[^<]+\/)<\/Prefix>/g)].map((m) => m[1]).sort().at(-1);
    if (!r.ok || !newest) throw new LeadError("Could not reach the Overture Maps data. Try again in a minute.");
    return `s3://overturemaps-us-west-2/${newest}theme=places/type=place/*`;
  })().catch((e) => { release = undefined; throw e; });
  return release;
}

export function checkBox(b: Box): Box {
  if (!(b.west < b.east && b.south < b.north)) throw new LeadError("Invalid box: west must be below east, and south below north.");
  if (b.east - b.west > MAX_DEGREES || b.north - b.south > MAX_DEGREES) throw new LeadError("That area is too large. Search one city or county at a time.");
  return b;
}

/** Place name -> bounding box via OpenStreetMap Nominatim (max 1 request/second, results cached, per its usage policy). */
const geocoded = new Map<string, { place: string; box: Box }>();
let geoQueue: Promise<unknown> = Promise.resolve();
export function geocode(where: string): Promise<{ place: string; box: Box }> {
  const key = where.trim().toLowerCase();
  const run = async () => {
    const hit = geocoded.get(key);
    if (hit) return hit;
    const r = await fetch(`https://nominatim.openstreetmap.org/search?${new URLSearchParams({ q: where, format: "jsonv2", limit: "1" })}`, {
      headers: { "User-Agent": UA }, signal: AbortSignal.timeout(20_000),
    });
    await new Promise((ok) => setTimeout(ok, 1000));
    if (!r.ok) throw new LeadError(`Place lookup failed (HTTP ${r.status}). Pass \`box\` instead.`);
    const [p] = (await r.json()) as Array<{ display_name: string; boundingbox: string[] }>;
    if (!p) throw new LeadError(`No place found for "${where}". Add a region or country, e.g. "Austin, Texas".`);
    const [south, north, west, east] = p.boundingbox.map(Number);
    const out = { place: p.display_name, box: { west, south, east, north } };
    geocoded.set(key, out);
    return out;
  };
  const next = geoQueue.then(run, run);
  geoQueue = next.catch(() => {});
  return next;
}

let db: Promise<DuckDBInstance> | undefined;
async function connect(remote: boolean): Promise<DuckDBConnection> {
  db ??= DuckDBInstance.create(":memory:").catch((e) => { db = undefined; throw e; });
  const c = await (await db).connect();
  // Threads wait on downloads here, not the CPU: 32 halves the first search.
  if (remote) await c.run("INSTALL httpfs; LOAD httpfs; SET s3_region='us-west-2'; SET threads=32; SET enable_http_metadata_cache=true");
  return c;
}

/** Same website on 3+ listings = a chain or franchise. Social and booking pages are shared by unrelated businesses, so they don't count. */
const SHARED_HOST = /(^|\.)(facebook|instagram|linkedin|yelp|google|linktr|wixsite|business|square|squareup|booksy|x|twitter)\.[a-z.]+$/;
function siteHost(b: Business): string | null {
  try {
    const h = new URL(b.website!).hostname.replace(/^www\./, "").toLowerCase();
    return SHARED_HOST.test(h) ? null : h;
  } catch { return null; }
}

export type FindOptions = { keywords: string[]; exclude?: string[]; box: Box; limit: number; offset?: number; needsWebsite?: boolean; independentOnly?: boolean };

/** `source` is a parquet path; tests pass a local file. */
export async function findBusinesses(o: FindOptions, source: string) {
  checkBox(o.box);
  const words = o.keywords.map((k) => k.trim().toLowerCase()).filter(Boolean);
  if (!words.length) throw new LeadError("Give at least one keyword.");
  const c = await connect(source.startsWith("s3://"));
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; c.interrupt(); }, 120_000);
  try {
    const params: Record<string, string | number> = { ...o.box };
    // Taxonomy values look like general_dentistry; names are free text.
    const match = words.map((w, i) => {
      params[`k${i}`] = w;
      params[`t${i}`] = w.replace(/[\s-]+/g, "_");
      return `contains(lower(names."primary"), $k${i}) OR contains(coalesce(array_to_string(taxonomy.hierarchy, ' '), '') || ' ' || coalesce(basic_category, ''), $t${i})`;
    }).join(" OR ");
    const sql = `
      SELECT id, names."primary" AS name, coalesce(taxonomy."primary", basic_category) AS category,
        list_filter(websites, lambda x: x <> '')[1] AS website, phones[1] AS phone, coalesce(emails, []) AS listed_emails,
        addresses[1].freeform AS address, addresses[1].locality AS city, addresses[1].region AS region, addresses[1].country AS country,
        brand.names."primary" AS brand, round(confidence, 2) AS confidence
      FROM read_parquet('${source.replaceAll("'", "''")}')
      WHERE bbox.xmin BETWEEN $west AND $east AND bbox.ymin BETWEEN $south AND $north
        AND names."primary" IS NOT NULL AND coalesce(operating_status, 'open') = 'open' AND (${match})`;
    const rows = (await c.runAndReadAll(sql, params)).getRowObjectsJson() as unknown as Business[];
    const branches = new Map<string, number>();
    for (const b of rows) { const h = siteHost(b); if (h) branches.set(h, (branches.get(h) ?? 0) + 1); }
    const chain = (b: Business) => Boolean(b.brand) || (branches.get(siteHost(b) ?? "") ?? 0) >= 3;
    const not = (o.exclude ?? []).map((w) => w.trim().toLowerCase()).filter(Boolean);
    const excluded = (b: Business) => { const t = `${b.name} ${b.category ?? ""} ${(b.category ?? "").replaceAll("_", " ")}`.toLowerCase(); return not.some((w) => t.includes(w)); };
    const kept = rows
      .filter((b) => (!o.needsWebsite || b.website) && (!o.independentOnly || !chain(b)) && !excluded(b))
      .sort((a, b) => b.confidence - a.confidence || a.id.localeCompare(b.id));
    const categories: Record<string, number> = {};
    for (const b of kept) categories[b.category ?? "unknown"] = (categories[b.category ?? "unknown"] ?? 0) + 1;
    const from = o.offset ?? 0;
    return {
      total: kept.length,
      with_website: kept.filter((b) => b.website).length,
      with_listed_email: kept.filter((b) => b.listed_emails.length).length,
      categories: Object.fromEntries(Object.entries(categories).sort((a, b) => b[1] - a[1]).slice(0, 15)),
      businesses: kept.slice(from, from + o.limit),
    };
  } catch (e) {
    if (timedOut) throw new LeadError("The search took too long. Try a smaller area.");
    throw e;
  } finally {
    clearTimeout(timer);
    c.closeSync();
  }
}
