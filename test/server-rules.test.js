'use strict';
// Server rules that need no database (server.js): who counts as the DM, which sheets a
// player holds, the order of combat, which throwaway sheets a sweep may delete, and what
// a reconnecting browser is allowed to be told again.
// Whatever a function reads from the rest of the server is handed in as a fake.
const test = require('node:test');
const assert = require('node:assert');
const { load, plain, fixedDice } = require('./helpers/source');

const FILE = 'server.js';

// ── ids and the sheets a player holds ────────────────────────────────────────
const ids = load(FILE, ['slug', 'charIdList', 'playerCharIds', 'charIdsToColumn']);

test('slug turns any name into a storage id', () => {
  assert.strictEqual(ids.slug('Sir Testalot'), 'sir_testalot');
  assert.strictEqual(ids.slug("  Mira's -- Wolf "), 'mira_s_wolf');
  assert.strictEqual(ids.slug(''), '');
  assert.strictEqual(ids.slug(null), '');
});

test('a player can hold several sheets: the stored list is split, cleaned and de-duplicated', () => {
  assert.deepStrictEqual(plain(ids.charIdList('mira, Borin ,mira')), ['mira', 'borin']);
  assert.deepStrictEqual(plain(ids.charIdList('Wolf 2')), ['wolf_2']);
  assert.deepStrictEqual(plain(ids.charIdList(' , ,')), []);
  assert.deepStrictEqual(plain(ids.charIdList(null)), []);
  assert.deepStrictEqual(plain(ids.playerCharIds({ character_id: 'mira,wolf' })), ['mira', 'wolf']);
  assert.deepStrictEqual(plain(ids.playerCharIds(null)), []);
  assert.strictEqual(ids.charIdsToColumn(['Mira', 'mira', 'Wolf 2']), 'mira,wolf_2');
});

// ── who is the DM ────────────────────────────────────────────────────────────
// The DM is whoever browses from this computer. The tunnel program also connects from this
// computer, so a request that carries Cloudflare's headers must NOT count as local.
function roles({ dmCookie = false, playerSession = false } = {}) {
  return load(FILE, ['parseCookies', 'isLocalRequest', 'isDM'], { hasDmCookie: () => dmCookie, verifyPid: () => playerSession });
}
const request = (ip, headers = {}, extra = {}) => Object.assign({ headers, socket: { remoteAddress: ip } }, extra);

test('a request from this computer is local, one that came through the tunnel is not', () => {
  const { isLocalRequest } = roles();
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.strictEqual(isLocalRequest(request(ip)), true, ip);
  assert.strictEqual(isLocalRequest(request('192.168.1.20')), false);
  assert.strictEqual(isLocalRequest(request('127.0.0.1', { 'cf-ray': '8a1b2c3d4e5f-TLV' })), false, 'tunnel traffic arrives from 127.0.0.1 too');
  assert.strictEqual(isLocalRequest(request('127.0.0.1', { 'cf-connecting-ip': '203.0.113.9' })), false);
  assert.strictEqual(isLocalRequest({ headers: {}, socket: {} }), false, 'no address at all');
});

test('the DM is the local browser, or a browser holding the DM cookie', () => {
  assert.strictEqual(roles().isDM(request('127.0.0.1')), true);
  assert.strictEqual(roles().isDM(request('127.0.0.1', { 'cf-ray': 'x' })), false, 'a tunnel visitor without the cookie');
  assert.strictEqual(roles({ dmCookie: true }).isDM(request('127.0.0.1', { 'cf-ray': 'x' })), true, 'the DM on their phone');
});

test('a player link or a player session is never the DM, even on this computer', () => {
  assert.strictEqual(roles({ dmCookie: true }).isDM(request('127.0.0.1', {}, { _playerPid: 'p1' })), false, 'an explicit ?key= wins');
  assert.strictEqual(roles({ playerSession: true }).isDM(request('127.0.0.1', { cookie: 'pid=abc' })), false);
  assert.strictEqual(roles({ dmCookie: true }).isDM(request('203.0.113.9', {}, { _forgotten: true })), false, 'after "forget me" only the address counts');
});

