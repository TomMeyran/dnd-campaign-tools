'use strict';
// The download gate (server.js): what the web server hands out, and to whom.
//
// The server serves the whole project folder, so this gate is all that stands between a
// player's browser and the database, the DM key file and the secret Wild Magic table.
// On 2026-12-22 the old gate was found to judge the raw URL: "/map_data%2Edb" walked
// straight past it. Every spelling that worked then is listed here and must be refused.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { load, scriptOf, ROOT } = require('./helpers/source');

const gate = load('server.js',
  ['WEB_ROOT', 'STATIC_ROOTS', 'STATIC_NEVER', 'STATIC_ASSET', 'STATIC_PRIVATE', 'cleanUrlPath', 'staticAllowed', 'staticTarget', 'gateVerdict'],
  { fs, path, __dirname: ROOT });
const asPlayer = url => gate.gateVerdict(url, () => false);     // someone who came in through the tunnel
const asDm = url => gate.gateVerdict(url, () => true);
const PASS = 0;
// Windows gives long file names a short alias (SPECIF~1.JS); it can be switched off per drive.
const hasShortNames = fs.existsSync(path.join(ROOT, 'SPECIF~1.JS'));
// Windows and macOS find a file whatever case its name is asked in; Linux does not.
const caseBlindDisk = fs.existsSync(path.join(ROOT, 'DICE-ROLL.JS'));

// ── reading the URL ──────────────────────────────────────────────────────────
test('a URL path is decoded into plain segments', () => {
  assert.strictEqual(gate.cleanUrlPath('/npcs/npc_tool.html'), 'npcs/npc_tool.html');
  assert.strictEqual(gate.cleanUrlPath('/map_tool/nocropi.html'), 'map_tool/nocropi.html');
  assert.strictEqual(gate.cleanUrlPath('/server%2Ejs'), 'server.js', 'percent-encoding is undone before judging');
  assert.strictEqual(gate.cleanUrlPath('/%73erver.js'), 'server.js');
  assert.strictEqual(gate.cleanUrlPath('//server.js'), 'server.js', 'doubled slashes collapse');
  assert.strictEqual(gate.cleanUrlPath(''), '');
  assert.strictEqual(gate.cleanUrlPath(null), '');
});

test('a URL that is not a plain file path is rejected outright', () => {
  const bad = {
    'a dot segment': '/npcs/../server.js',
    'an encoded dot segment': '/npcs/%2e%2e/server.js',
    'a single dot segment': '/npcs/./npc_tool.html',
    'a trailing dot (Windows drops it)': '/server.js.',
    'a trailing space (Windows drops it)': '/server.js%20',
    'an NTFS stream': '/map_data.db::$DATA',
    'a back-slash': '/npcs\\npc_tool.html',
    'an encoded back-slash': '/npcs%5Cnpc_tool.html',
    'a NUL byte': '/server.js%00.png',
    'a line break': '/a%0Ab',
    'broken percent-encoding': '/%E0%A4%A',
    'a wildcard': '/*.db',
    'a pipe': '/a|b',
    'a quote': '/a"b',
  };
  for (const [what, url] of Object.entries(bad)) assert.strictEqual(gate.cleanUrlPath(url), null, what);
});

// ── the policy ───────────────────────────────────────────────────────────────
test('server source, keys, the database, logs, scripts and notes are never served, not even to the DM', () => {
  const never = ['server.js', 'SERVER.JS', 'server.js.bak-v2', 'server.js.BACKUP_before_jpeg_serving_20260828_084919', 'showcase/server.js',
    'specificUser.js', 'wild-magic.js', 'package.json', 'package-lock.json', 'start.ps1', 'secrets.local.ps1',
    'map_tool/map_data.db', 'db backups/map_data.2026-01-01.db', 'Map_Data.DB', 'server.log', '.server.lock',
    'wild_magic_table.md', 'map tool plan.md', '.player-cookie-secret', 'npcs/.hidden/portrait.png', '.git/config',
    'node_modules/express/index.js', 'content/town.html', 'map_tool/content/town.html'];
  for (const file of never) {
    assert.strictEqual(gate.staticAllowed(file, false), false, file + ' (player)');
    assert.strictEqual(gate.staticAllowed(file, true), false, file + ' (DM)');
  }
});

test('a player gets the web assets of the tools', () => {
  const assets = ['npcs/npc_tool.html', 'npcs/npc_tool.css', 'dice-roll.js', 'combat-panel.js', 'art/link.cur',
    'npcs/portraits/mira.png', 'npcs/monsters/jpeg images/wolf.jpg', 'map_tool/maps/town.webp',
    'npcs/attachments/handout.pdf', 'art/font.woff2', 'favicon.ico'];
  for (const file of assets) assert.strictEqual(gate.staticAllowed(file, false), true, file);
});

test('a player gets nothing else: no data files, no working folders', () => {
  const dmOnly = ['srd-monsters.json', 'spell-rules-batch-01.json', 'spell-rules-homebrew.json', 'config.yml', 'cloudflared.exe', 'HOW_TO_RUN.txt',
    'db checker/monsters.json', 'learning/commented/npc_tool.html', 'monster-art/index.js', 'showcase/npcs/npc_tool.html',
    '_junk/creation.html', 'test/dice.test.js'];
  for (const file of dmOnly) {
    assert.strictEqual(gate.staticAllowed(file, false), false, file + ' (player)');
    assert.strictEqual(gate.staticAllowed(file, true), true, file + ' (the DM keeps it)');
  }
});

