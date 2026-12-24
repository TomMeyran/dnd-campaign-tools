'use strict';
// What the ⚙ Choices window offers (npcs/npc_tool.html): the pick groups of a background, a
// race and a class. The three builders turn data into a list of groups; the sheet behind
// them is replaced by a few fakes (which background, which race, which subclass).
// The backgrounds and races here are invented: the tests check how a sentence is read, not
// what any book says.
const test = require('node:test');
const assert = require('node:assert');
const { load, plain } = require('./helpers/source');

const FILE = 'npcs/npc_tool.html';
const TOOL_LISTS = ['ARTISAN_TOOLS', 'GAMING_SETS', 'MUSICAL_INSTRUMENTS', 'OTHER_TOOLS', 'STANDARD_LANGUAGES'];

// ── backgrounds ──────────────────────────────────────────────────────────────
// The page with `bg` as the open sheet's background.
function withBackground(bg) {
  const page = load(FILE, ['SKILLS', ...TOOL_LISTS, 'BACKGROUND_PICK_COUNT', 'backgroundTexts', 'ruleWords', 'countWord', 'backgroundChoiceGroups'],
    { currentBackgroundObj: () => bg });
  return { page, groups: plain(page.backgroundChoiceGroups()) };
}
const groupsOf = bg => withBackground(bg).groups;

test('no background, or one that leaves nothing open, offers no group', () => {
  assert.deepStrictEqual(groupsOf(null), []);
  assert.deepStrictEqual(groupsOf({ name: 'Sir Testalot', language_count: 0, feature_desc: 'You know the local roads.' }), []);
});

test('languages: without a rule in the text, any language of the list', () => {
  const { page, groups } = withBackground({ name: 'Scribe', language_count: 2, feature_desc: 'You can find a library in any town.' });
  assert.strictEqual(groups.length, 1);
  const g = groups[0];
  assert.strictEqual(g.kind, 'profLine');
  assert.strictEqual(g.key, 'background:Scribe:langs');
  assert.strictEqual(g.pick, 2);
  assert.deepStrictEqual(g.options, plain(page.STANDARD_LANGUAGES));
  assert.strictEqual(g.note, '');
  assert.strictEqual(g.lineLabel, 'Languages (Scribe)');
});

test('languages: a rule on every pick narrows the list to the languages it names', () => {
  const [g] = groupsOf({ name: 'Hill Guide', language_count: 1, feature_desc: 'You know the hills. (Language must be Giant or Orc.)' });
  assert.deepStrictEqual(g.options, ['Giant', 'Orc']);
  assert.strictEqual(g.note, 'Language must be Giant or Orc.');
});

test('languages: a rule on ONE pick of two keeps the whole list and shows the rule', () => {
  // Narrowing here took the other pick's free choice away (found 2026-12-22).
  const { page, groups } = withBackground({ name: 'Night Watcher', language_count: 2,
    feature_desc: 'Commoners help you. (One language must be exotic: Abyssal or Infernal.)' });
  assert.deepStrictEqual(groups[0].options, plain(page.STANDARD_LANGUAGES));
  assert.strictEqual(groups[0].pick, 2);
  assert.strictEqual(groups[0].note, 'One language must be exotic: Abyssal or Infernal.');
});

test('languages: a rule that depends on what the character already knows keeps the whole list', () => {
  const { page, groups } = withBackground({ name: 'Hall Smith', language_count: 1,
    feature_desc: 'Smiths house you. (Language must be Halfling if not already known.)' });
  assert.deepStrictEqual(groups[0].options, plain(page.STANDARD_LANGUAGES));
  assert.strictEqual(groups[0].note, 'Language must be Halfling if not already known.');
});

test('skills: the sentence says how many and from which', () => {
  const [g] = groupsOf({ name: 'Scribe', skill_choice: 'Choose two from Arcana, History, and Sleight of Hand' });
  assert.strictEqual(g.kind, 'skill');
  assert.strictEqual(g.key, 'background:Scribe:skills');
  assert.strictEqual(g.pick, 2);
  assert.deepStrictEqual(g.from, ['Arcana', 'History', 'Sleight of Hand']);
});

test('skills: a sentence that names no skill offers them all', () => {
  const [g] = groupsOf({ name: 'Envoy', skill_choice: 'One skill of your choice, based on your faction' });
  assert.strictEqual(g.pick, 1);
  assert.strictEqual(g.from, 'all');
});

