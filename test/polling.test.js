'use strict';
// The once-a-second safety-net polls — a player's map tab, sheet tab and atlas tab — and the
// server helper that lets an idle poll cost almost nothing.
//
// The rule is the same in all three pages: a pass sends the tag of the last full answer
// (If-None-Match) ONLY while the page still shows exactly what that answer carried. The server
// then says 304 with no body, and skipping is exact: the same answer would have found nothing
// to do. In every other case the pass fetches the whole state, as it always did.
//
// The real functions run against a fake page and a fake server that tags its answers the way
// the real one does (a hash of the body).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { load, plain, scriptOf } = require('./helpers/source');

const clone = value => JSON.parse(JSON.stringify(value));
const settle = () => new Promise(resolve => setImmediate(resolve));

// One URL of a fake server. `payload` is what it holds now; the test changes it, or switches
// the server to an error (`status`), to no connection (`down`) or to answers without a tag (`etag`).
function fakeServer(payload) {
  const s = { payload, asked: [], parsed: 0, status: 200, down: false, etag: true };
  const tagOf = body => '"' + crypto.createHash('sha1').update(body).digest('hex').slice(0, 16) + '"';
  s.fetch = async (url, opts = {}) => {
    const sent = (opts.headers && opts.headers['If-None-Match']) || '';
    s.asked.push({ url, conditional: !!sent });
    if (s.down) throw new TypeError('Failed to fetch');
    if (s.status !== 200) return { ok: false, status: s.status, headers: { get: () => null }, json: async () => ({ error: 'refused' }) };
    const body = JSON.stringify(s.payload), tag = tagOf(body);
    if (s.etag && sent === tag) return { ok: false, status: 304, headers: { get: () => tag }, json: async () => { throw new Error('a 304 has no body'); } };
    return { ok: true, status: 200, headers: { get: name => (s.etag && name === 'ETag' ? tag : null) }, json: async () => { s.parsed++; return JSON.parse(body); } };
  };
  s.kinds = () => s.asked.map(a => (a.conditional ? 'if-changed' : 'full'));   // what each pass asked for
  return s;
}

// ─── the server: jsonIfChanged ──────────────────────────────────────────────────────────────
const { jsonIfChanged } = load('server.js', ['jsonIfChanged'], { crypto });

// One request for `payload`; `held` is the If-None-Match header the asker sends (if any),
// `browserMayKeep` the route's choice to let the browser keep the answer.
function ask(payload, held, browserMayKeep) {
  const res = {
    headers: {}, statusCode: 200, body: undefined,
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    type(t) { this.headers['Content-Type'] = t; return this; },
    send(body) { this.body = body; return this; },
    end() { return this; },
  };
  jsonIfChanged({ headers: held === undefined ? {} : { 'if-none-match': held } }, res, payload, browserMayKeep);
  return res;
}

test('server: a first request gets the whole answer and a tag, and the no-store rule is left alone', () => {
  const res = ask({ town: 'Testville', houses: 3 });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(JSON.parse(res.body), { town: 'Testville', houses: 3 });
  assert.match(res.headers.ETag, /^"[0-9a-f]{16}"$/);
  assert.strictEqual(res.headers['Cache-Control'], undefined,
    'every /api/ answer is already no-store: nothing of the game is left on a player\'s disk');
});

test('server: an answer a page re-reads with a plain fetch may be kept by the browser and re-checked', () => {
  const res = ask({ round: 2 }, undefined, true);
  assert.strictEqual(res.headers['Cache-Control'], 'private, no-cache');
  assert.strictEqual(ask({ round: 2 }, res.headers.ETag, true).statusCode, 304);
});

test('server: naming the tag of an unchanged answer gets 304 and no body', () => {
  const tag = ask({ hp: 12 }).headers.ETag;
  const res = ask({ hp: 12 }, tag);
  assert.strictEqual(res.statusCode, 304);
  assert.strictEqual(res.body, undefined);
  assert.strictEqual(res.headers.ETag, tag, 'the 304 names the tag again');
});

