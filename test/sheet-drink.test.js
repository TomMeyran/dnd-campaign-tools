'use strict';
// The drinking rules on the character sheet (npcs/npc_tool.html) — a house rule: drinks raise
// the levels of intoxication; at the threshold (Constitution modifier + 1) every drink asks for
// a Constitution save that ends in Liquid Courage or on the floor; rests sober up; a hangover
// follows a night that cost a level of exhaustion.
// The functions are the real ones, cut out of the page; the page around them is faked.
const test = require('node:test');
const assert = require('node:assert');
const { load, plain, fixedDice } = require('./helpers/source');
const { fakeSheet } = require('./helpers/fake-sheet');

const FILE = 'npcs/npc_tool.html';
const NAMES = ['ABILITIES', 'CONDITIONS_5E', 'CONDITION_BY_ID', 'setCondition', 'setExhaustion', 'conditionCheckDis', 'conditionCheckAdv',
  'conditionSave', 'sheetRollMode', 'critExtra', 'rollSaveEntry', 'rollWithOneMore', 'intFrom', 'slotVal', 'setCsField',
  'DRINK_STRENGTHS', 'DRINK_STRENGTH_RE', 'DRINK_NAME_RE', 'LIQUID_COURAGE_EFFECTS', 'isDrink', 'eqNameDrink', 'drinkStrength', 'drinkBtnHtml',
  '_intoxSeen', 'intoxLevel', 'intoxThreshold', 'renderIntoxication', 'loadIntoxication', 'writeIntox', 'takeDrink', 'drinkItem',
  'intoxTyped', 'intoxicationChanged', 'intoxicationSave', 'liquidCourageEffect', 'rollLiquidCourage', 'startLiquidCourage',
  'endLiquidCourage', 'liquidCourageNote', 'liquidCourageMech', 'fearSaveNote', 'soberedUp', 'endHangover', 'drinkRestLines'];
const D = (face, sides) => [face, sides];

// A sheet at the table. opts: `con` (Constitution modifier, default +2: threshold 3), `save`
// (its Constitution save bonus, default the same), `fields` (intoxication, hpTemp …), `cd`
// (what charData already holds), `conditions`, `exhaustion`, `dice` (the faces to come, in
// the order the rules roll them), `canEdit` (default yes).
function drinker(opts = {}) {
  const sheet = fakeSheet(Object.assign({ intoxication: '', hpTemp: '' }, opts.fields));
  const log = [];
  const math = fixedDice(opts.dice || []);
  const dice = load('dice-roll.js', ['rollDie', 'rollN', 'd20Check', 'expressionTerms', 'rollExpression', 'fmtMod'], { Math: math });
  const con = opts.con == null ? 2 : opts.con;
  const g = sheet.globals({
    currentSheet: { npcId: 'sir_drinkalot', name: 'Sir Drinkalot', charData: Object.assign({}, opts.cd) },
    activeConditions: (opts.conditions || []).slice(), exhaustionLevel: opts.exhaustion || 0,
    DiceRoll: Object.assign({}, dice, { emit: entry => log.push(entry) }),
    getAbilityMod: () => con,
    saveTotal: () => ({ total: opts.save == null ? con : opts.save, srcs: [] }),
    effHas: () => false,
    canEditCurrent: () => opts.canEdit !== false,
    rollActorName: () => 'Sir Drinkalot',
    renderConditions() {}, renderExhaustion() {}, debouncedSave() {},
  });
  g.document.getElementById = () => null;       // the readouts beside the counter are not on this page
  const fn = load(FILE, NAMES, g);
  fn.loadIntoxication();
  return { g, fn, log, fields: sheet.fields, cd: g.currentSheet.charData, diceLeft: () => math.left(),
           last: () => log[log.length - 1], conditions: () => plain(g.activeConditions) };
}

// ── what a drink is, and how strong ──────────────────────────────────────────
const words = drinker().fn;
const strength = item => { const s = words.drinkStrength(item); return s ? [s.name, s.points] : null; };

