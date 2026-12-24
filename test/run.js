'use strict';
// Runs the unit tests:   npm test            every *.test.js in this folder
//                        npm test -- dice    only the files whose name contains "dice"
//
// Uses Node's built-in test runner, no packages. The files are passed one by one because
// `node --test <folder>` means different things in different Node versions and would run
// the helpers as if they were tests.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const only = process.argv.slice(2);
const files = fs.readdirSync(__dirname)
  .filter(f => f.endsWith('.test.js') && (!only.length || only.some(word => f.includes(word))))
  .sort()
  .map(f => path.join(__dirname, f));
if (!files.length) { console.error('no test file matches: ' + only.join(' ')); process.exit(1); }

const run = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...files], { stdio: 'inherit' });
process.exit(run.status === null ? 1 : run.status);
