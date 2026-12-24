'use strict';
// One PC per player, and the once-a-level reroll that only a PC has.
//   server.js          which of a player's sheets is their player character, what happens
//                      to that when sheets are given, taken or deleted, and how a sheet
//                      is labelled ("a PC" / "belongs to <PC>")
//   npcs/npc_tool.html the sidebar's wording and Party order, and when the golden d20 of
//                      the level reroll is spent
// The players table is a small array here: the functions under test read and write it
// through the same three calls the server uses (getPlayer, listPlayers, dbWrite).
const test = require('node:test');
const assert = require('node:assert');
const { load, plain } = require('./helpers/source');

const SERVER = 'server.js';
const SHEET  = 'npcs/npc_tool.html';

// Every sheet of the invented table: three characters, a mule, a hawk.
const TYPES = { mira: 'character', borin: 'character', old_ally: 'character', mule: 'monster', hawk: 'monster' };
const typeOf = id => TYPES[id] || '';

// ── choosing the PC (pure) ───────────────────────────────────────────────────
const pick = load(SERVER, ['firstCharacterId', 'pcAfterChange']);

test('the first character sheet of a list is the PC a migration picks; a monster never is', () => {
  assert.strictEqual(pick.firstCharacterId(['mule', 'mira', 'borin'], typeOf), 'mira');
  assert.strictEqual(pick.firstCharacterId(['mule', 'hawk'], typeOf), '');
  assert.strictEqual(pick.firstCharacterId(['no_such_sheet'], typeOf), '');
  assert.strictEqual(pick.firstCharacterId([], typeOf), '');
});

test('a PC stays the PC for as long as the player holds it', () => {
  assert.strictEqual(pick.pcAfterChange('mira', ['mira'], ['mira', 'mule'], typeOf), 'mira');
  assert.strictEqual(pick.pcAfterChange('mira', ['mira', 'mule'], ['mule', 'mira', 'borin'], typeOf), 'mira');
});

test('a player with no PC gets one when a character sheet arrives, not when a monster does', () => {
  assert.strictEqual(pick.pcAfterChange('', [], ['mira'], typeOf), 'mira');
  assert.strictEqual(pick.pcAfterChange('', [], ['mule'], typeOf), '');
  assert.strictEqual(pick.pcAfterChange('', ['mule'], ['mule', 'hawk', 'borin'], typeOf), 'borin');
});

test('a sheet that merely belonged is never promoted when the PC leaves', () => {
  // old_ally is a character sheet, but it was an ally of the PC - it does not inherit the place
  assert.strictEqual(pick.pcAfterChange('mira', ['mira', 'old_ally', 'mule'], ['old_ally', 'mule'], typeOf), '');
  // ... a character that arrives in the same change does take it
  assert.strictEqual(pick.pcAfterChange('mira', ['mira', 'old_ally'], ['old_ally', 'borin'], typeOf), 'borin');
});

// ── the players table ────────────────────────────────────────────────────────
// A fake of the three database calls setPlayerSheets makes.
function table(rows) {
  const players = rows.map(r => ({ pid: r.pid, name: r.name || r.pid, character_id: r.ids || '', pc_id: r.pc || '' }));
  const fn = load(SERVER, ['slug', 'charIdList', 'playerCharIds', 'charIdsToColumn', 'firstCharacterId', 'pcAfterChange',
    'playerPcId', 'playerMainId', 'setPlayerSheets', 'releaseSheet', 'sheetOwners', 'ownerLabel'], {
    getPlayer: pid => players.find(p => p.pid === pid) || null,
    listPlayers: () => players.slice(),
    sheetTypeLookup: () => typeOf,
    dbWrite: (sql, [ids, pc, pid]) => {
      assert.match(sql, /^UPDATE players SET character_id = \?, pc_id = \? WHERE pid = \?$/);
      Object.assign(players.find(p => p.pid === pid), { character_id: ids, pc_id: pc });
    },
  });
  const row = pid => { const p = players.find(x => x.pid === pid); return { ids: p.character_id, pc: p.pc_id }; };
  return { fn, row };
}

test('a stored PC only counts while the sheet is still in the player\'s list', () => {
  const { fn } = table([]);
  assert.strictEqual(fn.playerPcId({ character_id: 'mira,mule', pc_id: 'mira' }), 'mira');
  assert.strictEqual(fn.playerPcId({ character_id: 'mule', pc_id: 'mira' }), '');
  assert.strictEqual(fn.playerPcId({ character_id: 'mira,mule', pc_id: '' }), '');
  assert.strictEqual(fn.playerPcId(null), '');
});

test('a player\'s links open the PC; with no PC, the first sheet they hold', () => {
  const { fn } = table([]);
  assert.strictEqual(fn.playerMainId({ character_id: 'mule,mira', pc_id: 'mira' }), 'mira');
  assert.strictEqual(fn.playerMainId({ character_id: 'mule,hawk', pc_id: '' }), 'mule');
  assert.strictEqual(fn.playerMainId({ character_id: '', pc_id: '' }), '');
});