test('cookies are read into a map, and a broken one does not throw', () => {
  const { parseCookies } = roles();
  assert.deepStrictEqual(plain(parseCookies(request('', { cookie: 'pid=abc%20d; dm=1' }))), { pid: 'abc d', dm: '1' });
  assert.deepStrictEqual(plain(parseCookies(request(''))), {});
  assert.deepStrictEqual(plain(parseCookies(request('', { cookie: 'noequals; ok=1' }))), { ok: '1' });
  assert.deepStrictEqual(plain(parseCookies(request('', { cookie: 'other_app=100%; pid=abc' }))), { other_app: '100%', pid: 'abc' });
});

// ── combat order ─────────────────────────────────────────────────────────────
function combat(state) {
  return load(FILE, ['livingGroupCount', 'groupInitiative', 'effectiveInit', 'reorderCombat'], { combatState: state });
}
const pack = members => ({ isGroup: true, members });

test('a pack acts on the average initiative of its members', () => {
  const { groupInitiative } = combat({});
  assert.strictEqual(groupInitiative(pack([{ init: 10 }, { init: 15 }])), 12, 'rounded down');
  assert.strictEqual(groupInitiative(pack([{ init: 10 }, { init: 15, hp: 0 }])), 12, 'a dead member still counts: the turn must not move mid-fight');
  assert.strictEqual(groupInitiative(pack([{ init: 10 }, { init: 30, splitNpcId: 'wolf_3' }])), 10, 'a member split off rolls for itself');
  assert.strictEqual(groupInitiative(pack([{ init: null }, {}])), null, 'nobody has rolled yet');
  assert.strictEqual(groupInitiative({ init: 14 }), null, 'not a pack');
});

test('living members of a pack: not dead, not split off', () => {
  const { livingGroupCount } = combat({});
  assert.strictEqual(livingGroupCount(pack([{ hp: 5 }, { hp: 0 }, { hp: null }, { hp: 7, splitNpcId: 'x' }, {}])), 3);
  assert.strictEqual(livingGroupCount({}), 0);
  assert.strictEqual(livingGroupCount(null), 0);
});

test('combat is ordered by initiative, unrolled last, and the turn stays with the same combatant', () => {
  const a = { name: 'A', init: 8 }, b = { name: 'B', init: 17 }, c = { name: 'C', init: null };
  const wolves = Object.assign(pack([{ init: 12 }, { init: 15 }]), { name: 'Wolves', init: 99 });
  const state = { combatants: [a, c, wolves, b], activeIdx: 0 };          // it is A's turn
  combat(state).reorderCombat();
  assert.deepStrictEqual(state.combatants.map(x => x.name), ['B', 'Wolves', 'A', 'C']);
  assert.strictEqual(wolves.init, 13, "the pack's stored initiative is brought in line with its members");
  assert.strictEqual(state.combatants[state.activeIdx], a, 'still A’s turn');
});

// ── the throwaway sweep ──────────────────────────────────────────────────────
// findSweepable lists the sheets "Clear unused" would DELETE. Each row below is one reason
// a sheet must survive; only the plain throwaways may be listed.
function sweep({ rows, pool = [], placed = [], inCombat = [], assigned = [], manual = [], recent = [] }) {
  const { findSweepable } = load(FILE, ['slug', 'findSweepable'], {
    placedPoolIds: () => new Set(placed),
    getTokenPool: () => pool,
    combatState: { combatants: inCombat.map(npcId => ({ npcId })) },
    assignedNpcIds: () => new Set(assigned),
    manualThrowaways: () => manual,
    dbGetAll: () => rows,
    isRecentSpawn: id => recent.includes(id),
  });
  const names = found => ({ sheets: plain(found.sheets).map(s => s.npcId), tokens: plain(found.tokens).map(t => t.id) });
  return { clearUnused: names(findSweepable(false)), automatic: names(findSweepable(true)) };
}
const sheet = (npc_id, undeletable, more = {}) => Object.assign({ npc_id, name: npc_id, type: 'monster', undeletable, in_party: 0 }, more);

