'use strict';
// The character sheet's rule arithmetic (npcs/npc_tool.html): class levels, spell slots,
// proficiency bonus, Hit Dice and the small text helpers the dial is built on.
const test = require('node:test');
const assert = require('node:assert');
const { load, plain } = require('./helpers/source');

const FILE = 'npcs/npc_tool.html';

// ── class lines and spell slots ──────────────────────────────────────────────
// classInfoFor asks the open sheet for each class's subclass; the fake answers from `subs`.
function classRules(subs = {}) {
  return load(FILE, ['CLASS_DATA', 'FULL_CASTER_SLOTS', 'WARLOCK_PACT', 'classInfoFor', 'parseClassLevel', 'computeSpellSlots', 'hitDiceNotation'],
    { subclassOf: cls => subs[cls] || '' });
}
const slotsOf = (line, subs) => { const r = classRules(subs); return plain(r.computeSpellSlots(r.parseClassLevel(line))); };
const names = rows => plain(rows).map(r => r.name + ' ' + r.level);

test('a class line is read into classes and levels', () => {
  const { parseClassLevel } = classRules();
  assert.deepStrictEqual(names(parseClassLevel('Fighter 5')), ['fighter 5']);
  assert.deepStrictEqual(names(parseClassLevel('Paladin 6 / Sorcerer 3')), ['paladin 6', 'sorcerer 3']);
  assert.deepStrictEqual(names(parseClassLevel('Paladin 6, Sorcerer 3')), ['paladin 6', 'sorcerer 3']);
  assert.deepStrictEqual(names(parseClassLevel('Wizard')), ['wizard 0'], 'no number = level 0');
});

test('an empty or unreadable class line gives no classes', () => {
  const { parseClassLevel } = classRules();
  assert.deepStrictEqual(plain(parseClassLevel('')), []);
  assert.deepStrictEqual(plain(parseClassLevel('   ')), []);
  assert.deepStrictEqual(plain(parseClassLevel(null)), []);
  assert.deepStrictEqual(plain(parseClassLevel('10')), [], 'a level without a class name');
});

test('an unknown (homebrew) class is kept, with no class data', () => {
  const { parseClassLevel } = classRules();
  const [row] = parseClassLevel('Blood Hunter 3');
  assert.strictEqual(row.name, 'blood hunter');
  assert.strictEqual(row.level, 3);
  assert.strictEqual(row.info, null);
});

