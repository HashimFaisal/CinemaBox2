'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'..','index.js'),'utf8');
test('standalone add-on has no background season reporting integration',()=>{
  assert.ok(!source.includes('reportLibrarySeasons'));
  assert.ok(!source.includes('reportOriginalCatalogSeasons'));
  assert.ok(!source.includes('/_cbx/report/'));
  assert.ok(!source.includes('/_cbx/sync/'));
});