test('a plain throwaway is swept; a recurring sheet never is', () => {
  const r = sweep({ rows: [sheet('goblin_1', 0), sheet('mira', 1), sheet('old_row', null), sheet('older_row', undefined)] });
  assert.deepStrictEqual(r.clearUnused.sheets, ['goblin_1'], 'a row from before the flag existed counts as recurring');
});

test('a throwaway that is in use survives the sweep', () => {
  const rows = [sheet('in_party', 0, { in_party: 1 }), sheet('a_players_wolf', 0), sheet('fighting', 0), sheet('just_spawned', 0),
    sheet('on_the_map', 0), sheet('goblin_1', 0)];
  const r = sweep({ rows, assigned: ['a_players_wolf'], inCombat: ['Fighting'], recent: ['just_spawned'],
    pool: [{ id: 't1', name: 'On the map', npcId: 'on_the_map' }], placed: ['t1'] });
  assert.deepStrictEqual(r.clearUnused.sheets, ['goblin_1']);
  assert.deepStrictEqual(r.clearUnused.tokens, []);
});

test('a token that was never placed does not protect its sheet, and is removed with it', () => {
  const r = sweep({ rows: [sheet('goblin_1', 0), sheet('goblin_2', 0)],
    pool: [{ id: 't1', name: 'Goblin 1', npcId: 'goblin_1' }, { id: 't2', name: 'Goblin 2', npcId: 'goblin_2' }], placed: ['t2'] });
  assert.deepStrictEqual(r.clearUnused.sheets, ['goblin_1']);
  assert.deepStrictEqual(r.clearUnused.tokens, ['t1']);
});

test('a sheet the DM made a throwaway by hand is only removed by "Clear unused", never automatically', () => {
  const r = sweep({ rows: [sheet('mule_2', 0), sheet('goblin_1', 0)], manual: ['mule_2'] });
  assert.deepStrictEqual(r.automatic.sheets, ['goblin_1']);
  assert.deepStrictEqual(r.clearUnused.sheets, ['mule_2', 'goblin_1']);
});

// ── replaying missed events to a reconnecting browser ────────────────────────
function events() {
  return load(FILE, ['GLOBAL_SCOPE', 'EVT_LOG_MAX', '_evtSeq', '_evtLogs', '_logFor', 'slug', 'charIdList', 'playerCharIds', 'sseFrame', 'replayMissed'],
    { isDM: req => !!req.dm, currentPlayer: req => req.player });
}
// what a browser that last saw event `since` is sent again
function replayTo(ev, who, since, scope) {
  const got = [];
  ev.replayMissed(Object.assign({ headers: since === undefined ? {} : { 'last-event-id': String(since) } }, who),
    { write: msg => got.push(JSON.parse(msg.split('\ndata: ')[1]).n) }, scope);
  return got;
}

test('an event is framed with a rising id', () => {
  const ev = events();
  assert.strictEqual(ev.sseFrame({ type: 'a' }), 'id: 1\ndata: {"type":"a"}\n\n');
  assert.strictEqual(ev.sseFrame({ type: 'b' }), 'id: 2\ndata: {"type":"b"}\n\n');
});

test('only the newest events are kept for replay', () => {
  const ev = events();
  for (let n = 1; n <= ev.EVT_LOG_MAX + 5; n++) ev.sseFrame({ n });
  const log = ev._logFor(ev.GLOBAL_SCOPE);
  assert.strictEqual(log.length, ev.EVT_LOG_MAX);
  assert.strictEqual(log[0].id, 6, 'the oldest five were dropped');
});

