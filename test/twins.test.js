'use strict';
// Code that exists in two or more files and must give the same answer in each.
// The audit of 2026-12-22 (CODE_AUDIT_2026-12-22.md, section A) lists these as repeated
// code. Until each pair is merged into one function, this file is what notices when one
// copy is changed and the other is not. When a pair is merged, delete its test.
const test = require('node:test');
const assert = require('node:assert');
const { load, plain, blank, scriptOf, declaration } = require('./helpers/source');

const SHEET = 'npcs/npc_tool.html', PANEL = 'combat-panel.js', MAP = 'map_tool/map_tool.html',
  ATLAS = 'map_tool/nocropi.html', SERVER = 'server.js', DICE = 'dice-roll.js', EDITOR = 'db_edit_tool.html';

// ── R6: small helpers ────────────────────────────────────────────────────────
const NAMES = ['Sir Testalot', "Mira's Wolf", '  Dire   Wolf 2 ', 'Ünïcode Ñame', 'a--b__c', 'ALL CAPS', '12 Goblins', 'trailing_', '_leading'];

test('slug: the server, the combat panel, the map tool and the sheet make the same id from a name', () => {
  const server = load(SERVER, ['slug']).slug, panel = load(PANEL, ['slug']).slug, map = load(MAP, ['slug']).slug, sheet = load(SHEET, ['slugify']).slugify;
  for (const name of NAMES) {
    const id = server(name);
    assert.strictEqual(panel(name), id, 'combat panel: ' + name);
    assert.strictEqual(map(name), id, 'map tool: ' + name);
    assert.strictEqual(sheet(name), id, 'sheet: ' + name);
  }
  // The one deliberate difference: the sheet never returns an empty id.
  assert.strictEqual(server(''), '');
  assert.strictEqual(sheet(''), 'npc');
});

