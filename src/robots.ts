/** Minimal RFC 9309 robots.txt: UA groups, longest-match allow/disallow, * and $ wildcards. */

export type RobotsGroup = { agents: string[]; rules: Array<{ allow: boolean; path: string }> };
export type Robots = { groups: RobotsGroup[]; sitemaps: string[] };

export function parseRobots(txt: string): Robots {
  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];
  let cur: RobotsGroup | null = null;
  let lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === "user-agent") {
      if (!cur || !lastWasAgent) {
        cur = { agents: [], rules: [] };
        groups.push(cur);
      }
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (field === "sitemap") sitemaps.push(value);
    else if (cur && (field === "allow" || field === "disallow")) {
      // "Disallow:" (empty) means allow everything — no rule needed.
      if (value) cur.rules.push({ allow: field === "allow", path: value });
    }
  }
  return { groups, sitemaps };
}

function groupFor(robots: Robots, ua: string): RobotsGroup | null {
  const u = ua.toLowerCase();
  const specific = robots.groups.filter((g) => g.agents.some((a) => a !== "*" && a === u));
  if (specific.length) return { agents: [u], rules: specific.flatMap((g) => g.rules) };
  const star = robots.groups.filter((g) => g.agents.includes("*"));
  return star.length ? { agents: ["*"], rules: star.flatMap((g) => g.rules) } : null;
}

/**
 * robots.txt path match: `*` = any run of chars, trailing `$` = end anchor, otherwise prefix match.
 * Greedy two-pointer glob (O(n·m) worst case, no backtracking blow-up like a regex built from user input).
 */
export function globMatch(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const p = anchored ? pattern.slice(0, -1) : pattern;
  let pi = 0, si = 0, star = -1, mark = 0;
  while (si < path.length) {
    if (pi < p.length && p[pi] === "*") {
      star = pi++;
      mark = si;
    } else if (pi < p.length && p[pi] === path[si]) {
      pi++;
      si++;
    } else if (pi === p.length && !anchored) {
      return true; // pattern consumed: prefix match
    } else if (star >= 0) {
      pi = star + 1;
      si = ++mark;
    } else return false;
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}

export function isAllowed(robots: Robots, ua: string, pathWithQuery: string): boolean {
  const g = groupFor(robots, ua);
  if (!g) return true;
  let best: { allow: boolean; len: number } | null = null;
  for (const r of g.rules) {
    if (!globMatch(r.path, pathWithQuery)) continue;
    const len = r.path.length;
    // Longest match wins; on tie, allow wins.
    if (!best || len > best.len || (len === best.len && r.allow)) best = { allow: r.allow, len };
  }
  return best ? best.allow : true;
}

/** Which group (if any) addresses this bot by name — distinguishes "explicitly blocked" from "caught by *". */
export function namedGroup(robots: Robots, ua: string) {
  const u = ua.toLowerCase();
  return robots.groups.some((g) => g.agents.some((a) => a !== "*" && a === u));
}
