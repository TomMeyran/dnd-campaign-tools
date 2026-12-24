'use strict';
// Arrows and bolts on the character sheet (npcs/npc_tool.html) — a house rule: a bow or
// crossbow shoots a piece of ammunition the character carries; the piece chosen for the
// weapon adds its effect to the attack, and every attack roll takes one out of the items.
// The functions are the real ones, cut out of the page; the page around them is faked.
const test = require('node:test');
const assert = require('node:assert');
const { load, plain, fixedDice } = require('./helpers/source');

const FILE = 'npcs/npc_tool.html';
const AMMO = ['AMMO_KINDS', 'AMMO_NOT', 'AMMO_HEADS', 'AMMO_FIRE', 'ammoOf', 'ammoLabel', 'ammoItemName', 'weaponAmmoKind',
  'carriedAmmo', 'chosenAmmo', 'weaponIsRanged', 'weaponAttackDamage', 'weaponAmmoMenu', '_ammoInAir', 'setWeaponAmmo',
  'shootAmmo', 'ammoForDamage', 'ammoSpentNote', 'rollWithOneMore', 'ammoArmorNote', 'ammoDamageNote', 'rollAmmoDamage'];

// The d20 of the real dice module, showing the faces the test names (in order).
const d20s = (...faces) => {
  const dice = load('dice-roll.js', ['rollDie', 'rollN', 'd20Check'], { Math: fixedDice(faces.map(f => [f, 20])) });
  return { d20Check: dice.d20Check };
};

// A sheet that carries `utility` items and holds `weapons`. opts: `canEdit` (default yes),
// `faces` (the d20s to come). Every weapon's own damage comes out as "<its dice> +3".
function sheet(weapons, utility, opts = {}) {
  const calls = [];
  const g = {
    equipData: { weapons, utility, armor: [], extraTabs: [], customCoins: [] },
    canEditCurrent: () => opts.canEdit !== false,
    saveEquipData: () => calls.push('save'),
    refreshAttackHub: () => calls.push('hub'),
    ammoChanged: () => calls.push('changed'),
    classTraitDice: () => [],
    weaponDamageExpr: w => (w.damage ? w.damage + ' +3' : ''),
    rollAttackDmg: entry => { g.rolled = entry; return { action: entry.name + ' — damage', total: 7, detail: 'dice', extra: entry.dmgType || null }; },
    DiceRoll: d20s(...(opts.faces || [])),
  };
  return { g, calls, fn: load(FILE, AMMO, g) };
}
const bow = (extra = {}) => ({ id: 'w1', name: 'Longbow', damage: '1d8', damageType: 'piercing', properties: 'ammunition (150/600), heavy, two-handed', worn: true, ...extra });
const item = (id, name, amount, extra = {}) => ({ id, name, amount, weight: 0.05, ...extra });

// ── what counts as ammunition ────────────────────────────────────────────────
const { ammoOf, ammoLabel, ammoItemName, weaponAmmoKind, AMMO_KINDS, AMMO_HEADS } = sheet([], []).fn;
const read = name => { const am = ammoOf({ name }); return am ? [am.kind.id, am.head.id, am.fire, am.bundle] : null; };

test('an item is an arrow or a bolt by its name, and the name tells the head', () => {
  assert.deepStrictEqual(read('Arrow (steel tip)'), ['arrow', 'steel', false, 1]);
  assert.deepStrictEqual(read('Arrows'), ['arrow', 'steel', false, 1], 'no head named: the ordinary steel tip');
  assert.deepStrictEqual(read('Arrow (wooden tip)'), ['arrow', 'wooden', false, 1]);
  assert.deepStrictEqual(read('Arrow (toothtip)'), ['arrow', 'tooth', false, 1]);
  assert.deepStrictEqual(read('bone arrows'), ['arrow', 'tooth', false, 1]);
  assert.deepStrictEqual(read('Arrow (broad hunting)'), ['arrow', 'broad', false, 1]);
  assert.deepStrictEqual(read('Arrow (spined)'), ['arrow', 'spined', false, 1]);
  assert.deepStrictEqual(read('Crossbow Bolt (toothtip)'), ['bolt', 'tooth', false, 1]);
  assert.deepStrictEqual(read('Crossbow Bolts'), ['bolt', 'steel', false, 1]);
});

