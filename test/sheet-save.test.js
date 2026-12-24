'use strict';
// How the sheet sends its saves (npcs/npc_tool.html): one save travels at a time, a save
// asked for meanwhile is kept and sent afterwards, a save the server did not answer is
// tried again, a save the server refuses is reported.
//
// The real functions run against a fake page: the test decides when the "server" answers
// each save and with what, and it fires the timers by hand.
const test = require('node:test');
const assert = require('node:assert');
const { load, plain } = require('./helpers/source');

const FILE = 'npcs/npc_tool.html';
const NAMES = ['SAVE_RETRY_MS', '_queuedSaves', '_saveRun', '_saveRetryTimer', 'queueSave', 'saveSheet', 'doSave',
  'sendQueuedSaves', 'sendSavesNow', 'flushPendingSaves', 'applyRemoteSheet'];

// Everything that was queued up by the code has run once this resolves.
const settle = () => new Promise(resolve => setImmediate(resolve));

function page() {
  const posts = [];     // every save the page sent: { id, sheet, answer(status), drop() }
  const g = {
    saveTimer: null, _saving: false, _notesSaveTimer: null, _slotEdit: null,
    currentNpcId: 'sir_savealot',
    currentSheet: { npcId: 'sir_savealot', name: 'Sir Savealot', type: 'character', hp: 10 },
    allSheets: [{ npcId: 'sir_savealot', name: 'Sir Savealot' }],
    saved: 0, notices: [], timers: [], beacons: [], sidebar: 0,
    canEditCurrent: () => true, collectSheet: () => {}, refreshSidebar: () => { g.sidebar++; },
    flashSaved: () => { g.saved++; }, flashNotice: msg => { g.notices.push(msg); },
    setTimeout: (fn, ms) => { g.timers.push({ fn, ms }); return g.timers.length; },
    clearTimeout: id => { if (id) g.timers[id - 1] = null; },
    navigator: { sendBeacon: (url, blob) => { g.beacons.push({ id: url.split('/').pop(), sheet: JSON.parse(blob.text) }); return true; } },
    Blob: function (parts) { this.text = parts.join(''); },
    fetch: (url, opts) => new Promise((resolve, reject) => {
      posts.push({
        id: url.split('/').pop(), method: opts.method, sheet: JSON.parse(opts.body),
        answer: status => resolve({ ok: status >= 200 && status < 300, status }),
        drop: () => reject(new Error('no connection')),
      });
    }),
  };
  const fn = load(FILE, NAMES, g);
  const waiting = () => g.timers.filter(Boolean);       // timers set and not cancelled
  const edit = hp => { g.currentSheet.hp = hp; return fn.doSave(); };
  return { g, fn, posts, waiting, edit };
}

test('a save is posted to the open sheet and reported when the server accepts it', async () => {
  const { g, fn, posts } = page();
  fn.doSave();
  await settle();
  assert.strictEqual(posts.length, 1);
  assert.strictEqual(posts[0].id, 'sir_savealot');
  assert.strictEqual(posts[0].method, 'POST');
  assert.strictEqual(posts[0].sheet.hp, 10);
  assert.strictEqual(g._saving, true, 'live updates pause while the save travels');
  posts[0].answer(200);
  await settle();
  assert.strictEqual(g.saved, 1);
  assert.strictEqual(g._saving, false);
  assert.deepStrictEqual(g.notices, []);
});

test('an edit made while a save is travelling is sent when that save lands', async () => {
  const { g, posts, edit } = page();
  edit(25);
  await settle();
  edit(35);                                   // the save for 25 is still on its way
  await settle();
  assert.strictEqual(posts.length, 1, 'only one save travels at a time');
  posts[0].answer(200);
  await settle();
  assert.strictEqual(posts.length, 2, 'the newer state follows');
  assert.strictEqual(posts[0].sheet.hp, 25);
  assert.strictEqual(posts[1].sheet.hp, 35);
  posts[1].answer(200);
  await settle();
  assert.strictEqual(g.saved, 2);
  assert.strictEqual(g._saving, false);
});