test('server: a tag a proxy marked weak, or one in a list, still counts', () => {
  const tag = ask({ hp: 12 }).headers.ETag;
  assert.strictEqual(ask({ hp: 12 }, 'W/' + tag).statusCode, 304);
  assert.strictEqual(ask({ hp: 12 }, '"0000000000000000", W/' + tag).statusCode, 304);
  assert.strictEqual(ask({ hp: 12 }, '"0000000000000000" , ' + tag).statusCode, 304);
});

test('server: a changed answer, another tag or no tag gets the whole answer', () => {
  const tag = ask({ hp: 12 }).headers.ETag;
  const changed = ask({ hp: 11 }, tag);
  assert.strictEqual(changed.statusCode, 200);
  assert.deepStrictEqual(JSON.parse(changed.body), { hp: 11 });
  assert.notStrictEqual(changed.headers.ETag, tag);
  assert.strictEqual(ask({ hp: 12 }, '"0000000000000000"').statusCode, 200);
  assert.strictEqual(ask({ hp: 12 }, '').statusCode, 200);
  assert.strictEqual(ask({ hp: 12 }, tag.slice(1, -1)).statusCode, 200, 'a tag without its quotes is another tag');
});

test('server: every route a page polls each second answers through jsonIfChanged', () => {
  // A browser poll that names a tag also says "Cache-Control: no-cache", which makes
  // Express's own res.json() ignore the tag and send everything. Only jsonIfChanged
  // compares the tag itself, so a polled route that goes back to res.json() would
  // silently cost the whole state every second again.
  const source = scriptOf('server.js');
  for (const route of ['/api/town/:town', '/api/npc-sheet/:id', '/api/region/:region', '/api/combat']) {
    const at = source.indexOf("app.get('" + route + "'");
    assert.ok(at >= 0, 'no route ' + route);
    const handler = source.slice(at, source.indexOf('\n});', at));
    assert.ok(handler.includes('jsonIfChanged(req, res,'), route + ' does not answer through jsonIfChanged');
    // Only an answer that is the DM's alone may stay plain: the DM's pages have no poller.
    const plainAnswers = handler.match(/\bres\.json\(\{[^]*?\}\);/g) || [];
    assert.ok(plainAnswers.every(answer => /isDM:\s*true\b/.test(answer)),
      route + ' still sends a plain res.json() answer that a player can get');
    // Only the combat state may be kept by the browser: the sheet re-reads it with a plain
    // fetch(). The town, the sheets and the atlas stay no-store.
    assert.strictEqual(handler.includes('}, true);'), route === '/api/combat',
      route + (route === '/api/combat' ? ' must let the browser keep its answer' : ' must not let the browser keep its answer'));
  }
});

// ─── the character sheet: npcPollTick ───────────────────────────────────────────────────────
function sheetPage({ isDM = false } = {}) {
  const sheet = { npcId: 'sir_pollalot', name: 'Sir Pollalot', type: 'character', hp: 10 };
  const server = fakeServer({ isDM: false, canEdit: true, sheet });
  const g = {
    fetch: server.fetch, IS_DM: isDM, currentNpcId: 'sir_pollalot',
    _lastSheetSig: '', _sheetEtag: '', _sheetEtagSig: null, _npcPollTimer: null,
    applied: [], busy: false, timers: [],
    // like the real one: refuses while the page is mid-save, marks the sheet as seen when it applies
    applyRemoteSheet: s => { if (g.busy) return false; g.applied.push(clone(s)); g._lastSheetSig = JSON.stringify(s); return true; },
    setTimeout: (fn, ms) => { g.timers.push({ fn, ms }); return g.timers.length; },
  };
  const fn = load('npcs/npc_tool.html', ['NPC_POLL_MS', 'npcPollTick', 'npcResync', 'startNpcPolling'], g);
  return { g, fn, server };
}

test('sheet: the first pass fetches the open sheet and applies it', async () => {
  const { g, fn, server } = sheetPage();
  await fn.npcPollTick();
  assert.deepStrictEqual(server.kinds(), ['full']);
  assert.strictEqual(server.asked[0].url, '/api/npc-sheet/sir_pollalot');
  assert.deepStrictEqual(g.applied.map(s => s.hp), [10]);
});