test('"fire" in the name makes any head a firehead', () => {
  assert.deepStrictEqual(read('Firehead Arrow (spined)'), ['arrow', 'spined', true, 1]);
  assert.deepStrictEqual(read('Firehead Crossbow Bolt (steel tip)'), ['bolt', 'steel', true, 1]);
  assert.deepStrictEqual(read('fire arrows'), ['arrow', 'steel', true, 1]);
});

test('a bundle says how many pieces one of it holds', () => {
  assert.deepStrictEqual(read('Arrows (20)'), ['arrow', 'steel', false, 20]);
  assert.deepStrictEqual(read('Crossbow Bolts (20)'), ['bolt', 'steel', false, 20]);
});

test('the catalogue bundles are the steel ones by name, and open into single steel pieces', () => {
  assert.deepStrictEqual(read('Steel Arrows (20)'), ['arrow', 'steel', false, 20]);
  assert.deepStrictEqual(read('Steel Crossbow Bolts (20)'), ['bolt', 'steel', false, 20]);
  assert.strictEqual(ammoItemName(ammoOf({ name: 'Steel Arrows (20)' })), 'Arrow (steel tip)');
  assert.strictEqual(ammoItemName(ammoOf({ name: 'Steel Crossbow Bolts (20)' })), 'Crossbow Bolt (steel tip)');
});

test('things that only have the word in their name are not ammunition', () => {
  for (const name of ['Case, Crossbow Bolt', 'Quiver of Arrows', 'Bolt of Cloth', 'Scroll of Fire Bolt', 'Arrowhead Necklace', 'Rope', '']) {
    assert.strictEqual(read(name), null, name);
  }
});

test('the piece-by-piece name of every kind of ammunition reads back as the same thing', () => {
  for (const kind of AMMO_KINDS) for (const head of AMMO_HEADS) for (const fire of [false, true]) {
    const name = ammoItemName({ kind, head, fire });
    assert.deepStrictEqual(read(name), [kind.id, head.id, fire, 1], name);
  }
  assert.strictEqual(ammoItemName(ammoOf({ name: 'Arrows (20)' })), 'Arrow (steel tip)');
  assert.strictEqual(ammoLabel(ammoOf({ name: 'Firehead Arrow (toothtip)' })), 'firehead toothtip arrow');
  assert.strictEqual(ammoLabel(ammoOf({ name: 'Crossbow Bolts' })), 'steel tip bolt');
});

test('a bow shoots arrows, a crossbow bolts, anything else neither', () => {
  const kind = (name, properties) => { const k = weaponAmmoKind({ name, properties }); return k ? k.id : null; };
  for (const n of ['Longbow', 'Shortbow', 'Bow', 'Elven War Bow', 'Greatbow']) assert.strictEqual(kind(n), 'arrow', n);
  for (const n of ['Light Crossbow', 'Hand Crossbow', 'Heavy Crossbow']) assert.strictEqual(kind(n), 'bolt', n);
  for (const n of ['Longsword', 'Elbow Blade', 'Rainbow Staff', 'Sling', 'Dart']) assert.strictEqual(kind(n), null, n);
  assert.strictEqual(kind('Yew Stave', 'ammunition (arrows), two-handed'), 'arrow', 'the Properties can say what a weapon shoots');
});

// ── the drop-down ────────────────────────────────────────────────────────────
test('the menu lists only what the character carries for that weapon, with how many', () => {
  const s = sheet([bow()], [item('a1', 'Arrow (steel tip)', 12), item('a2', 'Arrow (toothtip)', 3, { location: 'container:Quiver' }),
                            item('b1', 'Crossbow Bolt (steel tip)', 9), item('r1', 'Rope', 1), item('a3', 'Arrows (20)', 2)]);
  const menu = plain(s.fn.weaponAmmoMenu(s.g.equipData.weapons[0]));
  assert.deepStrictEqual(menu, { weaponId: 'w1', one: 'arrow', chosenId: '',
    options: [{ id: 'a1', label: 'Arrow (steel tip) ×12' }, { id: 'a2', label: 'Arrow (toothtip) ×3 — Quiver' }, { id: 'a3', label: 'Arrows (20) ×40' }] });
  const xbow = plain(s.fn.weaponAmmoMenu({ id: 'w2', name: 'Light Crossbow' }));
  assert.deepStrictEqual(xbow.options, [{ id: 'b1', label: 'Crossbow Bolt (steel tip) ×9' }]);
});