test('tools: a kind of tool in the sentence offers the tools of that kind', () => {
  const { page, groups } = withBackground({ name: 'Gambler', tool_choice: 'One type of gaming set' });
  assert.strictEqual(groups[0].kind, 'profLine');
  assert.strictEqual(groups[0].pick, 1);
  assert.deepStrictEqual(groups[0].options, plain(page.GAMING_SETS));
  assert.strictEqual(groups[0].lineLabel, 'Tool Proficiency (Gambler)');
});

test('tools: "one … and one …" is two picks from both kinds', () => {
  const { page, groups } = withBackground({ name: 'Player', tool_choice: 'One type of gaming set and one musical instrument' });
  assert.strictEqual(groups[0].pick, 2);
  assert.deepStrictEqual(groups[0].options, plain(page.GAMING_SETS.concat(page.MUSICAL_INSTRUMENTS)));
});

test('tools: tools named outright are the only ones offered', () => {
  const [g] = groupsOf({ name: 'Spy', tool_choice: 'Disguise kit or forgery kit' });
  assert.deepStrictEqual(g.options, ['Disguise kit', 'Forgery kit']);
});

test('tools: tools given as examples ("e.g.") do not narrow the list', () => {
  const { page, groups } = withBackground({ name: 'Tinker', tool_choice: "One tool of your choice (e.g. smith's tools)" });
  const all = page.ARTISAN_TOOLS.concat(page.GAMING_SETS, page.MUSICAL_INSTRUMENTS, page.OTHER_TOOLS);
  assert.deepStrictEqual(groups[0].options, plain(all));
});

test('a background whose sentence cannot be counted takes its numbers from BACKGROUND_PICK_COUNT', () => {
  const { page, groups } = withBackground({ name: 'Dissenter', skill_choice: 'The skills of the role you left', tool_choice: 'The tools of the role you left' });
  assert.deepStrictEqual(plain(page.BACKGROUND_PICK_COUNT.Dissenter), { skills: 2, tools: 2 });
  assert.deepStrictEqual(groups.map(g => [g.id, g.pick]), [['skills', 2], ['tools', 2]]);
});

test('a feat choice lists the feats the text names', () => {
  const [g] = groupsOf({ name: 'Heir', feature: 'Gift', feature_desc: 'You gain one feat of your choice from the following: Alert, Tough, or Mobile. Then you set out.' });
  assert.strictEqual(g.kind, 'asi');
  assert.strictEqual(g.featOnly, true);
  assert.strictEqual(g.title, 'Feat — Gift');
  assert.deepStrictEqual(g.featFrom, ['Alert', 'Tough', 'Mobile']);
});

// ── races ────────────────────────────────────────────────────────────────────
function raceGroups(race) {
  const page = load(FILE, [...TOOL_LISTS, 'DRAGON_ANCESTORS', 'DWARF_TOOLS', 'MARTIAL_WEAPONS', 'ONE_HANDED_MELEE', 'RACE_PICKS', 'raceExtraGroups'],
    { currentRaceObj: () => race });
  return { page, groups: plain(page.raceExtraGroups()) };
}

test('a race without extra picks, or no race at all, offers none', () => {
  assert.deepStrictEqual(raceGroups(null).groups, []);
  assert.deepStrictEqual(raceGroups({ name: 'Testfolk' }).groups, []);
});

test("a race's picks are stored under race:<name>:<id>, so changing the race takes them back", () => {
  const { page } = raceGroups(null);
  for (const name of Object.keys(page.RACE_PICKS)) {
    const { groups } = raceGroups({ name });
    assert.ok(groups.length, name + ' has at least one pick');
    for (const g of groups) {
      assert.strictEqual(g.key, 'race:' + name + ':' + g.id);
      assert.strictEqual(g.cls, 'race');
    }
    assert.strictEqual(new Set(groups.map(g => g.key)).size, groups.length, name + ': two picks share a key');
  }
});

// ── classes ──────────────────────────────────────────────────────────────────
const CLASSES = ['barbarian', 'bard', 'cleric', 'druid', 'fighter', 'monk', 'paladin', 'ranger', 'rogue', 'sorcerer', 'warlock', 'wizard'];
// A subclass name that sets off every subclass branch of every class at once.
const EVERY_SUBCLASS = 'lore swords mastermind champion battle master arcane archer rune knight cavalier samurai purple dragon ' +
  'knowledge nature death arcana order peace land drakewarden hunter fey wanderer draconic divine soul genie totem storm zealot ' +
  'four elements kensei ascendant dragon bladesing';
// What the window knows how to draw.
const KINDS = ['skill', 'expertise', 'profLine', 'pickText', 'pickList', 'spell', 'style', 'subclass', 'asi', 'metamagic', 'invocation', 'pact', 'info'];