test('the strength of a drink is the word in its notes or text', () => {
  assert.deepStrictEqual(strength({ name: 'Test Brew', notes: 'Drink, weak' }), ['weak', 1]);
  assert.deepStrictEqual(strength({ name: 'Test Brew', notes: 'Watered down by the innkeeper' }), ['watered', 0.5]);
  assert.deepStrictEqual(strength({ name: 'Test Brew', notes: 'a MODERATE drink' }), ['moderate', 2]);
  assert.deepStrictEqual(strength({ name: 'Test Brew', notes: '', text: 'Strength: Strong.' }), ['strong', 3]);
  assert.deepStrictEqual(strength({ name: 'Test Brew', notes: 'Very  strong stuff' }), ['very strong', 4]);
  assert.deepStrictEqual(strength({ name: 'Test Brew', effect: { text: 'Deadly. Do not drink.' } }), ['deadly', 5]);
});

test('"very strong" is not read as "strong", and the notes are read before the text and the name', () => {
  assert.deepStrictEqual(strength({ name: 'Strong Test Brew', notes: 'very strong' }), ['very strong', 4]);
  assert.deepStrictEqual(strength({ name: 'Deadly Test Brew', notes: 'weak', text: 'strong' }), ['weak', 1]);
  assert.deepStrictEqual(strength({ name: 'Strong Test Brew', notes: 'Holds a gallon' }), ['strong', 3], 'the name is the last resort');
});

test('a drink whose text names no strength has none, and words that only contain one do not count', () => {
  assert.strictEqual(strength({ name: 'Test Brew', notes: 'Holds 1 gallon' }), null);
  assert.strictEqual(strength({ name: 'Test Brew', notes: 'a stronghold of weakness' }), null);
  assert.strictEqual(strength({ name: 'Test Brew' }), null);
});

test('only an item of the type Drink is a drink, and its button says what one of it does', () => {
  const { isDrink, drinkBtnHtml } = words;
  assert.strictEqual(isDrink({ name: 'Test Brew', type: 'drink' }), true);
  assert.strictEqual(isDrink({ name: 'Test Brew' }), false);
  assert.strictEqual(isDrink({ name: 'Test Brew', type: '' }), false);
  assert.strictEqual(drinkBtnHtml({ name: 'Test Rope', notes: 'strong' }), '', 'no button on what is not a drink');
  assert.match(drinkBtnHtml({ type: 'drink', notes: 'strong' }), /class="eq-drink-btn" title="Drink one: strong, 3 levels of intoxication"/);
  assert.match(drinkBtnHtml({ type: 'drink', notes: 'weak' }), /weak, 1 level of intoxication/);
  assert.match(drinkBtnHtml({ type: 'drink', notes: 'watered' }), /watered, half a level of intoxication/);
});

test('a drink with no strength noted is marked: its button carries a "?" and says what to write', () => {
  const html = words.drinkBtnHtml({ type: 'drink', name: 'Test Brew', notes: 'Holds 1 gallon' });
  assert.match(html, /eq-drink-unknown/);
  assert.match(html, /🍺\?/);
  assert.match(html, /Watered, Weak, Moderate, Strong, Very strong or Deadly/);
});

test('an item made before there was a Drink type becomes one by its name when the sheet is opened', () => {
  const g = { equipData: { weapons: [], armor: [], utility: [], extraTabs: [], customCoins: [] } };
  const { loadEquipData } = load(FILE, ['DRINK_NAME_RE', 'eqNameDrink', 'loadEquipData'], g);
  loadEquipData({ equipmentData: JSON.stringify({ utility: [
    { id: 'a', name: 'Jug of test ale' }, { id: 'b', name: 'Test wineskin' }, { id: 'c', name: 'Test Rope' },
    { id: 'd', name: 'Test wine', type: '' }, { id: 'e', name: 'Bottle of test rum', type: 'drink' }, { id: 'f', name: 'Test Whiskey' }] }) });
  assert.deepStrictEqual(plain(g.equipData.utility.map(i => [i.id, i.type === undefined ? 'never set' : i.type])),
    [['a', 'drink'], ['b', 'never set'], ['c', 'never set'], ['d', ''], ['e', 'drink'], ['f', 'drink']]);
});

