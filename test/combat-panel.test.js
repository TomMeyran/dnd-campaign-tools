'use strict';
// The shared combat panel (combat-panel.js): the state it accepts from the server, pack
// summaries, the "bloodied / dying" tags and the "group <name> <count>" command.
const test = require('node:test');
const assert = require('node:assert');
const { load, plain } = require('./helpers/source');

const FILE = 'combat-panel.js';
const panel = (isDm = true) => load(FILE, ['normalize', 'groupSummary', 'parseHp', 'abilityMod', 'canSeeStats', 'hpStatus', 'hpClass', 'condName', 'parseGroupQuery'],
  { IS_DM: isDm });
const dm = panel(true), player = panel(false);

// ── the combat state ─────────────────────────────────────────────────────────
test('a combat state from the server is made safe to draw', () => {
  const s = plain(dm.normalize({ combatants: [{ name: 'A' }, { name: 'B', conditions: ['prone'], attacks: [{ name: 'Bite' }] }], activeIdx: '1', round: '3', active: 1 }));
  assert.deepStrictEqual(s.combatants[0], { name: 'A', conditions: [], attacks: [] }, 'missing lists become empty lists');
  assert.deepStrictEqual(s.combatants[1].conditions, ['prone']);
  assert.strictEqual(s.activeIdx, 1);
  assert.strictEqual(s.round, 3);
  assert.strictEqual(s.active, true);
});

test('an empty or broken combat state becomes an idle round 1', () => {
  assert.deepStrictEqual(plain(dm.normalize({})), { combatants: [], activeIdx: 0, round: 1, active: false });
  assert.deepStrictEqual(plain(dm.normalize({ combatants: 'x', activeIdx: 'x', round: -4 })), { combatants: [], activeIdx: 0, round: 1, active: false });
});

test('the turn pointer can never point past the last combatant', () => {
  assert.strictEqual(dm.normalize({ combatants: [{}, {}], activeIdx: 7 }).activeIdx, 1);
  assert.strictEqual(dm.normalize({ combatants: [{}, {}], activeIdx: -2 }).activeIdx, 0);
});

// ── packs ────────────────────────────────────────────────────────────────────
test('a pack is summed up: who is standing, and the hit points of those still in it', () => {
  const wolves = { isGroup: true, members: [{ hp: 11, hpMax: 11 }, { hp: 0, hpMax: 11 }, { hp: -3, hpMax: 11 }, { hp: 5, hpMax: 11, splitNpcId: 'wolf_4' }] };
  assert.deepStrictEqual(plain(dm.groupSummary(wolves)), { living: 1, total: 3, hp: 11, hpMax: 33 });
});

test('a pack member without numbers still says whether it is down (what a player sees)', () => {
  const seenByPlayer = { isGroup: true, members: [{}, { down: true }, {}] };
  assert.deepStrictEqual(plain(dm.groupSummary(seenByPlayer)), { living: 2, total: 3, hp: 0, hpMax: 0 });
  assert.strictEqual(dm.groupSummary({ name: 'not a pack' }), null);
  assert.strictEqual(dm.groupSummary(null), null);
});

// ── hit point tags ───────────────────────────────────────────────────────────
test('bloodied at half hit points or less, dying at a tenth or less', () => {
  const at = (hp, hpMax) => dm.hpStatus({ hp, hpMax });
  assert.strictEqual(at(40, 40), '');
  assert.strictEqual(at(21, 40), '');
  assert.strictEqual(at(20, 40), 'bloodied');
  assert.strictEqual(at(5, 40), 'bloodied');
  assert.strictEqual(at(4, 40), 'dying');
  assert.strictEqual(at(0, 40), '', 'dead is shown another way');
  assert.strictEqual(at(null, 40), '');
  assert.strictEqual(at(10, 0), '', 'no maximum, no tag');
  assert.strictEqual(dm.hpClass({ hp: 20, hpMax: 40 }), ' cp-bloodied');
  assert.strictEqual(dm.hpClass({ hp: 40, hpMax: 40 }), '');
});

test('a player sees the tag of player characters only', () => {
  assert.strictEqual(player.hpStatus({ hp: 5, hpMax: 40, isPlayer: true }), 'bloodied');
  assert.strictEqual(player.hpStatus({ hp: 5, hpMax: 40, isPlayer: false }), '', 'a monster’s state is the DM’s to tell');
  assert.strictEqual(dm.hpStatus({ hp: 5, hpMax: 40, isPlayer: false }), 'bloodied');
});

