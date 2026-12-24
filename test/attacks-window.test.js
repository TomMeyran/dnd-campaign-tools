'use strict';
// The ATTACKS window with what rides on an attack: on the character sheet
// (npcs/npc_tool.html) — Sneak Attack, the slot level a spell is cast at, the slots left,
// what the conditions do to an attack roll — and in the map tool's panel (combat-panel.js),
// which shows the sheet's own window in a frame and keeps quick cards for monsters.
// The functions are the real ones, cut out of the files; the page around them is faked.
const test = require('node:test');
const assert = require('node:assert');
const { load, plain, fixedDice } = require('./helpers/source');

const SHEET = 'npcs/npc_tool.html', PANEL = 'combat-panel.js';

// ── the sheet ────────────────────────────────────────────────────────────────
// A page whose [data-cs] fields hold `fields` (name → text).
const page = fields => ({ document: { querySelector: sel => {
  const m = /^\[data-cs="(\w+)"\]$/.exec(sel);
  return m && m[1] in fields ? { value: String(fields[m[1]]) } : null;
} } });
// Slot fields from a short table: slots({ 1: [4, 1] }) = four 1st-level slots, one used.
const slots = table => {
  const f = {};
  for (const [lvl, [total, used]] of Object.entries(table)) { f['spellSlotTotal' + lvl] = total; f['spellSlotUsed' + lvl] = used; }
  return f;
};
const SLOT_FNS = ['slotVal', 'slotTotal', 'slotUsed', 'slotTableNow', 'slotLeftAbove', 'slotsLeftSummary', 'levelChoices', 'castLevelSelectHtml'];
// A spell's entry as the attack list holds it: set to `castLevel`, with the level menu's
// choices worked out from the page's slots.
const spellEntry = (s, level, castLevel, more = {}) => ({ spell: { name: 'Bright Orb', level }, castLevel, levels: s.levelChoices(level, castLevel, s.slotTableNow()), ...more });

test('Sneak Attack rides on a rogue\'s finesse or ranged weapon: half the rogue level, rounded up, in d6', () => {
  const at = rogueLevel => load(SHEET, ['sneakAttackDice', 'weaponIsRanged', 'weaponSneakDice'], { classLevelIn: cls => (cls === 'rogue' ? rogueLevel : 0) }).weaponSneakDice;
  const knife = { name: 'Thin Knife', properties: 'Finesse, light' }, bow = { name: 'Hunting Bow', properties: 'ammunition (80/320), two-handed' },
    club = { name: 'Club', properties: 'light' }, sling = { name: 'Sling', properties: '' };
  assert.strictEqual(at(3)(knife), 2);
  assert.strictEqual(at(3)(bow), 2);
  assert.strictEqual(at(3)(sling), 2, 'a ranged weapon by its name alone');
  assert.strictEqual(at(3)(club), 0, 'neither finesse nor ranged');
  assert.strictEqual(at(1)(knife), 1);
  assert.strictEqual(at(4)(knife), 2);
  assert.strictEqual(at(5)(knife), 3);
  assert.strictEqual(at(20)(knife), 10);
  assert.strictEqual(at(0)(knife), 0, 'no rogue level: no Sneak Attack');
  assert.strictEqual(at(3)(null), 0);
});

test('the slots line: every slot level the sheet has, with what is left of it', () => {
  const s = load(SHEET, SLOT_FNS, page(slots({ 1: [4, 1], 2: [3, 3], 3: [2, 0] })));
  assert.deepStrictEqual(plain(s.slotsLeftSummary()), [{ lvl: 1, left: 3, total: 4 }, { lvl: 2, left: 0, total: 3 }, { lvl: 3, left: 2, total: 2 }]);
  assert.deepStrictEqual(plain(load(SHEET, SLOT_FNS, page({})).slotsLeftSummary()), [], 'a sheet without slots has no line');
});

