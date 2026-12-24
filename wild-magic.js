'use strict';
// ─── WILD MAGIC TABLE — parse + roll (SERVER ONLY) ───────────────────────────
// The surge table lives in a Markdown file the DM edits by hand
// (wild_magic_table.md). It is SECRET: it is parsed and rolled here, on the server,
// and only ever leaves as one DM-approved result at a time. Nothing in this module
// is sent to a browser, and server.js refuses to serve .md files or this script.
//
// The file format, exactly as the DM writes it:
//
//   ## Main table (d20)
//   | Roll | Band | Effect | Subtable |
//   | 3 | 1 - Bad | A small cloud forms over your head  (roll S3) | [S3](#s3) (d6) |
//
//   ### S3 — The cloud (d6)
//   | d6 | Result |
//   | 1 | it drizzles on you alone |
//
// A subtable result can chain into a further subtable by naming it:
//   "it changes colour (roll on Cloud colour)"  →  the subtable titled "Cloud colour".
//
// The main table is ordered worst (low numbers) to best (high numbers) in severity
// bands — that ordering is the DM's, and new entries go into the matching band.

const fs = require('fs');
const crypto = require('crypto');

// Split one Markdown table row into its cells, dropping the empty edge cells that the
// leading/trailing pipes produce. An escaped pipe (\|) inside a cell is kept literal.
function cells(line) {
  const parts = line.replace(/\\\|/g, '\u0000').split('|')
    .map(c => c.replace(/\u0000/g, '|').trim());
  return parts.slice(1, -1);
}

// "Cloud colour (only on a 6 above)" and "Cloud colour" must match,
// so titles are compared lowercased with any trailing parenthetical removed.
function normTitle(t) {
  return String(t || '').toLowerCase().replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
}

// The text a player reads: the roll instructions are dropped, because the follow-up
// roll is offered as its own button rather than as prose.
function displayText(t) {
  return String(t || '')
    .replace(/\(\s*roll on [^)]*\)/ig, '')
    .replace(/\(\s*roll S[\w.]+\s*\)/ig, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Parse the Markdown into { die, main: {n: row}, subs: {id: sub} }.
//   row = { text, band, next }   next = the subtable id to roll next, or null
//   sub = { id, title, die, rows: {n: row} }
function parse(md) {
  const lines = String(md || '').replace(/\r/g, '').split('\n');
  const table = { die: 0, main: {}, subs: {} };
  let section = null;                       // { kind: 'main' } | { kind: 'sub', sub }

  for (const line of lines) {
    let m;
    if ((m = line.match(/^##\s+Main table\s*\(d(\d+)\)/i))) {
      table.die = parseInt(m[1], 10);
      section = { kind: 'main' };
      continue;
    }
    if ((m = line.match(/^###\s+(S[\w.]+)\s*[—–-]\s*(.+?)\s*\(d(\d+)\)\s*$/))) {
      const sub = { id: m[1].toUpperCase(), title: m[2].trim(), die: parseInt(m[3], 10), rows: {} };
      table.subs[sub.id] = sub;
      section = { kind: 'sub', sub };
      continue;
    }
    if (/^#{1,2}\s/.test(line)) { section = null; continue; }   // any other top heading ends a table
    if (!section || !/^\s*\|/.test(line)) continue;

    const c = cells(line);
    if (!c.length || !/^\d+$/.test(c[0])) continue;              // header / separator rows
    const n = parseInt(c[0], 10);
    if (section.kind === 'main') {
      // The Subtable column holds "[S3](#s3) (d20)"; fall back to "(roll S3)" in the text.
      const ref = (c[3] || '').match(/\b(S\d[\w.]*)/) || (c[2] || '').match(/\(\s*roll\s+(S\d[\w.]*)\s*\)/i);
      table.main[n] = { band: c[1] || '', text: c[2] || '', next: ref ? ref[1].toUpperCase() : null };
    } else {
      const ref = (c[1] || '').match(/\(\s*roll\s+(S\d[\w.]*)\s*\)/i);
      section.sub.rows[n] = { text: c[1] || '', next: ref ? ref[1].toUpperCase() : null, _on: null };
      const on = (c[1] || '').match(/\(\s*roll on ([^)]+)\)/i);
      if (on) section.sub.rows[n]._on = on[1].trim();
    }
  }

  // Resolve "(roll on <title>)" chains to subtable ids, by title.
  const subs = Object.values(table.subs);
  subs.forEach(sub => Object.values(sub.rows).forEach(row => {
    if (row._on && !row.next) {
      const want = normTitle(row._on);
      const hit = subs.find(s => normTitle(s.title) === want)
               || subs.find(s => normTitle(s.title).startsWith(want) || want.startsWith(normTitle(s.title)));
      if (hit) row.next = hit.id;
    }
    delete row._on;
  }));
  // A main-table row may point at a subtable that was never written — drop the link
  // rather than offer a button that can only fail.
  Object.values(table.main).forEach(row => { if (row.next && !table.subs[row.next]) row.next = null; });
  subs.forEach(sub => Object.values(sub.rows).forEach(row => { if (row.next && !table.subs[row.next]) row.next = null; }));

  if (!table.die) table.die = Math.max(0, ...Object.keys(table.main).map(Number));
  return table;
}

// Cache the parse against the file's mtime, so the DM can edit the .md between
// sessions (or mid-session) and the next roll uses the new table — no restart.
let _cache = { file: null, mtime: 0, table: null };
function load(file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return null; }
  if (_cache.file === file && _cache.mtime === st.mtimeMs && _cache.table) return _cache.table;
  const table = parse(fs.readFileSync(file, 'utf8'));
  _cache = { file, mtime: st.mtimeMs, table };
  return table;
}

function roll(sides) { return crypto.randomInt(1, sides + 1); }

// Describe a subtable for the follow-up button: id, title and die only — never its rows.
function subInfo(table, id) {
  const s = id && table.subs[id];
  return s ? { id: s.id, title: s.title, die: s.die } : null;
}

// One roll on the main table.
function rollMain(table) {
  const n = roll(table.die);
  const row = table.main[n] || { text: '(no entry for ' + n + ')', band: '', next: null };
  return { n, die: table.die, text: displayText(row.text), band: row.band, next: subInfo(table, row.next) };
}

// One roll on a subtable. Null when the id is unknown.
function rollSub(table, id) {
  const sub = table.subs[id];
  if (!sub) return null;
  const n = roll(sub.die);
  const row = sub.rows[n] || { text: '(no entry for ' + n + ')', next: null };
  return { n, die: sub.die, title: sub.title, text: displayText(row.text), next: subInfo(table, row.next) };
}

module.exports = { parse, load, rollMain, rollSub, displayText, normTitle };
