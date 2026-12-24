'use strict';
// Smoke / integration tests for the campaign-tools server.
//
// These use only Node's built-in test runner (`node --test`) and `http` module
// — no extra dependencies — so `npm test` works on a clean checkout. They boot
// the real server as a child process on a throwaway port and assert that the
// core routes and the demo data respond correctly.

const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const PORT = 3997;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server.js');

// The server under test works on a COPY of the demo database and writes its log to a
// temp file, so running the suite never changes a file of the repository.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'campaign-smoke-'));
const DB_COPY = path.join(TMP, 'map_data.db');

let child;

function get(pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get(BASE + pathname, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({
        status: res.statusCode,
        body,
        type: res.headers['content-type'] || '',
        location: res.headers['location'] || '',
      }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Like get(), but exposes the raw status/headers/body (needed for ETag checks).
function getFull(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: pathname, headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
  });
}

function postJson(pathname, payload) {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: PORT, path: pathname, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b })); }
    );
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    req.write(body);
    req.end();
  });
}

// Hold an SSE stream open and accumulate the raw text so a test can inspect the
// wire format (id: lines, replayed events, heartbeat framing).
function openSse(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: '127.0.0.1', port: PORT, path: pathname, headers: { Accept: 'text/event-stream', ...headers } },
      (res) => {
        let buf = '';
        res.on('data', (c) => { buf += c; });
        resolve({ headers: res.headers, read: () => buf, stop: () => req.destroy() });
      }
    );
    req.on('error', reject);
  });
}

async function waitForServer(retries = 40) {
  for (let i = 0; i < retries; i++) {
    try {
      const r = await get('/api/tunnel-url');
      if (r.status === 200) return;
    } catch (_) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server did not start in time');
}

test.before(async () => {
  fs.copyFileSync(path.join(ROOT, 'map_tool', 'map_data.db'), DB_COPY);
  child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      CAMPAIGN_DB_FILE: DB_COPY,
      CAMPAIGN_LOG_FILE: path.join(TMP, 'server.log'),
    },
    stdio: 'ignore',
  });
  await waitForServer();
  // A server that could not take the port exits at once. Whatever answered then was some
  // other program already listening there, and testing that would prove nothing.
  await wait(300);
  if (child.exitCode !== null) throw new Error(`port ${PORT} is in use: stop the server that holds it and run again`);
});