// The page with the given subclasses ({ fighter: 'Champion' }) and stored picks.
function withSubclasses(subclasses = {}, storedPicks = {}) {
  return load(FILE, [...TOOL_LISTS, 'ONE_HANDED_MELEE', 'DRAGON_ANCESTORS', 'FAVORED_ENEMIES', 'FAVORED_TERRAINS', 'GENIE_KINDS', 'TOTEM_ANIMALS',
    'STORM_ENVIRONMENTS', 'CLASS_SKILL_CHOICES', 'MULTICLASS_SKILL_CHOICES', 'MULTICLASS_PROF_TEXT', 'SUBCLASS_LEVEL', 'SUBCLASS_TITLE',
    'ASI_LEVELS', 'maneuverCount', 'arcaneShotCount', 'runesKnownCount', 'SUBCLASS_PICKS', 'invocationCount', 'capName', 'ordinal',
    'subclassOf', 'barbPick', 'classChoiceGroups'],
  { sheetSubclasses: () => subclasses, lvlGet: key => storedPicks[key] || null, hasMetamagicAdept: () => false, metamagicKnownCount: () => 2 });
}
const classGroups = (cls, lv, starting = true, subclasses = {}, storedPicks = {}) =>
  plain(withSubclasses(subclasses, storedPicks).classChoiceGroups(cls, lv, starting));
const everySubclass = Object.fromEntries(CLASSES.map(c => [c, EVERY_SUBCLASS]));
const tigerTotem = { 'barbarian:6:totem': { values: ['Tiger'] } };
const idsOf = groups => groups.map(g => g.lvl + ':' + g.id);

test('a first-level fighter chooses skills and a fighting style, nothing else yet', () => {
  assert.deepStrictEqual(idsOf(classGroups('fighter', 1)), ['1:skills', '1:style']);
});

test('the subclass is offered at the level the class chooses it', () => {
  const firstAt = { cleric: 1, sorcerer: 1, warlock: 1, druid: 2, wizard: 2 };
  for (const cls of CLASSES) {
    const at = firstAt[cls] || 3;
    assert.ok(classGroups(cls, at).some(g => g.kind === 'subclass' && g.lvl === at), cls + ' chooses at level ' + at);
    if (at > 1) assert.ok(!classGroups(cls, at - 1).some(g => g.kind === 'subclass'), cls + ' does not choose before level ' + at);
  }
});

test('ability score improvements: 4, 8, 12, 16, 19 — a fighter and a rogue get more', () => {
  const asiLevels = cls => classGroups(cls, 20).filter(g => g.kind === 'asi').map(g => g.lvl);
  assert.deepStrictEqual(asiLevels('wizard'), [4, 8, 12, 16, 19]);
  assert.deepStrictEqual(asiLevels('fighter'), [4, 6, 8, 12, 14, 16, 19]);
  assert.deepStrictEqual(asiLevels('rogue'), [4, 8, 10, 12, 16, 19]);
});

test('a class taken second gives its multiclass skill, or says that it gives none', () => {
  const skills = (cls, starting) => classGroups(cls, 1, starting).find(g => g.id === 'skills');
  assert.strictEqual(skills('rogue', true).pick, 4);
  assert.strictEqual(skills('rogue', false).pick, 1);
  assert.strictEqual(skills('wizard', true).kind, 'skill');
  assert.strictEqual(skills('wizard', false).kind, 'info');
  assert.match(skills('wizard', false).text, /Wizard grants no skill/);
});

test('a group appears only from its level on', () => {
  for (const cls of CLASSES) {
    for (const lv of [1, 2, 3, 5, 10, 20]) {
      const late = classGroups(cls, lv, true, everySubclass, tigerTotem).filter(g => g.lvl > lv);
      assert.deepStrictEqual(late, [], cls + ' level ' + lv);
    }
  }
});

test('groups are listed in level order', () => {
  for (const cls of CLASSES) {
    const levels = classGroups(cls, 20, true, everySubclass, tigerTotem).map(g => g.lvl);
    assert.deepStrictEqual(levels, levels.slice().sort((a, b) => a - b), cls);
  }
});

test('every group has a key of its own (two with one key would overwrite each other)', () => {
  for (const cls of CLASSES) {
    for (const starting of [true, false]) {
      const groups = classGroups(cls, 20, starting, everySubclass, tigerTotem);
      const keys = groups.map(g => g.key);
      assert.strictEqual(new Set(keys).size, keys.length, cls + ': ' + keys.filter((k, i) => keys.indexOf(k) !== i).join(', '));
      for (const g of groups) assert.strictEqual(g.key, cls + ':' + g.lvl + ':' + g.id);
    }
  }
});

