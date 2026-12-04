import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {waitForPackagedMainPage} from './packaged-main-page.mjs';
import {readOwnedStartupProgress} from './packaged-startup-progress.mjs';

const fakeNow=()=>{
  let ms=0;return {now:()=>ms,sleep:async n=>{ms+=n;}};
};
const pkg=path.resolve('candidate');
const url=pathToFileURL(path.join(pkg,'resources/app.asar/.vite/renderer/main_window/index.html')).href;
const owner={pid:7,createdAtMs:1,lastStage:'client-endpoints-ready',stageElapsedMs:8182};
const browser=pages=>({isConnected:()=>true,contexts:()=>[{pages}]});
const page={url:()=>url,isClosed:()=>false,waitForFunction:async()=>({dispose:async()=>{}})};

test('current launch progress lets a real late main page attach and preserves elapsed wall time',async()=>{
  const t=fakeNow();let evidence;
  assert.equal(await waitForPackagedMainPage(browser(()=>t.now()<39900?[]:[page]),pkg,
    {...t,pollMs:150,launch:{},readProgress:async()=>owner,onEvidence:e=>{evidence=e;}}),page);
  assert.equal(evidence.waitMs,39900);assert.equal(evidence.startupProgressAtDeadline.stageElapsedMs,8182);
  assert.equal(evidence.extendedForOwnedStartup,true);
});
for(const progress of [null,owner])test('missing page stays failed at its owned deadline '+!!progress,async()=>{
  const t=fakeNow();let evidence;
  await assert.rejects(waitForPackagedMainPage(browser(()=>[]),pkg,{...t,launch:{},readProgress:async()=>progress,
    onEvidence:e=>{evidence=e;}}),/packaged-main-renderer-timeout/);
  assert.equal(evidence.waitMs,progress?60000:30000);
});
test('a present owned page with permanently missing bridge stays a bridge failure',async()=>{
  const t=fakeNow();let evidence;
  const broken={...page,waitForFunction:async()=>{throw Object.assign(Error('no bridge'),{name:'TimeoutError'});}};
  await assert.rejects(waitForPackagedMainPage(browser(()=>[broken]),pkg,{...t,launch:{},readProgress:async()=>owner,
    onEvidence:e=>{evidence=e;}}),/packaged-main-bridge-timeout/);
  assert.equal(evidence.waitMs,60000);assert.equal(evidence.bridgeReady,false);
});

test('only exact current boot, owner, package, profile and native creation may extend the observation',async t=>{
  const base=await mkdtemp(path.join(os.tmpdir(),'cindy-startup-proof-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const created=new Date(2026,11,2,12,0,0).getTime(),now=created+30000;
  const l={mainPid:7,mainCreatedUtc:new Date(created).toISOString(),profileDir:path.join(base,'profile'),packageDir:pkg,exePath:path.join(pkg,'Cindy.exe')};
  const dir=l.profileDir,record={schemaVersion:1,pid:7,state:'starting',rootDir:path.join(pkg,'resources/app.asar'),
    userDataDir:dir,processIdentity:{startedAtMs:created,executablePath:l.exePath}};
  await mkdir(path.join(dir,'.dev-instances'),{recursive:true});await mkdir(path.join(dir,'logs'));
  const marker=path.join(dir,'.dev-instances/7.json'),file=path.join(dir,'logs/main-2026-12-02.log');
  const entry=(ms,scope,content)=>'['+new Date(created+ms).toISOString()+'] [INFO ] ['+scope+'] '+content+'\n';
  const contents=entry(200,'logger','=== App started === vtest')+entry(1000,'startup','clock source=electron-creation created='+created+' wall='+created+' uptime=2')
    +entry(8182,'startup','milestone client-endpoints-ready t+8182ms');
  await writeFile(marker,JSON.stringify(record));await writeFile(file,contents);
  assert.equal((await readOwnedStartupProgress(l,now)).lastStage,'client-endpoints-ready');
  await writeFile(file,contents+entry(9000,'startup','milestone main-window-composer-editable-dom t+9000ms')+entry(9100,'startup','milestone main-window-composer-visible-interactive t+9100ms'));
  assert.equal((await readOwnedStartupProgress(l,now)).lastStage,'main-window-composer-editable-dom');
  assert.equal((await readOwnedStartupProgress(l,now,'main-window-composer-visible-interactive')).stageElapsedMs,9100);
  await writeFile(file,contents);
  assert.equal(await readOwnedStartupProgress(l,now,'main-window-composer-visible-interactive'),null);
  for(const alternate of [{...record,pid:8},{...record,userDataDir:pkg},{...record,rootDir:pkg},
    {...record,processIdentity:{...record.processIdentity,startedAtMs:created-5000}},
    {...record,processIdentity:{...record.processIdentity,executablePath:'sibling'}},{...record,state:'failed'}]){
    await writeFile(marker,JSON.stringify(alternate));assert.equal(await readOwnedStartupProgress(l,now),null);
  }
  await writeFile(marker,JSON.stringify(record));
  for(const invalid of [contents.replace('electron-creation','runtime-uptime'),contents.replace(/created=\d+/,'created=0'),
    contents.replace('t+8182ms','t+2ms'),contents+entry(9000,'logger','=== App started === vtest'),
    contents+entry(9000,'lifecycle','arming shutdown hard-kill watchdog')]){
    await writeFile(file,invalid);assert.equal(await readOwnedStartupProgress(l,now),null);
  }
});

test('disconnect during startup evidence collection remains an ownership failure',async()=>{
  const t=fakeNow();let connected=true;
  const b={...browser(()=>[]),isConnected:()=>connected};
  await assert.rejects(waitForPackagedMainPage(b,pkg,{...t,launch:{},
    readProgress:async()=>{connected=false;return owner;}}),/candidate-cdp-disconnected/);
  assert.equal(t.now(),30000);
});
