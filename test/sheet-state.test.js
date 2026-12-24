'use strict';
// Sheet rules that depend on the state of the sheet (npcs/npc_tool.html): conditions,
// what a rest restores, weapon proficiency, and how spell text becomes a roll.
// The page is replaced by a fake sheet (helpers/fake-sheet.js); the functions are the real ones.
const test = require('node:test');
const assert = require('node:assert');
const { load, plain, fixedDice } = require('./helpers/source');
const { fakeSheet } = require('./helpers/fake-sheet');

const FILE = 'npcs/npc_tool.html';

// ── conditions ───────────────────────────────────────────────────────────────
// `active` is the list of condition chips that are on; `exhaustion` the exhaustion level.
function conditions(active = [], exhaustion = 0) {
  // Liquid Courage's mechanics entry is read from the effect its d4 gave (test/sheet-drink.test.js):
  // with no sheet open it has none.
  return load(FILE, ['CONDITIONS_5E', 'CONDITION_BY_ID', 'conditionAttackMode', 'conditionCheckDis', 'conditionSave',
                     'LIQUID_COURAGE_EFFECTS', 'liquidCourageEffect', 'liquidCourageMech'],
    { activeConditions: active, exhaustionLevel: exhaustion, currentSheet: null });
}

test('no condition changes nothing', () => {
  const c = conditions();
  assert.strictEqual(c.conditionAttackMode(), 'normal');
  assert.strictEqual(c.conditionCheckDis(), false);
  assert.deepStrictEqual(plain(c.conditionSave('dex')), { dis: false, fail: null });
});

test('conditions that hamper attacks give disadvantage on attack rolls', () => {
  for (const id of ['blinded', 'frightened', 'poisoned', 'prone', 'restrained']) {
    assert.strictEqual(conditions([id]).conditionAttackMode(), 'disadv', id);
  }
  assert.strictEqual(conditions(['invisible']).conditionAttackMode(), 'adv');
  assert.strictEqual(conditions(['charmed', 'deafened', 'grappled']).conditionAttackMode(), 'normal');
});

test('Poisoned, Frightened and the Exhaustion chip give disadvantage on ability checks', () => {
  for (const id of ['poisoned', 'frightened', 'exhaustion']) {
    assert.strictEqual(conditions([id]).conditionCheckDis(), true, id);
  }
  assert.strictEqual(conditions(['prone', 'restrained', 'blinded']).conditionCheckDis(), false);
});

test('Restrained gives disadvantage on Dexterity saves only', () => {
  const c = conditions(['restrained']);
  assert.strictEqual(c.conditionSave('dex').dis, true);
  assert.strictEqual(c.conditionSave('str').dis, false);
  assert.strictEqual(c.conditionSave('wis').dis, false);
});

test('Paralyzed, Petrified, Stunned and Unconscious fail Strength and Dexterity saves', () => {
  for (const [id, name] of [['paralyzed', 'Paralyzed'], ['petrified', 'Petrified'], ['stunned', 'Stunned'], ['unconscious', 'Unconscious']]) {
    const c = conditions([id]);
    assert.strictEqual(c.conditionSave('str').fail, name);
    assert.strictEqual(c.conditionSave('dex').fail, name);
    assert.strictEqual(c.conditionSave('con').fail, null, id + ' does not fail a Constitution save');
  }
});

test('exhaustion level 3 gives disadvantage on attacks and saves; level 2 does not', () => {
  assert.strictEqual(conditions([], 3).conditionAttackMode(), 'disadv');
  assert.strictEqual(conditions([], 3).conditionSave('wis').dis, true);
  assert.strictEqual(conditions([], 2).conditionAttackMode(), 'normal');
  assert.strictEqual(conditions([], 2).conditionSave('wis').dis, false);
});