// ── which file would really be read ──────────────────────────────────────────
test('a request is resolved to the real file under the web root', () => {
  assert.strictEqual(gate.staticTarget('dice-roll.js'), 'dice-roll.js');
  assert.strictEqual(gate.staticTarget('npcs/npc_tool.html'), 'npcs/npc_tool.html');
  assert.strictEqual(gate.staticTarget('nocropi.html'), 'map_tool/nocropi.html', 'the map tool folder is served at the top too');
  if (caseBlindDisk) assert.strictEqual(gate.staticTarget('DICE-ROLL.JS'), 'dice-roll.js', 'the name on disk, whatever case was asked for');
  else assert.strictEqual(gate.staticTarget('DICE-ROLL.JS'), '', 'on a case-sensitive disk there is no such file');
  assert.strictEqual(gate.staticTarget('no/such/file.png'), '', 'a missing file');
});

test('a short (8.3) alias is judged by the real name behind it', { skip: !hasShortNames && 'short file names are off on this drive' }, () => {
  assert.strictEqual(gate.staticTarget('SPECIF~1.JS'), 'specificUser.js');
  assert.strictEqual(gate.staticTarget('WILD-M~1.JS'), 'wild-magic.js');
});

// ── the whole decision ───────────────────────────────────────────────────────
test('every spelling that used to leak the secret files is refused, for players and the DM alike', () => {
  const leaks = [
    '/server.js', '/server%2Ejs', '/%73erver.js', '//server.js', '/npcs/%2e%2e/server.js', '/server.js.', '/server.js%20', '/server.js::$DATA',
    '/server.js.bak-v2', '/server.js.bak%2Dv2',
    '/map_data.db', '/map_data%2Edb', '/map_data.d%62', '/map_tool/map_data%2Edb', '/map_data.db::$DATA',
    '/specificUser.js', '/specificUser%2Ejs', '/specificUser.js::$DATA',
    '/wild-magic.js', '/wild-magic%2Ejs', '/wild_magic_table.md', '/wild_magic_table%2Emd',
    '/secrets.local.ps1', '/secrets.local%2Eps1', '/start%2Eps1', '/server.log', '/server%2Elog',
    '/package.json', '/package%2Ejson', '/node_modules/express/index.js', '/node_modules%2Fexpress%2Findex.js', '/.server.lock',
  ];
  // A short alias is a way in only where the disk makes them; elsewhere it names no file at all.
  if (hasShortNames) leaks.push('/SPECIF~1.JS', '/WILD-M~1.JS');
  for (const url of leaks) {
    assert.strictEqual(asPlayer(url), 403, url + ' (player)');
    assert.strictEqual(asDm(url), 403, url + ' (DM)');
  }
});

test('the pages, scripts and styles of the tools pass for a player', () => {
  for (const url of ['/', '/npcs/npc_tool.html', '/npcs/npc_tool.css', '/dice-roll.js', '/combat-panel.js', '/nocropi.html',
    '/map_tool/map_tool.html', '/map_tool_style.css']) {
    assert.strictEqual(asPlayer(url), PASS, url);
  }
});

test('working folders and data files are refused to a player and pass for the DM', () => {
  for (const url of ['/srd-monsters.json', '/spell-rules-homebrew.json', '/db%20checker/monsters.json', '/showcase/npcs/npc_tool.html',
    '/learning/commented/npc_tool.html', '/test/dice.test.js', '/HOW_TO_RUN.txt']) {
    assert.strictEqual(asPlayer(url), 403, url + ' (player)');
    assert.strictEqual(asDm(url), PASS, url + ' (DM)');
  }
});

test('a missing file is judged by its name, so a refusal never tells "exists" from "missing"', () => {
  assert.strictEqual(asPlayer('/npcs/portraits/no-such-portrait.png'), PASS, 'goes on to an ordinary 404');
  assert.strictEqual(asPlayer('/old/copy-of-map_data.db'), 403);
  assert.strictEqual(asDm('/old/copy-of-map_data.db'), 403);
});

test('API routes pass, unless the path tries to climb out of /api/', () => {
  assert.strictEqual(asPlayer('/api/npc-sheets'), PASS);
  assert.strictEqual(asPlayer('/api/town/My%20Town'), PASS, 'an encoded space is an ordinary route parameter');
  assert.strictEqual(asPlayer('/api/../server.js'), 403);
  assert.strictEqual(asPlayer('/api/%2e%2e/server.js'), 403);
  assert.strictEqual(asPlayer('/api/x/%2E%2E%5Cserver.js'), 403);
  assert.strictEqual(asPlayer('/api/%E0%A4%A'), 400, 'broken percent-encoding is a bad request');
});

test('the role is only looked up when a file is at stake', () => {
  let asked = 0;
  const role = () => { asked++; return false; };
  gate.gateVerdict('/', role);
  gate.gateVerdict('/api/npc-sheets', role);
  gate.gateVerdict('/npcs/../server.js', role);
  assert.strictEqual(asked, 0);
  gate.gateVerdict('/dice-roll.js', role);
  assert.strictEqual(asked, 1);
});

// ── wiring ───────────────────────────────────────────────────────────────────
test('the gate is installed before anything is served from disk', () => {
  const src = scriptOf('server.js');
  const gateAt = src.indexOf('gateVerdict(req.path');
  const firstStatic = src.indexOf('express.static(');
  assert.ok(gateAt > 0, 'the gate middleware is there');
  assert.ok(firstStatic > 0, 'the static handlers are there');
  assert.ok(gateAt < firstStatic, 'the gate comes first');
  assert.ok(!/res\.sendFile\(|res\.download\(/.test(src), 'no route sends a file around the gate');
});
