'use strict';
// The badge at the top of the sheet (npcs/npc_tool.html) always names the mode the page is
// in: "DM View", "Player View", or what went wrong while it loaded - the server did not
// answer, or the dice script (dice-roll.js, a request of its own) did not arrive. Without
// the dice script most buttons throw, and the badge is the only place that says why.
//
// That code is part of the page's start-up and has no name of its own, so it is cut out
// of the real file by its first line and run against a fake badge.
const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const { scriptOf, blank, closing } = require('./helpers/source');

const FILE = 'npcs/npc_tool.html';
const FIRST_LINE = "const _modeBadge = document.getElementById('dmBadge');";
const DICE = '⚠ Dice did not load — reload the page', DOWN = '⚠ Server unreachable';

// The real block: from its first line to the "}" that closes "if (_modeBadge) { … }".
const BLOCK = (() => {
  const js = scriptOf(FILE), from = js.indexOf(FIRST_LINE);
  assert.ok(from >= 0, 'the badge code starts with: ' + FIRST_LINE);
  assert.strictEqual(js.indexOf(FIRST_LINE, from + 1), -1, 'that line is in the file once');
  const open = js.indexOf('{', js.indexOf('if (_modeBadge)', from));
  return js.slice(from, closing(blank(js), open) + 1);
})();

// Runs the block on a page in the given state and returns the badge it leaves behind.
// The markup starts the badge hidden and reading "DM View".
function badge({ dm = true, serverAnswered = true, diceLoaded = true, hasBadge = true } = {}) {
  const el = { textContent: 'DM View', style: { display: 'none' } };
  vm.runInNewContext(BLOCK, {
    document: { getElementById: id => (id === 'dmBadge' && hasBadge ? el : null) },
    whoami: serverAnswered ? { isDM: dm } : { isDM: false, _fetchFailed: true },
    IS_DM: serverAnswered && dm,
    window: diceLoaded ? { DiceRoll: {} } : {},
  }, { filename: FILE });
  return { text: el.textContent, shown: el.style.display !== 'none', red: /^rgba\(180,\s*30,\s*30/.test(el.style.background || '') };
}

test('the DM with everything loaded: "DM View", as the markup has it', () => {
  assert.deepStrictEqual(badge({ dm: true }), { text: 'DM View', shown: true, red: false });
});

test('a player with everything loaded: "Player View"', () => {
  assert.deepStrictEqual(badge({ dm: false }), { text: 'Player View', shown: true, red: false });
});

test('the server did not answer: a red "Server unreachable"', () => {
  assert.deepStrictEqual(badge({ serverAnswered: false }), { text: DOWN, shown: true, red: true });
});

test('the dice script did not load: a red notice that says to reload, for the DM and for a player', () => {
  assert.deepStrictEqual(badge({ dm: true, diceLoaded: false }), { text: DICE, shown: true, red: true });
  assert.deepStrictEqual(badge({ dm: false, diceLoaded: false }), { text: DICE, shown: true, red: true });
});

test('neither the server nor the dice script: the server comes first', () => {
  assert.deepStrictEqual(badge({ serverAnswered: false, diceLoaded: false }), { text: DOWN, shown: true, red: true });
});

test('a page without the badge is left alone', () => {
  assert.deepStrictEqual(badge({ hasBadge: false, diceLoaded: false }), { text: 'DM View', shown: false, red: false });
});