test('the slots are read from the page once, as a table by slot level', () => {
  let lookups = 0;
  const fields = slots({ 1: [4, 1], 2: [3, 3], 5: [1, 0] });
  const s = load(SHEET, SLOT_FNS, { document: { querySelector: sel => { lookups++; const m = /^\[data-cs="(\w+)"\]$/.exec(sel); return m && m[1] in fields ? { value: String(fields[m[1]]) } : null; } } });
  const t = plain(s.slotTableNow());
  assert.deepStrictEqual(t.total, [0, 4, 3, 0, 0, 1, 0, 0, 0, 0]);
  assert.deepStrictEqual(t.left, [0, 3, 0, 0, 0, 1, 0, 0, 0, 0]);
  assert.strictEqual(lookups, 18, 'two fields for each of the nine levels');
  // … and a list of spells works from that one table: no further search of the page
  for (let i = 0; i < 50; i++) { s.levelChoices(1, 1, t); s.slotLeftAbove(1, t); s.slotsLeftSummary(t); }
  assert.strictEqual(lookups, 18);
});

test('is a slot of a higher level left?', () => {
  const s = load(SHEET, SLOT_FNS, page(slots({ 1: [4, 4], 2: [3, 3], 3: [2, 1] })));
  assert.strictEqual(s.slotLeftAbove(1), true, 'the 3rd-level slot counts for a 1st-level spell');
  assert.strictEqual(s.slotLeftAbove(2), true);
  assert.strictEqual(s.slotLeftAbove(3), false, 'its own level is not "higher"');
  assert.strictEqual(s.slotLeftAbove(9), false);
});

test('the level menu of a spell: the levels the sheet has slots of, from the spell\'s own level up', () => {
  const s = load(SHEET, SLOT_FNS, page(slots({ 1: [4, 4], 2: [3, 1], 3: [2, 0] })));
  const options = html => Array.from(html.matchAll(/<option value="(\d)"( selected)?( disabled)?>([^<]*)<\/option>/g)).map(m => [Number(m[1]), !!m[2], !!m[3], m[4]]);
  // a 1st-level spell, still set to 1st level though no such slot is left
  const orb = s.castLevelSelectHtml(spellEntry(s, 1, 1, { needsLevel: true }));
  assert.deepStrictEqual(options(orb), [[1, true, false, 'L1 · 0 left'], [2, false, false, 'L2 · 2 left'], [3, false, false, 'L3 · 2 left']]);
  assert.match(orb, /^<select class="hub-lvl"/);
  // a 2nd-level spell never offers 1st level
  const ray = s.castLevelSelectHtml(spellEntry(s, 2, 2));
  assert.deepStrictEqual(options(ray).map(o => o[0]), [2, 3]);
  // the choices themselves
  assert.deepStrictEqual(plain(s.levelChoices(2, 2, s.slotTableNow())), [{ lvl: 2, left: 2 }, { lvl: 3, left: 2 }]);
});

test('a level with no slot left cannot be picked, unless it is the one in use', () => {
  const s = load(SHEET, SLOT_FNS, page(slots({ 1: [4, 0], 2: [3, 3], 3: [2, 0] })));
  const html = s.castLevelSelectHtml(spellEntry(s, 1, 1));
  assert.match(html, /<option value="2" disabled>L2 · 0 left<\/option>/);
  assert.match(html, /<option value="1" selected>L1 · 4 left<\/option>/);
  assert.match(html, /<option value="3">L3 · 2 left<\/option>/);
});

test('no level menu where there is nothing to choose', () => {
  const s = load(SHEET, SLOT_FNS, page(slots({ 3: [2, 0] })));
  assert.strictEqual(s.castLevelSelectHtml({ spell: { name: 'Spark', level: 0 }, castLevel: 0, levels: null }), '', 'a cantrip');
  assert.strictEqual(s.castLevelSelectHtml(spellEntry(s, 3, 3)), '', 'only one level has slots');
  assert.strictEqual(s.castLevelSelectHtml({ name: 'Claw' }), '', 'not a spell');
  // … but with no slot of that one level left and the spell waiting for another level, the menu stays
  const out = load(SHEET, SLOT_FNS, page(slots({ 3: [2, 2] })));
  assert.match(out.castLevelSelectHtml(spellEntry(out, 3, 3, { needsLevel: true })), /<option value="3" selected>L3 · 0 left<\/option>/);
});

// What the conditions do to an attack roll, and why.
const causes = (conditions, exhaustion = 0) => {
  const g = { activeConditions: conditions, exhaustionLevel: exhaustion, liquidCourageMech: () => ({}) };
  return plain(load(SHEET, ['CONDITIONS_5E', 'CONDITION_BY_ID', 'conditionAttackMode', 'attackModeCauses'], g).attackModeCauses());
};