test('sheet: an idle pass asks "only if changed", and a 304 applies nothing', async () => {
  const { g, fn, server } = sheetPage();
  await fn.npcPollTick(); await fn.npcPollTick(); await fn.npcPollTick();
  assert.deepStrictEqual(server.kinds(), ['full', 'if-changed', 'if-changed']);
  assert.strictEqual(server.parsed, 1, 'only the first answer had a body to read');
  assert.strictEqual(g.applied.length, 1);
});

test('sheet: a change by the DM is fetched once, applied once, and the poll is idle again', async () => {
  const { g, fn, server } = sheetPage();
  await fn.npcPollTick(); await fn.npcPollTick();
  server.payload.sheet.hp = 77;
  await fn.npcPollTick(); await fn.npcPollTick(); await fn.npcPollTick();
  assert.deepStrictEqual(g.applied.map(s => s.hp), [10, 77]);
  assert.strictEqual(server.parsed, 2);
  assert.deepStrictEqual(server.kinds().slice(-2), ['if-changed', 'if-changed']);
});

test('sheet: while the page is mid-save the remote sheet waits, and every pass fetches it again', async () => {
  const { g, fn, server } = sheetPage();
  await fn.npcPollTick(); await fn.npcPollTick();
  g.busy = true;                              // a save is travelling: applyRemoteSheet refuses
  server.payload.sheet.hp = 55;
  await fn.npcPollTick();                     // learns of the change, cannot apply it
  await fn.npcPollTick();                     // must NOT say "only if changed": nothing was applied
  assert.deepStrictEqual(server.kinds().slice(-1), ['full']);
  assert.deepStrictEqual(g.applied.map(s => s.hp), [10]);
  g.busy = false;
  await fn.npcPollTick();
  assert.deepStrictEqual(g.applied.map(s => s.hp), [10, 55], 'applied as soon as the save is over');
  await fn.npcPollTick();
  assert.deepStrictEqual(server.kinds().slice(-1), ['if-changed']);
});

test('sheet: a sheet the event stream already applied makes the next pass a full one', async () => {
  const { g, fn, server } = sheetPage();
  await fn.npcPollTick(); await fn.npcPollTick();
  server.payload.sheet.hp = 33;
  g.applyRemoteSheet(clone(server.payload.sheet));        // the push arrived before the poll
  await fn.npcPollTick();
  assert.deepStrictEqual(server.kinds().slice(-1), ['full'], 'the tag on file is of an older sheet');
  assert.deepStrictEqual(g.applied.map(s => s.hp), [10, 33], 'the same sheet is not applied twice');
  await fn.npcPollTick();
  assert.deepStrictEqual(server.kinds().slice(-1), ['if-changed']);
});

test('sheet: no open sheet, nothing asked', async () => {
  const { g, fn, server } = sheetPage();
  g.currentNpcId = '';
  await fn.npcPollTick();
  assert.strictEqual(server.asked.length, 0);
});

test('sheet: an error answer or a lost connection is ignored, and the poll recovers', async () => {
  const { g, fn, server } = sheetPage();
  await fn.npcPollTick();
  server.status = 500;
  await fn.npcPollTick();
  server.status = 200; server.down = true;
  await fn.npcPollTick();                     // must not throw
  server.down = false; server.payload.sheet.hp = 9;
  await fn.npcPollTick();
  assert.deepStrictEqual(g.applied.map(s => s.hp), [10, 9]);
});

test('sheet: a server that sends no tag gets the old behaviour, the whole sheet on every pass', async () => {
  const { g, fn, server } = sheetPage();
  server.etag = false;
  await fn.npcPollTick(); await fn.npcPollTick(); await fn.npcPollTick();
  assert.deepStrictEqual(server.kinds(), ['full', 'full', 'full']);
  assert.strictEqual(g.applied.length, 1, 'an unchanged sheet is still applied only once');
});

