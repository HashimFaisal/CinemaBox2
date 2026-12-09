'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const sandbox = { URL, setTimeout, clearTimeout, module: { exports: {} }, console: { log() {}, error() {} } };
vm.runInNewContext(source + '\nmodule.exports.__test = { titleScore };', sandbox, { filename: 'index.js' });
const { titleScore } = sandbox.module.exports.__test;

test('filler words alone do not make different titles a strong match', () => {
  assert.ok(titleScore('House of the Dragon', 'The House of the Spirits') < 0.75);
  assert.ok(titleScore('Game of Thrones', 'Game Of Thrones Histories & Lore') < 0.75);
});

test('real matches stay strong with or without leading articles', () => {
  assert.equal(titleScore('The Office', 'Office'), 1);
  assert.equal(titleScore('Lord of the Rings', 'The Lord of the Rings'), 1);
  assert.equal(titleScore('الهيبة', 'الهيبة'), 1);
});