test('no menu for a weapon that shoots nothing, or when nothing of its kind is carried', () => {
  const s = sheet([], [item('b1', 'Crossbow Bolt (steel tip)', 9)]);
  assert.strictEqual(s.fn.weaponAmmoMenu({ id: 'w1', name: 'Longsword' }), null);
  assert.strictEqual(s.fn.weaponAmmoMenu(bow()), null, 'bolts are not for a bow');
});

test('the menu shows the choice, and a choice whose item is gone counts as none', () => {
  const s = sheet([bow({ ammoId: 'a2' })], [item('a1', 'Arrow (steel tip)', 12), item('a2', 'Arrow (toothtip)', 3)]);
  assert.strictEqual(s.fn.weaponAmmoMenu(s.g.equipData.weapons[0]).chosenId, 'a2');
  s.g.equipData.utility.pop();
  assert.strictEqual(s.fn.weaponAmmoMenu(s.g.equipData.weapons[0]).chosenId, '');
  assert.strictEqual(s.fn.chosenAmmo(s.g.equipData.weapons[0]), null);
});

test('choosing in the menu is kept on the weapon; choosing "none" takes it off', () => {
  const s = sheet([bow()], [item('a1', 'Arrow (steel tip)', 12)]);
  s.fn.setWeaponAmmo('w1', 'a1');
  assert.strictEqual(s.g.equipData.weapons[0].ammoId, 'a1');
  assert.deepStrictEqual(s.calls, ['save', 'hub']);
  s.fn.setWeaponAmmo('w1', '');
  assert.ok(!('ammoId' in s.g.equipData.weapons[0]));
});

test('someone who may not change the sheet cannot choose', () => {
  const s = sheet([bow()], [item('a1', 'Arrow (steel tip)', 12)], { canEdit: false });
  s.fn.setWeaponAmmo('w1', 'a1');
  assert.ok(!('ammoId' in s.g.equipData.weapons[0]));
  assert.deepStrictEqual(s.calls, []);
});

// ── what the head does to the damage ─────────────────────────────────────────
test('each head and the firehead change the damage the way the house rule says', () => {
  const s = sheet([], []);
  const dmg = name => plain(s.fn.weaponAttackDamage(bow(), name ? ammoOf({ name }) : null));
  assert.deepStrictEqual(dmg(null), { damage: '1d8 +3', dmgType: 'piercing' }, 'nothing chosen: the weapon as it is');
  assert.deepStrictEqual(dmg('Arrow (steel tip)'), { damage: '1d8 +3', dmgType: 'piercing' });
  assert.deepStrictEqual(dmg('Arrow (toothtip)'), { damage: '1d8 +3', dmgType: 'piercing' });
  assert.deepStrictEqual(dmg('Arrow (wooden tip)'), { damage: '1', dmgType: 'bludgeoning' }, 'a wooden tip: 1 bludgeoning, nothing added');
  assert.deepStrictEqual(dmg('Firehead Arrow (steel tip)'), { damage: '1d8 +3 +1d4', dmgType: 'piercing + 1d4 fire' });
  assert.deepStrictEqual(dmg('Firehead Arrow (wooden tip)'), { damage: '1 +1d4', dmgType: 'bludgeoning + 1d4 fire' });
});

// ── shooting ─────────────────────────────────────────────────────────────────
test('an attack takes one piece out of the items and says how many are left', () => {
  const s = sheet([bow({ ammoId: 'a1' })], [item('a1', 'Arrow (steel tip)', 3)]);
  const shot = s.fn.shootAmmo('w1');
  assert.strictEqual(shot.left, 2);
  assert.strictEqual(s.g.equipData.utility[0].amount, 2);
  assert.deepStrictEqual(s.calls, ['changed']);
  assert.strictEqual(s.fn.ammoSpentNote(shot, 'arrow'), 'steel tip arrow — 2 left');
});