test('a name makes a drink only where it can mean nothing else, and only once: a type said outright stands', () => {
  const { eqNameDrink } = words;
  const named = (name, type) => { const it = type === undefined ? { name } : { name, type }; eqNameDrink(it); return it.type === undefined ? 'never set' : it.type; };
  assert.strictEqual(named('Test Mead'), 'drink');
  assert.strictEqual(named('bottle of TEST CIDER'), 'drink');
  assert.strictEqual(named('Stout test boots'), 'never set', '"stout" is no drink');
  assert.strictEqual(named('Test jar of spirits'), 'never set');
  assert.strictEqual(named('Test Alembic'), 'never set', 'a word that only begins like one');
  assert.strictEqual(named('Test Mead', ''), '', 'said to be none ("+ Add Item"): it stays none');
  assert.strictEqual(named('Test Mead', 'magical'), 'magical', 'another type: it stays');
  assert.strictEqual(named(''), 'never set');
  assert.strictEqual(named(undefined), 'never set', 'an item with no name yet');
});

// ── drinking ─────────────────────────────────────────────────────────────────
test('below the threshold a drink only raises the counter', () => {
  const d = drinker({ con: 2 });                        // threshold 3
  assert.strictEqual(d.fn.intoxThreshold(), 3);
  d.fn.takeDrink(1, 'Test Brew (weak)');
  assert.strictEqual(d.fields.intoxication, 1);
  assert.deepStrictEqual(plain(d.last()), { who: 'Sir Drinkalot', action: 'drinks Test Brew (weak)', total: '—', detail: 'intoxication 0 → 1, threshold 3', extra: null });
  assert.deepStrictEqual(d.conditions(), []);
});

test('the threshold is the Constitution modifier + 1, and never under 1', () => {
  assert.strictEqual(drinker({ con: 0 }).fn.intoxThreshold(), 1);
  assert.strictEqual(drinker({ con: 4 }).fn.intoxThreshold(), 5);
  assert.strictEqual(drinker({ con: -3 }).fn.intoxThreshold(), 1);
});

test('two watered drinks make one level', () => {
  const d = drinker({ con: 2 });
  d.fn.takeDrink(0.5, 'Test Brew (watered)');
  assert.strictEqual(d.fields.intoxication, '');
  assert.strictEqual(d.cd.intoxHalf, true);
  assert.strictEqual(d.last().detail, 'intoxication 0 → 0½, threshold 3');
  d.fn.takeDrink(0.5, 'Test Brew (watered)');
  assert.strictEqual(d.fields.intoxication, 1);
  assert.strictEqual('intoxHalf' in d.cd, false);
  assert.strictEqual(d.last().detail, 'intoxication 0 → 1, threshold 3');
});

test('reaching the threshold asks for a Constitution save: DC 8 + the drink\'s strength + the exhaustion', () => {
  // +2 to the save; a 13 on the d20 makes 15 against DC 8 + 3 + 1 = 12; then the d4 of Liquid Courage shows 2
  const d = drinker({ con: 2, exhaustion: 1, conditions: ['exhaustion'], dice: [D(13, 20), D(2, 4)] });
  d.fn.takeDrink(3, 'Test Spirit (strong)');
  assert.strictEqual(d.fields.intoxication, 3);
  const e = d.last();
  assert.strictEqual(e.action, 'drinks Test Spirit (strong)');
  assert.strictEqual(e.total, 15);
  assert.strictEqual(e.detail, 'd20[13] +2');
  assert.strictEqual(e.extra, 'intoxication 0 → 3, threshold 3 — Constitution save against DC 12 (8 + drink 3 + exhaustion 1): holds the drink. ' +
    'Liquid Courage for 1 hour: advantage on Charisma skill checks (d4: 2)');
  assert.deepStrictEqual(d.conditions(), ['exhaustion', 'liquid courage']);
  assert.deepStrictEqual(plain(d.cd.liquidCourage), { effect: 2 });
  assert.strictEqual(d.diceLeft(), 0);
});

