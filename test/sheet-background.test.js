'use strict';
// A background on the sheet (npcs/npc_tool.html): what applying one writes, and that removing
// it — the field emptied, or another background chosen — takes back exactly that and nothing
// the user wrote or ticked. Also where the sheet keeps its conditions.
// The real functions run against a fake page: three text fields, the skill tick boxes and the
// Background field. The backgrounds are invented; no rule text from any book is used.
const test = require('node:test');
const assert = require('node:assert');
const { load, plain } = require('./helpers/source');

const FILE = 'npcs/npc_tool.html';
const NAMES = ['SKILLS', 'setCsField', 'csFieldText', 'backgroundTexts', 'skillGivenElsewhere', 'appliedBackground',
  'removeBackgroundContributions', 'backgroundFieldChanged', 'applyBackground', 'currentBackgroundObj', 'lvlSetExp'];

const JUGGLER = { name: 'Test Juggler', skills: ['Acrobatics', 'Performance'], tools: ['Juggling clubs'], tool_choice: 'One type of gaming set',
  skill_choice: null, language_count: 1, feature: 'Crowd Pleaser', feature_desc: 'A crowd gathers wherever you perform.\nIt pays for your supper.' };
const HERMIT = { name: 'Test Hermit', skills: ['Medicine', 'Religion'], tools: [], tool_choice: null,
  skill_choice: null, language_count: 0, feature: 'Quiet Life', feature_desc: 'You know a hidden place to rest.' };

// A page showing a sheet with this charData. `field` is what the Background field reads.
function page(cd = {}, field = cd.background || '') {
  const texts = {}, boxes = {};
  const g = {
    currentSheet: { npcId: 'sir_testalot', charData: cd }, allBackgrounds: [JUGGLER, HERMIT],
    calls: { reconcile: 0, save: 0 },
    Event: function Event(type) { this.type = type; },
    canEditCurrent: () => true, currentRaceObj: () => null,
    updateSkillVal: () => {}, updatePassiveSkills: () => {}, updateExpertiseHint: () => {},
    updateRaceChoicesButton: () => {}, renderChoicesWindow: () => {},
    reconcileLevelChoices: () => { g.calls.reconcile++; }, debouncedSave: () => { g.calls.save++; },
  };
  const input = { value: field };
  // a text field: typing-like writes go through its input event, which is where the page copies it into the sheet
  const text = key => (texts[key] = texts[key] || { value: cd[key] || '', dispatchEvent() { cd[key] = this.value; } });
  const box = (kind, key) => (boxes[kind + key] = boxes[kind + key] || { checked: !!cd['skill' + kind + '_' + key] });
  g.document = {
    getElementById: id => (id === 'backgroundInput' ? input : null),
    querySelector: sel => {
      let m = /^\[data-cs="(\w+)"\]$/.exec(sel);
      if (m) return text(m[1]);
      m = /^\[data-skill-(prof|exp)="(\w+)"\]$/.exec(sel);
      return m ? box(m[1] === 'prof' ? 'Prof' : 'Exp', m[2]) : null;
    },
  };
  const fn = load(FILE, NAMES, g);
  const key = label => fn.SKILLS.find(s => s.label === label).key;
  return {
    fn, g, cd, input,
    ticked: label => box('Prof', key(label)).checked,
    tick: label => { box('Prof', key(label)).checked = true; cd['skillProf_' + key(label)] = true; },
    key,
    text: k => text(k).value,
    write: (k, v) => { text(k).value = v; cd[k] = v; },
    // the user types over the field and leaves it
    retype: v => { input.value = v; fn.backgroundFieldChanged(); },
  };
}

test('what a background writes: its lines, its feature entry and its notes', () => {
  const t = plain(page().fn.backgroundTexts(JUGGLER));
  assert.deepStrictEqual(t.prof, [
    'Tool Proficiencies (Test Juggler): Juggling clubs',
    'Tool Proficiency — choose one (Test Juggler): One type of gaming set',
    'Languages (Test Juggler): Choose 1 language (assign manually)',
  ]);
  assert.strictEqual(t.toolChoiceLine, t.prof[1]);
  assert.strictEqual(t.langLine, t.prof[2]);
  assert.strictEqual(t.featHead, 'Background Feature — Crowd Pleaser (Test Juggler)');
  assert.strictEqual(t.feat, t.featHead + '\n' + JUGGLER.feature_desc);
  assert.strictEqual(t.notes[0], 'Background: Test Juggler');
  // a background that gives no tools and no language writes no such lines
  const h = plain(page().fn.backgroundTexts(HERMIT));
  assert.deepStrictEqual(h.prof, []);
  assert.strictEqual(h.toolChoiceLine, '');
  assert.strictEqual(h.langLine, '');
});