test('every group is of a kind the window can draw', () => {
  for (const cls of CLASSES) {
    for (const g of classGroups(cls, 20, true, everySubclass, tigerTotem)) assert.ok(KINDS.includes(g.kind), cls + ' ' + g.id + ': ' + g.kind);
  }
});

test('every pick that writes a line has options and a line of its own', () => {
  for (const cls of CLASSES) {
    const lines = classGroups(cls, 20, true, everySubclass, tigerTotem).filter(g => g.kind === 'profLine');
    for (const g of lines) {
      assert.ok(Array.isArray(g.options) && g.options.length > 0, cls + ' ' + g.id + ' has options');
      assert.ok(g.pick >= 1, cls + ' ' + g.id + ' says how many');
      assert.ok(g.lineLabel, cls + ' ' + g.id + ' names its line');
    }
    const labels = lines.map(g => g.lineLabel);
    assert.strictEqual(new Set(labels).size, labels.length, cls + ': two picks write the same line: ' + labels.join(' | '));
  }
});

test('a subclass pick is offered only while that subclass is chosen', () => {
  const has = (groups, id) => groups.some(g => g.id === id);
  assert.ok(!has(classGroups('wizard', 20), 'bladeWeapon'));
  assert.ok(has(classGroups('wizard', 20, true, { wizard: 'Bladesinging' }), 'bladeWeapon'));
  assert.ok(!has(classGroups('wizard', 1, true, { wizard: 'Bladesinging' }), 'bladeWeapon'), 'not before 2nd level');
  assert.ok(!has(classGroups('fighter', 20, true, { fighter: 'Champion' }), 'maneuvers'));
  assert.ok(has(classGroups('fighter', 20, true, { fighter: 'Battle Master' }), 'maneuvers'));
  assert.ok(!has(classGroups('sorcerer', 20, true, { sorcerer: 'Wild Magic' }), 'affinity'));
  assert.ok(has(classGroups('sorcerer', 20, true, { sorcerer: 'Divine Soul' }), 'affinity'));
  assert.ok(has(classGroups('monk', 20, true, { monk: 'Way of the Kensei' }), 'brush'));
});

test('the weapon a Bladesinger picks is written as a "Weapon Proficiency" line (the to-hit reads it)', () => {
  const page = withSubclasses({ wizard: 'Bladesinging' });
  const g = plain(page.classChoiceGroups('wizard', 2, true)).find(x => x.id === 'bladeWeapon');
  assert.strictEqual(g.lineLabel, 'Weapon Proficiency (Bladesinging)');
  assert.deepStrictEqual(g.options, plain(page.ONE_HANDED_MELEE));
  assert.strictEqual(g.pick, 1);
});

test('a ranger learns a language with each favored enemy, each on a line of its own', () => {
  const langs = lv => classGroups('ranger', lv).filter(g => g.id === 'enemyLang');
  assert.deepStrictEqual(langs(1).map(g => g.lvl), [1]);
  assert.deepStrictEqual(langs(13).map(g => g.lvl), [1, 6]);
  assert.deepStrictEqual(langs(14).map(g => g.lvl), [1, 6, 14]);
  assert.deepStrictEqual(langs(14).map(g => g.lineLabel),
    ['Languages (Favored Enemy, 1st level)', 'Languages (Favored Enemy, 6th level)', 'Languages (Favored Enemy, 14th level)']);
});

test('a pick list grows with the class level', () => {
  const count = (cls, lv, sub, id) => classGroups(cls, lv, true, { [cls]: sub }).find(g => g.id === id).pick;
  assert.deepStrictEqual([3, 6, 7, 10, 15, 20].map(lv => count('fighter', lv, 'Battle Master', 'maneuvers')), [3, 3, 5, 7, 9, 9]);
  assert.deepStrictEqual([2, 5, 7, 9, 12, 15, 18].map(lv => count('warlock', lv, '', 'inv')), [2, 3, 4, 5, 6, 7, 8]);
  assert.deepStrictEqual([1, 3].map(lv => classGroups('bard', lv).find(g => g.id === 'instruments').pick), [3, 3]);
  assert.strictEqual(classGroups('bard', 1, false).find(g => g.id === 'instruments').pick, 1);
});

test('the Tiger totem at 6th level opens its two skills; another animal does not', () => {
  const totem = { barbarian: 'Path of the Totem Warrior' };
  const has = picks => classGroups('barbarian', 6, true, totem, picks).some(g => g.id === 'tigerSkills');
  assert.ok(has(tigerTotem));
  assert.ok(!has({ 'barbarian:6:totem': { values: ['Bear'] } }));
  assert.ok(!has({}));
});
