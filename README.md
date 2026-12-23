# leadcut-mcp
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-cancelyoursaas-leadcut-mcp-ca9f63a6/badge.svg)](https://www.tensorblock.co/mcp/servers/github-cancelyoursaas-leadcut-mcp-ca9f63a6)


An MCP server that lets your AI find local and small businesses to contact, with a source for every email.

Ask for *"30 independent dentists in Austin with an old website"* and your agent searches open map data, reads each company's own site, and saves a CSV with company, person, role, email, phone and a reason to get in touch.

No account and no API key. It runs on your computer.

## Install

Claude Code:

```bash
claude mcp add leadcut -- npx -y @cancelyoursaas/leadcut-mcp
```

Any MCP client (JSON config):

```json
{ "mcpServers": { "leadcut": { "command": "npx", "args": ["-y", "@cancelyoursaas/leadcut-mcp"] } } }
```

Needs Node.js 22.19 or newer.

## Tools

| Tool | What it does |
|---|---|
| `find_businesses` | Businesses by type and place: name, category, website, phone, address. The first search takes about 15-40 seconds. |
| `research_leads` | Reads up to 15 company sites at a time: emails with their source page, text for finding the right person, and facts such as copyright year and mobile support. |
| `save_leads` | Saves a CSV in `~/leadcut` (change it with `LEADCUT_DIR`). Never overwrites a file. |

## What to expect

- We tried it on 60 companies in December 2026: dentists in Austin, plumbers in Malmö and Lyon, and accountants in Leeds. It found an email for 39 of them.
- Most of those are shared inboxes such as `info@`, not the owner's own address.
- Emails are never guessed. Each is marked `found_on_site`, or `listed` when it only appears in the map data and may be old.
- It checks that an email's domain accepts mail. It can't tell whether that exact mailbox exists.
- It suits local and small businesses. It is not a database of employees at large companies.

## How it reads websites

It follows robots.txt, reads at most five pages per company, and identifies itself as `LeadcutBot`. Sites that refuse it are reported as unreachable.

Leadcut never sends email. Rules for contacting businesses differ by country, so check yours before you send, and let people opt out.

## Data

Business data comes from [Overture Maps Foundation](https://overturemaps.org) (CDLA Permissive 2.0 and Apache 2.0 sources). Place lookup uses Nominatim, © OpenStreetMap contributors (ODbL).

## License

MIT