test('a failed save: unconscious for 1d6 × 10 minutes and one level of exhaustion, counted as the drink\'s', () => {
  // a 3 on the d20 makes 5 against DC 9; the d6 shows 4
  const d = drinker({ con: 2, fields: { intoxication: 2 }, dice: [D(3, 20), D(4, 6)] });
  d.fn.takeDrink(1, 'Test Brew (weak)');
  const e = d.last();
  assert.strictEqual(e.total, 5);
  assert.strictEqual(e.extra, 'intoxication 2 → 3, threshold 3 — Constitution save against DC 9 (8 + drink 1): fails. ' +
    'Unconscious for 40 minutes (1d6 × 10: 4), exhaustion 1 of 6');
  assert.deepStrictEqual(d.conditions(), ['unconscious', 'exhaustion']);
  assert.strictEqual(d.g.exhaustionLevel, 1);
  assert.strictEqual(d.cd.intoxExhaustion, 1);
  assert.strictEqual(d.cd.exhaustion, 1, 'kept in charData');
});

test('a save total equal to the DC holds the drink', () => {
  const d = drinker({ con: 2, fields: { intoxication: 2 }, dice: [D(7, 20), D(3, 4)] });   // 7 + 2 = 9 = DC 9
  d.fn.takeDrink(1, 'Test Brew (weak)');
  assert.match(d.last().extra, /holds the drink/);
});

test('every further drink past the threshold asks again, and a new success rolls a new effect for a new hour', () => {
  const d = drinker({ con: 0, dice: [D(15, 20), D(1, 4), D(15, 20), D(4, 4)] });   // threshold 1
  d.fn.takeDrink(1, 'Test Brew (weak)');
  assert.deepStrictEqual(plain(d.cd.liquidCourage), { effect: 1, tempHp: true });
  assert.strictEqual(d.fields.hpTemp, 5);
  d.fn.takeDrink(1, 'Test Brew (weak)');
  assert.deepStrictEqual(plain(d.cd.liquidCourage), { effect: 4 });
  assert.strictEqual(d.fields.hpTemp, '', 'the first hour\'s temporary hit points went with it');
  assert.deepStrictEqual(d.conditions(), ['liquid courage']);
  assert.strictEqual(d.log.length, 2);
});

test('a watered drink counts as strength 1 for the DC when it completes a level', () => {
  const d = drinker({ con: 0, cd: { intoxHalf: true }, dice: [D(10, 20), D(3, 4)] });   // threshold 1
  d.fn.takeDrink(0.5, 'Test Brew (watered)');
  assert.match(d.last().extra, /DC 9 \(8 \+ drink 1\)/);
});

test('on a sheet that is not the viewer\'s to change, nothing is drunk', () => {
  const d = drinker({ canEdit: false });
  d.fn.takeDrink(5, 'Test Poison (deadly)');
  assert.strictEqual(d.fields.intoxication, '');
  assert.strictEqual(d.log.length, 0);
});

test('the 🍺 button of an item drinks one of it at its strength, and refuses a drink with none noted', () => {
  const d = drinker({ con: 4 });
  assert.strictEqual(d.fn.drinkItem({ name: 'Test Brew', type: 'drink', notes: 'moderate' }), true);
  assert.strictEqual(d.fields.intoxication, 2);
  assert.strictEqual(d.last().action, 'drinks Test Brew (moderate)');
  assert.strictEqual(d.fn.drinkItem({ name: 'Test Brew', type: 'drink', notes: 'Holds 1 gallon' }), false);
  assert.strictEqual(d.fields.intoxication, 2);
});

// ── the counter, typed ───────────────────────────────────────────────────────
const typed = (d, value) => { d.fields.intoxication = value; d.fn.intoxTyped(d.g.document.querySelector('[data-cs="intoxication"]')); };

test('a typed rise is a drink like any other, as strong as the levels it added', () => {
  const d = drinker({ con: 2, fields: { intoxication: 1 }, dice: [D(18, 20), D(3, 4)] });
  typed(d, '4');
  const e = d.last();
  assert.strictEqual(e.action, 'Intoxication');
  assert.match(e.extra, /^intoxication 1 → 4, threshold 3 — Constitution save against DC 11 \(8 \+ drink 3\): holds the drink/);
  assert.deepStrictEqual(plain(d.cd.liquidCourage), { effect: 3 });
});