test('sheet: "Sync players" fetches without a tag and applies again', async () => {
  const { g, fn, server } = sheetPage();
  await fn.npcPollTick(); await fn.npcPollTick();
  await fn.npcResync();
  assert.deepStrictEqual(server.kinds().slice(-1), ['full']);
  assert.strictEqual(g.applied.length, 2, 'applied again although nothing changed');
  await fn.npcPollTick();
  assert.deepStrictEqual(server.kinds().slice(-1), ['if-changed']);
});

test('sheet: the poller runs for players only, one pass a second', async () => {
  const dm = sheetPage({ isDM: true });
  dm.fn.startNpcPolling();
  assert.strictEqual(dm.g.timers.length, 0, 'the DM has no poller');

  const { g, fn, server } = sheetPage();
  fn.startNpcPolling();
  assert.deepStrictEqual(g.timers.map(t => t.ms), [1000]);
  await g.timers.shift().fn();                // the timer fires
  assert.deepStrictEqual(server.kinds(), ['full']);
  assert.deepStrictEqual(g.timers.map(t => t.ms), [1000], 'the next pass is scheduled');
});

// ─── the town map: _pollTickNow ─────────────────────────────────────────────────────────────
const town = () => ({
  isDM: false,
  playerVis: { houses: { h1: true }, npcs: {} }, npcEdits: {}, npcSchema: {},
  npcPlayerNotes: { n1: 'a note' }, npcImages: {},
  locPositions: { tavern: { x: 0.2, y: 0.3 } },
  content: {
    households: [{ id: 'h1', name: 'Testalot House', npcs: [{ name: 'Sir Testalot' }] }],
    extraMaps: [{ url: '/maps/cellar.png', households: [], townLocations: [], playerVis: {}, housePositions: {}, locPositions: { crate: { x: 0.5, y: 0.5 } } }],
  },
});

// A player's map tab that has just loaded the town the server holds.
function mapPage({ isDM = false } = {}) {
  const server = fakeServer(town());
  const shown = town();
  const positionsOf = data => (g.activeMapIndex === 0 ? data.locPositions : data.content.extraMaps[g.activeMapIndex - 1].locPositions);
  const g = {
    fetch: server.fetch, IS_DM: isDM, TOWN_SLUG_API: 'testville', activeMapIndex: 0,
    serverState: { playerVis: shown.playerVis, npcEdits: shown.npcEdits, npcSchema: shown.npcSchema, locPositions: shown.locPositions },
    playerVisibility: shown.playerVis, npcPlayerNotes: shown.npcPlayerNotes, npcImages: {},
    HOUSEHOLDS: shown.content.households, EXTRA_MAPS: shown.content.extraMaps, LOC_MAP: clone(shown.locPositions),
    rebuilds: 0, syncs: 0, noteCards: 0, contentApplied: 0, timers: [],
    applyTownContentFromDB: content => { g.contentApplied++; g.HOUSEHOLDS = content.households; g.EXTRA_MAPS = content.extraMaps; },
    rebuildContent: () => { g.rebuilds++; },
    syncActiveMapPositions: data => { g.syncs++; g.LOC_MAP = clone(positionsOf(data)); },
    updateNpcPlayerNoteCards: () => { g.noteCards++; },
    setTimeout: (fn, ms) => { g.timers.push({ fn, ms }); return g.timers.length; },
  };
  const fn = load('map_tool/map_tool.html',
    ['_poll', 'POLL_MS', 'contentSig', 'activeLocPositionsOf', 'mapResync', 'startPlayerPolling', '_pollTickNow'], g);
  fn.startPlayerPolling();                    // sets the baselines from what the page shows
  const pass = async () => { await g.timers.shift().fn(); };   // the timer fires: one pass, the next one scheduled
  const drawn = () => ({ rebuilds: g.rebuilds, syncs: g.syncs, noteCards: g.noteCards });
  return { g, fn, server, pass, drawn };
}

test('map: the first pass fetches the whole town and, with nothing new, redraws nothing', async () => {
  const { g, server, pass, drawn } = mapPage();
  await pass();
  assert.deepStrictEqual(server.kinds(), ['full']);
  assert.strictEqual(server.asked[0].url, '/api/town/testville');
  assert.deepStrictEqual(drawn(), { rebuilds: 0, syncs: 0, noteCards: 0 });
  assert.deepStrictEqual(g.timers.map(t => t.ms), [1000], 'the next pass is one second away');
});