test('applying a background records only the skill boxes it ticked itself', () => {
  const p = page();
  p.tick('Acrobatics');                                   // mine, from before
  p.fn.applyBackground(JUGGLER);
  assert.ok(p.ticked('Acrobatics') && p.ticked('Performance'));
  assert.deepStrictEqual(plain(p.cd._bgApplied), { name: 'Test Juggler', skills: { [p.key('Performance')]: true } });
  assert.ok(p.text('profLang').includes('Tool Proficiencies (Test Juggler): Juggling clubs'));
  assert.ok(p.text('featuresTraits').includes('Background Feature — Crowd Pleaser (Test Juggler)\n' + JUGGLER.feature_desc));
  assert.ok(p.text('backgroundNotes').startsWith('Background: Test Juggler\n'));
});

test('emptying the field removes the background and leaves what was there before', () => {
  const p = page({ profLang: 'Common, Dwarvish', featuresTraits: 'My own trait.' });
  p.tick('Acrobatics');
  p.input.value = 'Test Juggler';
  p.fn.applyBackground(JUGGLER);
  p.write('backgroundNotes', p.text('backgroundNotes') + '\nMy own note.');
  const before = p.g.calls.reconcile;
  p.retype('');
  assert.strictEqual(p.ticked('Performance'), false, 'the box the background ticked');
  assert.strictEqual(p.cd['skillProf_' + p.key('Performance')], false);
  assert.strictEqual(p.ticked('Acrobatics'), true, 'the box ticked by hand before it');
  assert.strictEqual(p.text('profLang'), 'Common, Dwarvish');
  assert.strictEqual(p.text('featuresTraits'), 'My own trait.');
  assert.strictEqual(p.text('backgroundNotes'), 'My own note.');
  assert.strictEqual(p.cd.profLang, 'Common, Dwarvish', 'the sheet data follows the fields');
  assert.strictEqual('_bgApplied' in p.cd, false);
  assert.ok(p.g.calls.reconcile > before, 'its picks in the Choices window are taken back');
  assert.ok(p.g.calls.save > 0);
});

test('another background chosen over it replaces it', () => {
  const p = page();
  p.input.value = 'Test Juggler';
  p.fn.applyBackground(JUGGLER);
  p.input.value = 'Test Hermit';
  p.fn.applyBackground(HERMIT);
  assert.ok(!p.ticked('Acrobatics') && !p.ticked('Performance') && p.ticked('Medicine') && p.ticked('Religion'));
  assert.ok(!p.text('profLang').includes('Test Juggler') && !p.text('featuresTraits').includes('Test Juggler'));
  assert.ok(p.text('featuresTraits').startsWith('Background Feature — Quiet Life (Test Hermit)'));
  assert.strictEqual(p.cd._bgApplied.name, 'Test Hermit');
});

test('another background typed in by hand removes the old one, without applying the new', () => {
  const p = page();
  p.input.value = 'Test Juggler';
  p.fn.applyBackground(JUGGLER);
  p.retype('test hermit');                                // any letter case
  assert.ok(!p.ticked('Performance') && !p.ticked('Medicine'));
  assert.strictEqual('_bgApplied' in p.cd, false);
  assert.strictEqual(p.fn.currentBackgroundObj().name, 'Test Hermit', 'the Choices window offers to apply it');
});