test('a typed rise that stays under the threshold rolls nothing, and one of more than 5 counts as 5', () => {
  const low = drinker({ con: 2 });
  typed(low, '2');
  assert.strictEqual(low.last().total, '—');
  const high = drinker({ con: 2, dice: [D(1, 20), D(1, 6)] });
  typed(high, '9');
  assert.match(high.last().extra, /DC 13 \(8 \+ drink 5\)/);
});

test('a typed number is cleaned up: no negatives, no half left over', () => {
  const d = drinker({ con: 2, fields: { intoxication: 2 }, cd: { intoxHalf: true } });
  typed(d, '-4');
  assert.strictEqual(d.fields.intoxication, '');
  assert.strictEqual('intoxHalf' in d.cd, false);
  assert.strictEqual(d.last().detail, 'intoxication 2 → 0, threshold 3');
});

test('typing the counter down to 0 begins a hangover when a level of exhaustion came from drinking', () => {
  const d = drinker({ con: 2, fields: { intoxication: 3 }, cd: { intoxExhaustion: 1 }, exhaustion: 1, conditions: ['exhaustion'] });
  typed(d, '0');
  assert.deepStrictEqual(d.conditions(), ['exhaustion', 'hangover']);
  assert.strictEqual(d.last().extra, 'a hangover begins');
  assert.strictEqual(d.cd.intoxExhaustion, 1, 'still counted: it ends with the hangover');
});

test('no hangover without exhaustion from drinking — or when that exhaustion is already gone', () => {
  const clean = drinker({ con: 2, fields: { intoxication: 3 }, exhaustion: 2, conditions: ['exhaustion'] });
  typed(clean, '0');
  assert.deepStrictEqual(clean.conditions(), ['exhaustion'], 'the exhaustion came from elsewhere');
  const healed = drinker({ con: 2, fields: { intoxication: 3 }, cd: { intoxExhaustion: 1 } });
  typed(healed, '0');
  assert.deepStrictEqual(healed.conditions(), []);
  assert.strictEqual('intoxExhaustion' in healed.cd, false, 'the slate is clean');
});

// ── Liquid Courage ───────────────────────────────────────────────────────────
test('picked from the condition list, Liquid Courage rolls its d4 at once', () => {
  const d = drinker({ dice: [D(2, 4)] });
  d.fn.setCondition('liquid courage', true);
  assert.deepStrictEqual(plain(d.last()), { who: 'Sir Drinkalot', action: 'Liquid Courage', total: 2, detail: '1d4[2]',
    extra: 'Liquid Courage for 1 hour: advantage on Charisma skill checks' });
  assert.deepStrictEqual(plain(d.cd.liquidCourage), { effect: 2 });
  assert.deepStrictEqual(plain(d.cd.conditions), ['liquid courage']);
});

test('effect 1 gives 5 temporary hit points, and takes what is left of them when it ends', () => {
  const d = drinker({ dice: [D(1, 4)] });
  d.fn.setCondition('liquid courage', true);
  assert.strictEqual(d.fields.hpTemp, 5);
  d.fields.hpTemp = 3;                                   // two of them were lost in a fight
  d.fn.setCondition('liquid courage', false);
  assert.strictEqual(d.fields.hpTemp, '');
  assert.strictEqual('liquidCourage' in d.cd, false);
});

test('temporary hit points do not add up: more than 5 held are left alone, at the start and at the end', () => {
  const d = drinker({ fields: { hpTemp: 8 }, dice: [D(1, 4)] });
  d.fn.setCondition('liquid courage', true);
  assert.strictEqual(d.fields.hpTemp, 8);
  assert.deepStrictEqual(plain(d.cd.liquidCourage), { effect: 1 });
  d.fn.setCondition('liquid courage', false);
  assert.strictEqual(d.fields.hpTemp, 8);
});

test('temporary hit points from another source, gained during the hour, stay when it ends', () => {
  const d = drinker({ dice: [D(1, 4)] });
  d.fn.setCondition('liquid courage', true);
  d.fields.hpTemp = 12;
  d.fn.setCondition('liquid courage', false);
  assert.strictEqual(d.fields.hpTemp, 12);
});