test('the conditions line names the conditions behind an attack roll\'s disadvantage or advantage', () => {
  assert.deepStrictEqual(causes([]), { mode: 'normal', causes: [] });
  assert.deepStrictEqual(causes(['charmed', 'grappled']), { mode: 'normal', causes: [] });
  assert.deepStrictEqual(causes(['poisoned', 'charmed', 'prone']), { mode: 'disadv', causes: ['Poisoned', 'Prone'] });
  assert.deepStrictEqual(causes(['invisible']), { mode: 'adv', causes: ['Invisible'] });
});

test('disadvantage is said, and only its own causes, when a condition gives advantage as well', () => {
  assert.deepStrictEqual(causes(['invisible', 'blinded']), { mode: 'disadv', causes: ['Blinded'] });
});

test('exhaustion from level 3 is a cause of disadvantage on attack rolls; levels 1 and 2 are not', () => {
  assert.deepStrictEqual(causes([], 2), { mode: 'normal', causes: [] });
  assert.deepStrictEqual(causes([], 3), { mode: 'disadv', causes: ['Exhaustion 3'] });
  assert.deepStrictEqual(causes(['poisoned'], 4), { mode: 'disadv', causes: ['Poisoned', 'Exhaustion 4'] });
});

test('the embedded window asks for the height of its strip and its cards, whatever the frame is now', () => {
  const { embedContentHeight } = load(SHEET, ['embedContentHeight']);
  assert.strictEqual(embedContentHeight(64, 300.4, 6, 6), 377);
  assert.strictEqual(embedContentHeight(0, 0, 6, 6), 12, 'no strip, no cards: the padding');
  assert.strictEqual(embedContentHeight(-3, 120), 120, 'a negative measure counts as nothing');
});

// ── the map tool's panel ─────────────────────────────────────────────────────
const panel = () => load(PANEL, ['slug', 'condName', 'ATK_DIS_CONDITIONS', 'ATK_ADV_CONDITIONS', 'conditionAttackMode', 'embedUrl', 'EMBED_MIN', 'embedHeight', 'showsFullWindow'], { URLSearchParams });

test('the address of a sheet\'s attacks window; a player\'s key on the page is handed on', () => {
  const { embedUrl } = panel();
  assert.strictEqual(embedUrl('mira', ''), '/npcs/npc_tool.html?npc=mira&embed=attacks');
  assert.strictEqual(embedUrl('Old Mule', '?town=harbour'), '/npcs/npc_tool.html?npc=old_mule&embed=attacks');
  assert.strictEqual(embedUrl('mira', '?town=harbour&key=abc 12/3'), '/npcs/npc_tool.html?npc=mira&embed=attacks&key=abc%2012%2F3');
  assert.strictEqual(embedUrl('mira'), '/npcs/npc_tool.html?npc=mira&embed=attacks');
});

test('the frame is as tall as its content, within the room the panel has, and never under the minimum', () => {
  const { embedHeight, EMBED_MIN } = panel();
  assert.strictEqual(embedHeight(300, 600), 300, 'the content fits: its own height');
  assert.strictEqual(embedHeight(900, 600), 600, 'more than the room: the room (the window scrolls inside)');
  assert.strictEqual(embedHeight(40, 600), EMBED_MIN, 'a tiny window still gets the minimum');
  assert.strictEqual(embedHeight(900, 80), EMBED_MIN, 'a cramped panel still gets the minimum');
  assert.strictEqual(embedHeight(0, 600), EMBED_MIN, 'before the window has said its height');
  assert.strictEqual(embedHeight(300.2, 600.9), 301);
  assert.strictEqual(embedHeight('x', undefined), EMBED_MIN);
});

test('the DM\'s open row: the full window for a character sheet, quick cards for a monster, the DM\'s pick over both', () => {
  const { showsFullWindow } = panel();
  assert.strictEqual(showsFullWindow({ name: 'Mira', type: 'character' }), true);
  assert.strictEqual(showsFullWindow({ name: 'Old Mule', type: 'monster' }), false);
  assert.strictEqual(showsFullWindow({ name: 'Old Mule', type: 'monster' }, true), true, 'the DM asked for the mule\'s full window');
  assert.strictEqual(showsFullWindow({ name: 'Mira', type: 'character' }, false), false, 'the DM asked for quick cards');
  assert.strictEqual(showsFullWindow(null), false, 'no sheet: nothing to open');
  assert.strictEqual(showsFullWindow(null, true), false, 'not even when asked');
});