test('a name of the user\'s own typed over a background is a rename: nothing is taken back', () => {
  const p = page();
  p.input.value = 'Test Juggler';
  p.fn.applyBackground(JUGGLER);
  const prof = p.text('profLang'), feat = p.text('featuresTraits');
  p.retype('Street Performer of Renown');
  assert.ok(p.ticked('Acrobatics') && p.ticked('Performance'));
  assert.strictEqual(p.text('profLang'), prof);
  assert.strictEqual(p.text('featuresTraits'), feat);
  assert.strictEqual(p.cd._bgApplied.name, 'Test Juggler');
  assert.strictEqual(p.fn.currentBackgroundObj().name, 'Test Juggler', 'the sheet still has that background, with its picks');
  p.retype('');                                           // and emptied later, it goes
  assert.ok(!p.ticked('Acrobatics') && !p.ticked('Performance'));
  assert.strictEqual(p.fn.currentBackgroundObj(), null);
});

test('a field that names no background and a sheet that has none: nothing happens', () => {
  const p = page({ profLang: 'Common', featuresTraits: 'Mine.', backgroundNotes: 'A custom background, described here.' }, 'Retired Mime');
  p.tick('Stealth');
  assert.strictEqual(p.fn.appliedBackground(p.cd), null);
  assert.strictEqual(p.fn.currentBackgroundObj(), null);
  p.retype('');
  assert.ok(p.ticked('Stealth'));
  assert.deepStrictEqual([p.text('profLang'), p.text('featuresTraits'), p.text('backgroundNotes')], ['Common', 'Mine.', 'A custom background, described here.']);
});

// ── sheets filled in before the sheet kept a record ─────────────────────────────────────────
// Such a sheet has the background's text but no _bgApplied: the background is the one its
// notes (or its feature line) name, and its skills are that background's own, less the ones
// something else gives.
function oldSheet(extra = {}) {
  const p = page(Object.assign({
    background: 'Test Juggler',
    profLang: 'Common\nTool Proficiencies (Test Juggler): Juggling clubs\nTool Proficiency (Test Juggler): Dice set\nLanguages (Test Juggler): Choose 1 language (assign manually)',
    featuresTraits: 'First trait: mine.\n\nBackground Feature — Crowd Pleaser (Test Juggler)\n' + JUGGLER.feature_desc + '\n\nLast trait: mine.',
    backgroundNotes: 'Background: Test Juggler\nSkill Proficiencies: Acrobatics, Performance\nFeature: Crowd Pleaser\nGrew up in a circus.',
  }, extra));
  p.tick('Acrobatics'); p.tick('Performance');
  return p;
}

test('a sheet without a record: the background its notes name is the one applied', () => {
  const p = oldSheet();
  assert.deepStrictEqual(plain(p.fn.appliedBackground(p.cd)), { name: 'Test Juggler', skills: { [p.key('Acrobatics')]: true, [p.key('Performance')]: true } });
  assert.strictEqual('_bgApplied' in p.cd, false, 'looking does not write to the sheet');
  p.retype('');
  assert.ok(!p.ticked('Acrobatics') && !p.ticked('Performance'));
  // "Tool Proficiency (Test Juggler): Dice set" is a pick: reconcileLevelChoices (faked here) takes it back
  assert.strictEqual(p.text('profLang'), 'Common\nTool Proficiency (Test Juggler): Dice set');
  assert.strictEqual(p.text('featuresTraits'), 'First trait: mine.\n\nLast trait: mine.');
  assert.strictEqual(p.text('backgroundNotes'), 'Grew up in a circus.');
});

test('a sheet without a record, renamed: it still has that background until the field is emptied', () => {
  const p = oldSheet({ background: 'Ringmaster' });
  assert.strictEqual(p.fn.currentBackgroundObj().name, 'Test Juggler');
  p.retype('Ringmaster of the North');
  assert.ok(p.ticked('Acrobatics') && p.text('featuresTraits').includes('Crowd Pleaser'));
});

test('the feature line alone is enough to tell which background was applied', () => {
  const p = oldSheet({ backgroundNotes: 'Notes rewritten by hand.' });
  assert.strictEqual(p.fn.appliedBackground(p.cd).name, 'Test Juggler');
  p.retype('');
  assert.strictEqual(p.text('backgroundNotes'), 'Notes rewritten by hand.');
  assert.ok(!p.text('featuresTraits').includes('Crowd Pleaser'));
});

