'use strict';
// The shared dice roller (dice-roll.js): the maths behind every roll in every tool.
// The dice are decided by the test (fixedDice), so each result is exact.
const test = require('node:test');
const assert = require('node:assert');
const { load, plain, fixedDice } = require('./helpers/source');

const FILE = 'dice-roll.js';
const D20 = face => [face, 20];
// the roller's maths with the given dice queued up: roller([[4, 6], [5, 6]]) → next two d6 show 4 and 5
function roller(faces) {
  const math = fixedDice(faces);
  return Object.assign(load(FILE, ['rollDie', 'rollN', 'd20Check', 'expressionTerms', 'rollExpression'], { Math: math }), { math });
}
const { expressionTerms, fmtMod } = load(FILE, ['expressionTerms', 'fmtMod']);
const terms = text => plain(expressionTerms(text)).map(t => t.replace(/\s+/g, ''));

// ── which numbers of a typed "Damage / Type" box are part of the roll ────────
test('a plain dice expression is split into its terms', () => {
  assert.deepStrictEqual(terms('2d6+3'), ['2d6', '+3']);
  assert.deepStrictEqual(terms('1d8 + 3 slashing'), ['1d8', '+3']);
  assert.deepStrictEqual(terms('2d6 + 1d4 - 1'), ['2d6', '+1d4', '-1']);
  assert.deepStrictEqual(terms('d20'), ['d20']);
});

test('a flat number counts only when it is written as arithmetic', () => {
  assert.deepStrictEqual(terms('5 fire'), ['5'], 'a leading number is flat damage');
  assert.deepStrictEqual(terms('1d6 + 2'), ['1d6', '+2']);
});

test('numbers that are only wording are left out of the roll', () => {
  assert.deepStrictEqual(terms('7 (1d8 + 3) slashing'), ['1d8', '+3'], 'the printed average is not added');
  assert.deepStrictEqual(terms('1d6 (1: Acid, 2: Cold, 3: Fire)'), ['1d6'], 'a numbered list is not added');
  assert.deepStrictEqual(terms('range 20-60, 1d4'), ['1d4'], 'a range is not a subtraction');
  assert.deepStrictEqual(terms('no dice here'), []);
});

// ── rolling an expression ────────────────────────────────────────────────────
test('rollExpression adds the dice and the modifier and shows each die', () => {
  const r = roller([[4, 6], [5, 6]]).rollExpression('2d6+3');
  assert.strictEqual(r.total, 12);
  assert.strictEqual(r.detail, '2d6[4,5] +3');
  assert.deepStrictEqual(plain(r.dice), [{ sides: 6, rolls: [4, 5], sign: 1 }]);
});

test('rollExpression subtracts negative terms', () => {
  assert.strictEqual(roller([[3, 8]]).rollExpression('1d8-1').total, 2);
  const r = roller([[5, 6], [3, 4]]).rollExpression('1d6-1d4');
  assert.strictEqual(r.total, 2);
  assert.strictEqual(r.detail, '1d6[5] -1d4[3]');
});

test('rollExpression returns null when there is nothing to roll', () => {
  const { rollExpression } = roller([]);
  assert.strictEqual(rollExpression(null), null);
  assert.strictEqual(rollExpression(''), null);
  assert.strictEqual(rollExpression('see the spell text'), null);
});

test('the printed average of a stat block is not added to the roll', () => {
  assert.strictEqual(roller([[4, 8]]).rollExpression('7 (1d8 + 3) slashing').total, 7);
});

test('rollExpression rolls exactly the dice the text asks for', () => {
  const r = roller([[1, 6], [2, 6], [3, 6]]);
  r.rollExpression('3d6');
  assert.strictEqual(r.math.left(), 0);
});

// ── the house critical-hit rule ──────────────────────────────────────────────
test('a critical hit doubles the dice, sets the first one to its maximum and adds the modifier once', () => {
  const r = roller([[1, 6], [2, 6], [3, 6], [4, 6]]).rollExpression('2d6+3', true);
  assert.strictEqual(r.detail, '4d6[6,2,3,4] +3');
  assert.strictEqual(r.total, 6 + 2 + 3 + 4 + 3);
});

test('a critical hit maxes the first die of every dice term', () => {
  const r = roller([[2, 8], [5, 8], [1, 6], [3, 6]]).rollExpression('1d8 + 1d6', true);
  assert.strictEqual(r.detail, '2d8[8,5] 2d6[6,3]');
  assert.strictEqual(r.total, 22);
});

// ── Great Weapon Fighting: reroll a low die once ─────────────────────────────
test('rerollBelow rerolls a low die once and shows both faces', () => {
  const r = roller([[1, 6], [5, 6], [4, 6]]).rollExpression('2d6', false, { rerollBelow: 2 });
  assert.strictEqual(r.detail, '2d6[1↻4,5]');
  assert.strictEqual(r.total, 9);
});