test('several edits during one slow save become one more save, with the last state', async () => {
  const { posts, edit } = page();
  edit(1);
  await settle();
  edit(2); edit(3); edit(4);
  await settle();
  posts[0].answer(200);
  await settle();
  assert.strictEqual(posts.length, 2);
  assert.strictEqual(posts[1].sheet.hp, 4);
  posts[1].answer(200);
  await settle();
  assert.strictEqual(posts.length, 2, 'nothing left to send');
});

test('a waiting save keeps its own sheet when another sheet is opened meanwhile', async () => {
  const { g, posts, edit } = page();
  edit(25);
  await settle();
  edit(35);
  g.currentNpcId = 'sir_otheralot';           // the user switches sheets before the first save lands
  g.currentSheet = { npcId: 'sir_otheralot', name: 'Sir Otheralot', type: 'character', hp: 99 };
  posts[0].answer(200);
  await settle();
  assert.strictEqual(posts.length, 2);
  assert.strictEqual(posts[1].id, 'sir_savealot');
  assert.strictEqual(posts[1].sheet.hp, 35);
  assert.strictEqual(posts[1].sheet.name, 'Sir Savealot');
});

test('saves for two sheets wait side by side', async () => {
  const { g, posts, edit } = page();
  edit(25);
  await settle();
  edit(35);                                   // waits, for sir_savealot
  g.currentNpcId = 'sir_otheralot';
  g.currentSheet = { npcId: 'sir_otheralot', name: 'Sir Otheralot', type: 'monster', hp: 99 };
  g.allSheets.push({ npcId: 'sir_otheralot', name: 'old name' });
  edit(98);                                   // waits, for sir_otheralot
  posts[0].answer(200);
  await settle();
  posts[1].answer(200);
  await settle();
  posts[2].answer(200);
  await settle();
  assert.deepStrictEqual(posts.map(p => p.id + ':' + p.sheet.hp), ['sir_savealot:25', 'sir_savealot:35', 'sir_otheralot:98']);
  assert.strictEqual(g.allSheets[1].name, 'Sir Otheralot', 'the sidebar entry of the sheet that was saved is updated');
  assert.strictEqual(g.allSheets[1].type, 'monster');
});

test('doSave resolves only when its own state has been sent', async () => {
  const { posts, edit } = page();
  edit(25);
  await settle();
  let done = false;
  edit(35).then(() => { done = true; });
  await settle();
  assert.strictEqual(done, false);
  posts[0].answer(200);
  await settle();
  assert.strictEqual(done, false, 'the first save landed, the second is on its way');
  posts[1].answer(200);
  await settle();
  assert.strictEqual(done, true);
});

test('no answer from the server: a notice, and the same state is sent again later', async () => {
  const { g, fn, posts, waiting } = page();
  fn.doSave();
  await settle();
  posts[0].drop();
  await settle();
  assert.strictEqual(g.saved, 0);
  assert.strictEqual(g.notices.length, 1);
  assert.match(g.notices[0], /^Not saved yet/);
  assert.strictEqual(g._saving, false);
  assert.strictEqual(waiting().length, 1);
  assert.strictEqual(waiting()[0].ms, 3000);
  waiting()[0].fn();                          // the retry time has passed
  await settle();
  assert.strictEqual(posts.length, 2);
  assert.deepStrictEqual(posts[1].sheet, posts[0].sheet);
  posts[1].answer(200);
  await settle();
  assert.strictEqual(g.saved, 1);
  assert.strictEqual(waiting().length, 0);
});

test('a server error is retried the same way', async () => {
  for (const status of [500, 503, 429]) {
    const { g, fn, posts, waiting } = page();
    fn.doSave();
    await settle();
    posts[0].answer(status);
    await settle();
    assert.strictEqual(g.saved, 0, String(status));
    assert.match(g.notices[0], /^Not saved yet/, String(status));
    assert.strictEqual(waiting().length, 1, String(status));
  }
});

