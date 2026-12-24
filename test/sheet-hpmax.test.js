'use strict';
// HP Maximum on the character sheet (npcs/npc_tool.html): typed like Current HP. The sheet
// calculates it only until someone types a number; the typed number is kept from then on,
// and an emptied field is calculated again once it is left.
// The page is replaced by a fake sheet (helpers/fake-sheet.js); the functions are the real ones.
const test = require('node:test');
const assert = require('node:assert');
const { load } = require('./helpers/source');
const { fakeSheet } = require('./helpers/fake-sheet');

const FILE = 'npcs/npc_tool.html';

// One class row as the class line parses to: `level` levels of a class with a d`hit` Hit Die.
const levels = (level, hit) => [{ name: 'test bruiser', level, info: { hit } }];

// A sheet on screen. opts: `classes` (what the class line parses to), `con` (Constitution
// modifier), `trait` (a class trait's bonus to the maximum), `charData` (what was saved),
// `freestyle`. Returns the field, the sheet, the page's globals and the functions.
function sheet(fields, opts = {}) {
  const page = fakeSheet(fields);
  const saves = [];
  const g = page.globals({
    currentSheet: { npcId: 'sir_testalot', name: 'Sir Testalot', charData: opts.charData || {} },
    charFreestyle: !!opts.freestyle,
    getAbilityMod: () => opts.con || 0,
    classTraitNum: () => ({ sum: opts.trait || 0, srcs: [] }),
    parseClassLevel: () => g.classes,
    debouncedSave: () => saves.push('save'),
    syncOpenSheetHpToCombat() {}, refreshHpStatusBadge() {},
  });
  g.classes = opts.classes || [];
  const fn = load(FILE, ['HIT_DIE_AVG', 'computeMaxHP', 'csFieldText', 'hpMaxIsTyped', 'hpMaxEdited', 'refreshHpMax', 'hpMaxLeft'], g);
  const el = g.document.querySelector('[data-cs="hpMax"]');
  // what a person does: put text in the field (the page then hears an `input` event)
  const type = text => { el.value = text; fn.hpMaxEdited(el); };
  return { el, g, fn, saves, type, cd: g.currentSheet.charData };
}

// d10: 10 at the first level, 6 at each later one; +2 Constitution a level → 12 + 8 + 8.
const BRUISER_3 = { classes: levels(3, 10), con: 2 };

test('a maximum nobody typed is calculated from class, level and Constitution', () => {
  const s = sheet({ hpMax: '' }, BRUISER_3);
  s.fn.refreshHpMax(s.g.classes);
  assert.strictEqual(s.el.value, '28');
  assert.strictEqual(s.fn.hpMaxIsTyped(), false);
  assert.match(s.el.title, /^Calculated/);
});

test('a class trait that raises the maximum is part of the calculation', () => {
  const s = sheet({ hpMax: '' }, { ...BRUISER_3, trait: 3 });
  s.fn.refreshHpMax(s.g.classes);
  assert.strictEqual(s.el.value, '31');
});

test('a typed number is the sheet\'s own: no recalculation touches it', () => {
  const s = sheet({ hpMax: '28' }, BRUISER_3);
  s.type('40');
  assert.strictEqual(s.cd.hpMaxTyped, true);
  s.fn.refreshHpMax(s.g.classes);
  assert.strictEqual(s.el.value, '40');
  s.g.classes = levels(4, 10);                       // a level gained: the calculation says 36 now
  s.fn.refreshHpMax(s.g.classes);
  assert.strictEqual(s.el.value, '40');
  assert.match(s.el.title, /calculates 36/, 'the tooltip still tells what the sheet would have written');
});

test('a sheet saved with a typed maximum keeps it when it is opened again', () => {
  const s = sheet({ hpMax: '33' }, { ...BRUISER_3, charData: { hpMaxTyped: true } });
  s.fn.refreshHpMax(s.g.classes);
  assert.strictEqual(s.el.value, '33');
});

test('emptying the field hands it back, and the number is written when the field is left — not under the cursor', () => {
  const s = sheet({ hpMax: '28' }, BRUISER_3);
  s.type('40');
  s.g.document.activeElement = s.el;                 // the cursor is in the field
  s.type('');
  assert.ok(!('hpMaxTyped' in s.cd), 'the mark is gone, not merely false');
  s.fn.refreshHpMax(s.g.classes);                    // something else on the sheet recalculates meanwhile
  assert.strictEqual(s.el.value, '', 'nothing is written in front of someone about to type');
  s.fn.hpMaxLeft(s.el);
  assert.strictEqual(s.el.value, '28');
  assert.deepStrictEqual(s.saves, ['save'], 'the number written back is saved');
});

test('after it was handed back the maximum follows the level again', () => {
  const s = sheet({ hpMax: '28' }, BRUISER_3);
  s.type('40'); s.type(''); s.fn.hpMaxLeft(s.el);
  s.g.classes = levels(4, 10);
  s.fn.refreshHpMax(s.g.classes);
  assert.strictEqual(s.el.value, '36');
});

test('leaving the field with a number in it changes nothing', () => {
  const s = sheet({ hpMax: '28' }, BRUISER_3);
  s.type('40');
  s.fn.hpMaxLeft(s.el);
  assert.strictEqual(s.el.value, '40');
  assert.deepStrictEqual(s.saves, []);
});

test('without a class level nothing is calculated: the field holds what was typed, or stays empty', () => {
  const s = sheet({ hpMax: '' }, { classes: [] });
  s.fn.refreshHpMax(s.g.classes);
  assert.strictEqual(s.el.value, '');
  assert.strictEqual(s.el.title, '');
  s.fn.hpMaxLeft(s.el);
  assert.strictEqual(s.el.value, '');
  assert.deepStrictEqual(s.saves, [], 'an empty field left empty is not a change');
  s.type('12');
  s.fn.refreshHpMax(s.g.classes);
  assert.strictEqual(s.el.value, '12');
});

test('Freestyle: typing leaves no mark, so back in Auto the field is calculated as before', () => {
  const s = sheet({ hpMax: '28' }, { ...BRUISER_3, freestyle: true });
  s.type('55');
  assert.ok(!('hpMaxTyped' in s.cd));
  s.type('');
  s.fn.hpMaxLeft(s.el);
  assert.strictEqual(s.el.value, '', 'Freestyle writes nothing by itself');
  s.g.charFreestyle = false;
  s.fn.refreshHpMax(s.g.classes);
  assert.strictEqual(s.el.value, '28');
});

test('the mark is kept in charData, never on the sheet record itself', () => {
  const s = sheet({ hpMax: '28' }, BRUISER_3);
  s.type('40');
  assert.deepStrictEqual(Object.keys(s.g.currentSheet).sort(), ['charData', 'name', 'npcId']);
});

test('HP Maximum is not one of the fields the sheet locks', () => {
  const { AUTO_KEYS } = load(FILE, ['AUTO_KEYS']);
  assert.ok(!AUTO_KEYS.includes('hpMax'));
  assert.ok(AUTO_KEYS.includes('profBonus') && AUTO_KEYS.includes('hitDiceTotal'), 'the others still are');
});