test('a reconnecting browser is sent what it missed, in order', () => {
  const ev = events();
  [1, 2, 3, 4].forEach(n => ev.sseFrame({ n }));
  assert.deepStrictEqual(replayTo(ev, { dm: true }, 2), [3, 4]);
  assert.deepStrictEqual(replayTo(ev, { dm: true }, 4), []);
  assert.deepStrictEqual(replayTo(ev, { dm: true }, undefined), [], 'a first connection gets no backlog');
});

test('events of one map are replayed together with the global ones, by id', () => {
  const ev = events();
  ev.sseFrame({ n: 1 });
  ev.sseFrame({ n: 2 }, 'town_a');
  ev.sseFrame({ n: 3 }, 'town_b');
  ev.sseFrame({ n: 4 });
  assert.deepStrictEqual(replayTo(ev, { dm: true }, 0, 'town_a'), [1, 2, 4]);
});

test('a player is replayed sheet events only for their own characters', () => {
  const ev = events();
  ev.sseFrame({ n: 1 });                         // a roll: for everyone
  ev.sseFrame({ n: 2, npcId: 'Mira' });          // someone's sheet changed
  ev.sseFrame({ n: 3, npcId: 'wolf' });
  const mirasPlayer = { player: { character_id: 'mira' } };
  assert.deepStrictEqual(replayTo(ev, mirasPlayer, 0), [1, 2]);
  assert.deepStrictEqual(replayTo(ev, { player: null }, 0), [1], 'a visitor without a character');
  assert.deepStrictEqual(replayTo(ev, { dm: true }, 0), [1, 2, 3]);
});

// ── small rule numbers and cleaners ──────────────────────────────────────────
const small = load(FILE, ['bardicDie', 'songDie', 'classLevelOf', 'stripHtml', 'sanitizeConditions', 'MS_ABILITY_KEYS', 'monsterDataIsFilled',
  'slug', 'sanitizePing', 'normalizeCell']);

test('Bardic Inspiration and Song of Rest dice by bard level', () => {
  assert.deepStrictEqual([1, 4, 5, 9, 10, 14, 15, 20].map(small.bardicDie), [6, 6, 8, 8, 10, 10, 12, 12]);
  assert.deepStrictEqual([2, 8, 9, 12, 13, 16, 17, 20].map(small.songDie), [6, 6, 8, 8, 10, 10, 12, 12]);
});

test('the level in one class is read from the class line', () => {
  const sheetOf = classLevel => ({ charData: { classLevel } });
  assert.strictEqual(small.classLevelOf(sheetOf('Paladin 6 / Sorcerer 3'), 'sorcerer'), 3);
  assert.strictEqual(small.classLevelOf(sheetOf('Paladin 6 / Sorcerer 3'), 'Paladin'), 6);
  assert.strictEqual(small.classLevelOf(sheetOf('Bard 12'), 'sorcerer'), 0);
  assert.strictEqual(small.classLevelOf({}, 'bard'), 0);
  assert.strictEqual(small.classLevelOf(null, 'bard'), 0);
});

test('stripHtml leaves the words', () => {
  assert.strictEqual(small.stripHtml('<p>Hello&nbsp;<b>world</b></p>'), 'Hello world');
  assert.strictEqual(small.stripHtml(null), '');
});

test('a list of conditions from a browser is cut down to size', () => {
  assert.deepStrictEqual(plain(small.sanitizeConditions(['poisoned', '', null, 'x'.repeat(40)])), ['poisoned', 'x'.repeat(24)]);
  assert.strictEqual(small.sanitizeConditions(Array(30).fill('prone')).length, 20);
  assert.deepStrictEqual(plain(small.sanitizeConditions('poisoned')), []);
});

test('a monster section counts as filled only when something was really entered', () => {
  const filled = small.monsterDataIsFilled;
  assert.strictEqual(filled(null), false);
  assert.strictEqual(filled({}), false);
  assert.strictEqual(filled({ ms_str: 10, ms_dex: '10', name: '', actions: [], saves: {}, hp: 0 }), false, 'defaults and blanks');
  assert.strictEqual(filled({ ms_str: 14 }), true);
  assert.strictEqual(filled({ actions: [{ name: 'Bite' }] }), true);
  assert.strictEqual(filled({ speed: '30 ft.' }), true);
});