test('the advantage follows the effect rolled: Charisma skills (2), every Charisma check (4), none otherwise', () => {
  const adv = effect => { const d = drinker({ conditions: ['liquid courage'], cd: { liquidCourage: { effect } } });
    return [d.fn.conditionCheckAdv('cha', true), d.fn.conditionCheckAdv('cha', false), d.fn.conditionCheckAdv('wis', true)]; };
  assert.deepStrictEqual(adv(2), ['Liquid Courage', '', '']);
  assert.deepStrictEqual(adv(4), ['Liquid Courage', 'Liquid Courage', '']);
  assert.deepStrictEqual(adv(1), ['', '', '']);
  assert.deepStrictEqual(adv(3), ['', '', '']);
  const off = drinker({ cd: { liquidCourage: { effect: 4 } } });   // the condition itself is not on
  assert.strictEqual(off.fn.conditionCheckAdv('cha', true), '');
});

// The disadvantages belong to effect 4 alone (2026-12-23): they are no part of the other three.
const SIX = ['str', 'dex', 'con', 'int', 'wis', 'cha'];
const courage = effect => drinker({ conditions: ['liquid courage'], cd: effect ? { liquidCourage: { effect } } : {} });

test('effect 4 alone brings disadvantage: on Wisdom and Dexterity saves and on Intelligence and Wisdom checks', () => {
  const d = courage(4);
  assert.deepStrictEqual(SIX.map(ab => d.fn.conditionSave(ab).dis), [false, true, false, false, true, false]);
  assert.deepStrictEqual(SIX.map(ab => d.fn.conditionCheckDis(ab)), [false, false, false, true, true, false]);
  assert.strictEqual(d.fn.conditionCheckDis(), false, 'not on every check');
  assert.strictEqual(d.fn.liquidCourageNote(), 'Liquid Courage (1 hour): advantage on Charisma ability checks · disadvantage on Wisdom and Dexterity saving throws, and on Intelligence and Wisdom ability checks');
});

test('effects 1, 2 and 3 bring no disadvantage at all, and neither does Liquid Courage with no d4 rolled', () => {
  const none = [false, false, false, false, false, false];
  for (const effect of [1, 2, 3, 0]) {
    const d = courage(effect);
    assert.deepStrictEqual(SIX.map(ab => d.fn.conditionSave(ab).dis), none, 'saves, effect ' + effect);
    assert.deepStrictEqual(SIX.map(ab => d.fn.conditionCheckDis(ab)), none, 'checks, effect ' + effect);
    assert.deepStrictEqual(plain(d.fn.liquidCourageMech()), {}, 'no flags, effect ' + effect);
  }
  assert.strictEqual(courage(1).fn.liquidCourageNote(), 'Liquid Courage (1 hour): 5 temporary hit points');
  assert.strictEqual(courage(2).fn.liquidCourageNote(), 'Liquid Courage (1 hour): advantage on Charisma skill checks');
  assert.strictEqual(courage(3).fn.liquidCourageNote(), 'Liquid Courage (1 hour): advantage on saving throws against fear');
  assert.strictEqual(courage(0).fn.liquidCourageNote(), 'Liquid Courage (1 hour): no effect rolled');
});

test('the disadvantages of effect 4 go when Liquid Courage ends, and a new d4 replaces them', () => {
  const d = drinker({ dice: [D(4, 4), D(2, 4)] });
  d.fn.setCondition('liquid courage', true);
  assert.strictEqual(d.fn.conditionSave('wis').dis, true);
  d.fn.setCondition('liquid courage', false);
  assert.deepStrictEqual([d.fn.conditionSave('wis').dis, d.fn.conditionSave('dex').dis, d.fn.conditionCheckDis('int')], [false, false, false]);
  d.fn.setCondition('liquid courage', true);              // picked again: this time the d4 gives 2
  assert.deepStrictEqual([d.fn.conditionSave('wis').dis, d.fn.conditionCheckDis('wis'), d.fn.conditionCheckAdv('cha', true)], [false, false, 'Liquid Courage']);
});

