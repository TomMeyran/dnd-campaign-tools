'use strict';
// The Equipment card of the sheet (npcs/npc_tool.html): which items each tab lists, and that
// every tab - the kinds' own tabs (the drinks have one too), Wearing, and each container / mount tab - draws them as
// the same editable rows. The real functions run against a fake page whose panes only keep the
// HTML they are given.
const test = require('node:test');
const assert = require('node:assert');
const { load, plain } = require('./helpers/source');

const FILE = 'npcs/npc_tool.html';
const NAMES = ['EQ_CATS', 'eqLocKey', 'allEqItems', 'eqExtraTab', 'eqTabKeeps', 'renderEqPane', 'drawWornRolls',
  'buildLocOpts', 'buildSelect', 'buildRowStart', 'buildAmtWeight', 'isMagicalItem', 'buildRowEnd', 'itemEffectCount',
  'buildArmorRow', 'buildWeaponRow', 'buildUtilityRow', 'EQ_ROW', 'EQ_KINDS', 'EQ_KIND_CAT', 'EQ_KIND_LABEL', 'EQ_ADD_LABEL', 'eqKindItems', 'buildHeaders',
  'weaponCritRange', 'escHtml', 'DRINK_STRENGTHS', 'DRINK_STRENGTH_RE', 'isDrink', 'drinkStrength', 'drinkBtnHtml'];

const PACK = 'container:Pack of Tests', HORSE = 'mount:Test Horse';
const equipment = () => ({
  armor: [
    { id: 'a1', name: 'Test Leather', amount: 1, location: '', worn: true, ac: 11, type: 'light' },
    { id: 'a2', name: 'Test Mail', amount: 1, location: PACK, worn: false, ac: 16, type: 'heavy' },
  ],
  weapons: [
    { id: 'w1', name: 'Test Sword', amount: 1, location: '', worn: true, damage: '1d8' },
    { id: 'w2', name: 'Test Dagger', amount: 3, location: PACK, worn: true, damage: '1d4' },
  ],
  utility: [
    { id: 'u1', name: 'Test Rope', amount: 1, location: '', worn: false, notes: '' },
    { id: 'u2', name: 'Test Torch', amount: 2, location: HORSE, worn: false, notes: '' },
  ],
  extraTabs: [{ name: 'Pack of Tests', type: 'container' }, { name: 'Test Horse', type: 'mount' }, { name: 'Test Chest', type: 'container' }],
  customCoins: [],
});

// A page with one pane per tab; draw(tab) runs the real renderEqPane and returns the pane's HTML.
function page(equipData = equipment()) {
  const panes = {};
  const g = {
    equipData, window: {},
    document: { getElementById: id => (panes[id] = panes[id] || { id, innerHTML: '', querySelectorAll: () => [] }) },
  };
  const fn = load(FILE, NAMES, g);
  return { fn, g, draw: tab => { fn.renderEqPane(tab); return panes['eqpane-' + tab].innerHTML; } };
}
const idsIn = html => [...html.matchAll(/<tr data-eqid="([^"]+)"/g)].map(m => m[1]);
const count = (html, piece) => html.split(piece).length - 1;

test('each tab lists its own items: a kind on the person, what is worn, what a place holds', () => {
  const { draw } = page();
  assert.deepStrictEqual(idsIn(draw('armor')), ['a1']);
  assert.deepStrictEqual(idsIn(draw('weapons')), ['w1']);
  assert.deepStrictEqual(idsIn(draw('utility')), ['u1']);
  assert.deepStrictEqual(idsIn(draw('wearing')), ['a1', 'w1', 'w2'], 'worn or held, wherever it is kept');
  assert.deepStrictEqual(idsIn(draw('extra_0')), ['a2', 'w2'], 'the container');
  assert.deepStrictEqual(idsIn(draw('extra_1')), ['u2'], 'the mount');
});

test('an item in a container is the same editable row as in its own tab', () => {
  const { draw } = page();
  const row = draw('extra_0').split('<tr data-eqid="w2"')[1].split('</tr>')[0];
  assert.match(row, /^ data-eqcat="weapons"/, 'the row says what kind of item it is');
  for (const field of ['eq-wear-cb', 'eq-f-name', 'eq-f-amount', 'eq-f-weight', 'eq-f-crit', 'eq-f-damage', 'eq-f-damagetype', 'eq-f-type', 'eq-f-properties', 'eq-loc-sel', 'eq-note-btn', 'eq-del-btn']) {
    assert.ok(row.includes(`class="${field}`), 'it has the field ' + field);
  }
  assert.match(row, /class="eq-f-name" value="Test Dagger"/);
  assert.match(row, /class="eq-f-amount" value="3"/);
  assert.match(row, /<option value="container:Pack of Tests" selected>Pack of Tests<\/option>/, 'its Location column shows where it is');
});

test('a tab of mixed kinds has one table per kind it holds, each under a heading', () => {
  const { draw } = page();
  const headings = html => [...html.matchAll(/<div class="eq-kind">([^<]+)<\/div>/g)].map(m => m[1]);
  assert.deepStrictEqual(headings(draw('wearing')), ['Armor', 'Weapons']);
  assert.deepStrictEqual(headings(draw('extra_0')), ['Armor', 'Weapons']);
  assert.deepStrictEqual(headings(draw('extra_1')), ['Utility']);
  assert.deepStrictEqual(headings(draw('armor')), [], 'a tab of one kind needs no heading');
  assert.strictEqual(count(draw('extra_0'), '<table class="eq-table">'), 2);
  assert.strictEqual(count(draw('utility'), '<table class="eq-table">'), 1);
});

