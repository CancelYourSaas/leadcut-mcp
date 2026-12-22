import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Quotes a cell. Text from websites could start a spreadsheet formula, so = + - @ get a leading apostrophe (phone numbers are left alone).
 * Semicolons become commas, tabs and line breaks become spaces: Excel in many countries splits on ; even inside a value, which could start a new formula cell. */
export function cell(v: unknown): string {
  let s = v == null ? "" : String(v).replace(/\s*;/g, ",").replace(/[\t\r\n]+/g, " ").trim();
  if (/^[=+\-@]/.test(s) && !/^\+[\d\s().-]+$/.test(s)) s = `'${s}`;
  return `"${s.replaceAll('"', '""')}"`;
}

export const toCsv = (columns: string[], rows: Array<Record<string, unknown>>) =>
  [columns, ...rows.map((r) => columns.map((c) => r[c]))].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";

/** Writes to ~/leadcut (or LEADCUT_DIR) and never replaces an existing file. */
export async function writeCsv(name: string, csv: string): Promise<string> {
  const dir = process.env.LEADCUT_DIR || join(homedir(), "leadcut");
  await mkdir(dir, { recursive: true });
  const base = name.toLowerCase().replace(/\.csv$/, "").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 80) || "leads";
  for (let n = 1; ; n++) {
    const path = join(dir, `${base}${n > 1 ? `-${n}` : ""}.csv`);
    try {
      await writeFile(path, "\uFEFF" + csv, { flag: "wx" }); // BOM so Excel reads å/é correctly
      return path;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}
