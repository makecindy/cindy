import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { isCandidateMainPage,waitForPackagedMainPage } from './packaged-main-page.mjs';

const pkg=path.resolve('owned-cindy-package'), main=pathToFileURL(path.join(pkg,'resources/app.asar/.vite/renderer/main_window/index.html')).href;
const api={localDb:{sessions:{get(){}}},maker:{listProviders(){}}};
const browser=(pages)=>({isConnected:()=>true,contexts:()=>[{pages}]});
function page(url,bridge=()=>({api,readyState:'complete'})) {
  return {isClosed:()=>false,url:()=>url,checks:0,disposed:0,
    async waitForFunction(fn) {
      this.checks++;
      const state=bridge();
      if(!runInNewContext('('+fn.toString()+')()',{document:{readyState:state.readyState},window:{electronAPI:state.api}}))
        throw Object.assign(Error('bridge not ready'),{name:'TimeoutError'});
      return {dispose:async()=>{this.disposed++;}};
    }};
}
test('only the exact built main page is eligible for bridge inspection',()=>{
  assert(isCandidateMainPage(main+'#/bots/owned',pkg));
  for(const url of ['about:blank','https://example.invalid/','#',main+'?secondaryWindow=1',
    main+'#/sidebar-window',main+'#/resource-usage-window',main.replace('/main_window/','/desktop_capture/'),
    main.replace('/owned-cindy-package/','/foreign-package/')])assert(!isCandidateMainPage(url,pkg));
});
test('CDP may initially have no packaged page; a later unique loaded main bridge is accepted',async()=>{
  const blank=page('about:blank'),aux=page(main+'?secondaryWindow=1'),real=page(main);
  let polls=0,evidence;
  const value=await waitForPackagedMainPage(browser(()=>++polls<3?[blank,aux]:[aux,real]),pkg,
    {pollMs:1,timeoutMs:1000,onEvidence:x=>{evidence=x;}});
  assert.equal(value,real);
  assert.deepEqual([blank.checks,aux.checks,real.checks,real.disposed],[0,0,1,1]);
  assert.equal(evidence.firstMatches,0);assert.equal(evidence.lastMatches,1);assert(evidence.bridgeReady);
});
test('page navigation and delayed preload can settle before ownership is accepted',async()=>{
  let checks=0;
  const real=page(main,()=>{
    checks++;
    if(checks===1)throw Error('Execution context was destroyed');
    return {api:checks<3?{}:api,readyState:checks<4?'loading':'complete'};
  });
  assert.equal(await waitForPackagedMainPage(browser(()=>[real]),pkg,{pollMs:1,timeoutMs:1000}),real);
  assert.equal(checks,4);
});
for(const late of [false,true])test('multiple same-package main windows are rejected '+(late?'after bridge confirmation':'on discovery'),async()=>{
  const a=page(main),b=page(main+'#/other');let reads=0,evidence;
  await assert.rejects(waitForPackagedMainPage(browser(()=>++reads===1 && late?[a]:[a,b]),pkg,
    {pollMs:1,timeoutMs:1000,onEvidence:x=>{evidence=x;}}),/ambiguous-packaged-main-renderer/);
  assert.equal(evidence.maxMatches,2);assert.equal(evidence.bridgeReady,false);
});
for(const present of [false,true])test('persistent '+(present?'missing preload':'absence')+' times out with its own evidence',async()=>{
  const x=page(main,()=>({api:{},readyState:'complete'}));let evidence;
  await assert.rejects(waitForPackagedMainPage(browser(()=>present?[x]:[]),pkg,
    {pollMs:1,timeoutMs:30,onEvidence:v=>{evidence=v;}}),present?/packaged-main-bridge-timeout/:/packaged-main-renderer-timeout/);
  assert.equal(evidence.lastMatches,present?1:0);assert.equal(evidence.bridgeReady,false);
});
test('lost owner and unexpected evaluation errors fail immediately',async()=>{
  await assert.rejects(waitForPackagedMainPage({isConnected:()=>false},pkg),/candidate-cdp-disconnected/);
  const x=page(main,()=>{throw Error('unexpected evaluation failure');});
  await assert.rejects(waitForPackagedMainPage(browser(()=>[x]),pkg),/unexpected evaluation failure/);
});