test('giving sheets: the character becomes the PC, the mule belongs to it', () => {
  const { fn, row } = table([{ pid: 'p1' }]);
  assert.deepStrictEqual(plain(fn.setPlayerSheets('p1', ['mira'])), { ids: ['mira'], pcId: 'mira' });
  assert.deepStrictEqual(plain(fn.setPlayerSheets('p1', ['mira', 'mule'])), { ids: ['mira', 'mule'], pcId: 'mira' });
  assert.deepStrictEqual(row('p1'), { ids: 'mira,mule', pc: 'mira' });
  // the other order: a mule first leaves the player without a PC until a character comes
  const t2 = table([{ pid: 'p1' }]);
  t2.fn.setPlayerSheets('p1', ['mule']);
  assert.deepStrictEqual(t2.row('p1'), { ids: 'mule', pc: '' });
  t2.fn.setPlayerSheets('p1', ['mule', 'mira']);
  assert.deepStrictEqual(t2.row('p1'), { ids: 'mule,mira', pc: 'mira' });
});

test('a sheet has one owner: taking it for one player removes it from the other, PC and all', () => {
  const { fn, row } = table([{ pid: 'p1', ids: 'mira,mule', pc: 'mira' }, { pid: 'p2', ids: 'borin', pc: 'borin' }]);
  fn.setPlayerSheets('p2', ['borin', 'mule']);          // the mule changes hands
  assert.deepStrictEqual(row('p1'), { ids: 'mira', pc: 'mira' });
  assert.deepStrictEqual(row('p2'), { ids: 'borin,mule', pc: 'borin' });
  fn.setPlayerSheets('p2', ['borin', 'mule', 'mira']);  // ... and then the other player's PC
  assert.deepStrictEqual(row('p1'), { ids: '', pc: '' });
  assert.deepStrictEqual(row('p2'), { ids: 'borin,mule,mira', pc: 'borin' }, 'p2 keeps the PC they had');
});

test('the DM names the PC by hand: a character in the list, or none', () => {
  const { fn, row } = table([{ pid: 'p1', ids: 'mira,old_ally,mule', pc: 'mira' }]);
  assert.deepStrictEqual(plain(fn.setPlayerSheets('p1', ['mira', 'old_ally', 'mule'], 'old_ally')),
    { ids: ['mira', 'old_ally', 'mule'], pcId: 'old_ally' });
  assert.deepStrictEqual(row('p1'), { ids: 'mira,old_ally,mule', pc: 'old_ally' });
  fn.setPlayerSheets('p1', ['mira', 'old_ally', 'mule'], '');
  assert.strictEqual(row('p1').pc, '', 'an empty pcId means: no PC');
});

test('a monster, or a sheet the player does not hold, is refused as PC and nothing is written', () => {
  const { fn, row } = table([{ pid: 'p1', ids: 'mira,mule', pc: 'mira' }]);
  assert.ok(fn.setPlayerSheets('p1', ['mira', 'mule'], 'mule').error);
  assert.ok(fn.setPlayerSheets('p1', ['mira', 'mule'], 'borin').error);
  assert.deepStrictEqual(row('p1'), { ids: 'mira,mule', pc: 'mira' });
  assert.strictEqual(fn.setPlayerSheets('nobody', ['mira']), null);
});

test('a sheet that is unassigned or deleted leaves its player; a lost PC is not replaced', () => {
  const { fn, row } = table([{ pid: 'p1', ids: 'mira,old_ally,mule', pc: 'mira' }, { pid: 'p2', ids: 'borin', pc: 'borin' }]);
  fn.releaseSheet('mule');
  assert.deepStrictEqual(row('p1'), { ids: 'mira,old_ally', pc: 'mira' });
  fn.releaseSheet('mira');
  assert.deepStrictEqual(row('p1'), { ids: 'old_ally', pc: '' });
  assert.deepStrictEqual(row('p2'), { ids: 'borin', pc: 'borin' }, 'another player is untouched');
});