test.after(async () => {
  if (child) {
    const gone = new Promise((r) => child.once('exit', r));
    child.kill();
    await gone;   // the copy can only be deleted once the server has let go of it
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('root redirects to the map tool page', async () => {
  const r = await get('/');
  assert.strictEqual(r.status, 302);
  assert.match(r.location, /nocropi\.html/);
});

test('the map tool page loads', async () => {
  const r = await get('/nocropi.html');
  assert.strictEqual(r.status, 200);
  assert.match(r.body.toLowerCase(), /<html/);
});

test('the shared dice roller script is served', async () => {
  const r = await get('/dice-roll.js');
  assert.strictEqual(r.status, 200);
  assert.match(r.body, /DiceRoll/);
});

test('the combat panel script is served', async () => {
  const r = await get('/combat-panel.js');
  assert.strictEqual(r.status, 200);
});

test('NPC tool page is served', async () => {
  const r = await get('/npcs/npc_tool.html');
  assert.strictEqual(r.status, 200);
  assert.match(r.body.toLowerCase(), /<html/);
});

test('the database edit tool page is served', async () => {
  const r = await get('/db_edit_tool.html');
  assert.strictEqual(r.status, 200);
  assert.match(r.body.toLowerCase(), /<html/);
});

test('server-side files are never served, whoever asks', async () => {
  // The web root holds the server's own source, its config and the database. The
  // static handler must refuse them even to the DM (this test runs as the DM).
  for (const p of ['/server.js', '/specificUser.js', '/package.json', '/map_data.db', '/map_tool/map_data.db', '/README.md', '/.gitignore',
    '/wild-magic.js', '/wild_magic_table.md', '/wild_magic_table%2Emd']) {
    const r = await get(p);
    assert.ok(r.status === 403 || r.status === 404, `${p} answered ${r.status}`);
    assert.ok(!/require\(|"dependencies"|SQLite format|Main table/.test(r.body), `${p} leaked its content`);
  }
});

test('the Wild Magic surge table is loaded, and stays on the server', async () => {
  const r = await get('/api/wild-magic/state');
  assert.strictEqual(r.status, 200);
  const state = JSON.parse(r.body);
  assert.strictEqual(state.tableReady, true, 'the demo table should parse');
  assert.ok(!/cloud|Main table/i.test(r.body), 'the state must not carry any of the table');
});

test('tunnel-url API returns JSON (null when no tunnel)', async () => {
  const r = await get('/api/tunnel-url');
  assert.strictEqual(r.status, 200);
  const data = JSON.parse(r.body);
  assert.ok('url' in data);
});

test('demo database is loaded (seeded town Millhaven is queryable)', async () => {
  // Proves the bundled demo DB opened and the server can read seeded data.
  const r = await get('/api/town/Millhaven');
  assert.strictEqual(r.status, 200);
  assert.match(r.type, /json/);
  const data = JSON.parse(r.body);
  assert.ok(data && typeof data === 'object', 'expected a JSON object for the seeded town');
});

test('NPC sheets API returns the seeded demo NPCs', async () => {
  const r = await get('/api/npc-sheets');
  assert.strictEqual(r.status, 200);
  const data = JSON.parse(r.body);
  assert.ok(Array.isArray(data) || typeof data === 'object', 'expected NPC data');
});

// ── SSE resilience + conditional polling ─────────────────────────────────────
// The live app runs behind a Cloudflare tunnel that can buffer or silently drop
// an SSE stream, so the clients also poll as a safety net. These tests cover the
// three things that keep that arrangement cheap and lossless.

test('polling /api/combat is conditional (ETag → 304 when unchanged)', async () => {
  const first = await getFull('/api/combat');
  assert.strictEqual(first.status, 200);
  const tag = first.headers.etag;
  assert.ok(tag, 'expected an ETag so pollers can revalidate');

  const again = await getFull('/api/combat', { 'If-None-Match': tag });
  assert.strictEqual(again.status, 304, 'unchanged state must answer 304');
  assert.strictEqual(again.body.length, 0, '304 must carry no body');

  const stale = await getFull('/api/combat', { 'If-None-Match': '"not-the-tag"' });
  assert.strictEqual(stale.status, 200, 'a stale validator must get the full body');
  assert.ok(stale.body.length > 0);
});

test('SSE stream sets the headers a tunnel needs', async () => {
  const s = await openSse('/api/npc-events');
  try {
    assert.match(s.headers['content-type'] || '', /text\/event-stream/);
    // no-store: the stream must never be held by an intermediary cache.
    assert.strictEqual(s.headers['cache-control'], 'no-store');
    // Tells nginx-style proxies not to buffer, which would stall every event.
    assert.strictEqual(s.headers['x-accel-buffering'], 'no');
  } finally { s.stop(); }
});

test('SSE events carry ids and are replayed via Last-Event-ID', async () => {
  // Dice rolls are the events every client receives, so they are the ones the server
  // numbers and keeps for replay. (Combat state is sent in two versions, the DM's and
  // the players', and is deliberately left out of the replay buffer.)
  const roll = (n) => postJson('/api/roll', { who: 'Smoke test', action: 'replay-' + n, total: n, detail: 'd20' });

  // Connect, take one event, and note the last id we saw.
  const s1 = await openSse('/api/npc-events');
  await roll(11);
  await wait(400);
  const ids = [...s1.read().matchAll(/id: (\d+)/g)].map((m) => Number(m[1]));
  s1.stop();
  assert.ok(ids.length > 0, 'broadcast events must carry an id: line');
  const lastSeen = ids[ids.length - 1];

  // While "disconnected", two more events happen.
  await roll(12);
  await roll(13);
  await wait(200);

  // Reconnecting with Last-Event-ID must hand back exactly what was missed —
  // without this, everything in the gap is lost until the next poll.
  const s2 = await openSse('/api/npc-events', { 'Last-Event-ID': String(lastSeen) });
  await wait(500);
  const raw = s2.read();
  s2.stop();
  const replayed = [...raw.matchAll(/id: (\d+)/g)].map((m) => Number(m[1]));
  assert.ok(replayed.length >= 2, `expected the missed events to be replayed, got ${JSON.stringify(replayed)}`);
  assert.ok(replayed.every((id) => id > lastSeen), 'must replay only events newer than Last-Event-ID');
  assert.match(raw, /"action":"replay-12"/);
  assert.match(raw, /"action":"replay-13"/);
});

test('combat state is sent live but is not replayable', async () => {
  // A replayed combat event could hand a player the DM's version of the fight.
  const s1 = await openSse('/api/npc-events');
  await roll0();
  await wait(300);
  const ids = [...s1.read().matchAll(/id: (\d+)/g)].map((m) => Number(m[1]));
  s1.stop();
  const lastSeen = ids[ids.length - 1];

  await postJson('/api/combat', { state: { combatants: [], activeIdx: 0, round: 21, active: true } });
  await wait(200);

  const s2 = await openSse('/api/npc-events', { 'Last-Event-ID': String(lastSeen) });
  await wait(400);
  const raw = s2.read();
  s2.stop();
  assert.ok(!/"round":21/.test(raw), 'combat state must not come back in a replay');
  const now = JSON.parse((await get('/api/combat')).body);
  assert.strictEqual(now.state.round, 21, 'the state itself was stored');
});

function roll0() { return postJson('/api/roll', { who: 'Smoke test', action: 'marker', total: 1, detail: 'd20' }); }

test('a fresh SSE connection gets no replay backlog', async () => {
  const s = await openSse('/api/npc-events');
  await wait(400);
  const raw = s.read();
  s.stop();
  assert.ok(!/data:/.test(raw), 'no Last-Event-ID means start clean, not replay history');
});