test('the rerolled die is kept even when it is low again', () => {
  const r = roller([[2, 6], [6, 6], [1, 6]]).rollExpression('2d6', false, { rerollBelow: 2 });
  assert.strictEqual(r.detail, '2d6[2↻1,6]');
  assert.strictEqual(r.total, 7);
});

// ── d20 checks ───────────────────────────────────────────────────────────────
test('a normal d20 check adds the modifier', () => {
  const r = roller([D20(13)]).d20Check('+5', 'normal');
  assert.strictEqual(r.total, 18);
  assert.strictEqual(r.detail, 'd20[13] +5');
  assert.deepStrictEqual(plain(r.rolls), [13]);
  assert.strictEqual(r.crit, false);
});

test('a negative or missing modifier is handled', () => {
  assert.strictEqual(roller([D20(10)]).d20Check('-1', 'normal').detail, 'd20[10] -1');
  assert.strictEqual(roller([D20(10)]).d20Check('', 'normal').detail, 'd20[10]');
  assert.strictEqual(roller([D20(10)]).d20Check(undefined, 'normal').total, 10);
});

test('advantage keeps the higher die and keeps both in the order they were rolled', () => {
  const low = roller([D20(7), D20(15)]).d20Check(2, 'adv');
  assert.strictEqual(low.kept, 15);
  assert.deepStrictEqual(plain(low.rolls), [7, 15]);
  assert.strictEqual(low.detail, 'd20[7,15→15] +2');
  const high = roller([D20(15), D20(7)]).d20Check(2, 'adv');
  assert.strictEqual(high.kept, 15);
  assert.deepStrictEqual(plain(high.rolls), [15, 7], 'not sorted by size');
  assert.strictEqual(high.detail, 'd20[15,7→15] +2');
});

test('disadvantage keeps the lower die, again in rolled order', () => {
  const r = roller([D20(15), D20(7)]).d20Check(0, 'disadv');
  assert.strictEqual(r.kept, 7);
  assert.strictEqual(r.total, 7);
  assert.deepStrictEqual(plain(r.rolls), [15, 7]);
});

test('natural 20 and natural 1 are flagged on the die that counts', () => {
  const twenty = roller([D20(20)]).d20Check(0, 'normal');
  assert.ok(twenty.nat20 && twenty.crit && !twenty.nat1);
  const one = roller([D20(1)]).d20Check(9, 'normal');
  assert.ok(one.nat1 && !one.crit);
  const dropped = roller([D20(20), D20(4)]).d20Check(0, 'disadv');
  assert.ok(!dropped.nat20 && !dropped.crit, 'a 20 that is dropped is not a crit');
});

test('an expanded crit range crits from 19 or 18, and a bad range falls back to 20', () => {
  const r19 = roller([D20(19)]).d20Check(0, 'normal', 19);
  assert.ok(r19.crit && !r19.nat20);
  assert.strictEqual(roller([D20(18)]).d20Check(0, 'normal', 19).crit, false);
  assert.strictEqual(roller([D20(18)]).d20Check(0, 'normal', 18).crit, true);
  assert.strictEqual(roller([D20(19)]).d20Check(0, 'normal', 1).crit, false);
  assert.strictEqual(roller([D20(19)]).d20Check(0, 'normal', 'x').crit, false);
});

// ── how a roll is shown in the log ───────────────────────────────────────────
const { detailHtml } = load(FILE, ['escapeHtml', 'detailHtml']);

test('the log shows an advantage pair in rolled order, the counting die bold and the other struck through', () => {
  const lowFirst = detailHtml('d20[7,15→15] +2');
  assert.match(lowFirst, /<s class="dr-drop">7<\/s>, <b class="dr-kept">15<\/b>/);
  const highFirst = detailHtml('d20[15,7→15] +2');
  assert.match(highFirst, /<b class="dr-kept">15<\/b>, <s class="dr-drop">7<\/s>/);
});

test('two equal dice show the first as the one that counts', () => {
  assert.match(detailHtml('d20[9,9→9]'), /<b class="dr-kept">9<\/b>, <s class="dr-drop">9<\/s>/);
});

test('the log escapes HTML in a roll detail', () => {
  assert.strictEqual(detailHtml('<img src=x> & "y"'), '&lt;img src=x&gt; &amp; &quot;y&quot;');
  assert.strictEqual(detailHtml(null), '');
});

test('fmtMod writes a signed modifier', () => {
  assert.strictEqual(fmtMod(3), '+3');
  assert.strictEqual(fmtMod(0), '+0');
  assert.strictEqual(fmtMod(-2), '-2');
});