test('every held sheet is labelled a PC or as belonging to one; only the DM is told who plays it', () => {
  const { fn } = table([{ pid: 'p1', name: 'Dana', ids: 'mira,mule', pc: 'mira' }, { pid: 'p2', name: 'Eli', ids: 'hawk' }]);
  const owners = fn.sheetOwners();
  const names = { mira: 'Mira', mule: 'Old Mule', hawk: 'Hawk' };
  const nameOf = id => names[id] || '';
  assert.deepStrictEqual(plain(fn.ownerLabel(owners, nameOf, 'mira', false)), { role: 'pc', pcId: 'mira', pcName: 'Mira' });
  assert.deepStrictEqual(plain(fn.ownerLabel(owners, nameOf, 'Mule', false)), { role: 'companion', pcId: 'mira', pcName: 'Mira' });
  assert.deepStrictEqual(plain(fn.ownerLabel(owners, nameOf, 'mule', true)), { role: 'companion', pcId: 'mira', pcName: 'Mira', player: 'Dana' });
  // a player with no PC yet: the hawk belongs to nobody's character
  assert.deepStrictEqual(plain(fn.ownerLabel(owners, nameOf, 'hawk', true)), { role: 'companion', pcId: '', pcName: '', player: 'Eli' });
  assert.strictEqual(fn.ownerLabel(owners, nameOf, 'borin', true), null, 'a sheet nobody holds has no owner');
});

// ── the sheet: wording, Party order, the level reroll ────────────────────────
const sheet = load(SHEET, ['sheetKindLine', 'partyOrder', 'levelRerollSpent']);

test('the sidebar line says what a sheet is and whose', () => {
  assert.strictEqual(sheet.sheetKindLine({ type: 'character' }), 'Character');
  assert.strictEqual(sheet.sheetKindLine({ type: 'monster', owner: null }), 'Monster');
  assert.strictEqual(sheet.sheetKindLine({ type: 'character', owner: { role: 'pc', pcName: 'Mira' } }), 'Player Character');
  assert.strictEqual(sheet.sheetKindLine({ type: 'monster', owner: { role: 'companion', pcName: 'Mira' } }), 'Monster · belongs to Mira');
  assert.strictEqual(sheet.sheetKindLine({ type: 'character', owner: { role: 'companion', pcName: 'Mira' } }), 'Character · belongs to Mira');
  // no PC yet: the DM is told the player, a player only that it is somebody's
  assert.strictEqual(sheet.sheetKindLine({ type: 'monster', owner: { role: 'companion', pcName: '', player: 'Eli' } }), 'Monster · belongs to Eli');
  assert.strictEqual(sheet.sheetKindLine({ type: 'monster', owner: { role: 'companion', pcName: '' } }), 'Monster · belongs to a player');
});

test('the Party list: each PC with what belongs to it underneath, then everyone else', () => {
  const pc = (npcId, name) => ({ npcId, name, owner: { role: 'pc', pcId: npcId } });
  const of = (npcId, name, pcId) => ({ npcId, name, owner: { role: 'companion', pcId } });
  const order = sheet.partyOrder([
    of('mule', 'Old Mule', 'mira'), { npcId: 'guide', name: 'Guide' }, pc('mira', 'Mira'),
    of('stray', 'Stray Dog', 'absent_pc'), pc('borin', 'Borin'), of('hawk', 'Hawk', 'mira'), { npcId: 'cart', name: 'Cart Horse' },
  ]);
  assert.deepStrictEqual(plain(order.map(o => [o.sheet.npcId, o.under])), [
    ['borin', false],
    ['mira', false], ['hawk', true], ['mule', true],
    ['cart', false], ['guide', false], ['stray', false],   // the stray's PC is not in the party
  ]);
  assert.deepStrictEqual(plain(sheet.partyOrder([])), []);
});

test('the level reroll is spent at the level it was used and comes back one level later', () => {
  assert.strictEqual(sheet.levelRerollSpent('', 5), false, 'never used');
  assert.strictEqual(sheet.levelRerollSpent(undefined, 5), false);
  assert.strictEqual(sheet.levelRerollSpent('5', 5), true, 'used at this level');
  assert.strictEqual(sheet.levelRerollSpent('5', 6), false, 'a level gained (in any class) brings it back');
  assert.strictEqual(sheet.levelRerollSpent(5, 6), false);
});

test('taking a level off and putting it back does not hand the reroll out twice', () => {
  assert.strictEqual(sheet.levelRerollSpent('5', 4), true);
  assert.strictEqual(sheet.levelRerollSpent('5', 5), true);
  assert.strictEqual(sheet.levelRerollSpent('0', 0), true, 'used before the first level was entered');
  assert.strictEqual(sheet.levelRerollSpent('0', 1), false);
  assert.strictEqual(sheet.levelRerollSpent('gold', 3), false, 'junk in the field counts as unused');
});

test('only a sheet the list marks as a PC carries the reroll', () => {
  const { isPcSheet } = load(SHEET, ['isPcSheet'], { allSheets: [
    { npcId: 'mira', owner: { role: 'pc' } }, { npcId: 'mule', owner: { role: 'companion' } }, { npcId: 'guide', owner: null },
  ] });
  assert.strictEqual(isPcSheet('mira'), true);
  assert.strictEqual(isPcSheet('mule'), false, 'what belongs to a PC has none');
  assert.strictEqual(isPcSheet('guide'), false, 'a party member nobody plays has none');
  assert.strictEqual(isPcSheet('not_in_the_list'), false);
});
