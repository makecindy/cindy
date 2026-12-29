import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, copyFile, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { serveMeasurements, type MeasureChannel } from '../packaged-attach/upgrade/guest-measure-core.ts';
import { pipeArguments, relayHttp, windowsPipeChannel } from '../packaged-attach/upgrade/windows-pipe-channel.ts';
import { bindWindowsLaunch, observeProcess, recoveryLaunch, windowsLaunchSource, windowsPreflight, type Proc } from '../packaged-attach/upgrade/windows-sources.ts';
import { lockedTarget, overwriteTarget, releaseOnFailure, rollbackReceipt, snapshotInstallation, windowsUpdateLog } from '../packaged-attach/upgrade/windows-update-log.ts';

test('all pipe instances carry the private ACL and remote rejection in the native creation arguments', async () => {
  const id = randomUUID(), first = pipeArguments(id,true).slice(-4), next = pipeArguments(id,false).slice(-4);
  assert.deepEqual(first,[id,String(0x40080003),'8','D:P(A;;FA;;;{0})']);
  assert.deepEqual(next,[id,String(0x40000003),'8','D:P(A;;FA;;;{0})']);
  const {channel,security} = windowsPipeChannel(os.tmpdir(),id);
  if (process.platform !== 'win32') await assert.rejects(channel.open(createServer()), /blocked/);
  assert.equal(security().status,'blocked');
});

test('relayed HTTP reaches the shared measurement service and rejects a different run', async () => {
  const run = randomUUID();
  let http!: ReturnType<typeof createServer>;
  const channel: MeasureChannel = {dir:os.tmpdir(), async open(server) { http = server; server.close = cb => { cb?.(); return server; }; }};
  const stop = await serveMeasurements(channel,run,'safe',{rounds:['safe'],capabilities:[],faultRounds:[],fault:'',tool:async () => { throw Error(); }});
  try {
    for (const id of [run,randomUUID()]) {
      const incoming = new PassThrough(), outgoing = new PassThrough(), output: Buffer[] = [];
      outgoing.on('data',b => output.push(b));
      const finish = once(outgoing,'finish');
      relayHttp(http,incoming,outgoing);
      const body = JSON.stringify({run:id,op:'capabilities',input:{round:'safe'}});
      incoming.write('POST /v1/measurement HTTP/1.1\r\nHost: local\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: '+body.length+'\r\n\r\n'+body);
      await finish; incoming.end();
      assert.match(Buffer.concat(output).toString(),id === run ? /^HTTP\/1.1 200/ : /^HTTP\/1.1 409/);
    }
  } finally { await stop(); }
});

const hash = 'a'.repeat(64), changed = 'b'.repeat(64);
const host = {pid:9,image:'C:\\other\\host',cwd:'C:\\work',birth:'10',instance:'h',owner:'o',generation:7};
const probe = {...host,pid:10};
const options = {packages:true,gui:true,privateAccount:true,prerequisites:true,pipeVerified:true,install:'C:\\app',host,probes:[probe]};
test('interactive preflight blocks missing equipment and either observer path beneath the installation', () => {
  const check = (input: typeof options) => windowsPreflight(input,'win32').status;
  assert.equal(check(options),'ready');
  for (const k of ['packages','gui','privateAccount','prerequisites','pipeVerified']) assert.equal(check({...options,[k]:false}),'blocked');
  for (const field of ['image','cwd']) {
    assert.equal(check({...options,host:{...host,[field]:'c:\\APP\\inside'}}),'blocked');
    assert.equal(check({...options,probes:[{...probe,[field]:'C:\\app'}]}),'blocked');
  }
  assert.equal(windowsPreflight(options,'darwin').status,'blocked');
});
const old: Proc = {pid:1,birth:'10',parent:8,image:'C:\\app\\Cindy.exe',command:'',windowPid:1};
const updater = {...old,pid:2,birth:'12',parent:1,image:'C:\\tmp\\cindy-update-12\\cindy-updater-12.exe',command:'updater --pid 1'};
const w1 = {...old,pid:3,birth:'20',parent:2,windowPid:3};
const evidence = () => ({old,updater,successor:w1,exit:{pid:1,birth:'10',code:0,exitAt:'15'},temp:'C:\\tmp',installExe:old.image,pinnedHash:hash,updaterHash:hash,
  attempts:[{number:1,pid:0,birth:'',after:'12'},{number:2,pid:3,birth:'20',after:'19'}],attempt:2,version:'2.0',expectedVersion:'2.0',
  sameHost:[host,{...host}] as [typeof host,typeof host],probes:[probe],lines:['[proc-sweep] kill renderer (pid 7) → true','[installer] LAUNCH VERIFIED: Cindy.exe is running']});
