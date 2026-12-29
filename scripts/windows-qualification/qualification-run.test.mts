import { createHash } from 'node:crypto';
import { windowsInstallKey } from '../../apps/desktop/src/main/windowsInstallationVersion.ts';
import { digest } from './package-checks.ts';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { release, stopHost, portClosed } from './recovery.mts';
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { authResults, finish, guard, installation, managedStopArtifactName, overall, pair, verifyProducer, verifyUpload, type Candidate, type Lifecycle, type ProducerRecord, type QualificationTarget, type Snapshot, type State } from './run-contract.ts';
import { execute, files, inventory, lockRow, observedAuth, removePlanned } from './qualification-run.mts';
const candidate: Candidate = { runId:'42', attempt:2, commit:'c'.repeat(40), region:'cn', host:'a'.repeat(64), target:'win32-x64' };
const makeReceipt = (c: Candidate, target: string): Lifecycle => ({ ...c, status:'passed', target, sha256:c.host, endpointsWithdrawn:2,
  originalSessionRead:true, unrelatedSurvived:true, timeline:['sealed-h0','sealed-h1'].map(stage => ({
    stage,detail:{ eof:true,lost:[0,0,0],members:['1/1','2/2','3/3','4/4'] } })) });
test('生命周期只接受同轮、同区、同架构、同一归档及两个完整封存', () => {
  assert.equal(managedStopArtifactName('win32-x64', 'cn'), 'windows-managed-stop-cn');
  assert.equal(managedStopArtifactName('win32-arm64', 'cn'), 'windows-managed-stop-win32-arm64-cn');
  for (const [target, otherTarget, label] of [
    ['win32-x64', 'win32-arm64', 'windows-2022'],
    ['win32-arm64', 'win32-x64', 'windows-11-arm'],
  ] as [QualificationTarget, QualificationTarget, string][]) {
    const current: Candidate = { ...candidate, target };
    const receipt = makeReceipt(current, target);
    pair(current, current, receipt);
    const job = {run_attempt:2,labels:[label],started_at:'2026-01-01T00:00Z',completed_at:'2026-01-01T01:00Z'};
    const artifact = {name:managedStopArtifactName(target, current.region),created_at:'2026-01-01T00:30Z',workflow_run:{id:42,head_sha:current.commit}};
    verifyUpload(current,artifact,[job]);
    assert.throws(() => verifyUpload(current,{...artifact,name:'windows-managed-stop-win32-x64-cn'},[job]));
    assert.throws(() => verifyUpload(current,{...artifact,name:managedStopArtifactName(otherTarget, current.region)},[job]));
    assert.throws(() => verifyUpload(current,artifact,[{...job,run_attempt:1}]));
    assert.throws(() => verifyUpload(current,{...artifact,created_at:'2026-01-02T00:30Z'},[job]));
    const lifecycleDigest = 'd'.repeat(64);
    const producer: ProducerRecord = {
      provider: 'gitlab', project: 'smash/cindy-build', pipelineId: current.runId, jobId: '99',
      artifactName: managedStopArtifactName(target, current.region), candidate: current, lifecycle: lifecycleDigest,
    };
    const pin = createHash('sha256').update(JSON.stringify(producer, null, 2) + '\n').digest('hex');
    verifyProducer(producer, current, lifecycleDigest, pin);
    const wrongProducer: ProducerRecord = { ...producer, artifactName: managedStopArtifactName(otherTarget, current.region) };
    const wrongPin = createHash('sha256').update(JSON.stringify(wrongProducer, null, 2) + '\n').digest('hex');
    assert.throws(() => verifyProducer(wrongProducer, current, lifecycleDigest, wrongPin));
    for (const change of [{attempt:1},{runId:'41'},{region:'global'},{host:'b'.repeat(64)},{target:otherTarget}])
      assert.throws(() => pair(current,{...current,...change},receipt));
    for (const change of [{sha256:'b'.repeat(64)},{target:'linux-x64'},{target:otherTarget},{commit:'c'},{timeline:receipt.timeline.slice(1)},
      {endpointsWithdrawn:1},{originalSessionRead:false},{unrelatedSurvived:false}])
      assert.throws(() => pair(current,current,{...receipt,...change}));
  }
  const legacyCandidate = { runId: candidate.runId, attempt: candidate.attempt, commit: candidate.commit, region: candidate.region, host: candidate.host };
  pair(legacyCandidate, legacyCandidate, makeReceipt(legacyCandidate, 'win32-x64'));
  assert.throws(() => pair(legacyCandidate, legacyCandidate, makeReceipt(legacyCandidate, 'win32-arm64')));
});
const owner = {runId:'fixture',sid:'current',root:'work',fileId:'1/2'};
const clean: Snapshot & { installId: string | null } = {owner,profile:'1/3',registry:'absent',exe:false,uninstaller:false,writers:[],installId:null};
test('卸载后的磁盘、登记与专用目录均须核实，失败重入仍是零次重装', async () => {
  for (const residue of [{},{exe:true},{registry:'ours' as const},{uninstaller:true},{profile:null}]) {
    const s:State = {phase:'new',reinstallCount:0}, seen:State[] = []; let n = clean, setups = 0;
    const ports = {read:async () => n, save:async (j:State) => {seen.push({...j});}, qualify:async () => {},version:async () => {},
      setup:async () => { if (++setups === 2) assert.ok(seen.some(j => j.phase === 'removed' && j.intermediate === 'passed' && !j.reinstallCount));
        n = {...clean,exe:true,uninstaller:true,registry:'ours'}; },uninstall:async () => {n = {...clean,...residue};} };
    if (Object.keys(residue).length) {
      await assert.rejects(installation(s,ports),/uninstall-left-residue/); n = clean;
      await assert.rejects(installation(s,ports),/uninstall-left-residue/);
      assert.equal(s.intermediate,'failed'); assert.equal(setups,1); assert.equal(s.reinstallCount,0);
    } else { await installation(s,ports); await installation(s,ports); assert.equal(setups,2); assert.equal(s.phase,'reinstalled'); }
  }
});
test('卸载后重入先持久化目录身份再重装', async () => {
  for (const phase of ['removing','removed'] as const) {
    for (const remainingId of [null, '1/4']) {
      const state: State = { phase, intermediate:'passed', reinstallCount:0, installId:'1/4' };
      let snapshot = {...clean,installId:remainingId};
      let saved: typeof state = {...state};
      await installation(state,{
        read:async () => snapshot,
        save:async () => { saved = {...state}; },
        setup:async () => {
          assert.equal(saved.phase,'reinstalling');
          assert.equal(saved.installId,remainingId ?? undefined);
          snapshot = {...snapshot,registry:'ours',exe:true,uninstaller:true,installId:remainingId ?? '1/5'};
        },
        uninstall:async () => { assert.fail('verified uninstall must not repeat'); },
        qualify:async () => {},version:async () => {},
      });
      assert.equal(state.phase,'reinstalled');
      assert.equal(state.reinstallCount,1);
    }
  }
});
test('删除前身份或写者改变时保留无关进程及文件', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(),'qualify-owned-'))); t.after(() => rm(root,{recursive:true,force:true}));
  const work = path.join(root,'work'), sentinel = path.join(work,'marker'); await mkdir(work); await writeFile(sentinel,'keep');
  const plan = await inventory(work), writers = [{pid:process.pid,birth:'test'}];
  for (const change of [{owner:{...owner,fileId:'other'}},{profile:null},{registry:'unknown' as const},{writers}]) {
    await assert.rejects(removePlanned(work,plan,async () => guard(owner,clean.profile,{...clean,...change},[{pid:process.pid,birth:'old'}])));
    assert.equal(await readFile(sentinel,'utf8'),'keep'); process.kill(process.pid,0);
  }
  await rename(sentinel,path.join(root,'old')); await writeFile(sentinel,'replacement');
  await assert.rejects(removePlanned(work,plan,async () => {}),/changed-cleanup-plan/);
  assert.equal(await readFile(sentinel,'utf8'),'replacement');
});
test('损坏副本独立的实窗观测和凭据回执缺一不可', () => {
  const checks = authResults({}); for (const k of Object.keys(checks) as (keyof typeof checks)[]) checks[k] = 'passed';
  const copyReceipt = {copy:'passed',damage:'passed',refreshDeltaA:0,backup:{desktop:'restored',host:'primary-missing'}};
  const win = {cold:true,interactive:true,isolated:true,profile:'damaged-C',state:'signed-out',exeHash:candidate.host};
  assert.equal(overall(Object.values(observedAuth({checks,window:win},candidate.host))),2);
  for (const window of [undefined,{...win,profile:'refresh-R'},{...win,interactive:false}])
    assert.equal(overall(Object.values(observedAuth({checks,copyReceipt,window},candidate.host))),2);
  assert.equal(overall(Object.values(observedAuth({checks,copyReceipt,window:win},candidate.host))),0);
  assert.equal(overall(Object.values(observedAuth({checks,copyReceipt,window:{...win,state:'authenticated'}},candidate.host))),1);
});
test('主体与收尾同时失败时保留首错', async () => {
  const primary = Error('primary'), secondary = Error('secondary');
  await assert.rejects(finish(async () => {throw primary;},async () => {throw secondary;}),
    e => e instanceof AggregateError && e.cause === primary && e.errors[1] === secondary);
});
test('绝对目录别名下两个入口缺候选均返回 2，编排留下六份脱敏回执', async t => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(),'qualify-empty-'))); t.after(() => rm(base,{recursive:true,force:true}));
  const alias = path.join(base,'alias'), run = crypto.randomUUID();
  await symlink(import.meta.dirname,alias,process.platform === 'win32' ? 'junction' : 'dir');
  const pkg = spawnSync(process.execPath,['--import','tsx',path.join(alias,'qualify-package.mts')],{encoding:'utf8'});
  assert.equal(pkg.status,2,pkg.stderr);
  assert.equal(JSON.parse(pkg.stdout).status,'blocked');
  const result = spawnSync(process.execPath,['--import','tsx',path.join(alias,'qualification-run.mts'),'Run',run],
    {env:{...process.env,CINDY_QUALIFICATION_BASE:base,CINDY_QUALIFICATION_INPUT:'',CINDY_QUALIFICATION_HASH:''},encoding:'utf8'});
  assert.equal(result.status,2,result.stderr);
  for (const f of files) assert.ok(!((await readFile(path.join(base,run,'reports',f),'utf8')).includes(base)));
  const value = JSON.parse(await readFile(path.join(base,run,'reports','qualification.json'),'utf8'));
  assert.equal(value.status,'blocked'); assert.equal(value.rows.damagedColdWindow,'blocked');
});
test('跨调用放锁需要同轮完整登记、实际回执和原进程退出', async () => {
  const h = {pid:12,birth:'18',nonce:'once',runId:'run',inode:'abc',path:'sentinel'};
  let signals = 0, reads = 0, polls = 0;
  const signal = () => { signals++; };
  for (const changed of [{pid:1},{birth:'19'},{nonce:'old'},{runId:'other'},{inode:'def'},{path:'other'}])
    await assert.rejects(release(h,{...h,...changed},signal,async () => null,async () => true),/holder-changed/);
  assert.equal(signals,0);
  await release(h,h,signal,async () => ++reads > 1 ? h : null,async () => ++polls === 2);
  assert.deepEqual([signals,polls],[1,2]);
  await assert.rejects(release(h,h,signal,async () => ({...h,nonce:'old'}),async () => true),/release-receipt-changed/);
  await release(h,h,signal,async () => h,async () => true); assert.equal(signals,1);
});
test('独立 Host 只停原实例，并观察原监听端口和进程撤销', async () => {
  const server = createServer(socket => socket.end()); server.listen(0,'127.0.0.1'); await once(server,'listening');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const ep = {pid:123,instanceId:'instance',baseUrl:'http://127.0.0.1:'+address.port};
  const h = {process:{pid:123,birth:'a'},wrapper:{pid:122,birth:'b'},fileId:'1/2',launcher:'release',endpoint:ep};
  let stops = 0, polls = 0; const stop = () => { stops++; return 'Cindy Host is stopping.'; };
  try {
    await assert.rejects(stopHost(h,async () => ({...ep,instanceId:'later'}),stop,async () => true),/host-instance-changed/);
    assert.equal(stops,0); assert.equal(await portClosed(ep.baseUrl),false);
    await stopHost(h,async () => stops ? null : ep,stop,async () => {
      if (++polls === 1) return false;
      await new Promise<void>(resolve => server.close(() => resolve())); return portClosed(ep.baseUrl);
    });
    assert.deepEqual([stops,polls],[1,2]);
  } finally { if (server.listening) server.close(); }
});
test('安装器控制端中断后实际子进程仍在时拒绝重入，保留进程和原文件', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(),'installer-reentry-'))); t.after(() => rm(root,{recursive:true,force:true}));
  const sentinel = path.join(root,'installer-active'); await writeFile(sentinel,'keep');
  const server = createServer(); server.listen(0,'127.0.0.1'); await once(server,'listening');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const connected = once(server,'connection');
  const childCode = "const s=require('net').connect("+address.port+",'127.0.0.1');s.on('end',()=>s.end());setTimeout(()=>s.destroy(),15000).unref()";
  const parentCode = "const p=require('child_process').spawn(process.execPath,['-e',"+JSON.stringify(childCode)+"],{stdio:'ignore',detached:true});console.log(p.pid);p.unref();process.exitCode=23";
  const driver = spawnSync(process.execPath,['-e',parentCode],{encoding:'utf8'}); assert.equal(driver.status,23);
  const installerPid = Number(driver.stdout.trim()); const [socket] = await connected;
  try {
    const s:State = {phase:'installing',reinstallCount:0}; let calls = 0; const change = async () => {calls++;};
    await assert.rejects(installation(s,{read:async () => {
      process.kill(installerPid,0); const n = {...clean,writers:[{pid:installerPid,birth:'original'}]};
      guard(owner,clean.profile,n); return n;
    },save:change,setup:change,uninstall:change,qualify:change,version:change}),/foreign-writer/);
    assert.equal(calls,0); assert.equal(await readFile(sentinel,'utf8'),'keep'); process.kill(installerPid,0);
  } finally { socket.end(); server.close(); }
});