test('map: an idle pass asks "only if changed", and a 304 reads and redraws nothing', async () => {
  const { server, pass, drawn } = mapPage();
  await pass(); await pass(); await pass(); await pass();
  assert.deepStrictEqual(server.kinds(), ['full', 'if-changed', 'if-changed', 'if-changed']);
  assert.strictEqual(server.parsed, 1, 'only the first answer had a body to read');
  assert.deepStrictEqual(drawn(), { rebuilds: 0, syncs: 0, noteCards: 0 });
});

test('map: a visibility change is fetched once, redraws once, and the poll is idle again', async () => {
  const { g, server, pass, drawn } = mapPage();
  await pass(); await pass();
  server.payload.playerVis.houses.h2 = true;
  await pass(); await pass(); await pass();
  assert.strictEqual(server.parsed, 2);
  assert.strictEqual(g.serverState.playerVis.houses.h2, true);
  assert.strictEqual(g.playerVisibility.houses.h2, true);
  assert.deepStrictEqual(drawn(), { rebuilds: 1, syncs: 0, noteCards: 0 });
  assert.deepStrictEqual(server.kinds().slice(-2), ['if-changed', 'if-changed']);
});

test('map: a moved token is synced without a rebuild', async () => {
  const { g, server, pass, drawn } = mapPage();
  await pass(); await pass();
  server.payload.locPositions.tavern.x = 0.9;
  await pass(); await pass();
  assert.strictEqual(g.serverState.locPositions.tavern.x, 0.9);
  assert.deepStrictEqual(plain(g.LOC_MAP), { tavern: { x: 0.9, y: 0.3 } });
  assert.deepStrictEqual(drawn(), { rebuilds: 0, syncs: 1, noteCards: 1 });
  assert.strictEqual(server.parsed, 2);
});

test('map: a new player note refreshes the note cards only', async () => {
  const { g, server, pass, drawn } = mapPage();
  await pass(); await pass();
  server.payload.npcPlayerNotes.n2 = 'another note';
  await pass(); await pass();
  assert.deepStrictEqual(plain(g.npcPlayerNotes), { n1: 'a note', n2: 'another note' });
  assert.deepStrictEqual(drawn(), { rebuilds: 0, syncs: 0, noteCards: 1 });
});

test('map: new content is taken in and rebuilt', async () => {
  const { g, server, pass, drawn } = mapPage();
  await pass(); await pass();
  server.payload.content.households.push({ id: 'h2', name: 'Second House', npcs: [] });
  await pass(); await pass();
  assert.strictEqual(g.contentApplied, 1);
  assert.strictEqual(g.HOUSEHOLDS.length, 2);
  assert.deepStrictEqual(drawn(), { rebuilds: 1, syncs: 0, noteCards: 0 });
  assert.deepStrictEqual(server.kinds().slice(-1), ['if-changed']);
});

test('map: a change the event stream already applied makes the next pass a full one', async () => {
  const { g, fn, server, pass, drawn } = mapPage();
  await pass(); await pass();
  // the push: the server holds the new visibility, the page applied it and moved its baseline
  server.payload.playerVis.houses.h2 = true;
  g.serverState.playerVis = clone(server.payload.playerVis);
  fn._poll.visJson = JSON.stringify({ pv: g.serverState.playerVis, ne: g.serverState.npcEdits, ns: g.serverState.npcSchema });
  await pass();
  assert.deepStrictEqual(server.kinds().slice(-1), ['full'], 'the tag on file is of an older state');
  assert.deepStrictEqual(drawn(), { rebuilds: 0, syncs: 0, noteCards: 0 }, 'nothing left to apply');
  await pass();
  assert.deepStrictEqual(server.kinds().slice(-1), ['if-changed']);
});