test('a map ping from a browser is accepted only in its exact shape', () => {
  assert.strictEqual(small.sanitizePing('Grain Hall|2|-5|11'), 'grain_hall|2|-5|11');
  assert.strictEqual(small.sanitizePing('town|0|0'), null, 'too few parts');
  assert.strictEqual(small.sanitizePing('town|x|0|0'), null);
  assert.strictEqual(small.sanitizePing('town|100|0|0'), null, 'map number out of range');
  assert.strictEqual(small.sanitizePing('town|0|1000|0'), null, 'cell out of range');
  assert.strictEqual(small.sanitizePing(''), null);
  assert.strictEqual(small.sanitizePing(null), null);
});

test('a value is made storable in a database cell', () => {
  assert.strictEqual(small.normalizeCell(undefined), null);
  assert.strictEqual(small.normalizeCell(true), 1);
  assert.strictEqual(small.normalizeCell(false), 0);
  assert.strictEqual(small.normalizeCell({ a: 1 }), '{"a":1}');
  assert.strictEqual(small.normalizeCell('text'), 'text');
  assert.strictEqual(small.normalizeCell(0), 0);
});

// ── a spawned monster's hit points ───────────────────────────────────────────
const hpOf = (text, dice = []) => load(FILE, ['rollMonsterHp'], { Math: fixedDice(dice) }).rollMonsterHp(text).value;

test('a spawned monster rolls its hit dice', () => {
  assert.strictEqual(hpOf('2d8+4', [[3, 8], [5, 8]]), 12);
  assert.strictEqual(hpOf('11 (2d8 + 2)', [[1, 8], [1, 8]]), 4, 'the dice in the brackets are rolled, not the average');
  assert.strictEqual(hpOf('1d4 - 5', [[2, 4]]), 1, 'never below 1');
});

test('hit points without dice are taken as written', () => {
  assert.strictEqual(hpOf('45'), 45);
  assert.strictEqual(hpOf('45 hit points'), 45);
  assert.strictEqual(hpOf(''), null);
  assert.strictEqual(hpOf(null), null);
});

// ── what the server keeps of an attack in the combat state ───────────────────
const { sanitizeAttacks } = load(FILE, ['sanitizeAttacks']);
const kept = attack => plain(sanitizeAttacks([attack]))[0];

test('an attack is stored in one shape, whichever tool wrote it', () => {
  const fromSheet = kept({ source: 'weapon', name: 'Rapier', bonus: '+6', damage: '1d8 + 4', dmgType: 'piercing' });
  const fromPanel = kept({ name: 'Claw', toHit: '+5', damage: '1d6 + 2', damageType: 'slashing' });
  assert.strictEqual(fromSheet.bonus, '+6');
  assert.strictEqual(fromSheet.dmgType, 'piercing');
  assert.strictEqual(fromPanel.bonus, '+5', 'the stat block calls it toHit');
  assert.strictEqual(fromPanel.dmgType, 'slashing', 'the stat block calls it damageType');
  assert.strictEqual(fromPanel.source, 'weapon', 'an unknown source is filed as a weapon');
  assert.strictEqual(kept({ name: 'X', bonus: '+1', toHit: '+9' }).bonus, '+1', 'the sheet\'s own value wins');
  assert.strictEqual(kept({ name: 'X', bonus: 0 }).bonus, '0', 'a bonus of zero is still a bonus');
  assert.strictEqual(kept({ name: 'X' }).bonus, '');
});