test('专用窗口退出设置、待验清理和历史回执', async t => {
  const tmp = await realpath(await mkdtemp(path.join(tmpdir(),'qualification-profile-'))); t.after(() => rm(tmp,{recursive:true,force:true}));
  const run = crypto.randomUUID(), base = path.join(tmp,'runs'), file = path.join(tmp,'inputs','index.json'), root = path.join(base,run), work = path.join(root,'work');
  await mkdir(path.dirname(file)); await writeFile(file,JSON.stringify({candidate,key:windowsInstallKey('com.xd.cindycn'),version:'1.0.0'}));
  for (const [k,v] of Object.entries({CINDY_QUALIFICATION_BASE:base,CINDY_QUALIFICATION_INPUT:path.dirname(file),CINDY_QUALIFICATION_HASH:await digest(file)})) {
    const old = process.env[k]; process.env[k] = v; t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; });
  }
  const action = (name:string) => execute(name,run,() => ({sid:'test',interactive:false,writers:[],registry:'absent'}));
  assert.equal(await action('Run'),2);
  const journal = path.join(root,'private.json'), state = JSON.parse(await readFile(journal,'utf8'));
  await t.test('签后窗口启动前选择正常退出',async () => {
    assert.equal(JSON.parse(await readFile(path.join(work,'A','window-behavior-settings.json'),'utf8')).windowsCloseBehavior,'quit');
  });
  const keep = path.join(work,'A','keep'); await writeFile(keep,'original'); await mkdir(path.join(work,'R'));
  await t.test('缺交互回执清理返回待验且只保留 A',async () => {
    assert.equal(await action('CleanupPlan'),0); assert.equal(await action('Cleanup'),2); assert.equal(await readFile(keep,'utf8'),'original');
    assert.deepEqual(await readdir(work),['A']); assert.equal(await action('Cleanup'),2);
  });
  await t.test('缺索引仍导出已有候选回执',async () => {
    await writeFile(journal,JSON.stringify({...state,candidate,lifecycle:'passed'})); assert.equal(await action('Export'),2);
    const report = (name:string) => readFile(path.join(root,'reports',name),'utf8');
    const foreignWriter = () => execute('Status',run,() => ({sid:'test',interactive:false,writers:[{pid:17,birth:'other'}],registry:'absent'}));
    await assert.rejects(foreignWriter(),/foreign-writer/);
    assert.equal(JSON.parse(await readFile(journal,'utf8')).failureReason,'foreign-writer');
    assert.equal(JSON.parse(await report('qualification.json')).reason,'foreign-writer');
    const failed = JSON.parse(await readFile(journal,'utf8'));
    await writeFile(journal,JSON.stringify({...failed,failureReason:keep}));
    await rm(file); assert.equal(await action('Export'),1);
    assert.equal(JSON.parse(await report('qualification.json')).reason,'qualification-failed');
    assert.ok(!(await report('qualification.json')).includes(keep));
    assert.equal(JSON.parse(await report('candidate.json')).hostSha256,candidate.host);
    assert.equal(JSON.parse(await report('candidate.json')).target,'win32-x64');
  });
});
test('arm64 候选导出目标架构且在宿主机架构不匹配时返回待验', async t => {
  const tmp = await realpath(await mkdtemp(path.join(tmpdir(),'qual-arm64-'))); t.after(() => rm(tmp,{recursive:true,force:true}));
  const run = crypto.randomUUID(), base = path.join(tmp,'runs'), file = path.join(tmp,'inputs','index.json'), root = path.join(base,run);
  const armCandidate: Candidate = { ...candidate, target: 'win32-arm64' };
  await mkdir(path.dirname(file));
  await writeFile(file,JSON.stringify({candidate:armCandidate,key:windowsInstallKey('com.xd.cindycn'),version:'1.0.0'}));
  for (const [k,v] of Object.entries({CINDY_QUALIFICATION_BASE:base,CINDY_QUALIFICATION_INPUT:path.dirname(file),CINDY_QUALIFICATION_HASH:await digest(file)})) {
    const old = process.env[k]; process.env[k] = v; t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; });
  }
  const action = (name:string) => execute(name,run,() => ({sid:'test',interactive:false,writers:[],registry:'absent'}));
  assert.equal(await action('Run'),2);
  const journal = path.join(root,'private.json'), state = JSON.parse(await readFile(journal,'utf8'));
  await writeFile(journal,JSON.stringify({...state,candidate:armCandidate,lifecycle:'passed'}));
  assert.equal(await action('Export'),2);
  assert.equal(JSON.parse(await readFile(path.join(root,'reports','candidate.json'),'utf8')).target,'win32-arm64');

  const mismatchedTarget: QualificationTarget = process.platform === 'win32' && process.arch === 'arm64' ? 'win32-x64' : 'win32-arm64';
  const mismatchedRun = crypto.randomUUID(), mismatchedFile = path.join(tmp,'mismatched','index.json');
  await mkdir(path.dirname(mismatchedFile));
  await writeFile(mismatchedFile,JSON.stringify({candidate:{...candidate,target:mismatchedTarget},key:windowsInstallKey('com.xd.cindycn'),version:'1.0.0'}));
  process.env.CINDY_QUALIFICATION_INPUT = path.dirname(mismatchedFile);
  process.env.CINDY_QUALIFICATION_HASH = await digest(mismatchedFile);
  assert.equal(await execute('Run',mismatchedRun),2);
});
test('工作流运行两组合同并同步双架构产物契约',async () => {
  const read = (f:string) => readFile(new URL(f,import.meta.url),'utf8');
  assert.match(JSON.parse(await read('../../package.json')).scripts['test:windows-package-checks'],/qualification-contract.test.ts .*qualification-run.test.mts/);
  const workflow = await read('../../.github/workflows/windows-package-qualification.yml');
  assert.match(workflow,/run: pnpm test:windows-package-checks/);
  assert.match(workflow,/win32-arm64/);
  assert.match(workflow,/windows-11-arm/);
  assert.match(workflow,/@\('arm64', 'x64'\)/);
  assert.match(workflow,/name: windows-package-qualification-\$\{\{ inputs\.target \|\| 'win32-x64' \}\}/);
  assert.match(workflow,/Get-Volume -FilePath \$env:LOCALAPPDATA/);
  assert.match(workflow,/\$_.DriveType -eq 'Fixed' -and \$_.FileSystemType -eq 'NTFS'.*\$_.UniqueId -ne \$first.UniqueId/);
  assert.match(workflow,/\$env:CINDY_QUALIFICATION_SECOND_VOLUME = \$scratch/);
  const doc = await read('../../docs/testing/windows-package-qualification.md');
  assert.match(doc,/windows-managed-stop-<region>\/windows-lifecycle\.json/);
  assert.match(doc,/windows-managed-stop-win32-arm64-<region>\/windows-lifecycle\.json/);
  assert.match(doc,/target: "win32-arm64"/);
  assert.doesNotMatch(doc,/windows-managed-stop-区域/);
});
test('写者筛选限于本轮安装及目录',async () => {
  const ps = await readFile(new URL('run-ownership.ps1',import.meta.url),'utf8'); assert.doesNotMatch(ps,/\$p\.Name -eq 'Cindy.exe'/i); assert.match(ps,/\$p\.ExecutablePath -eq \$q\.setup/);
  assert.match(ps,/\$binary = if \(\$installing\) \{ \$q\.setup \} else \{ \$q\.uninstallCopy \}/);
  assert.match(ps,/\/S \/currentuser _\?='\+\$q\.install/);
  assert.match(ps,/Get-FileHash -LiteralPath \$binary[\s\S]*Start-Process -FilePath \$binary -ArgumentList \$argsLine -Wait -PassThru/);
});

test('锁回执保留目标实测三态，缺证据的历史绿灯回到待验', () => {
  for (const [outcome,status,code] of [['replaced','passed',null],['denied','passed',5],['failed','failed',87],[null,'blocked',null]] as const) {
    const row = lockRow('host',{status:'passed',sourceErrorCode:32,targetOutcome:outcome,targetErrorCode:code});
    assert.deepEqual([row.status,row.source,row.targetOutcome,row.targetDenied,row.targetErrorCode],[status,'passed',outcome,outcome === 'denied',code]);
  }
  const blocked = lockRow('host',{status:'blocked',crossVolume:'blocked',reason:'second-ntfs-volume-missing'});
  assert.equal(lockRow('host',blocked).reason,'second-ntfs-volume-missing');
  assert.equal(lockRow('host',{status:'blocked',reason:'C:\\private\\volume'}).reason,undefined);
});