test('with the advantage against fear, a save says what it comes to against fear', () => {
  const fear = (dice, mode) => { const d = drinker({ conditions: ['liquid courage'], cd: { liquidCourage: { effect: 3 } }, dice });
    const r = d.g.DiceRoll.d20Check(1, mode); return d.fn.fearSaveNote(r, mode); };
  assert.strictEqual(fear([D(8, 20), D(15, 20)], 'normal'), 'against fear: 16 (Liquid Courage, advantage: the higher of 8 and 15)');
  assert.strictEqual(fear([D(8, 20), D(15, 20)], 'disadv'), 'against fear: 9 (Liquid Courage, its advantage cancels the disadvantage: the first d20, 8)');
  assert.strictEqual(fear([D(8, 20), D(15, 20)], 'adv'), 'against fear: 16 (Liquid Courage, the same roll, already at advantage)');
  const other = drinker({ conditions: ['liquid courage'], cd: { liquidCourage: { effect: 2 } }, dice: [D(8, 20)] });
  assert.strictEqual(other.fn.fearSaveNote(other.g.DiceRoll.d20Check(1, 'normal'), 'normal'), '', 'another effect: nothing is said');
});

test('a Wisdom save with effect 4 is rolled at disadvantage; with effect 3 it is a plain roll that says what it is against fear', () => {
  const save = effect => { const d = drinker({ conditions: ['liquid courage'], cd: { liquidCourage: { effect } }, dice: [D(14, 20), D(6, 20)] });
    return d.fn.rollSaveEntry({ key: 'wis', label: 'Wisdom' }, 1, 'normal'); };
  const four = save(4);
  assert.strictEqual(four.total, 7, 'the lower d20');
  assert.match(four.detail, /\(condition: disadvantage\)$/);
  assert.strictEqual(four.extra, null, 'effect 4 has no advantage against fear');
  const three = save(3);
  assert.strictEqual(three.total, 15, 'one d20');
  assert.ok(!/disadvantage/.test(three.detail), 'no disadvantage with effect 3');
  assert.strictEqual(three.extra, 'against fear: 15 (Liquid Courage, advantage: the higher of 14 and 6)');
});

// ── Hangover ─────────────────────────────────────────────────────────────────
test('a hangover brings disadvantage on Dexterity checks and Dexterity saves, on nothing else', () => {
  const d = drinker({ conditions: ['hangover'] });
  assert.deepStrictEqual(['str', 'dex', 'con', 'int', 'wis', 'cha'].map(ab => d.fn.conditionSave(ab).dis), [false, true, false, false, false, false]);
  assert.deepStrictEqual(['str', 'dex', 'con', 'int', 'wis', 'cha'].map(ab => d.fn.conditionCheckDis(ab)), [false, true, false, false, false, false]);
  const c = d.fn.CONDITION_BY_ID.hangover;
  assert.match(c.note(), /vulnerable to thunder and light damage/);
});

test('taking the hangover off by hand (Greater Restoration) stops counting the exhaustion that brought it', () => {
  const d = drinker({ conditions: ['hangover'], cd: { intoxExhaustion: 2 } });
  d.fn.setCondition('hangover', false);
  assert.deepStrictEqual(d.conditions(), []);
  assert.strictEqual('intoxExhaustion' in d.cd, false);
});

// ── rests ────────────────────────────────────────────────────────────────────
const restLines = (d, kind) => plain(d.fn.drinkRestLines(kind).map(l => l.text));
const takeRest = (d, kind) => d.fn.drinkRestLines(kind).forEach(l => l.apply());

test('a short rest takes 2 levels of intoxication off, a long rest all of them', () => {
  const d = drinker({ fields: { intoxication: 5 } });
  assert.deepStrictEqual(restLines(d, 'short'), ['Intoxication 5 → 3']);
  assert.deepStrictEqual(restLines(d, 'long'), ['Intoxication 5 → 0']);
  takeRest(d, 'short');
  assert.strictEqual(d.fields.intoxication, 3);
  takeRest(d, 'long');
  assert.strictEqual(d.fields.intoxication, '');
  assert.deepStrictEqual(restLines(d, 'long'), [], 'sober: nothing to list');
});