test('the server keeps failing: one attempt per retry time, never a tight loop', async () => {
  const { fn, posts, waiting } = page();
  fn.doSave();
  await settle();
  for (let round = 0; round < 4; round++) {
    posts[posts.length - 1].drop();
    await settle();
    assert.strictEqual(posts.length, round + 1, 'no new attempt before the timer fires');
    assert.strictEqual(waiting().length, 1);
    waiting()[0].fn();
    await settle();
  }
  assert.strictEqual(posts.length, 5);
});

test('a newer edit replaces the save that waits for its retry', async () => {
  const { g, posts, waiting, edit } = page();
  edit(25);
  await settle();
  posts[0].drop();
  await settle();
  assert.strictEqual(waiting().length, 1);
  edit(35);                                   // the user types on; this save goes out at once
  await settle();
  assert.strictEqual(waiting().length, 0, 'the retry of the older state is cancelled');
  assert.strictEqual(posts.length, 2);
  assert.strictEqual(posts[1].sheet.hp, 35);
  posts[1].answer(200);
  await settle();
  assert.strictEqual(posts.length, 2, 'the older state (25) is never sent again');
  assert.strictEqual(g.saved, 1);
});

test('a save the server refuses is reported and not retried', async () => {
  for (const status of [400, 403, 404, 413]) {
    const { g, fn, posts, waiting } = page();
    fn.doSave();
    await settle();
    posts[0].answer(status);
    await settle();
    assert.strictEqual(g.saved, 0, String(status));
    assert.deepStrictEqual(plain(g.notices), ['Not saved: the server refused (' + status + ').']);
    assert.strictEqual(waiting().length, 0, String(status));
    assert.strictEqual(posts.length, 1, String(status));
  }
});

test('a refused save does not hold back the saves behind it', async () => {
  const { g, posts, edit } = page();
  edit(25);
  await settle();
  g.currentNpcId = 'sir_otheralot';
  g.currentSheet = { npcId: 'sir_otheralot', name: 'Sir Otheralot', type: 'character', hp: 99 };
  edit(98);
  posts[0].answer(403);
  await settle();
  assert.strictEqual(posts.length, 2);
  assert.strictEqual(posts[1].id, 'sir_otheralot');
});

test('saveSheet waits 700 ms for more typing, or saves at once when told to', async () => {
  const { g, fn, posts, waiting } = page();
  fn.saveSheet(false);
  assert.strictEqual(posts.length, 0);
  assert.strictEqual(waiting()[0].ms, 700);
  fn.saveSheet(false);                        // typing on: the wait starts again
  assert.strictEqual(waiting().length, 1);
  waiting()[0].fn();
  await settle();
  assert.strictEqual(posts.length, 1);
  assert.strictEqual(g.saveTimer, null);
  posts[0].answer(200);
  await settle();
  fn.saveSheet(true);
  await settle();
  assert.strictEqual(posts.length, 2);
});

test('a sheet that may not be edited is never saved', async () => {
  const { g, fn, posts, waiting } = page();
  g.canEditCurrent = () => false;
  await fn.saveSheet(true);
  fn.saveSheet(false);
  assert.strictEqual(posts.length, 0);
  assert.strictEqual(waiting().length, 0);
});

test('closing the page sends what still waits: each sheet once, its newest state', async () => {
  const { g, fn, posts, edit } = page();
  edit(25);                                   // travelling
  await settle();
  edit(35);                                   // waiting behind it
  g.currentSheet.hp = 45;                     // typed, its 700 ms not over yet
  g.saveTimer = 7;
  fn.flushPendingSaves();
  assert.deepStrictEqual(g.beacons.map(b => b.id + ':' + b.sheet.hp), ['sir_savealot:45']);
  assert.strictEqual(g.saveTimer, null);
  posts[0].answer(200);
  await settle();
  assert.strictEqual(posts.length, 1, 'the waiting save went out with the page, not a second time');
});

test('closing the page with nothing waiting sends nothing', () => {
  const { g, fn } = page();
  fn.flushPendingSaves();
  assert.deepStrictEqual(g.beacons, []);
});

