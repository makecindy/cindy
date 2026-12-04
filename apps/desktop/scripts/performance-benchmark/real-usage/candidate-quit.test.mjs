import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,mkdir,rm,appendFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {candidateQuitLogCursor,candidateQuitLogSuffix,classifyCandidateQuit,waitOwnedWindowsExit} from './candidate-quit.mjs';

const pid=34604, request=Date.parse('2026-12-01T18:59:47.880Z');
const lines=[
  '[2026-12-02T02:59:47.885+08:00] [INFO ] [lifecycle] arming shutdown hard-kill watchdog: pid=34604 grace=20s',
  '[2026-12-02T02:59:47.885+08:00] [INFO ] [lifecycle] beginShutdown timeoutMs=16000 reason=before-quit',
  '[2026-12-02T02:59:59.824+08:00] [INFO ] [lifecycle] runQuitDisposers completed',
];
const native={requestedAtMs:request,exited:true,exitCode:0,exitUtc:'2026-12-01T18:59:59.950Z'};
test('11.939s disposer can qualify only with a verified OS exit before the product watchdog',()=>{
  const check=(n,rows)=>classifyCandidateQuit(pid,n,rows.join('\r\n')+'\r\n');
  assert.equal(check(native,lines).disposerElapsedMs,11939);
  assert.equal(check(native,lines).released,true);
  for (const [n,rows] of [
    [{...native,exited:false},lines],
    [{...native,exitCode:1},lines],
    [{...native,exitUtc:'2026-12-01T19:00:07.885Z'},lines],
    [native,lines.slice(0,2)],
    [native,[lines[0].replace('34604','110'),...lines.slice(1)]],
    [native,[...lines,'[2026-12-02T02:59:58.000+08:00] [WARN ] [lifecycle] async disposers timed out after 16000ms — proceeding to post-async']],
  ]) assert.equal(check(n,rows).released,null);
});
test('read only newly appended lifecycle bytes across date rotation',async t=>{
  const profile=await mkdtemp(path.join(tmpdir(),'quit-cursor-'));
  t.after(()=>rm(profile,{recursive:true,force:true}));
  const dir=path.join(profile,'logs');await mkdir(dir);
  const old=path.join(dir,'main-2026-12-01.log'),next=path.join(dir,'main-2026-12-02.log');
  await writeFile(old,lines.join('\n')+'\n');
  const cursor=await candidateQuitLogCursor(profile);
  await appendFile(old,'new first\n');await writeFile(next,'new second\n');
  assert.equal(await candidateQuitLogSuffix(cursor),'new first\n\nnew second\n');
});
test('real Windows handle blocks on generation mismatch and records a real nonzero OS exit', {skip:process.platform!=='win32'}, async t=>{
  const child=spawn(process.execPath,['-e',"process.stdin.once('data',()=>process.exit(7));setTimeout(()=>process.exit(90),12000)"],{stdio:['pipe','ignore','ignore'],windowsHide:true});
  await once(child,'spawn');
  t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();});
  const {stdout}=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    "(Get-Process -Id "+child.pid+").StartTime.ToUniversalTime().ToString('o')"],{windowsHide:true});
  const createdUtc=stdout.trim(),identity={pid:child.pid,createdUtc};
  let issued=0;
  await assert.rejects(waitOwnedWindowsExit({...identity,createdUtc:'wrong'},process.execPath,()=>issued++),/generation changed/);
  assert.equal(issued,0);
  const n=await waitOwnedWindowsExit(identity,process.execPath,()=>{issued++;child.stdin.end('exit');});
  assert.equal(issued,1);assert.equal(n.exited,true);assert.equal(n.exitCode,7);
  assert(Date.parse(n.exitUtc)>=n.requestedAtMs);
});
