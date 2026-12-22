# leadcut-mcp

- Business data: Overture Maps parquet on S3 through DuckDB. Releases are deleted after a while, so `placesSource()` looks up the newest one. Don't pin it.
- Not Overpass: its main public server is often full and says it is not for automated use (checked 2026-12-22).
- Sites that drop the connection are blocking bots. Report it; don't disguise the crawler.
- `src/robots.ts` and `src/fetch.ts` are copied from seo-mcp. Port security fixes to both.
- Version lives in package.json, server.json, gemini-extension.json, plugin/.mcp.json and plugin/.claude-plugin/plugin.json.
