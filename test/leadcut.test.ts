import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { cell, toCsv, writeCsv } from "../src/csv.ts";
import { publicLookup, safeFetch } from "../src/fetch.ts";
import { checkBox, findBusinesses } from "../src/places.ts";
import { contactLinks, extractEmails, rankEmails, researchSite, siteFacts, splitPage, visibleText } from "../src/research.ts";

test("extracts plain, encoded and Cloudflare-hidden emails, skips junk", () => {
  const key = 0x2a;
  const cf = [key, ...Buffer.from("cf@acme.com").map((b) => b ^ key)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const html = `<a href="mailto:%20Info@Acme.com">x</a> sales&#64;acme.com \\u003ehi@acme.com <a data-cfemail="${cf}"></a> <style>/* font@designer.com */</style><!-- theme@author.com --> logo@2x.png din@epost.se you@example.com abc@sentry.io`;
  assert.deepEqual(extractEmails(splitPage(html).markup).sort(), ["cf@acme.com", "hi@acme.com", "info@acme.com", "sales@acme.com"]);
});

test("ranks own-domain emails first and flags vendors", () => {
  const r = rankEmails(new Map([["dev@agency.com", "p"], ["me@gmail.com", "p"], ["info@acme.com", "p"]]), ["info@acme.com", "old@acme.com"], ["acme.com"]);
  assert.equal(r[0].email, "info@acme.com");
  assert.equal(r[0].also_listed, true);
  assert.equal(r.at(-1)!.email, "dev@agency.com");
  assert.ok(r.at(-1)!.warning);
  assert.equal(r.find((e) => e.email === "me@gmail.com")!.warning, undefined);
  assert.equal(r.find((e) => e.email === "old@acme.com")!.status, "listed");
});

test("sister domains of the same company are not flagged", () => {
  const warned = (email: string, listed: string[], hosts: string[]) => Boolean(rankEmails(new Map([[email, "p"]]), listed, hosts).find((e) => e.email === email)!.warning);
  assert.equal(warned("info@jbvvs.se", [], ["jbvvs.com"]), false);
  assert.equal(warned("hh@adcatx.com", ["care@adcatx.com"], ["advanceddental.com"]), false);
  assert.equal(warned("a@acme.co.uk", [], ["other.co.uk"]), true);
  assert.equal(warned("x@agency.com", ["me@gmail.com"], ["acme.com"]), true);
});

test("contact links stay on the site, contact page first", () => {
  const html = `<a href="/about">A</a><a href="/contact-us">C</a><a href="https://other.com/contact">O</a><a href="/blog">B</a><a href="/contact.pdf">P</a>`;
  assert.deepEqual(contactLinks(html, "https://www.acme.com/", 4), ["https://www.acme.com/contact-us", "https://www.acme.com/about"]);
});

test("site facts", () => {
  const f = siteFacts("<title>Acme</title>&copy; 2009-2014 Acme", "http://acme.com/", "https://acme.com");
  assert.deepEqual([f.https, f.mobile_viewport, f.copyright_year, f.title, f.redirected_to_other_domain], [false, false, 2014, "Acme", false]);
});

test("refuses internal addresses", async () => {
  for (const u of ["http://127.0.0.1/", "http://169.254.169.254/latest/meta-data", "http://[::1]/"]) {
    const r = await researchSite(u);
    assert.equal(r.reached, false);
  }
});

test("the socket's own DNS lookup refuses internal addresses", async () => {
  for (const all of [true, false]) {
    const err = await new Promise<Error | null>((done) => publicLookup("localhost", { all }, (e) => done(e)));
    assert.match(String(err), /private/);
  }
});

test("never reports the tail of an address it can't read whole", () => {
  assert.deepEqual(extractEmails("björn@acme.se o'brien@acme.com andré.svensson@acme.se 'ok@acme.com' mailto:hi@acme.com"), ["ok@acme.com", "hi@acme.com"]);
  for (const s of ["bj&ouml;rn@acme.se", "o&#39;brien@acme.com", "bjo\u0308rn@acme.se", "&zcaron;an@acme.com", "\\u00e9quipe@acme.fr", "vous@exemple.fr"]) assert.deepEqual(extractEmails(s), [], s);
  assert.deepEqual(extractEmails("&lt;info&#64;acme&period;com&gt;"), ["info@acme.com"]);
});

test("addresses only in code must match the company", () => {
  const found = new Map([["dev.guy@gmail.com", "p"], ["me@acme.com", "p"]]);
  assert.deepEqual(rankEmails(found, ["info@acme.com"], ["acme.com"], new Set(found.keys())).map((e) => e.email), ["me@acme.com", "info@acme.com"]);
  assert.match(splitPage('<SCRIPT type="application/ld+json">{"email":"a@b.se"}</SCRIPT>').data, /a@b\.se/);
});

test("broken listed emails are skipped", () => {
  assert.deepEqual(rankEmails(new Map(), ["", "www.acme.com", "a@b", "OK@acme.com"], ["acme.com"]).map((e) => e.email), ["ok@acme.com"]);
});

test("visible text keeps lines and entities, drops code", () => {
  assert.equal(visibleText("<title>T</title><h1>Malm&ouml; VVS</h1><script>x<\/script></script><p>Anna  &amp; Bo</p><svg><text>no</text></svg>"), "Malmö VVS\nAnna & Bo");
});

test("comments, inline svg and > in attributes don't hide content", () => {
  const old = `<!-- <script src="old.js"> --><a href="/contact">Contact</a><p>Anna info@acme.com</p>`;
  assert.equal(visibleText(old), "Contact\nAnna info@acme.com");
  assert.deepEqual(contactLinks(old, "https://acme.com/", 4), ["https://acme.com/contact"]);
  assert.equal(visibleText(`<p>a</p><svg class="i"/><p>Owner: Anna</p>`), "a\nOwner: Anna");
  assert.equal(visibleText(`<svg><p>Owner: Anna</p>`), "Owner: Anna");
  assert.equal(visibleText(`<p class="x"">it's</p> <b>1 < 2</b>`), "it's\n1 < 2");
  assert.deepEqual(contactLinks(`<a href="/page-7"><span>Contact us</span></a><a class="[&>svg]:w-4" href="/about">x</a>`, "https://acme.com/", 4), ["https://acme.com/page-7", "https://acme.com/about"]);
});

test("robots.txt is checked on every redirect hop", async () => {
  const seen: string[] = [];
  await assert.rejects(safeFetch("http://1.1.1.1/x", { onHop: async (u) => { seen.push(u); throw new Error("stop"); } }), /stop/);
  assert.deepEqual(seen, ["http://1.1.1.1/x"]);
});

test("hostile markup stays fast", () => {
  const t = performance.now();
  for (const s of ["<style ", "<!--", "<script", "<div>", "<", "a.", "a@", "©2000 ", "<a ", "<a href=", "<meta ", "&#0", " \r", "<svg ", "<svg>", "<template/", "<a =\"", "<a x=\"1\" ", "<a href='", "x=\"1\" ", "=", "<p ='\"", "<a '='", "<p '='", "<a \"=\"", "<svg '='", "<svg '='</svg>", "<template '='</template>", "<a href=/ >"]) {
    const page = s.repeat(200_000) + "'/>";
    extractEmails(splitPage(page).markup);
    siteFacts(page, "https://a.com", "https://a.com");
    contactLinks(page, "https://a.com", 4);
    visibleText(page);
  }
  assert.ok(performance.now() - t < 5000);
});

test("csv: quoting, formula guard, never overwrites", async () => {
  assert.equal(cell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  assert.equal(cell("+15121234567"), `"+15121234567"`);
  assert.equal(cell("Acme;=cmd()\t=x"), `"Acme,=cmd() =x"`);
  assert.equal(cell("hi\n=x"), `"hi =x"`);
  assert.equal(cell(" \t=x"), `"'=x"`);
  assert.equal(toCsv(["a", "b"], [{ a: "x,y" }]), '"a","b"\r\n"x,y",""\r\n');
  process.env.LEADCUT_DIR = await mkdtemp(join(tmpdir(), "leadcut-"));
  const one = await writeCsv("../../Umeå leads", "1");
  const two = await writeCsv("../../Umeå leads", "2");
  assert.equal(one, join(process.env.LEADCUT_DIR, "umeå-leads.csv"));
  assert.notEqual(one, two);
  assert.equal(await readFile(one, "utf8"), "\uFEFF1");
});

test("search: matches category or name, filters, treats input as data", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "leadcut-")), "p.parquet");
  const c = await (await DuckDBInstance.create(":memory:")).connect();
  const row = (id: string, name: string, cat: string, web: string, status: string, brand: string, x: number) =>
    `SELECT '${id}' id, {'primary':'${name}'} "names", {'primary':'${cat}','hierarchy':['health','${cat}']} taxonomy, '${cat}' basic_category, ['${web}'] websites, ['+1'] phones, NULL::VARCHAR[] emails,
     [{'freeform':'1 St','locality':'Austin','region':'TX','country':'US'}] addresses, ${brand ? `{'names':{'primary':'${brand}'}}` : `NULL::STRUCT("names" STRUCT("primary" VARCHAR))`} brand, 0.9::DOUBLE confidence, '${status}' operating_status, {'xmin':${x}::DOUBLE,'ymin':30.2::DOUBLE} bbox`;
  await c.run(`COPY (${[
    row("a", "Smile Co", "general_dentistry", "https://a.com", "open", "", -97.7), row("b", "Dental Barn", "shop", "", "open", "", -97.7),
    row("c", "Chain Dental", "general_dentistry", "https://c.com", "open", "Chain", -97.7), row("d", "Closed Dental", "general_dentistry", "https://d.com", "permanently_closed", "", -97.7),
    row("e", "Far Dental", "general_dentistry", "https://e.com", "open", "", -80), row("f", "Pizza", "restaurant", "https://f.com", "open", "", -97.7),
    ...["g", "h", "i"].map((id) => row(id, `Franchise ${id}`, "franchise_test", "https://www.tax.com/" + id, "open", "", -97.7)),
    ...["j", "k", "l"].map((id) => row(id, `Fb ${id}`, "franchise_test", "https://facebook.com/" + id, "open", "", -97.7)),
  ].join(" UNION ALL ")}) TO '${file}' (FORMAT parquet)`);
  const box = { west: -98, south: 30, east: -97, north: 31 };
  const ids = async (o: object) => (await findBusinesses({ keywords: ["general dentistry", "dental"], box, limit: 50, ...o }, file)).businesses.map((b) => b.id).sort().join("");
  assert.equal(await ids({}), "abc");
  assert.equal(await ids({ needsWebsite: true }), "ac");
  assert.equal(await ids({ independentOnly: true }), "ab");
  assert.equal(await ids({ limit: 1, offset: 1 }), "b");
  assert.equal(await ids({ keywords: ["franchise test"], independentOnly: true }), "jkl");
  assert.equal(await ids({ exclude: ["shop"] }), "ac");
  assert.equal(await ids({ keywords: ["') OR 1=1 --"] }), "");
  assert.throws(() => checkBox({ west: -10, south: 30, east: 10, north: 31 }), /too large/);
});