test('map: "Sync players" fetches everything and applies it again, tag or no tag', async () => {
  const { g, fn, server, pass, drawn } = mapPage();
  await pass(); await pass();
  await fn.mapResync();
  assert.deepStrictEqual(server.kinds().slice(-1), ['full']);
  assert.strictEqual(g.contentApplied, 1);
  assert.deepStrictEqual(drawn(), { rebuilds: 1, syncs: 0, noteCards: 0 });
  await pass();
  assert.deepStrictEqual(server.kinds().slice(-1), ['if-changed']);
});

test('map: when a rebuild leaves other positions on screen, the next pass is a full one', async () => {
  const { g, fn, server, pass, drawn } = mapPage();
  await pass(); await pass();
  g.LOC_MAP = { stale: { x: 0, y: 0 } };      // what the rebuild will find on screen
  await fn.mapResync();
  await pass();                               // the baseline is the stale positions, not the answer's
  assert.deepStrictEqual(server.kinds().slice(-1), ['full']);
  assert.deepStrictEqual(plain(g.LOC_MAP), { tavern: { x: 0.2, y: 0.3 } }, 'the positions were put right');
  assert.strictEqual(drawn().syncs, 1);
  await pass();
  assert.deepStrictEqual(server.kinds().slice(-1), ['if-changed']);
});

test('map: opening another map makes the next pass a full one, read for that map', async () => {
  const { g, server, pass, drawn } = mapPage();
  await pass(); await pass();
  g.activeMapIndex = 1;
  await pass();
  assert.deepStrictEqual(server.kinds().slice(-1), ['full']);
  assert.deepStrictEqual(plain(g.LOC_MAP), { crate: { x: 0.5, y: 0.5 } });
  assert.strictEqual(drawn().syncs, 1);
  await pass();
  assert.deepStrictEqual(server.kinds().slice(-1), ['if-changed']);
  g.activeMapIndex = 0;
  await pass();
  assert.deepStrictEqual(server.kinds().slice(-1), ['full'], 'and again when going back');
});

test('map: an error answer is not taken for a town', async () => {
  const { fn, server, pass, drawn } = mapPage();
  await pass(); await pass();
  const before = clone(fn._poll);
  server.status = 500;
  await pass();
  assert.deepStrictEqual(clone(fn._poll), before, 'no baseline moved');
  assert.deepStrictEqual(drawn(), { rebuilds: 0, syncs: 0, noteCards: 0 });
  server.status = 200;
  await pass();
  assert.deepStrictEqual(server.kinds().slice(-1), ['if-changed']);
});

test('map: without a connection the pass gives up quietly and the next one is scheduled', async () => {
  const { g, server, pass, drawn } = mapPage();
  await pass();
  server.down = true;
  await pass();
  assert.deepStrictEqual(drawn(), { rebuilds: 0, syncs: 0, noteCards: 0 });
  assert.strictEqual(g.timers.length, 1);
});

test('map: a server that sends no tag gets the old behaviour, the whole town on every pass', async () => {
  const { server, pass, drawn } = mapPage();
  server.etag = false;
  await pass(); await pass(); await pass();
  assert.deepStrictEqual(server.kinds(), ['full', 'full', 'full']);
  assert.strictEqual(server.parsed, 3);
  assert.deepStrictEqual(drawn(), { rebuilds: 0, syncs: 0, noteCards: 0 });
});

test('map: the DM has no poller', () => {
  const { g } = mapPage({ isDM: true });
  assert.strictEqual(g.timers.length, 0);
});

// ─── the atlas: atlasResync ─────────────────────────────────────────────────────────────────
const region = () => ({
  isDM: false,
  locPositions: { testville: true, farhold: false },
  content: { locations: [{ name: 'Testville' }, { name: 'Farhold' }], locationMapDefault: { testville: 0 } },
});

function atlasPage() {
  const server = fakeServer(region());
  const shown = region();
  const g = {
    fetch: server.fetch, _atlasEtag: '', _atlasEtagSig: null,
    locVisibility: shown.locPositions, LOCATIONS: shown.content.locations, LOCATION_MAP_DEFAULT: shown.content.locationMapDefault,
    visApplied: 0, contentApplied: 0,
    applyRegionContentFromDB: content => { g.contentApplied++; g.LOCATIONS = content.locations; g.LOCATION_MAP_DEFAULT = content.locationMapDefault; },
    applyVisUpdate: vis => { g.visApplied++; g.locVisibility = vis; },
  };
  const fn = load('map_tool/nocropi.html', ['atlasShownSig', 'atlasResync'], g);
  return { g, fn, server };
}