test('a skill that a class pick, a feat or the race also gives stays ticked', () => {
  const pick = oldSheet();
  pick.cd._lvlChoices = { 'fighter:1:skills': { kind: 'skill', values: ['Acrobatics'], applied: { skills: { [pick.key('Acrobatics')]: true } } } };
  pick.retype('');
  assert.ok(pick.ticked('Acrobatics') && !pick.ticked('Performance'));

  const feat = oldSheet();
  feat.cd.feats = [{ id: 'f1', name: 'Test Feat', skills: { [feat.key('Performance')]: true } }];
  feat.retype('');
  assert.ok(!feat.ticked('Acrobatics') && feat.ticked('Performance'));

  const race = oldSheet();
  race.g.currentRaceObj = () => ({ name: 'Test Folk', skills: ['Acrobatics'] });
  race.retype('');
  assert.ok(race.ticked('Acrobatics') && !race.ticked('Performance'));
});

test('a feature entry the user edited goes too: from its first line to the next blank line', () => {
  const p = oldSheet({ featuresTraits: 'First trait: mine.\n\nBackground Feature — Crowd Pleaser (Test Juggler)\nRewritten by me.\nIn two lines.\n\nLast trait: mine.' });
  p.retype('');
  assert.strictEqual(p.text('featuresTraits'), 'First trait: mine.\n\nLast trait: mine.');
});

test('an Expertise pick on a skill the background gave goes with the skill', () => {
  const p = page();
  p.input.value = 'Test Juggler';
  p.fn.applyBackground(JUGGLER);
  const k = p.key('Performance');
  p.cd._lvlChoices = { 'bard:3:exp': { kind: 'expertise', values: ['Performance', 'Stealth'], applied: { exp: { [k]: true } } } };
  p.g.document.querySelector('[data-skill-exp="' + k + '"]').checked = true;
  p.retype('');
  assert.strictEqual(p.g.document.querySelector('[data-skill-exp="' + k + '"]').checked, false);
  assert.deepStrictEqual(plain(p.cd._lvlChoices['bard:3:exp'].values), ['Stealth']);
});

// ── conditions ──────────────────────────────────────────────────────────────────────────────
function conditionPage() {
  const g = {
    currentSheet: { npcId: 'sir_testalot', name: 'Sir Testalot', charData: { hpMax: '10' } },
    activeConditions: [], exhaustionLevel: 0, drawn: 0,
    renderConditions: () => { g.drawn++; }, renderExhaustion: () => {}, debouncedSave: () => {},
  };
  return { g, fn: load(FILE, ['CONDITIONS_5E', 'CONDITION_BY_ID', 'setCondition', 'setExhaustion', 'conditionAttackMode', 'conditionCheckDis', 'conditionSave'], g) };
}

test('several conditions are on at once, and each comes off alone', () => {
  const { g, fn } = conditionPage();
  ['poisoned', 'prone', 'restrained'].forEach(id => fn.setCondition(id, true));
  assert.deepStrictEqual(plain(g.activeConditions), ['poisoned', 'prone', 'restrained']);
  assert.strictEqual(fn.conditionAttackMode(), 'disadv');
  assert.strictEqual(fn.conditionCheckDis(), true);
  assert.strictEqual(fn.conditionSave('dex').dis, true);
  fn.setCondition('prone', false);
  assert.deepStrictEqual(plain(g.activeConditions), ['poisoned', 'restrained']);
  fn.setCondition('poisoned', true);                      // already on: not added twice
  assert.deepStrictEqual(plain(g.activeConditions), ['poisoned', 'restrained']);
  fn.setCondition('no such condition', true);
  assert.strictEqual(g.activeConditions.length, 2);
});

test('conditions and exhaustion are kept in charData, never beside it on the sheet', () => {
  // A key written on the sheet itself is one the server never sends back: the page's own save
  // coming back then looked like a different sheet and was drawn again (found 2026-12-22).
  const { g, fn } = conditionPage();
  fn.setCondition('poisoned', true);
  fn.setExhaustion(2);
  assert.deepStrictEqual(plain(g.currentSheet.charData.conditions), ['poisoned', 'exhaustion']);
  assert.strictEqual(g.currentSheet.charData.exhaustion, 2);
  assert.deepStrictEqual(Object.keys(g.currentSheet), ['npcId', 'name', 'charData']);
});
