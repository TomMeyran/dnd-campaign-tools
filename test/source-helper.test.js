'use strict';
// Checks the test helper itself (helpers/source.js): the scanner that tells code from
// text, and the cutter that lifts a declaration out of a file. Every other test file
// stands on these two, so they are checked on small hand-made cases AND on the real
// source files (every function in every tool must come out whole).
const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const { blank, closing, declaration, functionNames, load, scriptOf, fixedDice } = require('./helpers/source');

// ── the scanner ──────────────────────────────────────────────────────────────
test('blank() keeps the length and the line breaks', () => {
  const src = 'const a = "x}";  // } note\n/* {\n { */ let b = `q${a}{`;\n';
  const out = blank(src);
  assert.strictEqual(out.length, src.length);
  assert.deepStrictEqual([...out].map((c, i) => (c === '\n' ? i : -1)).filter(i => i >= 0),
    [...src].map((c, i) => (c === '\n' ? i : -1)).filter(i => i >= 0));
});

test('brackets inside strings, comments, templates and regular expressions are not code', () => {
  const braces = code => (blank(code).match(/[{}]/g) || []).join('');
  assert.strictEqual(braces('f("}") // }'), '');
  assert.strictEqual(braces("f('{') /* { */"), '');
  assert.strictEqual(braces('x = /[{}]\\/}/g.test(y)'), '', 'a regex, with an escaped slash and a class');
  assert.strictEqual(braces('a = b / c; d = { e: 1 } / 2'), '{}', 'a division is not a regex');
  assert.strictEqual(braces('s = `{ ${ {a: 1}.a } }`'), '{{}}', 'a template: the ${ } pair and the object inside it are code, its text is not');
  assert.strictEqual(braces('return /}/.test(s)'), '', 'a regex after a keyword');
});

test('closing() finds the matching bracket', () => {
  const code = blank('f(a, [b, (c)], "(" ) + g()');
  assert.strictEqual(closing(code, 1), code.indexOf(') +'));
  assert.strictEqual(closing(code, code.indexOf('[')), code.indexOf(']'));
});

// ── the cutter, on the real files ────────────────────────────────────────────
const SOURCES = ['server.js', 'dice-roll.js', 'combat-panel.js', 'sword-button.js', 'npcs/npc_tool.html', 'map_tool/map_tool.html',
  'map_tool/nocropi.html', 'map_tool/shared_map_methods.js', 'db_edit_tool.html'];

for (const file of SOURCES) {
  test('every function of ' + file + ' is cut out whole', () => {
    const names = functionNames(file);
    assert.ok(names.length > 0, 'the file has functions');
    const seen = {};
    for (const name of names) {
      const nth = seen[name] = (seen[name] || 0) + 1;
      const text = declaration(file, name, nth - 1);
      assert.doesNotThrow(() => new vm.Script('(' + text + ')'), name + ' (number ' + nth + ') does not compile on its own');
    }
  });
}

test('an inline script of a page keeps its line numbers', () => {
  const page = scriptOf('npcs/npc_tool.html');
  const raw = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'npcs', 'npc_tool.html'), 'utf8').replace(/\r\n/g, '\n');
  assert.strictEqual(page.split('\n').length, raw.split('\n').length);
  assert.ok(!/<\/?(div|span|script)\b/.test(blank(page)), 'no markup is left in the code');
});

// ── load() ───────────────────────────────────────────────────────────────────
test('a function is preferred over a local variable of the same name', () => {
  assert.match(declaration('server.js', 'slug'), /^function slug\(/);
  assert.match(declaration('map_tool/map_tool.html', 'slug'), /^function slug\(/);
});

test('a constant is cut to the end of its statement', () => {
  const text = declaration('npcs/npc_tool.html', 'WARLOCK_PACT');
  assert.match(text, /^const WARLOCK_PACT = \[/);
  assert.match(text, /\];$/);
  assert.strictEqual(load('npcs/npc_tool.html', ['WARLOCK_PACT']).WARLOCK_PACT.length, 20);
});

test('asking for a name that is not in the file fails with a clear message', () => {
  assert.throws(() => load('dice-roll.js', ['noSuchFunction']), /no declaration of "noSuchFunction" in dice-roll\.js/);
});

test('the globals object is the sandbox: a later change is seen by the code', () => {
  const globals = { exhaustionLevel: 0, activeConditions: [] };
  const { conditionAttackMode } = load('npcs/npc_tool.html', ['CONDITIONS_5E', 'CONDITION_BY_ID', 'conditionAttackMode'], globals);
  assert.strictEqual(conditionAttackMode(), 'normal');
  globals.exhaustionLevel = 3;
  assert.strictEqual(conditionAttackMode(), 'disadv');
});

test('fixedDice hands out the faces in order and refuses to invent more', () => {
  const math = fixedDice([[4, 6], [20, 20]]);
  assert.strictEqual(1 + Math.floor(math.random() * 6), 4);
  assert.strictEqual(1 + Math.floor(math.random() * 20), 20);
  assert.strictEqual(math.left(), 0);
  assert.throws(() => math.random(), /more dice than the test supplied/);
  assert.strictEqual(math.max(2, 9), 9, 'the rest of Math still works');
});