// A sheet with no drink has no Drinks tab, so its first drink is added in the Utility tab (or in a place).
test('items are added in their own tab and in any place, never in the Wearing tab; a drink in the Utility tab too', () => {
  const { draw } = page();
  const adds = html => [...html.matchAll(/<button class="eq-add-row-btn" data-eqadd="(\w+)">([^<]+)<\/button>/g)].map(m => m[1] + ': ' + m[2]);
  assert.deepStrictEqual(adds(draw('armor')), ['armor: + Add Armor']);
  assert.deepStrictEqual(adds(draw('weapons')), ['weapons: + Add Weapon']);
  assert.deepStrictEqual(adds(draw('utility')), ['utility: + Add Item', 'drinks: + Add Drink']);
  assert.deepStrictEqual(adds(draw('drinks')), ['drinks: + Add Drink']);
  assert.deepStrictEqual(adds(draw('extra_1')), ['armor: + Add Armor', 'weapons: + Add Weapon', 'utility: + Add Item', 'drinks: + Add Drink']);
  assert.deepStrictEqual(adds(draw('wearing')), []);
});

// ── the drinks: utility items of the type Drink, with a tab and a table of their own ──
const withDrinks = () => {
  const data = equipment();
  data.utility.push({ id: 'd1', name: 'Test Brew', amount: 2, location: '', worn: false, notes: 'weak', type: 'drink' },
                    { id: 'd2', name: 'Test Spirit', amount: 1, location: HORSE, worn: false, notes: '', type: 'drink' });
  return data;
};

test('a drink is listed in the Drinks tab and not in the Utility tab; in a place, under its own heading', () => {
  const { draw } = page(withDrinks());
  const headings = html => [...html.matchAll(/<div class="eq-kind">([^<]+)<\/div>/g)].map(m => m[1]);
  assert.deepStrictEqual(idsIn(draw('utility')), ['u1']);
  assert.deepStrictEqual(idsIn(draw('drinks')), ['d1'], 'the drinks carried on the person');
  assert.deepStrictEqual(idsIn(draw('extra_1')), ['u2', 'd2'], 'the mount: its torch, then its drink');
  assert.deepStrictEqual(headings(draw('extra_1')), ['Utility', 'Drinks']);
  assert.deepStrictEqual(headings(draw('drinks')), [], 'a tab of one kind needs no heading');
});

test('a drink is drawn as the utility row it is stored as, with its drink button and no Type column', () => {
  const { draw } = page(withDrinks());
  const html = draw('drinks');
  const row = html.split('<tr data-eqid="d1"')[1].split('</tr>')[0];
  assert.match(row, /^ data-eqcat="utility"/, 'stored with the utility items');
  assert.match(row, /class="eq-drink-btn" title="Drink one: weak, 1 level of intoxication"/);
  assert.ok(!row.includes('eq-f-type') && !draw('utility').includes('eq-f-type'), 'no Type select on utility rows');
  assert.ok(!/<th[^>]*>Type<\/th>/.test(html) && !/<th[^>]*>Type<\/th>/.test(draw('utility')), 'no Type column');
});

test('the items of a kind: the drinks are the utility items of the type Drink, the utility items the rest', () => {
  const { fn } = page(withDrinks());
  const ids = kind => plain(fn.eqKindItems(kind).map(i => i.id));
  assert.deepStrictEqual(ids('utility'), ['u1', 'u2']);
  assert.deepStrictEqual(ids('drinks'), ['d1', 'd2']);
  assert.deepStrictEqual(ids('armor'), ['a1', 'a2']);
  assert.deepStrictEqual(ids('weapons'), ['w1', 'w2']);
});

test('an empty place and an empty Wearing tab say so', () => {
  const { draw } = page();
  const chest = draw('extra_2');
  assert.match(chest, /<div class="eq-empty">Empty/);
  assert.strictEqual(count(chest, 'eq-add-row-btn'), 4, 'an empty container still offers the add buttons');
  const data = equipment();
  [...data.armor, ...data.weapons].forEach(it => { it.worn = false; });
  assert.match(page(data).draw('wearing'), /<div class="eq-empty">Nothing currently worn or held<\/div>/);
});

test('an empty tab of one kind keeps its table head, as before', () => {
  const data = equipment();
  data.armor = [];
  const html = page(data).draw('armor');
  assert.strictEqual(count(html, '<thead>'), 1);
  assert.deepStrictEqual(idsIn(html), []);
  assert.ok(!html.includes('eq-empty'));
});

test('a tab that does not exist draws nothing and lists nothing of its own', () => {
  const { fn } = page();
  assert.strictEqual(fn.eqExtraTab('extra_9'), null);
  assert.strictEqual(fn.eqExtraTab('wearing'), null);
  assert.strictEqual(fn.eqExtraTab('extra_1').name, 'Test Horse');
});

test('allEqItems gives every item once, armor then weapons then utility, each with its kind', () => {
  const { fn } = page();
  assert.deepStrictEqual(plain(fn.allEqItems().map(i => i._cat + ':' + i.id)), ['armor:a1', 'armor:a2', 'weapons:w1', 'weapons:w2', 'utility:u1', 'utility:u2']);
});

test('a name with markup in it is written as text', () => {
  const data = equipment();
  data.utility[0].name = 'Rope "<b>" & co';
  const html = page(data).draw('utility');
  assert.ok(html.includes('value="Rope &quot;&lt;b&gt;&quot; &amp; co"'));
  assert.ok(!html.includes('<b>'));
});