test('every condition has an id, a name, a colour, a description and a mechanics entry', () => {
  const { CONDITIONS_5E, CONDITION_BY_ID } = conditions();
  assert.ok(CONDITIONS_5E.length >= 15);
  for (const c of CONDITIONS_5E) {
    assert.ok(c.id && c.name && c.desc && /^#[0-9a-f]{6}$/i.test(c.color) && c.mech && typeof c.mech === 'object', JSON.stringify(c));
    assert.strictEqual(CONDITION_BY_ID[c.id], c);
  }
});

// A roll's mode after the sheet's own advantage / disadvantage sources are applied.
const { sheetRollMode } = load(FILE, ['sheetRollMode']);

test('one source of advantage or disadvantage sets the mode and names itself', () => {
  assert.deepStrictEqual(plain(sheetRollMode('normal', 'Reckless Attack', '')), { mode: 'adv', note: ' (Reckless Attack: advantage)' });
  assert.deepStrictEqual(plain(sheetRollMode('normal', '', 'Poisoned')), { mode: 'disadv', note: ' (Poisoned: disadvantage)' });
});

test('advantage and disadvantage together cancel out', () => {
  assert.deepStrictEqual(plain(sheetRollMode('normal', 'Reckless Attack', 'Poisoned')), { mode: 'normal', note: '' });
  assert.deepStrictEqual(plain(sheetRollMode('normal', '', '')), { mode: 'normal', note: '' });
});

test('a mode the player picked by hand is never overridden', () => {
  assert.deepStrictEqual(plain(sheetRollMode('adv', '', 'Poisoned')), { mode: 'adv', note: '' });
  assert.deepStrictEqual(plain(sheetRollMode('disadv', 'Reckless Attack', '')), { mode: 'disadv', note: '' });
});

// ── rests ────────────────────────────────────────────────────────────────────
// House rules (2026-12-23): a long rest heals 1d4 + Constitution modifier per character
// level and brings every Hit Die back; a short rest takes one Hit Die (a character has as many
// short rests between long rests as it has Hit Dice) and gives the option to heal 1d4 + CON.
// restPlan(kind) lists what a rest will do; each line carries the function that does it.
// `opts`: `level` (character level) or `warlock` (warlock level), `con` (Constitution modifier),
// `dice` (the faces to come, as fixedDice takes them), exhaustion, the spell concentrated on,
// the class resources that recharge, a Song of Rest waiting for the sheet.
function rest(fields, opts = {}) {
  const sheet = fakeSheet(fields);
  const log = [];
  const dice = load('dice-roll.js', ['rollDie', 'rollN', 'expressionTerms', 'rollExpression', 'fmtMod'], { Math: fixedDice(opts.dice || []) });
  const fn = load(FILE, ['WARLOCK_PACT', 'ordinal', 'intFrom', 'slotVal', 'slotUsed', 'setCsField', 'hitDiceTotalCount', 'hitDiceLeft', 'characterLevel', 'restHeal', 'restPlan'], sheet.globals({
    DiceRoll: dice,
    exhaustionLevel: opts.exhaustion || 0,
    setExhaustion: n => log.push('exhaustion ' + n),
    concentrationNow: () => (opts.concentration ? { spell: opts.concentration } : null),
    setConcentration: () => log.push('concentration ended'),
    classRowsData: () => (opts.warlock ? [{ name: 'warlock', level: opts.warlock }] : opts.level ? [{ name: 'fighter', level: opts.level }] : []),
    getAbilityMod: () => opts.con || 0,
    songWaiting: () => opts.song || null,
    songAnswered: () => log.push('song answered'),
    drinkRestLines: () => [],
    applyRest: () => opts.recharged || [],
    renderSlotTable() {}, refreshSpellCastStates() {},
  }));
  const lines = kind => fn.restPlan(kind);
  const shown = kind => plain(lines(kind).filter(l => !l.hidden).map(l => l.text));
  // takes the rest with every line ticked; returns what each line said for the roll log
  const take = kind => plain(lines(kind).map(l => { const said = l.apply(); return typeof said === 'string' ? said : l.text; }).filter(Boolean));
  return { fields, log, shown, take, hitDiceTotalCount: fn.hitDiceTotalCount, characterLevel: fn.characterLevel };
}
const D4 = face => [face, 4];

test('a long rest heals 1d4 + Constitution modifier per character level, and restores temporary hit points and spell slots', () => {
  const r = rest({ hpCurrent: 10, hpMax: 40, hpTemp: 5, spellSlotUsed1: 2, spellSlotUsed3: 1, hitDice: 3, hitDiceTotal: '3d10' },
                 { level: 5, con: 2, dice: [D4(1), D4(3), D4(2), D4(4), D4(4)] });
  assert.deepStrictEqual(r.shown('long'), ['Hit points: heal 5d4 +10 (1d4 +2 per level)', 'Temporary hit points 5 → 0', 'Spell slots: 3 used → all back']);
  const said = r.take('long');
  assert.strictEqual(r.fields.hpCurrent, 34, '10 + (1+3+2+4+4) + 5 × 2');
  assert.strictEqual(said[0], 'Hit points 10 → 34 of 40: healed 24 (5d4[1,3,2,4,4], +2 each)');
  assert.strictEqual(r.fields.hpTemp, '');
  assert.strictEqual(r.fields.spellSlotUsed1, '');
  assert.strictEqual(r.fields.spellSlotUsed3, '');
});

test('the long rest healing stops at the hit point maximum', () => {
  const r = rest({ hpCurrent: 38, hpMax: 40, hitDice: 1, hitDiceTotal: '1d10' }, { level: 2, con: 3, dice: [D4(4), D4(4)] });
  assert.deepStrictEqual(r.take('long'), ['Hit points 38 → 40 of 40: healed 14 (2d4[4,4], +3 each)']);
  assert.strictEqual(r.fields.hpCurrent, 40);
});

test('a die never heals less than nothing: a low roll with a negative Constitution modifier counts 0', () => {
  const r = rest({ hpCurrent: 1, hpMax: 40, hitDice: 2, hitDiceTotal: '2d6' }, { level: 3, con: -2, dice: [D4(1), D4(2), D4(4)] });
  assert.deepStrictEqual(r.shown('long'), ['Hit points: heal 3d4 -6 (1d4 -2 per level)']);
  r.take('long');
  assert.strictEqual(r.fields.hpCurrent, 3, '0 + 0 + 2');
});

test('a long rest on a fresh sheet has nothing to list', () => {
  const r = rest({ hpCurrent: 40, hpMax: 40, hitDice: 3, hitDiceTotal: '3d8' }, { level: 5 });
  assert.deepStrictEqual(r.shown('long'), []);
});

test('a sheet with no class levels is not healed by a long rest', () => {
  const r = rest({ hpCurrent: 5, hpMax: 40 });
  assert.deepStrictEqual(r.shown('long'), []);
  assert.strictEqual(r.characterLevel(), 0);
});

test('a long rest brings every Hit Die back, never past the total', () => {
  const after = (total, left) => { const r = rest({ hitDice: left, hitDiceTotal: total }); r.take('long'); return Number(r.fields.hitDice); };
  assert.strictEqual(after('10d8', 0), 10);
  assert.strictEqual(after('5d8', 2), 5);
  assert.strictEqual(after('3d10 + 2d6', 1), 5, 'a multiclass total counts all the dice');
  assert.strictEqual(rest({ hitDice: 2, hitDiceTotal: '5d8' }).shown('long')[0], 'Hit Dice 2 → 5');
  assert.deepStrictEqual(rest({ hitDice: 5, hitDiceTotal: '5d8' }).shown('long'), [], 'none missing: no line');
  assert.deepStrictEqual(rest({ hitDice: 7, hitDiceTotal: '5d8' }).shown('long'), [], 'more typed in than the total: left alone');
});

test('a Hit Dice Remaining field never filled in counts as all the Hit Dice', () => {
  const r = rest({ hpCurrent: 40, hpMax: 40, hitDice: '', hitDiceTotal: '3d8' }, { level: 5 });
  assert.deepStrictEqual(r.shown('long'), [], 'none missing');
  assert.deepStrictEqual(r.shown('short'), ['Short rest: Hit Dice 3 → 2 of 3']);
  r.take('short');
  assert.strictEqual(r.fields.hitDice, 2);
  const old = rest({ hpCurrent: 40, hpMax: 40, hitDice: 7, hitDiceTotal: '3d8' }, { level: 5 });
  assert.deepStrictEqual(old.shown('short'), ['Short rest: Hit Dice 3 → 2 of 3'], 'more typed in than the total counts as the total');
});

test('the Hit Dice total is read from the notation, or from a bare number', () => {
  assert.strictEqual(rest({ hitDiceTotal: '3d10 + 2d6' }).hitDiceTotalCount(), 5);
  assert.strictEqual(rest({ hitDiceTotal: '4' }).hitDiceTotalCount(), 4);
  assert.strictEqual(rest({ hitDiceTotal: '' }).hitDiceTotalCount(), 0);
});

test('a long rest lowers exhaustion by one and ends concentration', () => {
  const r = rest({ hitDice: 1, hitDiceTotal: '1d8' }, { exhaustion: 2, concentration: 'Bless' });
  assert.deepStrictEqual(r.shown('long'), ['Exhaustion 2 → 1', 'Concentration on Bless ends']);
  r.take('long');
  assert.deepStrictEqual(r.log, ['exhaustion 1', 'concentration ended']);
});

test('a rest names the class resources it recharges', () => {
  const r = rest({ hitDice: 1, hitDiceTotal: '1d8', hpCurrent: 9, hpMax: 9 }, { recharged: ['Rage', 'Ki'] });
  assert.deepStrictEqual(r.shown('long'), ['Recharged: Rage, Ki']);
  assert.deepStrictEqual(r.shown('short'), ['Short rest: Hit Dice 1 → 0 of 1', 'Recharged: Rage, Ki']);
});

test('a short rest takes one Hit Die and offers to heal 1d4 + Constitution modifier', () => {
  const r = rest({ hpCurrent: 10, hpMax: 40, hitDice: 2, hitDiceTotal: '3d8' }, { level: 5, con: 2, dice: [D4(3)] });
  assert.deepStrictEqual(r.shown('short'), ['Short rest: Hit Dice 2 → 1 of 3', 'Heal 1d4 +2']);
  assert.deepStrictEqual(r.take('short'), ['Short rest: Hit Dice 2 → 1 of 3', 'Hit points 10 → 15 of 40: healed 5 (1d4[3], +2)']);
  assert.strictEqual(r.fields.hitDice, 1);
  assert.strictEqual(r.fields.hpCurrent, 15);
});

test('at full hit points a short rest still takes its Hit Die, with nothing to heal', () => {
  const r = rest({ hpCurrent: 40, hpMax: 40, hitDice: 3, hitDiceTotal: '3d8' }, { level: 5, con: 2 });
  assert.deepStrictEqual(r.shown('short'), ['Short rest: Hit Dice 3 → 2 of 3']);
});

test('with no Hit Die left there is no short rest to take: no Hit Die line, no healing', () => {
  const r = rest({ hpCurrent: 10, hpMax: 40, hitDice: 0, hitDiceTotal: '3d8' }, { level: 5, con: 2 });
  assert.deepStrictEqual(r.shown('short'), []);
});

test('a Song of Rest waiting for the sheet adds its die to the short rest healing, once', () => {
  const r = rest({ hpCurrent: 10, hpMax: 40, hitDice: 2, hitDiceTotal: '3d8' },
                 { level: 5, con: 1, song: { id: 's1', die: 6, bard: 'Sir Singalot' }, dice: [D4(2), [5, 6]] });
  assert.deepStrictEqual(r.shown('short'), ['Short rest: Hit Dice 2 → 1 of 3', 'Heal 1d4 +1 + Song of Rest 1d6']);
  assert.strictEqual(r.take('short')[1], 'Hit points 10 → 18 of 40: healed 8 (1d4[2], +1; Song of Rest 1d6[5], by Sir Singalot)');
  assert.deepStrictEqual(r.log, ['song answered']);
});

test('a short rest returns Pact Magic slots', () => {
  const r = rest({ hpCurrent: 40, hpMax: 40, hitDice: 0, hitDiceTotal: '3d8', spellSlotUsed3: 2, spellSlotUsed1: 1 }, { warlock: 5 });
  assert.deepStrictEqual(r.shown('short'), ['Pact Magic: 2 3rd-level slots back']);
  r.take('short');
  assert.strictEqual(r.fields.spellSlotUsed3, '');
  assert.strictEqual(r.fields.spellSlotUsed1, 1, 'a slot of another level is not a pact slot');
  assert.strictEqual(r.fields.hitDice, 0);
});

test('a short rest returns no more pact slots than the warlock has', () => {
  // a level-1 warlock has one 1st-level pact slot; two used slots (one from another class) → one back
  const r = rest({ spellSlotUsed1: 2 }, { warlock: 1 });
  assert.deepStrictEqual(r.shown('short'), ['Pact Magic: 1 1st-level slot back']);
  r.take('short');
  assert.strictEqual(r.fields.spellSlotUsed1, 1);
});

// ── weapon proficiency ───────────────────────────────────────────────────────
// `sheet`: the class line, the Features & Traits text and the Proficiencies & Languages text.
function weapons({ classLevel = '', featuresTraits = '', profLang = '', traits = [], subs = {} } = {}) {
  const sheet = fakeSheet({ classLevel, featuresTraits, profLang });
  const fn = load(FILE, ['CLASS_DATA', 'CLASS_WEAPON_PROF', 'MARTIAL_WEAPONS', 'classInfoFor', 'parseClassLevel', 'classLevelIn',
    'namedWeaponProficiencies', 'isProficientWithWeapon'], sheet.globals({
    subclassOf: cls => subs[cls] || '',
    classRowsData() { return fn.parseClassLevel(classLevel); },
    classTraitHas: (kind, target) => traits.includes(kind + ':' + target),
    subclassPicked: () => [],
    EQ_ITEMS_DB: { weapons: [{ name: 'Dagger' }, { name: 'Handaxe' }, { name: 'Light Hammer' }, { name: 'Shortbow' }] },
  }));
  const can = (name, type) => fn.isProficientWithWeapon({ name, type });
  return { can, named: () => plain(fn.namedWeaponProficiencies()) };
}

test('a class is proficient with the weapon groups it trains', () => {
  const wizard = weapons({ classLevel: 'Wizard 5' });
  assert.strictEqual(wizard.can('Dagger', 'simple'), true);
  assert.strictEqual(wizard.can('Longsword', 'martial'), false);
  const fighter = weapons({ classLevel: 'Fighter 1' });
  assert.strictEqual(fighter.can('Longsword', 'martial'), true);
});

test('a class with a short list of named martial weapons gets those only', () => {
  const rogue = weapons({ classLevel: 'Rogue 3' });
  assert.strictEqual(rogue.can('Rapier', 'martial'), true);
  assert.strictEqual(rogue.can('Rapier +1', 'martial'), true, 'the name only has to contain it');
  assert.strictEqual(rogue.can('Greatsword', 'martial'), false);
});

test('one proficient class is enough for a multiclass character', () => {
  assert.strictEqual(weapons({ classLevel: 'Wizard 3 / Fighter 1' }).can('Greatsword', 'martial'), true);
});

test('without a class, or with a homebrew class, proficiency is assumed', () => {
  assert.strictEqual(weapons().can('Greatsword', 'martial'), true);
  assert.strictEqual(weapons({ classLevel: 'Blood Hunter 3' }).can('Greatsword', 'martial'), true);
});

test('a racial weapon trait makes those weapons proficient', () => {
  const dwarfWizard = weapons({ classLevel: 'Wizard 1',
    featuresTraits: 'Arcane Recovery\n[Race — Dwarf]\nCombat Training: Proficiency with the battleaxe, handaxe, light hammer, and warhammer.\n[/Race]' });
  assert.deepStrictEqual(dwarfWizard.named().sort(), ['battleaxe', 'handaxe', 'light hammer', 'warhammer']);
  assert.strictEqual(dwarfWizard.can('Battleaxe', 'martial'), true);
  assert.strictEqual(dwarfWizard.can('Longsword', 'martial'), false);
});

test('a "Proficiency with" line outside the race block is not read as a racial trait', () => {
  const w = weapons({ classLevel: 'Wizard 1', featuresTraits: 'Note: no proficiency with the longsword yet.' });
  assert.deepStrictEqual(w.named(), []);
  assert.strictEqual(w.can('Longsword', 'martial'), false);
});

test('weapons picked in the Choices window count (the "Weapon Proficiency" line)', () => {
  const w = weapons({ classLevel: 'Wizard 1', profLang: 'Languages: Common, Goblin\nWeapon Proficiency (Hobgoblin): Longsword, Longbow' });
  assert.deepStrictEqual(w.named().sort(), ['longbow', 'longsword']);
  assert.strictEqual(w.can('Longsword', 'martial'), true);
  assert.strictEqual(w.can('Rapier', 'martial'), false);
});

test('a class trait can grant martial weapons', () => {
  const bard = { classLevel: 'Bard 3' };
  assert.strictEqual(weapons(bard).can('Greatsword', 'martial'), false);
  assert.strictEqual(weapons(Object.assign({ traits: ['proficiency:weapon.martial'] }, bard)).can('Greatsword', 'martial'), true);
});

// ── spell text → rolls ───────────────────────────────────────────────────────
const spell = load(FILE, ['spellRollWord', 'isConcentrationSpell', 'splitSpellDamage', 'damageNote', 'parseDamageFromText']);

test('what a spell roll is called in the log', () => {
  assert.strictEqual(spell.spellRollWord({ damageType: 'fire' }), 'damage');
  assert.strictEqual(spell.spellRollWord({ damageType: 'Bonus die' }), 'bonus die');
  assert.strictEqual(spell.spellRollWord({ damageType: 'Penalty die' }), 'penalty die');
  assert.strictEqual(spell.spellRollWord({ damageType: 'Hit point pool' }), 'hit point pool');
  assert.strictEqual(spell.spellRollWord({}), 'damage');
  assert.strictEqual(spell.spellRollWord(null), 'damage');
});

test('a concentration spell is recognised by its duration', () => {
  assert.strictEqual(spell.isConcentrationSpell({ duration: 'Concentration, up to 1 minute' }), true);
  assert.strictEqual(spell.isConcentrationSpell({ duration: '1 hour' }), false);
  assert.strictEqual(spell.isConcentrationSpell({}), false);
  assert.strictEqual(spell.isConcentrationSpell(null), false);
});

test('a damage text with two rolls is split into the main and the other roll', () => {
  assert.deepStrictEqual(plain(spell.splitSpellDamage('8d6')), { main: '8d6', mainNote: '', alt: '', altNote: '' });
  assert.deepStrictEqual(plain(spell.splitSpellDamage('1d8 / 1d12')), { main: '1d8', mainNote: '', alt: '1d12', altNote: '' });
  assert.deepStrictEqual(plain(spell.splitSpellDamage('2d6 (fire)')), { main: '2d6', mainNote: 'fire', alt: '', altNote: '' });
  assert.deepStrictEqual(plain(spell.splitSpellDamage('3d8 (4d8 if the target is hurt)')),
    { main: '3d8', mainNote: '', alt: '4d8', altNote: 'if the target is hurt' });
});

test('a rule about the dice is not taken for a second roll', () => {
  assert.deepStrictEqual(plain(spell.splitSpellDamage('10d10 (decreasing by 1d10 each round)')),
    { main: '10d10', mainNote: '', alt: '', altNote: '' });
});

test('damageNote keeps the words of a damage box and drops the numbers', () => {
  assert.strictEqual(spell.damageNote('1d8 + 3 slashing'), 'slashing');
  assert.strictEqual(spell.damageNote('2d6 fire + 1d4 cold'), 'fire cold');
  assert.strictEqual(spell.damageNote('5 fire'), 'fire');
  assert.strictEqual(spell.damageNote('2d6+3'), '');
  assert.strictEqual(spell.damageNote(null), '');
});

test('an attack is read out of a stat-block sentence', () => {
  assert.deepStrictEqual(plain(spell.parseDamageFromText('Melee Weapon Attack: +5 to hit, reach 5 ft., one target. Hit: 7 (1d8 + 3) slashing damage.')),
    { damage: '1d8+3', bonus: '+5' });
  assert.deepStrictEqual(plain(spell.parseDamageFromText('2d6 fire damage in a 15-foot cone')), { damage: '2d6 fire', bonus: '' });
  assert.strictEqual(spell.parseDamageFromText('The target is frightened.'), null);
});

// "spellcasting ability modifier" in a spell's dice text is replaced by the caster's number.
function spellMod(mod) {
  return load(FILE, ['SPELL_MOD_RE', 'exprUsesSpellMod', 'resolveSpellExpr'], { spellAbilityMod: () => mod });
}

test('the spellcasting modifier is written into a spell roll', () => {
  assert.strictEqual(spellMod(4).resolveSpellExpr('1d8 + your spellcasting ability modifier'), '1d8 + 4');
  assert.strictEqual(spellMod(4).resolveSpellExpr('1d8 + spellcasting modifier'), '1d8 + 4');
  assert.strictEqual(spellMod(-1).resolveSpellExpr('1d8 + your spellcasting ability modifier'), '1d8 - 1');
  assert.strictEqual(spellMod(3).resolveSpellExpr('spellcasting ability modifier'), '3');
  assert.strictEqual(spellMod(2).resolveSpellExpr('10 - spellcasting mod'), '10 - 2');
});

test('a roll without the modifier is left alone, and asking twice gives the same answer', () => {
  const m = spellMod(4);
  assert.strictEqual(m.resolveSpellExpr('8d6'), '8d6');
  assert.strictEqual(m.resolveSpellExpr(null), null);
  assert.strictEqual(m.exprUsesSpellMod('1d4 + spellcasting modifier'), true);
  assert.strictEqual(m.exprUsesSpellMod('1d4 + spellcasting modifier'), true, 'the shared pattern is reset between uses');
});
