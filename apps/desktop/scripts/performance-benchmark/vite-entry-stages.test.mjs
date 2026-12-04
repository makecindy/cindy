import test from 'node:test';
import assert from 'node:assert/strict';
import { rendererEntry, parseViteStage } from './vite-entry-stages.mjs';
import { readStartupDocumentTimings } from './startup-document-timings.mjs';

function moduleRequest(mode) {
  const url = new URL('/App.tsx', 'http://test.local');
  url.search = mode;
  return url.pathname + url.search;
}

test('Vite logs keep only renderer-root entry variants and known hook identities',()=>{
  assert.equal(rendererEntry('/main-entry.tsx?t=123'),'mainEntry');
  for (const name of ['/other/main-entry.tsx',moduleRequest('raw'),moduleRequest('worker'),'file:///App.tsx'])
    assert.equal(rendererEntry(name),null);
  assert.deepEqual(parseViteStage('2026-11-23T00:00:00.000Z vite:load 2.34ms [fs] /main-entry.tsx'),
    {entry:'mainEntry',stage:'load',ms:2.34,kind:'fs'});
  assert.deepEqual(parseViteStage('vite:cache [memory] /App.tsx'),{entry:'app',stage:'memoryHit',ms:null});
  assert.equal(parseViteStage('vite:plugin-transform 1.00ms private-id App.tsx').kind,'other');
  assert.equal(parseViteStage('untrusted line vite:load 2ms [fs] /App.tsx'),null);
});
test('browser resource classifier accepts actual root, excludes dependency and query variants',()=>{
  const resources=['/index.tsx','/main-entry.tsx','/src/renderer/App.tsx?t=42','/other/App.tsx',moduleRequest('raw')];
  const fake={timeOrigin:1,getEntriesByName:()=>[],getEntriesByType:type=>type === 'resource' ?
    resources.map(name=>({name:'http://test.local'+name,fetchStart:1,responseEnd:3,initiatorType:'script'})):[]};
  const documentWindow={ performance:fake, location:new URL('http://test.local/') };
  documentWindow.top=documentWindow;
  const result=readStartupDocumentTimings(documentWindow);
  for(const name of ['dispatch','mainEntry','app']) assert.equal(result.resources[name].length,1);
  assert.equal(result.resources.app[0].moduleEvaluationMs,null);
});