test('quick cards: what a creature\'s conditions do to its attack rolls', () => {
  const { conditionAttackMode } = panel();
  assert.deepStrictEqual(plain(conditionAttackMode(['poisoned', 'grappled', 'prone'])), { mode: 'disadv', causes: ['Poisoned', 'Prone'] });
  assert.deepStrictEqual(plain(conditionAttackMode(['invisible'])), { mode: 'adv', causes: ['Invisible'] });
  assert.deepStrictEqual(plain(conditionAttackMode(['invisible', 'restrained'])), { mode: 'disadv', causes: ['Restrained'] });
  assert.deepStrictEqual(plain(conditionAttackMode(['charmed'])), { mode: 'normal', causes: [] });
  assert.deepStrictEqual(plain(conditionAttackMode([])), { mode: 'normal', causes: [] });
  assert.deepStrictEqual(plain(conditionAttackMode(undefined)), { mode: 'normal', causes: [] });
});

test('the panel\'s two condition lists are the sheet\'s atkDis / atkAdv flags', () => {
  const { ATK_DIS_CONDITIONS, ATK_ADV_CONDITIONS } = panel();
  const { CONDITIONS_5E } = load(SHEET, ['CONDITIONS_5E'], { liquidCourageMech: () => ({}) });
  const flagged = flag => plain(CONDITIONS_5E.filter(c => c.mech && c.mech[flag]).map(c => c.id)).sort();
  assert.deepStrictEqual(plain(ATK_DIS_CONDITIONS).sort(), flagged('atkDis'));
  assert.deepStrictEqual(plain(ATK_ADV_CONDITIONS).sort(), flagged('atkAdv'));
});

// A quick card's attack roll, with the real dice module showing the faces the test names.
function roller(...faces) {
  const dice = fixedDice(faces.map(f => [f, 20]));
  const diceRoll = load('dice-roll.js', ['rollDie', 'rollN', 'd20Check'], { Math: dice });
  const p = load(PANEL, ['intFrom', 'dice', '_critPending', 'critKey', 'condName', 'ATK_DIS_CONDITIONS', 'ATK_ADV_CONDITIONS', 'conditionAttackMode', 'rollToHit'],
    { cfg: { diceRoll }, window: {} });
  return { p, left: () => dice.left() };
}
const CLAW = { name: 'Claw', source: 'weapon', bonus: '+4' };

test('a poisoned creature\'s quick-card attack is rolled with disadvantage, and the log says why', () => {
  const { p, left } = roller(15, 6);
  const r = p.rollToHit('rat', CLAW, 'normal', null, ['poisoned']);
  assert.strictEqual(r.total, 10);
  assert.strictEqual(r.detail, 'd20[15,6→6] +4 (condition: disadvantage)');
  assert.strictEqual(left(), 0);
});

test('an invisible creature\'s is rolled with advantage', () => {
  const { p } = roller(3, 12);
  const r = p.rollToHit('rat', CLAW, undefined, null, ['invisible']);
  assert.strictEqual(r.total, 16);
  assert.strictEqual(r.detail, 'd20[3,12→12] +4 (condition: advantage)');
});

test('a mode picked by hand wins over the conditions', () => {
  const { p } = roller(3, 12);
  const r = p.rollToHit('rat', CLAW, 'adv', null, ['poisoned']);
  assert.strictEqual(r.total, 16);
  assert.strictEqual(r.detail, 'd20[3,12→12] +4', 'advantage as picked, and no condition note');
});

test('no conditions, or none that touch attacks: one die, nothing added to the log', () => {
  const { p, left } = roller(9, 9);
  assert.strictEqual(p.rollToHit('rat', CLAW, 'normal', null, ['charmed']).detail, 'd20[9] +4');
  assert.strictEqual(p.rollToHit('rat', CLAW, 'normal').detail, 'd20[9] +4');
  assert.strictEqual(left(), 0);
});