test('the last piece takes its row along, and the weapon\'s choice with it', () => {
  const s = sheet([bow({ ammoId: 'a1' })], [item('a1', 'Arrow (spined)', 1), item('r1', 'Rope', 1)]);
  const shot = s.fn.shootAmmo('w1');
  assert.strictEqual(shot.left, 0);
  assert.deepStrictEqual(plain(s.g.equipData.utility.map(i => i.name)), ['Rope']);
  assert.ok(!('ammoId' in s.g.equipData.weapons[0]));
  assert.strictEqual(s.fn.ammoSpentNote(shot, 'arrow'), 'spined arrow — the last one');
  assert.strictEqual(s.fn.shootAmmo('w1'), null, 'the next attack has nothing chosen');
});

test('with nothing chosen an attack takes nothing, and the log says so', () => {
  const s = sheet([bow()], [item('a1', 'Arrow (steel tip)', 3)]);
  assert.strictEqual(s.fn.shootAmmo('w1'), null);
  assert.strictEqual(s.g.equipData.utility[0].amount, 3);
  assert.deepStrictEqual(s.calls, []);
  assert.strictEqual(s.fn.ammoSpentNote(null, 'arrow'), 'no arrow chosen: none taken from the items');
});

test('a roll by someone who may not change the sheet takes nothing', () => {
  const s = sheet([bow({ ammoId: 'a1' })], [item('a1', 'Arrow (steel tip)', 3)], { canEdit: false });
  assert.strictEqual(s.fn.shootAmmo('w1'), null);
  assert.strictEqual(s.g.equipData.utility[0].amount, 3);
});

test('a bundle is opened on the first shot: its row becomes single pieces', () => {
  const s = sheet([bow({ ammoId: 'a3' })], [item('a3', 'Arrows (20)', 2, { weight: 1 })]);
  const shot = s.fn.shootAmmo('w1');
  assert.deepStrictEqual(plain(s.g.equipData.utility[0]), { id: 'a3', name: 'Arrow (steel tip)', amount: 39, weight: 0.05 });
  assert.strictEqual(shot.left, 39);
  assert.strictEqual(s.fn.shootAmmo('w1').left, 38, 'and from then on it is counted piece by piece');
});

// ── the damage roll is for the arrow that flew ───────────────────────────────
test('the damage after an attack is for the piece that was shot, even the last of its kind', () => {
  const s = sheet([bow({ ammoId: 'a1' })], [item('a1', 'Firehead Arrow (wooden tip)', 1)]);
  s.fn.shootAmmo('w1');                                   // the last one: nothing is chosen any more
  const a = { source: 'weapon', name: 'Longbow', damage: '1d8 +3', dmgType: 'piercing', ammo: { weaponId: 'w1', one: 'arrow' } };
  const res = s.fn.rollAmmoDamage(a, false);
  assert.strictEqual(s.g.rolled.damage, '1 +1d4');
  assert.strictEqual(res.extra, 'bludgeoning + 1d4 fire · a wooden tip does 1 damage, no more');
  s.fn.rollAmmoDamage(a, false);                          // a second damage roll: the arrow has landed
  assert.strictEqual(s.g.rolled.damage, '1d8 +3');
});

test('damage rolled without an attack is for the piece chosen, and takes nothing', () => {
  const s = sheet([bow({ ammoId: 'a1' })], [item('a1', 'Arrow (broad hunting)', 4)]);
  const res = s.fn.rollAmmoDamage({ source: 'weapon', name: 'Longbow', damage: '1d8 +3', dmgType: 'piercing', ammo: { weaponId: 'w1', one: 'arrow' } }, false);
  assert.strictEqual(s.g.equipData.utility[0].amount, 4);
  assert.strictEqual(res.extra, 'piercing · 8 if the target wears no armor (broad hunting +1)');
});

test('choosing another piece forgets the one in the air', () => {
  const s = sheet([bow({ ammoId: 'a1' })], [item('a1', 'Firehead Arrow (steel tip)', 5), item('a2', 'Arrow (steel tip)', 5)]);
  s.fn.shootAmmo('w1');
  s.fn.setWeaponAmmo('w1', 'a2');
  assert.strictEqual(s.fn.ammoForDamage('w1').fire, false);
});

