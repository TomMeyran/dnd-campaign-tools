'use strict';
// ─── LOADING REAL SOURCE INTO A UNIT TEST ────────────────────────────────────
// The tools are browser pages (npc_tool.html, map_tool.html …) and one server file.
// None of them exports anything, so a test cannot require() a function from them.
//
// This helper cuts declarations out of the REAL file BY NAME and evaluates them in a
// sandbox, together with whatever fakes the test hands in:
//
//     const { load } = require('./helpers/source');
//     const { calcProfBonus } = load('npcs/npc_tool.html', ['calcProfBonus']);
//
//     // a function that reads a global: give the sandbox a fake one
//     const { rollDie } = load('dice-roll.js', ['rollDie'], { Math: fakeMath });
//
// Nothing is copied into the tests, so a test always runs the code that ships, and a
// function that is renamed or deleted fails its test loudly ("no declaration of …").
//
// Run all tests:  npm test        (= node --test test/)
// No packages needed: only Node's own test runner, assert, vm and fs.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');           // the project folder

// ── reading ──────────────────────────────────────────────────────────────────
// The JavaScript of a source file, with Windows line ends normalised. For an .html
// page: its inline <script> blocks, the markup around them blanked out so every line
// keeps its number.
function scriptOf(relFile) {
  const raw = fs.readFileSync(path.join(ROOT, relFile), 'utf8').replace(/\r\n/g, '\n');
  if (!/\.html?$/i.test(relFile)) return raw;
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let out = '', last = 0, m;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].indexOf('>') + 1, end = start + m[1].length;
    out += raw.slice(last, start).replace(/[^\n]/g, ' ') + raw.slice(start, end) + ';';
    last = end + 1;                                       // +1: the ";" stands where "<" of </script> was
  }
  return out + raw.slice(last).replace(/[^\n]/g, ' ');
}

// ── a small scanner ──────────────────────────────────────────────────────────
// Returns `src` with every comment, and the inside of every string, template literal
// and regular expression, replaced by spaces: same length, same line breaks. Brackets
// that are only text ("}" in a string, "{" in a regex) are gone, so the brackets that
// remain can simply be counted.
const REGEX_AFTER = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^', '']);
const REGEX_WORDS = /(?:^|[^\w$.])(return|typeof|case|in|of|do|else|void|delete|throw|new|yield|await)\s*$/;
function blank(src) {
  const out = [], n = src.length;
  const spaces = (from, to) => { for (let k = from; k < to; k++) out.push(src[k] === '\n' ? '\n' : ' '); };
  // keep the quotes, blank what is between them
  const text = (from, to) => { out.push(src[from]); spaces(from + 1, to - 1); if (to - 1 > from) out.push(src[to - 1]); };
  const tmpl = [];                    // for each open ${ … } of a template literal: its bracket depth
  let i = 0, prev = '';               // prev: the last character of code that was not white space
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') { let j = i; while (j < n && src[j] !== '\n') j++; spaces(i, j); i = j; continue; }
    if (c === '/' && d === '*') { let j = src.indexOf('*/', i + 2); j = j < 0 ? n : j + 2; spaces(i, j); i = j; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      j = Math.min(n, j + 1); text(i, j); i = j; prev = c; continue;
    }
    // a template literal starts at ` and goes on after the } that closes one of its ${ … }
    if (c === '`' || (c === '}' && tmpl.length && tmpl[tmpl.length - 1] === 0)) {
      if (c === '}') tmpl.pop();
      let j = i + 1, opened = false;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '`') { j++; break; }
        if (src[j] === '$' && src[j + 1] === '{') { j += 2; opened = true; break; }
        j++;
      }
      text(i, j); i = j; prev = opened ? '{' : '`';
      if (opened) tmpl.push(0);
      continue;
    }
    if (tmpl.length) { if (c === '{') tmpl[tmpl.length - 1]++; else if (c === '}') tmpl[tmpl.length - 1]--; }
    // "/" opens a regular expression where a value may start, a division elsewhere
    if (c === '/' && (REGEX_AFTER.has(prev) || REGEX_WORDS.test(src.slice(Math.max(0, i - 12), i)))) {
      let j = i + 1, inClass = false, closed = false;
      while (j < n && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        else if (src[j] === '/' && !inClass) { closed = true; j++; break; }
        j++;
      }
      if (closed) { while (j < n && /[a-z]/.test(src[j])) j++; text(i, j); i = j; prev = '/'; continue; }
    }
    out.push(c); if (!/\s/.test(c)) prev = c; i++;
  }
  return out.join('');
}

// Index of the bracket that closes the one at `open` ("{", "(" or "["), in blanked text.
function closing(bare, open) {
  const o = bare[open], c = o === '{' ? '}' : o === '(' ? ')' : ']';
  let depth = 0;
  for (let i = open; i < bare.length; i++) {
    if (bare[i] === o) depth++;
    else if (bare[i] === c && --depth === 0) return i;
  }
  return -1;
}