// ── small readers ────────────────────────────────────────────────────────────
test('hit points are read from a number or from text', () => {
  assert.strictEqual(dm.parseHp(12), 12);
  assert.strictEqual(dm.parseHp('27 (5d8 + 5)'), 27);
  assert.strictEqual(dm.parseHp('-3'), -3);
  assert.strictEqual(dm.parseHp(''), null);
  assert.strictEqual(dm.parseHp(null), null);
});

test('ability modifier as a number', () => {
  assert.deepStrictEqual([1, 8, 10, 11, 15, 20].map(dm.abilityMod), [-5, -1, 0, 0, 2, 5]);
  assert.strictEqual(dm.abilityMod('16'), 3);
  assert.strictEqual(dm.abilityMod(''), 0);
});

test('a condition id is shown capitalised', () => {
  assert.strictEqual(dm.condName('poisoned'), 'Poisoned');
  assert.strictEqual(dm.condName(''), '');
});

test('"group <name> <count>" in the add box asks for a pack', () => {
  assert.deepStrictEqual(plain(dm.parseGroupQuery('group wolf 3')), { name: 'wolf', count: 3 });
  assert.deepStrictEqual(plain(dm.parseGroupQuery('Group dire wolf 12')), { name: 'dire wolf', count: 12 });
  assert.deepStrictEqual(plain(dm.parseGroupQuery('group wolf')), { name: 'wolf', count: null });
  assert.deepStrictEqual(plain(dm.parseGroupQuery('group')), { name: '', count: null });
  assert.strictEqual(dm.parseGroupQuery('wolf 3'), null, 'an ordinary search');
  assert.strictEqual(dm.parseGroupQuery('groupie'), null);
});

// ── attack and damage rolls (all dice come from dice-roll.js) ────────────────
// The panel is given the REAL dice module, whose dice the test decides: push the faces the
// next roll must show (as [face, sides]) before each call.
function table() {
  const faces = [];
  const math = Object.create(Math);
  math.random = () => {
    if (!faces.length) throw new Error('the code rolled more dice than the test supplied');
    const [face, sides] = faces.shift();
    return (face - 0.5) / sides;
  };
  const diceRoll = load('dice-roll.js', ['rollDie', 'rollN', 'd20Check', 'expressionTerms', 'rollExpression'], { Math: math });
  const p = load(FILE, ['intFrom', 'dice', '_critPending', 'critKey', 'rollExpression', 'condName', 'ATK_DIS_CONDITIONS', 'ATK_ADV_CONDITIONS', 'conditionAttackMode',
    'rollToHit', 'rollDamage'], { cfg: { diceRoll }, window: {} });
  return { p, next: (...list) => { faces.push(...list); }, left: () => faces.length };
}
const BITE = { name: 'Bite', source: 'trait', bonus: '+4', damage: '2d6 + 3', dmgType: 'piercing' };

test('an attack roll adds the bonus and names the attack', () => {
  const { p, next } = table();
  next([13, 20]);
  assert.deepStrictEqual(plain(p.rollToHit('wolf', BITE, 'normal')), { action: 'Bite — attack', total: 17, detail: 'd20[13] +4', extra: null });
});

test('advantage keeps the higher die, disadvantage the lower; both are shown in the order rolled', () => {
  const { p, next } = table();
  next([5, 20], [17, 20]);
  const adv = p.rollToHit('wolf', BITE, 'adv');
  assert.strictEqual(adv.total, 21);
  assert.strictEqual(adv.detail, 'd20[5,17→17] +4');
  next([17, 20], [5, 20]);
  const dis = p.rollToHit('wolf', BITE, 'disadv', ' — attack at long range');
  assert.strictEqual(dis.total, 9);
  assert.strictEqual(dis.detail, 'd20[17,5→5] +4');
  assert.strictEqual(dis.action, 'Bite — attack at long range');
});

test('a natural 20 is a critical hit, a natural 1 a critical miss', () => {
  const { p, next } = table();
  next([20, 20]);
  const hit = p.rollToHit('wolf', BITE, 'normal');
  assert.strictEqual(hit.extra, 'Critical hit!');
  assert.strictEqual(hit.detail, 'd20[20] +4 ✦ CRIT');
  next([1, 20]);
  assert.strictEqual(p.rollToHit('wolf', BITE, 'normal').extra, 'Critical miss!');
});