test('a weapon with no attack roll on the sheet shoots with its damage roll', () => {
  const s = sheet([bow({ ammoId: 'a1' })], [item('a1', 'Arrow (spined)', 2)]);
  const res = s.fn.rollAmmoDamage({ source: 'weapon', name: 'Longbow', damage: '1d8', dmgType: 'piercing', ammo: { weaponId: 'w1', one: 'arrow' } }, true);
  assert.strictEqual(s.g.equipData.utility[0].amount, 1);
  assert.match(res.extra, /^piercing · spined: 1 bleeding damage at the start of each of the target's turns.* · spined arrow — 1 left$/);
});

// ── the toothtip against armor ───────────────────────────────────────────────
const tooth = ammoOf({ name: 'Arrow (toothtip)' });
// r: what the real d20Check gives for these faces, rolled in this mode with +5
const rolled = (mode, faces, second) => {
  const first = d20s(...faces).d20Check(5, mode, 20);
  const s = sheet([], [], { faces: second == null ? [] : [second] });
  return s.fn.ammoArmorNote(tooth, first, mode);
};

test('a toothtip rolled normally: against medium or heavy armor a second d20 is rolled and the lower counts', () => {
  assert.strictEqual(rolled('normal', [14], 6), 'against medium or heavy armor: 11 (toothtip, disadvantage: the lower of 14 and 6)');
  assert.strictEqual(rolled('normal', [4], 17), 'against medium or heavy armor: 9 (toothtip, disadvantage: the lower of 4 and 17)');
});

test('a toothtip rolled with advantage: the two cancel, the first d20 alone counts against armor', () => {
  assert.strictEqual(rolled('adv', [3, 16]), 'against medium or heavy armor: 8 (toothtip cancels the advantage: the first d20, 3)');
});

test('a toothtip already at disadvantage: nothing changes', () => {
  assert.strictEqual(rolled('disadv', [12, 9]), 'against medium or heavy armor: 14 (the same roll, already at disadvantage)');
});

test('a crit that the armor takes away is said, and one that stands is too', () => {
  assert.strictEqual(rolled('normal', [20], 7), 'against medium or heavy armor: 12 (toothtip, disadvantage: the lower of 20 and 7), no crit');
  assert.strictEqual(rolled('normal', [20], 20), 'against medium or heavy armor: 25 (toothtip, disadvantage: the lower of 20 and 20) ✦ CRIT');
});

test('every other head says nothing about armor', () => {
  const s = sheet([], []);
  const r = d20s(10).d20Check(5, 'normal', 20);
  for (const name of ['Arrow (steel tip)', 'Arrow (broad hunting)', 'Arrow (spined)', 'Arrow (wooden tip)']) {
    assert.strictEqual(s.fn.ammoArmorNote(ammoOf({ name }), r, 'normal'), '', name);
  }
});

// ── the attack roll's line in the log ────────────────────────────────────────
test('the attack roll names the piece that flew, how many are left, and the toothtip\'s roll against armor', () => {
  const g = {
    DiceRoll: d20s(14, 6), conditionAttackMode: () => 'normal',
  };
  const fn = load(FILE, ['AMMO_KINDS', 'AMMO_NOT', 'AMMO_HEADS', 'AMMO_FIRE', 'ammoOf', 'ammoLabel', 'ammoSpentNote', 'rollWithOneMore', 'ammoArmorNote',
    'intFrom', '_critPending', 'critKey', 'markCrit', '_lastAtkCrit', 'rollAttackAtk'], g);
  const res = fn.rollAttackAtk({ name: 'Longbow', source: 'weapon', bonus: '+5' }, 'normal', { shot: { am: fn.ammoOf({ name: 'Arrow (toothtip)' }), left: 2 }, one: 'arrow' });
  assert.strictEqual(res.total, 19);
  assert.strictEqual(res.extra, 'toothtip arrow — 2 left · against medium or heavy armor: 11 (toothtip, disadvantage: the lower of 14 and 6)');
});

test('an attack with a weapon that shoots nothing reads as it always did', () => {
  const fn = load(FILE, ['intFrom', '_critPending', 'critKey', 'markCrit', '_lastAtkCrit', 'rollAttackAtk'],
    { DiceRoll: d20s(20), conditionAttackMode: () => 'normal' });
  const res = fn.rollAttackAtk({ name: 'Longsword', source: 'weapon', bonus: '+5' }, 'normal');
  assert.strictEqual(res.extra, 'Critical hit!');
  assert.strictEqual(res.total, 25);
});