test('only the updater child, its real window and the matching retry can supply the next launch', async () => {
  const e = evidence(), launch = windowsLaunchSource({...old,inspectorPort:4},async () => e,async () => 5);
  assert.deepEqual(await launch.nextLaunch(1),{pid:3,birth:'20',inspectorPort:5});
  for (const successor of [undefined,{...w1,parent:4},{...w1,windowPid:4},{...w1,birth:'14'},{...w1,image:'C:\\other\\Cindy.exe'}])
    assert.throws(() => bindWindowsLaunch({...e,successor}));
  for (const replacement of [{...updater,parent:0},{...updater,birth:'16'},{...updater,command:'updater --pid 10'},{...updater,image:'C:\\tmp\\cindy-updater-12.exe'}])
    assert.throws(() => bindWindowsLaunch({...e,updater:replacement}));
  for (const exit of [{...e.exit,code:1},{...e.exit,birth:'9'},{...e.exit,pid:4}]) assert.throws(() => bindWindowsLaunch({...e,exit}));
  assert.throws(() => bindWindowsLaunch({...e,updaterHash:changed}));
  assert.throws(() => bindWindowsLaunch({...e,attempts:[e.attempts[0]]}));
  assert.throws(() => bindWindowsLaunch({...e,attempts:[e.attempts[0],{...e.attempts[1],after:'21'}]}),/wrong launch attempt/);
  assert.throws(() => bindWindowsLaunch({...e,version:'1.0'}));
  assert.throws(() => bindWindowsLaunch({...e,sameHost:[host,{...host,generation:8}]}));
  assert.deepEqual(bindWindowsLaunch(e).sweep,[e.lines[0]]);
  for (const pid of [1,9,10]) assert.throws(() => bindWindowsLaunch({...e,lines:[`[proc-sweep] kill tool (pid ${pid}) → true`]}), /blocked/);
});

async function tmp(t: test.TestContext) {
  const dir = await mkdtemp(path.join(await realpath(os.tmpdir()),'windows-upgrade-'));
  t.after(() => rm(dir,{recursive:true,force:true})); return dir;
}
test('only appended complete updater lines count and replacing or rewriting the observed prefix fails', async t => {
  const dir = await tmp(t), file = path.join(dir,'log'), record = '[2026-12-11 11:22:33.444] [INFO] [installer] ';
  await writeFile(file,'past\n');
  const read = await windowsUpdateLog(file);
  await appendFile(file,record+'状态'); assert.deepEqual(await read(),[]);
  await appendFile(file,'\n'); assert.deepEqual(await read(),['[installer] 状态']);
  await writeFile(file,'fake\n'+record+'状态\n'); await assert.rejects(read(),/prefix/);
  await rename(file,file+'.old'); await writeFile(file,'past\n'+record+'状态\n'); await assert.rejects(read(),/identity/);
});
test('the updater restarting its oversized log is followed while any other shrink fails', async t => {
  const dir = await tmp(t), stamp = '[2026-12-11 11:22:33.444] [INFO] ', cap = 5*1024*1024, past = 'x'.repeat(cap) + '\n';
  const restart = (was: number) => `${stamp}[logger] log truncated (was ${was} bytes, cap ${cap} bytes)\n`;
  const file = path.join(dir,'log'); await writeFile(file,past);
  const read = await windowsUpdateLog(file);
  await writeFile(file,restart(cap+1)+stamp+'[installer] 状态\n');
  assert.deepEqual(await read(),[restart(cap+1).slice(stamp.length,-1),'[installer] 状态']);
  await appendFile(file,stamp+'[installer] next\n');
  assert.equal((await read()).at(-1),'[installer] next');
  await writeFile(file,'');
  await assert.rejects(read(),/truncated/);
  const other = path.join(dir,'other'); await writeFile(other,past);
  const stale = await windowsUpdateLog(other);
  await writeFile(other,restart(cap));
  await assert.rejects(stale(),/truncated/);
});
test('process identity keeps a non-ASCII install path intact', { skip: process.platform !== 'win32' ? 'blocked: Windows required' : false }, async t => {
  const dir = path.join(await tmp(t),'升级 測試'), image = path.join(dir,'node.exe');
  await mkdir(dir); await copyFile(process.execPath,image);
  const child = spawn(image,['-e','setInterval(() => {}, 1000)'],{ stdio:'ignore', windowsHide:true });
  const exited = once(child,'exit');
  try {
    await once(child,'spawn');
    const row = await observeProcess(child.pid!);
    assert.equal(row.image,await realpath(image));
    assert.ok(row.command.includes(dir));
  } finally { child.kill(); await exited; }
});
const previous = {'Cindy.exe':hash,'a.dll':hash}, next = {'Cindy.exe':changed,'a.dll':changed,'new':hash};
const locked = 'C:\\app\\a.dll', failed = '[installer] install failed: Copy failed (os error 32)';
const trace = ['[copy] attempt 5 failed for '+locked+': 文件正在使用 (os error 32)',failed,'[installer] rollback succeeded'];
const event = {can_retry:true,rollback_failed:false,relaunch_on_close:true};
test('the lock opens an existing changed file within the package and rejects a missing or redirected target', async t => {
  assert.equal(overwriteTarget(previous,next,'cindy.EXE'),'a.dll');
  assert.throws(() => overwriteTarget(previous,previous,'Cindy.exe'));
  for (const name of ['a.dll.','a.dll '])
    assert.throws(() => overwriteTarget({[name]:hash},{[name]:changed},'Cindy.exe'),/no safe overwrite target/);
  assert.throws(() => overwriteTarget({'Cindy.exe':hash},{'Cindy.exe':changed},'cindy.exe'));
  const dir = await tmp(t); await assert.rejects(lockedTarget(dir,'a.dll'));
  await writeFile(path.join(dir,'a.dll'),'v1'); assert.equal(await lockedTarget(dir,'a.dll'),path.join(dir,'a.dll'));
  const snapshot = await snapshotInstallation(dir); assert.deepEqual(Object.keys(snapshot),['a.dll']);
  await writeFile(path.join(dir,'a.dll'),'v2'); assert.notEqual((await snapshotInstallation(dir))['a.dll'],snapshot['a.dll']);
  if (process.platform !== 'win32') { await symlink('a.dll',path.join(dir,'alias')); await assert.rejects(lockedTarget(dir,'alias')); }
});
test('both recovery actions release on install failure before rollback can start and verify the restored bytes', async () => {
  for (const action of ['retry','close'] as const) {
    let reads = 0, released = 0;
    const batches = [trace.slice(0,1),trace.slice(0,2),trace];
    await releaseOnFailure(async () => batches[reads++] ?? trace,async () => { released++; },AbortSignal.timeout(1000));
    assert.deepEqual([reads,released],[2,1]);
    assert.equal(rollbackReceipt(trace,locked,event,previous,next,{...previous,new:hash},['new'],action).status,'rolled-back');
  }
  const receipt = (l = trace, ev = event, disk = previous) => rollbackReceipt(l,locked,ev,previous,next,disk,[],'close');
  assert.throws(() => receipt(trace.slice(1)),/injection-missed/);
  assert.throws(() => receipt([...trace,'[installer] ROLLBACK ALSO FAILED: error']),/rollback failed/);
  assert.throws(() => receipt(trace,{...event,rollback_failed:true}),/rollback failed/);
  assert.throws(() => receipt(trace,{...event,can_retry:false}),/retry unavailable/);
  assert.throws(() => receipt(trace,{...event,relaunch_on_close:false}),/relaunch/);
  assert.throws(() => receipt(trace,event,next),/old bytes/);
  assert.throws(() => receipt(trace,event,{...previous,new:hash} as typeof previous),/unexpected addition/);
});