test('escHtml: the sheet, the map tool and the atlas escape text the same way', () => {
  const sheet = load(SHEET, ['escHtml']).escHtml, map = load(MAP, ['escHtml']).escHtml, atlas = load(ATLAS, ['escHtml']).escHtml;
  for (const text of ['plain', '<b onclick="x()">', "it's & more", '&amp;', '"quoted"', '', 0, 42]) {
    assert.strictEqual(map(text), sheet(text), JSON.stringify(text));
    assert.strictEqual(atlas(text), sheet(text), JSON.stringify(text));
  }
  assert.strictEqual(sheet('<a href="x">\'&'), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;');
});

test('intFrom: the sheet and the combat panel read the same number out of a text', () => {
  const sheet = load(SHEET, ['intFrom']).intFrom, panel = load(PANEL, ['intFrom']).intFrom;
  for (const v of ['11 (2d8 + 2)', '+5', '-3', '', null, undefined, 7, 'none', '30 ft.']) assert.strictEqual(panel(v), sheet(v), String(v));
});

// ── R1: the two combat trackers ──────────────────────────────────────────────
const STATES = [
  {},
  { combatants: 'x', activeIdx: 'x', round: -4 },
  { combatants: [{ name: 'A' }, { name: 'B', conditions: ['prone'], attacks: [{ name: 'Bite' }] }], activeIdx: '1', round: '3', active: 1 },
  { combatants: [{}, {}], activeIdx: 7, round: 0, active: 0 },
  { combatants: [{ npcId: 'wolves', isGroup: true, members: [{ init: 12 }, { init: 7 }] }], activeIdx: -2, round: 2.9, active: 'yes' },
];

test('the sheet and the combat panel make the same safe state from what the server sends', () => {
  const sheet = load(SHEET, ['normalizeCombat']).normalizeCombat, panel = load(PANEL, ['normalize']).normalize;
  for (const s of STATES) assert.deepStrictEqual(plain(panel(s)), plain(sheet(s)), JSON.stringify(s));
});

test('"bloodied" and "dying" start at the same hit points in the sheet and in the panel', () => {
  const sheet = load(SHEET, ['combatantHpStatus']).combatantHpStatus;
  const panel = load(PANEL, ['canSeeStats', 'hpStatus'], { IS_DM: true }).hpStatus;
  for (let hp = -2; hp <= 22; hp++) {
    const c = { hp, hpMax: 20 };
    assert.strictEqual(panel(c), sheet(c), 'hp ' + hp + ' of 20');
  }
  for (const c of [{ hp: null, hpMax: 20 }, { hp: 5, hpMax: 0 }, { hp: 5 }, { hp: 1, hpMax: 10 }, { hp: 5, hpMax: 10 }, { hp: 6, hpMax: 10 }]) {
    assert.strictEqual(panel(c), sheet(c), JSON.stringify(c));
  }
});

test("a pack's initiative is the same average on the server and in the sheet", () => {
  const server = load(SERVER, ['groupInitiative']).groupInitiative;
  const sheet = load(SHEET, ['groupLivingMembers', 'groupInitiativeClient']).groupInitiativeClient;
  const packs = [
    { isGroup: true, members: [{ init: 12 }, { init: 7 }, { init: 20 }] },
    { isGroup: true, members: [{ init: 12 }, { init: 7, splitNpcId: 'wolf_2' }] },            // a member that left the pack does not count
    { isGroup: true, members: [{ init: 15, hp: 0 }, { init: 4, hp: 9 }] },                     // a dead member still does
    { isGroup: true, members: [{ init: null }, {}] },                                          // nobody rolled yet
    { isGroup: true, members: [{ init: 3 }, { init: 4 }] },                                    // 3.5 rounds down
    { isGroup: true, members: [] },
  ];
  for (const p of packs) assert.strictEqual(sheet(p), server(p), JSON.stringify(p.members));
});

test('which button counts as "using" an attack is the same rule in the sheet and in the panel', () => {
  const sheet = load(SHEET, ['trackedButtonClass']).trackedButtonClass, panel = load(PANEL, ['trackedButtonKind']).trackedButtonKind;
  const attacks = [
    { source: 'weapon', bonus: '+5', damage: '1d8' }, { source: 'weapon', damage: '1d8' }, { source: 'weapon' },
    { source: 'spell', bonus: '+7', damage: '2d6' }, { source: 'spell', heal: '1d8' }, { source: 'spell', bonus: '+7' }, { source: 'spell' },
    { source: 'trait', bonus: '+3' }, { source: 'trait', damage: '2d4' },
  ];
  for (const a of attacks) {
    const kind = panel(a);
    assert.strictEqual(sheet(a), kind === null ? null : 'hub-' + kind, JSON.stringify(a));
  }
});

// ── R2: one dice roller (merged 2026-12-22) ───────────────────────────────────
// The combat panel used to carry its own copy of the dice-text reader and of the d20 roll.
// They are gone: this guards against a private copy coming back.
test('the combat panel rolls no attack or damage dice itself: it asks the shared dice module', () => {
  const code = blank(scriptOf(PANEL));
  assert.doesNotMatch(code, /function\s+d20\s*\(/, 'a d20 roller of its own');
  for (const name of ['rollExpression', 'rollToHit', 'rollDamage']) {
    const body = declaration(PANEL, name);
    assert.doesNotMatch(body, /Math\.random/, name + ' rolls dice itself');
    assert.doesNotMatch(body, /new RegExp|\/\(\[\+-\]\)/, name + ' reads the dice text itself');
  }
  assert.match(declaration(PANEL, 'rollExpression'), /DR\.rollExpression\(/);
  assert.match(declaration(PANEL, 'rollToHit'), /DR\.d20Check\(/);
});

// ── R5: the item-effect table ────────────────────────────────────────────────
test('the DB editor offers exactly the item effects the sheet understands', () => {
  const sheet = plain(load(SHEET, ['SKILLS', 'ABILITIES', 'buildEffectTargets']).buildEffectTargets());
  const editor = plain(load(EDITOR, ['FX_ABILITIES', 'FX_SKILLS', 'FX_TARGETS']).FX_TARGETS);
  const row = t => [t.id, t.label, t.group, (t.ops || []).join(',')].join(' | ');
  assert.deepStrictEqual(editor.map(row).sort(), sheet.map(row).sort());
});

test('what kind of value an item effect takes is the same rule in the sheet and in the DB editor', () => {
  const sheetPage = load(SHEET, ['SKILLS', 'ABILITIES', 'buildEffectTargets', 'targetValueKind']);
  const editor = load(EDITOR, ['fxValueKind']).fxValueKind;
  for (const t of plain(sheetPage.buildEffectTargets())) {
    for (const op of t.ops) assert.strictEqual(editor(t.id, op), sheetPage.targetValueKind(t.id, op), t.id + ' / ' + op);
  }
});