test('atlas: the first pass fetches the region and, with nothing new, applies nothing', async () => {
  const { g, fn, server } = atlasPage();
  assert.strictEqual(await fn.atlasResync(false), false);
  assert.deepStrictEqual(server.kinds(), ['full']);
  assert.strictEqual(server.asked[0].url, '/api/region/nocropi');
  assert.deepStrictEqual([g.visApplied, g.contentApplied], [0, 0]);
});

test('atlas: an idle pass asks "only if changed", and a 304 applies nothing', async () => {
  const { g, fn, server } = atlasPage();
  await fn.atlasResync(false);
  assert.strictEqual(await fn.atlasResync(false), false);
  assert.strictEqual(await fn.atlasResync(false), false);
  assert.deepStrictEqual(server.kinds(), ['full', 'if-changed', 'if-changed']);
  assert.strictEqual(server.parsed, 1);
  assert.deepStrictEqual([g.visApplied, g.contentApplied], [0, 0]);
});

test('atlas: a change is fetched once, applied once and reported', async () => {
  const { g, fn, server } = atlasPage();
  await fn.atlasResync(false); await fn.atlasResync(false);
  server.payload.locPositions.farhold = true;
  assert.strictEqual(await fn.atlasResync(false), true);
  assert.strictEqual(g.locVisibility.farhold, true);
  assert.strictEqual(await fn.atlasResync(false), false);
  assert.deepStrictEqual([g.visApplied, g.contentApplied], [1, 1]);
  assert.deepStrictEqual(server.kinds().slice(-1), ['if-changed']);
});

test('atlas: a renamed location counts as a change', async () => {
  const { g, fn, server } = atlasPage();
  await fn.atlasResync(false); await fn.atlasResync(false);
  server.payload.content.locations[1].name = 'Farhold Keep';
  assert.strictEqual(await fn.atlasResync(false), true);
  assert.deepStrictEqual(plain(g.LOCATIONS).map(l => l.name), ['Testville', 'Farhold Keep']);
});

test('atlas: "Sync players" never sends the tag and always applies', async () => {
  const { g, fn, server } = atlasPage();
  await fn.atlasResync(false); await fn.atlasResync(false);
  assert.strictEqual(await fn.atlasResync(true), false, 'nothing had changed');
  assert.deepStrictEqual(server.kinds().slice(-1), ['full']);
  assert.deepStrictEqual([g.visApplied, g.contentApplied], [1, 1], 'applied all the same');
  await fn.atlasResync(false);
  assert.deepStrictEqual(server.kinds().slice(-1), ['if-changed']);
});

test('atlas: a change the event stream already applied makes the next pass a full one', async () => {
  const { g, fn, server } = atlasPage();
  await fn.atlasResync(false); await fn.atlasResync(false);
  server.payload.locPositions.farhold = true;
  g.locVisibility = clone(server.payload.locPositions);   // the push arrived before the poll
  assert.strictEqual(await fn.atlasResync(false), false);
  assert.deepStrictEqual(server.kinds().slice(-1), ['full'], 'the tag on file is of an older state');
  assert.deepStrictEqual([g.visApplied, g.contentApplied], [0, 0]);
  await fn.atlasResync(false);
  assert.deepStrictEqual(server.kinds().slice(-1), ['if-changed']);
});

test('atlas: an error answer or a lost connection is ignored, and the poll recovers', async () => {
  const { g, fn, server } = atlasPage();
  await fn.atlasResync(false);
  server.status = 503;
  assert.strictEqual(await fn.atlasResync(false), false);
  server.status = 200; server.down = true;
  assert.strictEqual(await fn.atlasResync(false), false);
  server.down = false; server.payload.locPositions.farhold = true;
  assert.strictEqual(await fn.atlasResync(false), true);
  assert.strictEqual(g.visApplied, 1);
  await settle();
});