// ── finding a declaration ────────────────────────────────────────────────────
const cache = new Map();              // relFile → { js, bare }
function sourceOf(relFile) {
  if (!cache.has(relFile)) { const js = scriptOf(relFile); cache.set(relFile, { js, bare: blank(js) }); }
  return cache.get(relFile);
}
const escapeRe = s => s.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&');

// Where a statement that starts at `from` ends, when it has no "{ … }" body of its own
// (const X = …): the first ";" outside all brackets, or a line end the next line cannot
// continue (the automatic semicolon).
function statementEnd(bare, from) {
  let depth = 0;
  for (let i = from; i < bare.length; i++) {
    const c = bare[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { if (--depth < 0) return i; }
    else if (depth === 0 && c === ';') return i + 1;
    else if (depth === 0 && c === '\n') {
      const before = bare.slice(from, i).trimEnd().slice(-1);
      const after = bare.slice(i).trimStart()[0] || '';
      if (before && !/[,+\-*/%=&|?:([{.<>!^~]/.test(before) && !/[.?:+\-*/%&|,)\]}=<>]/.test(after)) return i;
    }
  }
  return bare.length;
}

// The full text of the declaration called `name`: "function name(…) { … }" (also async /
// generator), or — when the file has no function of that name — "const|let|var name = …;".
// The first one in the file wins; pass `nth` (0-based) when a name is declared more than once.
function declaration(relFile, name, nth = 0) {
  const { js, bare } = sourceOf(relFile);
  const find = (pattern, cut) => {
    const re = new RegExp('(?:^|[^\\w$.])(' + pattern + ')', 'g');
    let m, seen = 0;
    while ((m = re.exec(bare))) {
      if (seen++ < nth) continue;
      const end = cut(m.index + m[0].length);
      return end < 0 ? null : js.slice(m.index + m[0].length - m[1].length, end);
    }
    return null;
  };
  const found =
    find('(?:async\\s+)?function\\s*\\*?\\s*' + escapeRe(name) + '\\s*\\(', after => {
      const paren = closing(bare, after - 1);                       // the parameter list
      const brace = paren < 0 ? -1 : bare.indexOf('{', paren);      // the body
      return brace < 0 ? -1 : closing(bare, brace) + 1;
    }) ||
    find('(?:const|let|var)\\s+' + escapeRe(name) + '\\s*=', after => statementEnd(bare, after));
  if (found) return found;
  throw new Error('no declaration of "' + name + '"' + (nth ? ' (number ' + (nth + 1) + ')' : '') + ' in ' + relFile +
    ' — was it renamed or removed? Update the test that asks for it.');
}

// Every "function name(" in a file, in order (used to check this helper against the real files).
function functionNames(relFile) {
  const { bare } = sourceOf(relFile);
  const names = [], re = /(?:^|[^\w$.])(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g;
  let m;
  while ((m = re.exec(bare))) names.push(m[1]);
  return names;
}

// ── evaluating ───────────────────────────────────────────────────────────────
// Cuts the named declarations out of `relFile`, evaluates them in a fresh sandbox and
// returns them by name. Declarations see each other, so list a function together with
// the helpers and constants it calls. A name written as "name#2" means the second
// declaration of that name in the file.
//
// `globals` holds the test's fakes and BECOMES the sandbox's global object: whatever the
// code looks up and does not declare itself (document, fetch, a page variable such as
// exhaustionLevel) is read from it at call time — so a test can change a property on it
// between calls and the code sees the new value.
function load(relFile, names, globals = {}) {
  const wanted = names.map(n => { const [name, nth] = n.split('#'); return { name, nth: nth ? Number(nth) - 1 : 0 }; });
  const code = wanted.map(w => declaration(relFile, w.name, w.nth)).join('\n;\n') +
    '\n;({ ' + wanted.map(w => w.name).join(', ') + ' })';
  if (!('console' in globals)) globals.console = console;
  return vm.runInContext(code, vm.createContext(globals), { filename: relFile });
}

// A value made inside the sandbox, as a plain value of this side: arrays and objects
// built there have the sandbox's own Array/Object behind them, which assert.deepStrictEqual
// treats as a different type. plain(x) is what the test compares.
const plain = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// A stand-in for Math whose random() answers the dice the test wants, in order:
// fixedDice([[4, 6], [20, 20]]) makes the next d6 show 4 and the next d20 show 20.
// (Every roller in the project computes 1 + floor(random() * sides).) Running out of
// dice throws, so a test notices when the code rolls more than it planned for.
function fixedDice(faces) {
  const queue = faces.slice();
  const fake = Object.create(Math);
  fake.random = () => {
    if (!queue.length) throw new Error('the code rolled more dice than the test supplied');
    const [face, sides] = queue.shift();
    return (face - 0.5) / sides;
  };
  fake.left = () => queue.length;
  return fake;
}

module.exports = { ROOT, scriptOf, blank, closing, declaration, functionNames, load, plain, fixedDice };