test('the crit range and the reroll number travel with the attack', () => {
  assert.strictEqual(kept({ name: 'X', critRange: 19 }).critRange, 19);
  assert.strictEqual(kept({ name: 'X', critRange: '18' }).critRange, 18);
  for (const odd of [undefined, null, '', 20, 17, 2, 'abc', -1]) assert.strictEqual(kept({ name: 'X', critRange: odd }).critRange, 20, String(odd));
  assert.strictEqual(kept({ name: 'X', reroll: 2 }).reroll, 2);
  assert.strictEqual(kept({ name: 'X' }).reroll, 0);
  assert.strictEqual(kept({ name: 'X', reroll: 99 }).reroll, 5, 'never more than a d6 could need');
  assert.strictEqual(kept({ name: 'X', reroll: -3 }).reroll, 0);
});

test('the reach of an attack is kept, so a ranged attack keeps its long-range button', () => {
  const bow = kept({ name: 'Longbow', range: '150/600 ft.', rangeKind: 'ranged' });
  assert.strictEqual(bow.range, '150/600 ft.');
  assert.strictEqual(bow.rangeKind, 'ranged');
  assert.strictEqual(bow.rangeAssumed, false);
  assert.strictEqual(kept({ name: 'X', range: '5 ft.', rangeKind: 'reach', rangeAssumed: 1 }).rangeAssumed, true);
  assert.strictEqual(kept({ name: 'X', rangeKind: '<b>bold</b>' }).rangeKind, '', 'only a plain word is accepted');
  assert.strictEqual(kept({ name: 'X' }).range, '');
});

test('anything else a client sends with an attack is dropped, and long text is cut', () => {
  const a = kept({ name: 'N'.repeat(200), damage: 'D'.repeat(200), notes: 'T'.repeat(900), secret: 'x', spell: { level: 3 }, onclick: 'alert(1)' });
  assert.strictEqual(a.name.length, 80);
  assert.strictEqual(a.damage.length, 40);
  assert.strictEqual(a.notes.length, 400);
  assert.deepStrictEqual(Object.keys(a).sort(), ['bonus', 'critRange', 'damage', 'disabled', 'disabledReason', 'dmgType', 'extras', 'heal', 'name',
    'notes', 'range', 'rangeAssumed', 'rangeKind', 'reroll', 'save', 'source', 'trait', 'userDamage']);
});

test('an attack list is capped and a broken one becomes empty', () => {
  assert.strictEqual(sanitizeAttacks(Array.from({ length: 100 }, (_, i) => ({ name: 'A' + i }))).length, 60);
  assert.deepStrictEqual(plain(sanitizeAttacks(null)), []);
  assert.deepStrictEqual(plain(sanitizeAttacks('nonsense')), []);
  const extras = kept({ name: 'X', extras: Array.from({ length: 30 }, () => ({ title: 'T'.repeat(90), dice: '1d4', more: 1 })) }).extras;
  assert.strictEqual(extras.length, 10);
  assert.deepStrictEqual(Object.keys(extras[0]).sort(), ['dice', 'title']);
  assert.strictEqual(extras[0].title.length, 40);
});

// ── the catalogue a new database starts with ─────────────────────────────────
const { DEFAULT_EQUIPMENT } = load(FILE, ['DEFAULT_EQUIPMENT']);

test('homebrew: arrows and bolts are named by their head, so the catalogue has no plain ones', () => {
  const names = plain(DEFAULT_EQUIPMENT.utility).map(i => i.name);
  assert.ok(names.includes('Steel Arrows (20)') && names.includes('Steel Crossbow Bolts (20)'), 'the ordinary ones are the steel ones');
  assert.deepStrictEqual(names.filter(n => /^(arrows?|crossbow bolts?)( \(\d+\))?$/i.test(n)), [], 'no item is called just "Arrows" or "Crossbow Bolts"');
});

test('every catalogue item has a name, and no two of a list share one', () => {
  for (const cat of ['weapons', 'armor', 'utility']) {
    const names = plain(DEFAULT_EQUIPMENT[cat]).map(i => i.name);
    assert.ok(names.every(n => typeof n === 'string' && n.trim()), cat + ': an item without a name');
    assert.deepStrictEqual(names.filter((n, i) => names.indexOf(n) !== i), [], cat + ': a name twice');
  }
});
