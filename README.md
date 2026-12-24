# D&D Campaign Tools

[![CI](https://github.com/TomMeyran/dnd-campaign-tools/actions/workflows/ci.yml/badge.svg)](https://github.com/TomMeyran/dnd-campaign-tools/actions/workflows/ci.yml)
![Node](https://img.shields.io/badge/node-%E2%89%A518-3c873a)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)
![Dependencies](https://img.shields.io/badge/runtime%20deps-2-blue)

A self-hosted toolkit for running a tabletop (D&D 5e) campaign as the Dungeon
Master: an interactive **map / atlas** with battle maps, a full **character, NPC
& monster sheet tool**, a **combat tracker**, a **rules-database editor**, and a
shared **dice roller** — one Node server, live-synced across every open browser
tab over Server-Sent Events.

This repository is a **self-contained demo**. It ships with two pre-built towns
(Millhaven and Thorngate) and 20 example NPCs, so it runs out of the box with no
configuration and no real campaign data.

> **Live demo:** `npm install && npm start`, then open <http://localhost:3000>.

## Screenshots

**Regional atlas** — searchable locations, per-town visibility, and a zoomable world map.

![Regional atlas](docs/atlas.png)

**Town map** — hex grid, household registry, and docked initiative/attacks panels for combat.

![Town map](docs/map_tool.png)

| NPC & monster tool | Database edit tool |
| :---: | :---: |
| ![NPC tool](docs/npc_tool.png) | ![Database edit tool](docs/db_edit_tool.png) |

## Features

- **Map / atlas tool** — pan-and-zoom world and town maps with a per-map hex
  grid, per-location detail views, and DM-controlled visibility (reveal houses,
  NPCs, and notes to players independently).
- **Battle maps** — tokens for players, NPCs and monster groups that move live
  for everyone; walls, doors and line of sight; light sources and a night mode;
  area effects (cones, lines, painted cells); a measuring tool and map pings.
- **Character, NPC & monster sheets** — a full 5e sheet that does the arithmetic:
  class and multiclass editor with spell-slot rules, per-class features with use
  counters that recharge on rests, conditions with their mechanics, concentration,
  equipment with containers and ammunition, and a "Choices" window for the picks
  each level brings. Monster stat blocks have clickable saves, attacks and
  repeating action lists. Every roll on a sheet is one click.
- **Players** — each player gets a private link and one player character; further
  sheets they control (a familiar, a mount) are listed as belonging to it. A
  player sees only what the DM has revealed. The server checks every permission;
  the pages only mirror it.
- **Combat tracker** — an initiative panel and an attacks panel docked in every
  tool, with monster groups, hit points and conditions kept in step for all. On
  the map the attacks panel shows the sheet's own attacks window, so spell slots
  and upcasting, Metamagic, smites, Sneak Attack, ammunition and conditions work
  there exactly as on the sheet; monsters keep light quick cards.
- **Database edit tool** — forms for custom weapons, armour, items, spells,
  classes, feats, monsters and races, plus a grid editor for the raw tables.
- **Shared dice roller** — d20 checks with advantage/disadvantage and damage
  expressions (`2d6+3`), usable from any tool, with a roll log that every tool
  shows live and that survives a restart; the DM can roll hidden.
- **Wild Magic surges** — rolled on the server from a table the DM keeps in a
  Markdown file (`wild_magic_table.md`; the bundled one is a small invented
  demo). The table never reaches a browser: a player asks, the DM approves, and
  only the one result is shown, with a follow-up button when it chains on.
- **House rules as data** — the sheet carries the author's own table rules
  (rests, hit dice, drinking, special arrowheads). They sit in a few tables in
  `npcs/npc_tool.html` and are easy to swap for your own.
- **Live sync** — the tools talk to each other over Server-Sent Events, so a
  change in one view updates the others without a refresh.

## Tech stack

- **Node.js + Express** — single unified server (`server.js`), ~100 JSON/HTML routes.
- **sql.js** — SQLite compiled to WebAssembly, so the database needs **no native
  build step** and the repo installs cleanly on any OS.
- **Vanilla JavaScript / HTML / CSS** — no front-end framework; each tool is a
  self-contained page.
- **Server-Sent Events** — cross-tool live updates with numbered events and a
  per-town replay buffer, plus a conditional-polling fallback (ETag / 304) for
  buffered connections.
- **Zero runtime dependencies beyond Express + sql.js.**

## Architecture

```
┌────────────┐   SSE (live)   ┌──────────────┐
│  Map tool  │◄──────────────►│              │
├────────────┤                │  server.js   │  Express + sql.js
│  NPC tool  │◄──────────────►│ (~100 routes)│──► map_data.db (SQLite/WASM)
├────────────┤   fetch / POST │              │
│ Dice roller│◄──────────────►│              │
└────────────┘                └──────────────┘
```

- One server serves all three tools and mediates every cross-tool message.
- The map tool is mounted at the web root so player-facing URLs stay short
  (`/nocropi.html?key=…`).
- Game state (towns, NPCs, notes, combat) lives in a single SQLite file that is
  restored on startup and written through as the DM makes changes.

## Running the demo

Requires **Node.js 18+**.

```bash
npm install        # first time only
npm start          # or: node server.js  /  double-click start.bat on Windows
```

Then open:

- DM map / atlas — <http://localhost:3000>
- DM NPC tool — <http://localhost:3000/npcs/npc_tool.html>
- DM database edit tool — <http://localhost:3000/db_edit_tool.html>

To change the port, set the `PORT` environment variable before starting.
To reset the demo data at any time, run `node create_demo_db.js`.

See [HOW_TO_RUN.txt](HOW_TO_RUN.txt) for more detail.

## Tests

```bash
npm test             # every test file in test/
npm test -- dice     # only the files whose name contains "dice"
```

About 470 tests, in two kinds:

- **Unit tests** (`test/*.test.js`) — the rules arithmetic of the sheet, the dice,
  the combat panel, map geometry, the server's own rules (permissions, the
  download gate, the write journal). The tools are single-file pages with no
  module system, so `test/helpers/source.js` lifts the named functions out of a
  page's source and runs them in a sandbox; nothing in the tools exists only for
  the tests.
- **Smoke tests** (`test/smoke.test.js`) — spawn the real server on a throwaway
  port, on a **copy** of the demo database, and assert that the pages, scripts,
  JSON APIs and seeded data all respond correctly, that server-side files are
  never served, and that a dropped event stream is replayed correctly.

Everything uses Node's built-in test runner — no extra dependencies — and leaves
the repository untouched. CI runs it on Node 18, 20, and 22 via GitHub Actions.

Three environment variables exist for testing: `CAMPAIGN_DB_FILE` (use another
database file), `CAMPAIGN_LOG_FILE` (write the log elsewhere) and
`CAMPAIGN_TEST_PORT` (a second server beside a running one).

## Optional: exposing the demo to remote players

Out of the box the server is **local only** — no tunnel is required and none is
bundled. If you want players to reach it over the internet, run any HTTP
tunnel that points at `http://localhost:3000`; the app is tunnel-agnostic and
serves player links from whatever public URL you give it. Options:

| Tool | Command | Account needed |
| --- | --- | --- |
| Cloudflare Tunnel | `cloudflared tunnel --url http://localhost:3000` | No (random `*.trycloudflare.com` URL) |
| ngrok | `ngrok http 3000` | Yes (free tier + authtoken) |
| localtunnel | `npx localtunnel --port 3000` | No |

The tunnel binary itself is **not** included in this repo — download it from its
own project. The server treats the DM as anyone connecting from `localhost` and
everyone arriving through the tunnel as a player. Optionally, tell the app its
public URL so player links use it instead of `localhost`:

```bash
curl -X POST http://localhost:3000/api/tunnel-url \
  -H "Content-Type: application/json" \
  -d "{\"url\": \"https://<your-public-url>\"}"
```

## Notes

- The demo runs locally only; there is no player-facing remote tunnel in this
  build.
- No secrets are bundled. The cookie-signing secret is generated automatically
  on first run and kept in a local, git-ignored file. Optional Discord/DM
  features stay disabled unless you provide the relevant `CAMPAIGN_*` environment
  variables.
- No rulebook text is bundled. The `subclasses` table starts empty: a sheet shows
  a subclass by name, and its feature text appears once you import your own
  (`POST /api/subclasses/import`).
- The bundled monster stat blocks (`srd-monsters.json`) include material taken
  from the System Reference Document 5.1 ("SRD 5.1") by Wizards of the Coast LLC,
  available at <https://dnd.wizards.com/resources/systems-reference-document>.
  The SRD 5.1 is licensed under the Creative Commons Attribution 4.0
  International License, available at
  <https://creativecommons.org/licenses/by/4.0/legalcode>.

## License

[MIT](LICENSE)