test('the half of a watered drink is counted when sobering up', () => {
  const d = drinker({ fields: { intoxication: 2 }, cd: { intoxHalf: true } });
  assert.deepStrictEqual(restLines(d, 'short'), ['Intoxication 2½ → 0½']);
  takeRest(d, 'short');
  assert.strictEqual(d.fields.intoxication, '');
  assert.strictEqual(d.cd.intoxHalf, true);
  assert.deepStrictEqual(restLines(d, 'long'), ['Intoxication 0½ → 0']);
});

test('the rest that sleeps the drink off begins the hangover, and does not end it', () => {
  const d = drinker({ fields: { intoxication: 4 }, cd: { intoxExhaustion: 1 }, exhaustion: 1, conditions: ['unconscious', 'exhaustion'] });
  const lines = d.fn.drinkRestLines('long');             // the rest window lists its lines first …
  assert.deepStrictEqual(plain(lines.map(l => l.text)), ['Intoxication 4 → 0: a hangover begins']);
  d.g.exhaustionLevel = 0;                               // … then the rest's own line takes the level of exhaustion off …
  lines.forEach(l => l.apply());                         // … before the drink's lines are applied
  assert.deepStrictEqual(d.conditions(), ['unconscious', 'exhaustion', 'hangover'], 'it begins all the same: it was counted before the rest');
});

test('the next long rest — one that begins sober — ends the hangover; a short rest does not', () => {
  const d = drinker({ conditions: ['hangover'], cd: { intoxExhaustion: 1 } });
  assert.deepStrictEqual(restLines(d, 'short'), []);
  assert.deepStrictEqual(restLines(d, 'long'), ['Hangover ends']);
  takeRest(d, 'long');
  assert.deepStrictEqual(d.conditions(), []);
  assert.strictEqual('intoxExhaustion' in d.cd, false);
});

test('a short rest that takes the last levels off begins the hangover too', () => {
  const d = drinker({ fields: { intoxication: 2 }, cd: { intoxExhaustion: 1 }, exhaustion: 1, conditions: ['exhaustion'] });
  assert.deepStrictEqual(restLines(d, 'short'), ['Intoxication 2 → 0: a hangover begins']);
  takeRest(d, 'short');
  assert.deepStrictEqual(d.conditions(), ['exhaustion', 'hangover']);
});

test('drinking again while hung over: the long rest sobers up and the hangover stays', () => {
  const d = drinker({ fields: { intoxication: 2 }, conditions: ['hangover'], cd: { intoxExhaustion: 1 }, exhaustion: 1 });
  assert.deepStrictEqual(restLines(d, 'long'), ['Intoxication 2 → 0: a hangover begins']);
  takeRest(d, 'long');
  assert.deepStrictEqual(d.conditions(), ['hangover']);
});

test('Liquid Courage ends with any rest: its hour is over, and its effect goes', () => {
  const d = drinker({ conditions: ['liquid courage'], cd: { liquidCourage: { effect: 1, tempHp: true } }, fields: { hpTemp: 5 } });
  assert.deepStrictEqual(restLines(d, 'short'), ['Liquid Courage ends: its hour is over']);
  takeRest(d, 'short');
  assert.deepStrictEqual(d.conditions(), []);
  assert.strictEqual(d.fields.hpTemp, '');
});

// ── one more advantage or disadvantage on a roll already made ────────────────
test('one more advantage or disadvantage: a second die, a cancelling, or no change', () => {
  const more = (dice, mode, what) => { const d = drinker({ dice }); return plain(d.fn.rollWithOneMore(d.g.DiceRoll.d20Check(0, mode), mode, what)); };
  assert.deepStrictEqual(more([D(8, 20), D(15, 20)], 'normal', 'adv'), { kept: 15, second: 15 });
  assert.deepStrictEqual(more([D(8, 20), D(15, 20)], 'normal', 'disadv'), { kept: 8, second: 15 });
  assert.deepStrictEqual(more([D(8, 20), D(15, 20)], 'adv', 'disadv'), { kept: 8, cancels: true });
  assert.deepStrictEqual(more([D(8, 20), D(15, 20)], 'disadv', 'adv'), { kept: 8, cancels: true });
  assert.deepStrictEqual(more([D(8, 20), D(15, 20)], 'adv', 'adv'), { kept: 15 });
});