test('retry binds the second launch and closing the updater binds a later old-version launch', () => {
  const versions = {old:'1.0',next:'2.0'}, e = evidence(), trigger = {at:'18',zip:path.win32.join(path.win32.dirname(updater.image),'retry.zip')};
  const rolled = (action:'close'|'retry') => rollbackReceipt(trace,locked,event,previous,next,previous,[],action);
  assert.equal(recoveryLaunch(rolled('retry'),e,trigger,versions).status,'updated-after-retry');
  const oldLaunch = {...e,version:'1.0',attempts:[{...e.attempts[1],number:1}]};
  assert.equal(recoveryLaunch(rolled('close'),oldLaunch,trigger,versions).status,'abandoned-old-relaunched');
  assert.throws(() => recoveryLaunch(rolled('retry'),{...oldLaunch,version:'2.0'},trigger,versions));
  assert.throws(() => recoveryLaunch(rolled('close'),{...oldLaunch,version:'2.0'},trigger,versions));
  assert.throws(() => recoveryLaunch(rolled('retry'),e,{...trigger,at:'21'},versions));
  assert.throws(() => recoveryLaunch(rolled('retry'),e,{...trigger,zip:'unrelated.zip'},versions));
});

test('the isolated Windows account can use successive private HTTP connections after both denial probes', {
  skip: process.platform !== 'win32' || !process.env.CINDY_UPGRADE_ISOLATED_SID ? 'blocked: isolated Windows account required' : false
}, async t => {
  const run = randomUUID(), {channel,security} = windowsPipeChannel(await tmp(t),run);
  const stop = await serveMeasurements(channel,run,'safe',{rounds:['safe'],capabilities:[],faultRounds:[],fault:'',tool:async () => { throw Error(); }});
  try {
    for (let i = 0; i < 2; i++) {
      const result = await new Promise<string>((resolve,reject) => {
        const req = request({socketPath:'\\\\.\\pipe\\cindy-measure-'+run,path:'/v1/measurement',method:'POST',agent:false,
          headers:{'content-type':'application/json'}}, res => {
          let body = ''; res.on('data',b => { body += b; }); res.on('end',() => resolve(body)); res.on('error',reject);
        });
        req.on('error',reject); req.setTimeout(20000,() => req.destroy(Error('pipe timed out')));
        req.end(JSON.stringify({run,op:'capabilities',input:{round:'safe'}}));
      });
      assert.deepEqual(JSON.parse(result),{run,op:'capabilities',value:[]});
    }
    const checks = security();
    assert.ok(checks.status === 'ready' && checks.daclInstances >= 4 && checks.accountRemoved && checks.otherUserDenied && checks.smbDenied);
  } finally { await stop(); }
});
