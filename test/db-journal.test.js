'use strict';
// The database journal (server.js).
//
// sql.js keeps the whole database in memory and writes it over the file. When another
// program has edited the file meanwhile (an import script, a db checker tool), the server
// takes the file as the new base and REPLAYS what it wrote since its last flush - which
// only works for writes that went through dbWrite(). A write that calls the database
// directly is lost in that reload, after the server has already answered "saved".
//
// Two kinds of test here:
//   - a guard over the text of server.js: no direct write outside the journal's own code;
//   - the real functions, cut out of server.js, run against a real sql.js database in a
//     temp folder (never the project's database).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ROOT, scriptOf, blank, declaration, load } = require('./helpers/source');

const FILE = 'server.js';

// ── the guard ────────────────────────────────────────────────────────────────
// Lines of server.js where `pattern` appears in CODE (comments and strings blanked),
// outside the declarations named in `allowed`.
function usesOutside(pattern, allowed) {
  const js = scriptOf(FILE), bare = blank(js);
  const spans = allowed.map(name => { const text = declaration(FILE, name), at = js.indexOf(text); return [at, at + text.length]; });
  const lines = [];
  let m;
  while ((m = pattern.exec(bare))) {
    if (!spans.some(([a, b]) => m.index >= a && m.index < b)) lines.push(FILE + ':' + js.slice(0, m.index).split('\n').length);
  }
  return lines;
}

test('no write reaches the database except through dbWrite', () => {
  assert.deepStrictEqual(usesOutside(/\bdb\s*\.\s*run\s*\(/g, ['dbWrite', 'reloadAndReplay']), [],
    'a direct db.run( is not journaled: use dbWrite(sql, params)');
});

test('prepared statements are used for reading only', () => {
  assert.deepStrictEqual(usesOutside(/\.\s*prepare\s*\(/g, ['dbGetOne', 'dbGetAll']), [],
    'a prepared statement that writes is not journaled: use dbWrite(sql, params) per row');
});

test('db.exec is only ever given a SELECT', () => {
  const js = scriptOf(FILE);
  const calls = js.match(/\bdb\.exec\(\s*(['"`])[^'"`]*/g) || [];
  assert.ok(calls.length > 0, 'the test must still find the db.exec calls');
  calls.forEach(call => assert.match(call, /db\.exec\(\s*['"`]\s*SELECT\b/i, call));
});

// ── the real functions on a real database ────────────────────────────────────
const NAMES = ['rememberMtime', 'fileChangedExternally', 'dbWrite', 'reloadAndReplay', 'writeNow', 'flush', 'flushSync', 'dbGetOne', 'kvGet', 'kvSet'];

// A server in miniature: the journal functions with their own variables, a database file
// in a fresh temp folder, timers that never fire (the test flushes by hand).
async function miniServer(t) {
  const SQL = await require(path.join(ROOT, 'node_modules', 'sql.js'))();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adamat-journal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const g = {
    fs, Buffer, DB_FILE: path.join(dir, 'test.db'), _SQL: SQL, db: new SQL.Database(),
    _journal: [], _lastWrittenMtime: 0, _flushTimer: null,
    setTimeout: () => 0, clearTimeout: () => {},
    log: [], console: { log() {}, error() {} },
  };
  g.logLine = msg => g.log.push(msg);
  const fn = load(FILE, NAMES, g);
  fn.dbWrite('CREATE TABLE kv_state (key TEXT PRIMARY KEY, value TEXT)');
  fn.flushSync();                                   // the file exists and the server knows its time
  // What another program does: open the file, change it, write it back - a moment later.
  const outside = change => {
    const other = new SQL.Database(fs.readFileSync(g.DB_FILE));
    change(other);
    fs.writeFileSync(g.DB_FILE, Buffer.from(other.export()));
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(g.DB_FILE, later, later);
  };
  // What is in the FILE now (not in the server's memory).
  const onDisk = key => {
    const d = new SQL.Database(fs.readFileSync(g.DB_FILE));
    const r = d.exec('SELECT value FROM kv_state WHERE key = ?', [key]);
    return r.length ? r[0].values[0][0] : undefined;
  };
  return { g, fn, outside, onDisk };
}

test('an ordinary flush writes the file and empties the journal', async t => {
  const { g, fn, onDisk } = await miniServer(t);
  fn.kvSet('colour', 'red');
  assert.strictEqual(g._journal.length, 1);
  assert.strictEqual(onDisk('colour'), undefined, 'not on disk before the flush');
  fn.flushSync();
  assert.strictEqual(onDisk('colour'), '"red"');
  assert.strictEqual(g._journal.length, 0);
  assert.deepStrictEqual(g.log, [], 'no outside edit, nothing to report');
});

test('a write made after an outside edit of the file survives, and so does the outside edit', async t => {
  const { g, fn, outside, onDisk } = await miniServer(t);
  outside(db => db.run("INSERT INTO kv_state VALUES ('from_outside', '1')"));
  fn.kvSet('from_server', { n: 2 });                // the server has not noticed yet
  fn.flushSync();
  assert.strictEqual(onDisk('from_outside'), '1', 'the outside edit is kept');
  assert.strictEqual(onDisk('from_server'), '{"n":2}', 'the server\'s write is replayed on top');
  assert.strictEqual(fn.kvGet('from_outside', null), 1, 'and the server now sees the outside edit');
  assert.strictEqual(g._journal.length, 0);
  assert.strictEqual(g.log.length, 1);
  assert.match(g.log[0], /external edit detected.*replayed 1 pending change$/);
});

test('when both changed the same row, the server\'s later write wins', async t => {
  const { fn, outside, onDisk } = await miniServer(t);
  fn.kvSet('turn', 1);
  fn.flushSync();
  outside(db => db.run("UPDATE kv_state SET value = '7' WHERE key = 'turn'"));
  fn.kvSet('turn', 2);
  fn.flushSync();
  assert.strictEqual(onDisk('turn'), '2');
});

test('a statement that fails is not journaled', async t => {
  const { g, fn } = await miniServer(t);
  assert.throws(() => fn.dbWrite('INSERT INTO no_such_table VALUES (1)'));
  assert.strictEqual(g._journal.length, 0);
  // the pattern openDb uses for a column that already exists
  try { fn.dbWrite('ALTER TABLE kv_state ADD COLUMN value TEXT'); } catch (_) {}
  assert.strictEqual(g._journal.length, 0);
});

test('a change that cannot be replayed is counted and reported, the rest still lands', async t => {
  const { g, fn, outside, onDisk } = await miniServer(t);
  outside(db => db.run("INSERT INTO kv_state VALUES ('taken', 'theirs')"));
  fn.dbWrite("INSERT INTO kv_state VALUES ('taken', 'ours')");      // same key: cannot be inserted twice
  fn.kvSet('free', 'ours');
  fn.flushSync();
  assert.strictEqual(onDisk('taken'), 'theirs');
  assert.strictEqual(onDisk('free'), '"ours"');
  assert.match(g.log[0], /replayed 1 pending change, 1 could not be replayed$/);
});

test('several writes between two flushes are all replayed, in order', async t => {
  const { fn, outside, onDisk } = await miniServer(t);
  outside(db => db.run("INSERT INTO kv_state VALUES ('other', 'x')"));
  fn.kvSet('hp', 10);
  fn.kvSet('hp', 7);
  fn.dbWrite('DELETE FROM kv_state WHERE key = ?', ['other']);
  fn.kvSet('hp', 3);
  fn.flushSync();
  assert.strictEqual(onDisk('hp'), '3');
  assert.strictEqual(onDisk('other'), undefined, 'the server deleted it after the outside program added it');
});