test('full casters follow the standard slot table', () => {
  assert.deepStrictEqual(slotsOf('Wizard 1'), [2, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual(slotsOf('Cleric 5'), [4, 3, 2, 0, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual(slotsOf('Druid 20'), [4, 3, 3, 3, 3, 2, 2, 1, 1]);
});

test('non-casters have no slots', () => {
  assert.deepStrictEqual(slotsOf('Fighter 20'), [0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual(slotsOf('Barbarian 5 / Rogue 5'), [0, 0, 0, 0, 0, 0, 0, 0, 0]);
});

test('half casters start at class level 2 and count half their level, rounded up', () => {
  assert.deepStrictEqual(slotsOf('Paladin 1'), [0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual(slotsOf('Paladin 2'), [2, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual(slotsOf('Ranger 5'), [4, 2, 0, 0, 0, 0, 0, 0, 0]);
});

test('multiclass casters add their levels, half casters rounded down', () => {
  // paladin 6 → 3, sorcerer 3 → 3: a 6th-level caster
  assert.deepStrictEqual(slotsOf('Paladin 6 / Sorcerer 3'), [4, 3, 3, 0, 0, 0, 0, 0, 0]);
  // paladin 5 → 2 (rounded down), wizard 1 → 1: a 3rd-level caster
  assert.deepStrictEqual(slotsOf('Paladin 5 / Wizard 1'), [4, 2, 0, 0, 0, 0, 0, 0, 0]);
});

test('Pact Magic slots are separate and are added to the table', () => {
  assert.deepStrictEqual(slotsOf('Warlock 5'), [0, 0, 2, 0, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual(slotsOf('Warlock 17'), [0, 0, 0, 0, 4, 0, 0, 0, 0]);
  // wizard 3 gives 4 + 2; warlock 3 adds two 2nd-level pact slots
  assert.deepStrictEqual(slotsOf('Wizard 3 / Warlock 3'), [4, 4, 0, 0, 0, 0, 0, 0, 0]);
});

test('Eldritch Knight and Arcane Trickster are third casters from level 3', () => {
  const ek = { fighter: 'Eldritch Knight' }, at = { rogue: 'Arcane Trickster' };
  assert.deepStrictEqual(slotsOf('Fighter 2', ek), [0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual(slotsOf('Fighter 3', ek), [2, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual(slotsOf('Fighter 7', ek), [4, 2, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual(slotsOf('Rogue 3', at), [2, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual(slotsOf('Fighter 7'), [0, 0, 0, 0, 0, 0, 0, 0, 0], 'another fighter subclass has none');
  // multiclassed: fighter 6 → 2 (a third, rounded down) + wizard 2 → a 4th-level caster
  assert.deepStrictEqual(slotsOf('Fighter 6 / Wizard 2', ek), [4, 3, 0, 0, 0, 0, 0, 0, 0]);
});

test('a third caster uses Intelligence', () => {
  const { classInfoFor } = classRules({ fighter: 'Eldritch Knight' });
  assert.strictEqual(classInfoFor('fighter', 3).spellAbility, 'int');
  assert.strictEqual(classInfoFor('fighter', 2).spellAbility, null);
  assert.strictEqual(classInfoFor('fighter', 3, 'Champion').caster, 0, 'a subclass passed in wins over the sheet');
});

// ── Hit Dice (house rule) ────────────────────────────────────────────────────
// House rule: a character gains a Hit Die at every ODD character level (1, 3, 5 …), so the
// total is half the level, rounded up; the die is the class that took that level.
test('Hit Dice are gained at odd character levels only', () => {
  const { CLASS_DATA, parseClassLevel, hitDiceNotation } = classRules();
  const die = cls => 'd' + CLASS_DATA[cls].hit;
  assert.strictEqual(hitDiceNotation(parseClassLevel('Fighter 1')), '1' + die('fighter'));
  assert.strictEqual(hitDiceNotation(parseClassLevel('Fighter 2')), '1' + die('fighter'));
  assert.strictEqual(hitDiceNotation(parseClassLevel('Fighter 5')), '3' + die('fighter'));
  assert.strictEqual(hitDiceNotation(parseClassLevel('Fighter 6')), '3' + die('fighter'));
  assert.strictEqual(hitDiceNotation(parseClassLevel('Wizard 20')), '10' + die('wizard'));
});

test('multiclass Hit Dice follow the character level, biggest die first', () => {
  const { CLASS_DATA, parseClassLevel, hitDiceNotation } = classRules();
  // character levels 1-6 are paladin (dice at 1, 3, 5), 7-9 sorcerer (dice at 7, 9)
  assert.strictEqual(hitDiceNotation(parseClassLevel('Paladin 6 / Sorcerer 3')),
    '3d' + CLASS_DATA.paladin.hit + ' + 2d' + CLASS_DATA.sorcerer.hit);
  // levels 1-2 wizard (die at 1), 3-4 fighter (die at 3): the bigger die is listed first
  assert.strictEqual(hitDiceNotation(parseClassLevel('Wizard 2 / Fighter 2')),
    '1d' + CLASS_DATA.fighter.hit + ' + 1d' + CLASS_DATA.wizard.hit);
  assert.strictEqual(hitDiceNotation([]), '');
});

// ── small rule numbers ───────────────────────────────────────────────────────
const rules = load(FILE, ['calcProfBonus', 'abilityMod', 'crToProfBonus', 'sneakAttackDice', 'martialArtsDie', 'signedNum', 'ordinal',
  'spellLevelLabel', 'intFrom', 'weaponCritRange']);

test('proficiency bonus by total level', () => {
  const at = [1, 4, 5, 8, 9, 12, 13, 16, 17, 20].map(rules.calcProfBonus);
  assert.deepStrictEqual(at, [2, 2, 3, 3, 4, 4, 5, 5, 6, 6]);
  assert.strictEqual(rules.calcProfBonus(0), 2, 'a sheet without a level still has +2');
});

test('ability modifier from a score', () => {
  assert.strictEqual(rules.abilityMod(10), '+0');
  assert.strictEqual(rules.abilityMod(11), '+0');
  assert.strictEqual(rules.abilityMod(9), '-1');
  assert.strictEqual(rules.abilityMod(8), '-1');
  assert.strictEqual(rules.abilityMod(15), '+2');
  assert.strictEqual(rules.abilityMod('20'), '+5');
  assert.strictEqual(rules.abilityMod(1), '-5');
});

test('proficiency bonus of a monster from its challenge rating', () => {
  const pb = rules.crToProfBonus;
  assert.deepStrictEqual(['0', '1/8', '1/4', '1/2', '4'].map(pb), [2, 2, 2, 2, 2]);
  assert.deepStrictEqual(['5', '8', '9', '13', '17', '21', '25', '29', '30'].map(pb), [3, 3, 4, 5, 6, 7, 8, 9, 9]);
  assert.strictEqual(pb('5 (1,800 XP)'), 3, 'text after the number is ignored');
  assert.strictEqual(pb(''), 2);
  assert.strictEqual(pb(null), 2);
  assert.strictEqual(pb('unknown'), 2);
});

test('class dice by level', () => {
  assert.deepStrictEqual([1, 2, 3, 19, 20].map(rules.sneakAttackDice), [1, 1, 2, 10, 10]);
  assert.deepStrictEqual([1, 4, 5, 10, 11, 16, 17, 20].map(rules.martialArtsDie), ['d4', 'd4', 'd6', 'd6', 'd8', 'd8', 'd10', 'd10']);
});

test('number and level wording', () => {
  assert.strictEqual(rules.signedNum(3), '+3');
  assert.strictEqual(rules.signedNum(0), '+0');
  assert.strictEqual(rules.signedNum(-1), '-1');
  assert.deepStrictEqual([1, 2, 3, 4, 9].map(rules.ordinal), ['1st', '2nd', '3rd', '4th', '9th']);
  assert.strictEqual(rules.spellLevelLabel(0), 'Cantrip');
  assert.strictEqual(rules.spellLevelLabel(3), '3rd level');
});

test('intFrom reads the first whole number out of a field', () => {
  assert.strictEqual(rules.intFrom('12 ft'), 12);
  assert.strictEqual(rules.intFrom('-3'), -3);
  assert.strictEqual(rules.intFrom('about 7 or 8'), 7);
  assert.strictEqual(rules.intFrom('none'), 0);
  assert.strictEqual(rules.intFrom(null), 0);
});

test('a weapon crits on 20 unless it says 19 or 18', () => {
  assert.strictEqual(rules.weaponCritRange({ critRange: '19' }), 19);
  assert.strictEqual(rules.weaponCritRange({ critRange: 18 }), 18);
  assert.strictEqual(rules.weaponCritRange({ critRange: '17' }), 20, 'anything else is ignored');
  assert.strictEqual(rules.weaponCritRange({}), 20);
  assert.strictEqual(rules.weaponCritRange(null), 20);
});

// ── text helpers ─────────────────────────────────────────────────────────────
const text = load(FILE, ['slugify', 'escHtml', 'hexToRgba', 'ruleWords', 'countWord', 'ABILITY_KEYS', 'ABILITY_LONG', 'normAbility']);

test('slugify makes a sheet id out of a name', () => {
  assert.strictEqual(text.slugify('Sir Testalot'), 'sir_testalot');
  assert.strictEqual(text.slugify("  Mira's  Wolf!! "), 'mira_s_wolf');
  assert.strictEqual(text.slugify(''), 'npc', 'never an empty id');
  assert.strictEqual(text.slugify('***'), 'npc');
});

test('escHtml makes text safe to put in markup', () => {
  assert.strictEqual(text.escHtml(`<b a="1">Bob's & co</b>`), '&lt;b a=&quot;1&quot;&gt;Bob&#39;s &amp; co&lt;/b&gt;');
  assert.strictEqual(text.escHtml(null), '');
  assert.strictEqual(text.escHtml(0), '0');
});

test('hexToRgba turns a colour into one with opacity', () => {
  assert.strictEqual(text.hexToRgba('#ff8800', 0.5), 'rgba(255,136,0,0.5)');
  assert.strictEqual(text.hexToRgba('FF8800', 1), 'rgba(255,136,0,1)');
  assert.strictEqual(text.hexToRgba('red', 0.5), 'red', 'anything else is passed through');
});

test('countWord reads "two" and "three" as whole words in a rule sentence', () => {
  assert.strictEqual(text.countWord('Choose two skills from the list'), 2);
  assert.strictEqual(text.countWord('Three languages of your choice'), 3);
  assert.strictEqual(text.countWord('One type of artisan tools'), 1);
  assert.strictEqual(text.countWord('a twofold blessing'), 1, 'not inside another word');
  assert.strictEqual(text.countWord(''), 1);
});

test('normAbility recognises an ability however it is written', () => {
  assert.strictEqual(text.normAbility('Charisma'), 'cha');
  assert.strictEqual(text.normAbility('WIS'), 'wis');
  assert.strictEqual(text.normAbility('cha mod'), 'cha');
  assert.strictEqual(text.normAbility('Intelligence-based'), 'int');
  assert.strictEqual(text.normAbility('luck'), '');
  assert.strictEqual(text.normAbility(null), '');
});