test('the house crit rule: after a crit the next damage roll doubles the dice and maxes the first', () => {
  const { p, next, left } = table();
  next([20, 20]);
  p.rollToHit('wolf', BITE, 'normal');
  next([2, 6], [3, 6], [4, 6], [5, 6]);            // 2d6 becomes 4d6; the first die counts as 6
  assert.deepStrictEqual(plain(p.rollDamage('wolf', BITE)), { action: 'Bite — CRIT damage', total: 21, detail: '4d6[6,3,4,5] +3', extra: 'piercing' });
  next([1, 6], [2, 6]);                             // the crit is used up: ordinary damage again
  assert.deepStrictEqual(plain(p.rollDamage('wolf', BITE)), { action: 'Bite — damage', total: 6, detail: '2d6[1,2] +3', extra: 'piercing' });
  assert.strictEqual(left(), 0);
});

test('an attack roll that does not crit clears a crit that was still waiting', () => {
  const { p, next } = table();
  next([20, 20]);
  p.rollToHit('wolf', BITE, 'normal');
  next([12, 20]);
  p.rollToHit('wolf', BITE, 'normal');
  next([3, 6], [4, 6]);
  assert.strictEqual(p.rollDamage('wolf', BITE).action, 'Bite — damage');
});

test('a crit belongs to one creature: the other wolf\'s Bite deals ordinary damage', () => {
  const { p, next } = table();
  next([20, 20]);
  p.rollToHit('wolf_1', BITE, 'normal');
  next([3, 6], [4, 6]);
  assert.strictEqual(p.rollDamage('wolf_2', BITE).action, 'Bite — damage');
  next([1, 6], [1, 6], [1, 6], [1, 6]);
  assert.strictEqual(p.rollDamage('wolf_1', BITE).action, 'Bite — CRIT damage');
});

test('a weapon that crits on 19-20: a 19 crits, an 18 does not', () => {
  const { p, next } = table();
  const rapier = { name: 'Rapier', source: 'weapon', bonus: '+6', damage: '1d8+4', critRange: 19 };
  next([19, 20]);
  const hit = p.rollToHit('mira', rapier, 'normal');
  assert.strictEqual(hit.extra, 'Critical hit!');
  assert.strictEqual(hit.detail, 'd20[19] +6 ✦ CRIT (19-20)');
  next([5, 8], [3, 8]);
  assert.strictEqual(p.rollDamage('mira', rapier).detail, '2d8[8,3] +4');
  next([18, 20]);
  assert.strictEqual(p.rollToHit('mira', rapier, 'normal').extra, null);
});

test('Great Weapon Fighting: the reroll number the sheet sent is applied to the damage dice', () => {
  const { p, next } = table();
  const sword = { name: 'Greatsword', source: 'weapon', bonus: '+5', damage: '2d6', reroll: 2 };
  next([1, 6], [4, 6], [5, 6]);                    // the 1 is rerolled once, into a 5
  const r = p.rollDamage('sir_testalot', sword);
  assert.strictEqual(r.detail, '2d6[1↻5,4]');
  assert.strictEqual(r.total, 9);
});

test('a damage text without dice rolls nothing, and a waiting crit stays for a real roll', () => {
  const { p, next } = table();
  const odd = { name: 'Gaze', source: 'trait', bonus: '+3', damage: 'see the text' };
  next([20, 20]);
  p.rollToHit('basilisk', odd, 'normal');
  assert.strictEqual(p.rollDamage('basilisk', odd), null);
  odd.damage = '1d8';
  next([2, 8], [3, 8]);
  assert.strictEqual(p.rollDamage('basilisk', odd).action, 'Gaze — CRIT damage');
});

test('healing, typed damage and extra rolls never crit by themselves', () => {
  const { p, next } = table();
  next([20, 20]);
  p.rollToHit('wolf', BITE, 'normal');
  next([4, 8]);
  assert.strictEqual(p.rollExpression('1d8 + 2').detail, '1d8[4] +2', 'a plain roll, crit or not');
});

test('while the dice module is not on the page nothing is rolled and nothing breaks', () => {
  const p = load(FILE, ['intFrom', 'dice', '_critPending', 'critKey', 'rollExpression', 'rollToHit', 'rollDamage'], { cfg: {}, window: {} });
  assert.strictEqual(p.rollToHit('wolf', BITE, 'normal'), null);
  assert.strictEqual(p.rollDamage('wolf', BITE), null);
  assert.strictEqual(p.rollExpression('2d6'), null);
});