test('a sheet arriving from the server is not applied while a save still waits', async () => {
  const { g, fn, posts, edit } = page();
  edit(25);
  await settle();
  posts[0].drop();                            // now it waits for its retry: nothing travels, no timer of the page's own
  await settle();
  assert.strictEqual(g._saving, false);
  const mine = g.currentSheet;
  assert.strictEqual(fn.applyRemoteSheet({ npcId: 'sir_savealot', name: 'Sir Savealot', hp: 10 }), false);
  assert.strictEqual(g.currentSheet, mine, 'the unsaved edit stays on the page');
});

// ── the page's own save coming back ─────────────────────────────────────────────────────────
// After a save the server sends the stored sheet to every page that has it open, this one
// included. Drawing it again redrew every list on the sheet under the cursor, so a sheet that
// is the one already open is left alone.
// What applyRemoteSheet needs, besides the save machinery, when it DOES draw a sheet:
function remotePage(sheet) {
  const p = page();
  Object.assign(p.g, {
    currentReadOnly: false, _lastSheetSig: '', _notesBaseSig: '', redraws: 0,
    document: { getElementById: () => null, activeElement: null },
    migrateNote: note => note, applySheetToUI: () => { p.g.redraws++; },
  });
  if (sheet) p.g.currentSheet = sheet;
  return p;
}
const copy = value => JSON.parse(JSON.stringify(value));

test('the page\'s own save coming back from the server is not drawn again', () => {
  const { g, fn } = remotePage({ npcId: 'sir_savealot', name: 'Sir Savealot', undeletable: true, type: 'character', hp: 10 });
  const mine = g.currentSheet, echo = copy(mine);
  assert.strictEqual(fn.applyRemoteSheet(echo), false);
  assert.strictEqual(g.redraws, 0);
  assert.strictEqual(g.currentSheet, mine);
  assert.strictEqual(g._lastSheetSig, JSON.stringify(echo), 'the once-a-second check is told this sheet has been seen');
});

test('nor on a sheet without the Recurring box, where the page\'s copy has no such field', () => {
  // a player's sheet, a party member's: collectSheet drops `undeletable` from what the page holds
  const { g, fn } = remotePage({ npcId: 'sir_savealot', name: 'Sir Savealot', type: 'character', hp: 10 });
  const echo = { npcId: 'sir_savealot', name: 'Sir Savealot', undeletable: true, type: 'character', hp: 10 };
  assert.strictEqual(fn.applyRemoteSheet(echo), false);
  assert.strictEqual(g.redraws, 0);
  assert.strictEqual(g._lastSheetSig, JSON.stringify(echo));
});

test('a sheet that differs is drawn', () => {
  const { g, fn } = remotePage({ npcId: 'sir_savealot', name: 'Sir Savealot', type: 'character', hp: 10 });
  const theirs = { npcId: 'sir_savealot', name: 'Sir Savealot', undeletable: true, type: 'character', hp: 4 };
  assert.strictEqual(fn.applyRemoteSheet(theirs), true);
  assert.strictEqual(g.redraws, 1);
  assert.strictEqual(g.currentSheet, theirs);
  assert.strictEqual(g._lastSheetSig, JSON.stringify(theirs));
});

test('where the Recurring box is on screen, a change of it alone is drawn', () => {
  const { g, fn } = remotePage({ npcId: 'sir_savealot', name: 'Sir Savealot', undeletable: true, type: 'character', hp: 10 });
  const theirs = Object.assign(copy(g.currentSheet), { undeletable: false });
  assert.strictEqual(fn.applyRemoteSheet(theirs), true);
  assert.strictEqual(g.redraws, 1);
});

test('a sheet for another character is never drawn over the open one', () => {
  const { g, fn } = remotePage();
  assert.strictEqual(fn.applyRemoteSheet({ npcId: 'sir_otheralot', name: 'Sir Otheralot', type: 'character', hp: 1 }), false);
  assert.strictEqual(g.redraws, 0);
});
