/*
 * Integration. Desktop proxy → real loopback HTTP → production SkillHub binding
 * and a loopback Hub/OSS fixture. A single renamed project Skill is enough to
 * reproduce a committed remote publication whose local profile becomes held.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { SKILLHUB_IPC, SKILLHUB_PUBLISH_PROGRESS } from '@cindy/maker-shared/host-channel-contract';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { beginAppSessionBoundary } from '../../../desktop/src/main/appSessionState.ts';
import * as registry from '../../../desktop/src/main/skillhub/registry/registryService.ts';
import { getSnapshotPath, writeSnapshot } from '../../../desktop/src/main/skillhub/snapshot.ts';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createSkillhubMarketFetcher } from '../skills/skillhub-ipc-service.ts';
import { createSkillhubPackageUpload } from '../skills/skillhub-publication.ts';
import { hostOutbound } from '../outbound.mjs';
import { createProfileHoldNotifier, holdError } from '../agent/profile-hold.ts';
import { createHostProfileCoexistenceMonitor, createHostProfileHoldInput } from '../agent/profile-coexistence.ts';
import { holdHostCompanionProfile } from '../agent/companion-assembly.ts';
import { createInputQueue } from '../agent/input-queue.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { skillhubIpcBindings } from './skillhub.ts';

const digest = data => createHash('sha256').update(data).digest('hex');

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

const DESKTOP_PID = 4242;
/**
 * main.ts's hold path: a real input queue and hold notifier behind the production hold input and
 * coexistence monitor. The scan stub reports a desktop PID once `desktops` lists one.
 */
function hostCoexistence(t, desktops) {
  const queue = createInputQueue({ getMaker: () => ({}), hub: { publish() {} }, sent() {},
    readSession: async () => ({}), admitLocalRoute: async () => {} });
  t.after(() => queue.dispose());
  const holds = createProfileHoldNotifier();
  const monitor = createHostProfileCoexistenceMonitor({
    scan: async () => [...desktops], registryDir: 'unused', watch: () => ({ close() {} }),
    message: 'Fixture desktop uses this profile', isCurrent: () => true, log: { warn() {} },
    input: createHostProfileHoldInput({
      queue, hold: message => holdHostCompanionProfile(queue, message, () => {}),
      holds, afterHold() {}, mayRelease: async () => true,
    }),
    getPlugins: () => null, refreshPlugins: () => undefined, setState() {}, onInputReleased() {},
  });
  t.after(() => monitor.stop());
  return { queue, holds, monitor };
}

async function fixture(context, controls = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-skill-publish-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  let name = controls.userSkill ? 'renamed' : 'fixture';
  let absolutePath = path.join(controls.userSkill ? root : project, '.claude', 'skills', name);
  const original = '---\nname: ' + name + '\ndescription: publish fixture\n---\nhello';
  fs.mkdirSync(absolutePath, { recursive: true });
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(absolutePath, 'SKILL.md'), original);
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  let owner = { dataOwnerId: 'fixture-a', ownerGeneration: 1 };
  let windowOwner = owner;
  let held = false;
  let holdGeneration = 0;
  // The newest publication instance's recovery drain (createSkillhubPublication registers it).
  let drainRecovery = async () => {};
  const commits = [];
  const requests = [];
  const events = createEventHub();
  const desktops = [];
  const coexistence = controls.coexistence ? hostCoexistence(t, desktops) : null;
  const assertWritable = () => {
    if (controls.refuseNextWrite) {
      controls.refuseNextWrite = false;
      throw holdError('Fixture transient upload refusal');
    }
    if (held) throw holdError('Fixture profile hold');
    // As main.ts assertHostIpcWritable.
    const queueHold = coexistence?.queue.profileHoldReason();
    if (queueHold) throw holdError(queueHold);
  };
  const holdListeners = new Set();
  const enterHold = (notify = true) => {
    held = true; holdGeneration++;
    if (notify) for (const listener of [...holdListeners]) listener();
  };
  // Admission boundaries. Silent ones change state without the hold or session
  // events, so only the synchronous re-check at the fetch call can refuse them.
  const boundary = (mode, notify) => {
    if (mode === 'hold') enterHold(notify);
    if (mode === 'cycle') { enterHold(notify); held = false; holdGeneration++; }
    if (mode === 'owner') {
      owner = { dataOwnerId: 'fixture-b', ownerGeneration: 2 };
      if (notify) beginAppSessionBoundary()();
    }
  };
  const ossBytes = [];
  const requestsOf = (method, suffix) => requests.filter(([m, route]) => m === method && route.endsWith(suffix)).length;
  let authReads = 0;
  let deleted = false;
  const hub = createServer(async (req, res) => {
    const route = req.url;
    requests.push([req.method, route]);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const reply = (value, status = 200) => res.writeHead(status, {'content-type':'application/json'}).end(JSON.stringify(value));
    if (route.endsWith('/publish/init') && controls.bInit) {controls.bInit.resolve(); await controls.bRelease.promise;}
    if (route.endsWith('/publish/init') && commits.length === 1 && controls.pauseRetry) {
      controls.pauseRetry.started.resolve();
      await controls.pauseRetry.release.promise;
    }
    if (route.endsWith('/publish/init')) return reply({nextVersion:controls.nextVersion ?? '1.1.0', ossKey:'fixture-oss', uploadUrl:hubUrl + '/oss'});
    if (route === '/oss') {
      ossBytes.push(bytes.length);
      if (controls.duringPut === 'desktop') { desktops.push(DESKTOP_PID); await coexistence.monitor.scanNow(); }
      if (controls.duringPut) boundary(controls.duringPut, true);
      assert.equal(req.method,'PUT');
      assert.equal(req.headers.authorization,undefined);
      assert.equal(bytes.subarray(0,2).toString(),'PK');
      return res.writeHead(200).end();
    }
    if (route.endsWith('/publish/commit')) {
      commits.push(JSON.parse(bytes));
      if (controls.versionRace && commits.length === 1) {
        return reply({error:{code:'VERSION_RACE',message:'Synthetic competing release'}},409);
      }
      if (controls.dropCommit) return res.destroy();
      if (controls.holdCommit) enterHold();
      return reply({});
    }
    if (route.includes('/scan?')) return reply({status:'pending'});
    if (req.method === 'DELETE') {
      if (deleted) return reply({error:{code:'SKILL_NOT_FOUND'}},404);
      deleted = true;
      if (controls.deleteSeen) { controls.deleteSeen.resolve(); await controls.releaseDelete.promise; }
      if (controls.holdDelete) enterHold();
      return reply({deleted:true});
    }
    if (route.endsWith('/set-visibility')) {
      if (controls.dropVisibility) return res.destroy();
      if (controls.holdVisibility) enterHold();
      if (controls.acceptVisibility) return reply({ visibility: controls.visibilityResult ?? 'shared' });
      return reply({error:{code:'NOT_AUTHOR',message:'Synthetic denial'}},403);
    }
    assert.equal(req.method,'GET');
    const requestUrl = new URL(route, hubUrl);
    const managedPath = '/api/skills-hub/skills/' + name;
    if (controls.managementOnly && requestUrl.searchParams.has('scope')
      && [managedPath, managedPath + '/files'].includes(requestUrl.pathname)) {
      return reply({ error: { code: 'SKILL_NOT_FOUND' } }, 404);
    }
    if (controls.slowGet) {
      controls.slowGet.resolve();
      await controls.releaseGet?.promise;
    }
    if (deleted || controls.missing || controls.missingNames?.has(new URL(route, hubUrl).pathname.split('/')[4])) {
      return reply({error:{code:'SKILL_NOT_FOUND'}},404);
    }
    if (route.includes('/files?')) {
      if (controls.historyUnavailable) return reply({error:{code:'VERSION_NOT_FOUND'}},404);
      const md='---\nname: renamed\ndescription: publish fixture\nversion: 1.1.0\n---\nhello\n';
      const files = [{path:'SKILL.md',size:Buffer.byteLength(md),sha256:digest(controls.historyMismatch ? 'different upload' : md),language:'markdown',truncated:false}];
      for (const [file, contents] of controls.extraFiles ?? []) {
        files.push({ path: file, size: Buffer.byteLength(contents), sha256: digest(contents), language: 'text', truncated: false });
      }
      return reply({slug:name,version:'1.1.0',files});
    }
    return reply({slug:name,version:controls.hubVersion ?? '1.1.0',pendingVersion:controls.pendingVersion,
      moderationStatus:controls.moderationStatus,visibility:Object.hasOwn(controls, 'publishedVisibility') ? controls.publishedVisibility : 'public',
      visibilityReview:controls.visibilityReview,owner:{slug:controls.hubAuthor ?? 'fixture-author',name:'Fixture'},isMine:true});
  });
  const hubUrl = await listen(t, hub);
  const logs = [];
  const bindings = () => skillhubIpcBindings({ skillhub: {
    getMaker: () => ({ listCustomizations: async () => {
      const pause = controls.pauseScan;
      if (pause) { pause.started.resolve(); await pause.release.promise; }
      return { errors: [], items: controls.omitSkill ? [] : [
        { kind: 'skill', engine: 'claude-code', scope: controls.userSkill ? 'user' : 'project', name, absolutePath,
          mdPath: path.join(absolutePath, 'SKILL.md'), ...(controls.userSkill ? {} : { workingDir: project }) },
      ] };
    } }),
    getProjectRoots: async () => controls.userSkill ? [] : [project],
    getProjectRootsSync: () => controls.userSkill ? [] : [project],
    getManagedSkillRoots: () => [], getBuiltInSkills: () => [],
    isOwnerBoundaryPending: () => false, isOwnerCurrent: stamp =>
      stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration,
    assertWritable, profileHoldGeneration: () => holdGeneration + (coexistence?.queue.profileHoldGeneration() ?? 0),
    onUsageRefreshed() {}, onLocalStateChanged() {},
    publication: {
      owner: () => ({ id: owner.dataOwnerId, authorId: 'fixture-author' }),
      canPublish: () => true, policy: () => ({ canWrite: true, allowedVisibilities: ['PUBLIC', 'PRIVATE', 'DEPARTMENT_SCOPED'] }),
      onProfileHold: coexistence?.holds.subscribe
        ?? (listener => { holdListeners.add(listener); return () => { holdListeners.delete(listener); }; }),
      upload: controls.productionUpload
        // The production port over the real guarded transport; the test only
        // admits this exact loopback object URL.
        ? createSkillhubPackageUpload(async (url, init, beforeDispatch, approval, gate) => {
          assert.equal(url, hubUrl + '/oss'); assert.equal(approval, undefined);
          try {
            const sent = await hostOutbound.guardedOutboundFetch(url, init, () => {
              beforeDispatch();
              if (controls.atAdmission) queueMicrotask(() => boundary(controls.atAdmission, false));
              if (controls.refuseUploadOnce) queueMicrotask(() => { controls.refuseNextWrite = true; });
            }, { targetUrl: url, allowHttp: true, allowPrivateNetwork: true }, gate);
            controls.transport = 'response';
            return sent;
          } catch (error) { controls.transport = error?.name ?? 'error'; throw error; }
        }, assertWritable)
        : (url, init, check) => { check(); assert.ok(url.startsWith(hubUrl + '/')); return fetch(url, init); },
      pollIntervalMs: 5,
      registerRecoveryDrain(drain) { drainRecovery = drain; },
      onProgress(ownerStamp, payload) {
        events.publish({ type: 'plugin_push', channel: SKILLHUB_PUBLISH_PROGRESS, ownerStamp, payload });
      },
    },
    fetch: createSkillhubMarketFetcher(createHostServerApi({
        token: () => { if (++authReads === controls.holdOnToken) queueMicrotask(enterHold); return 'synthetic'; },
        locale: ()=>'en',refresh: async()=>false,invalidate:async()=>{}
      }),()=>hubUrl),
  } });
  const newRoute = () => createHostIpcRoute({
    instanceId: 'fixture-host', readOwnerStamp: () => owner,
    entries: SKILLHUB_IPC, bindings: bindings(), assertWritable, log: event => logs.push(event),
  });
  let route = newRoute();
  const ipcRoute = { manifest: () => route.manifest(), handle: args => {
    const result = route.handle(args);
    if (args.channel === 'skillhub:publish') controls.publishEntered?.resolve();
    return result;
  } };
  const token = 'fixture-local-token';
  const server = createHostServer({ instanceId: 'fixture-host', token, isOwnerReady: () => true,
    probe: () => ({}), ipcRoute, events, getAuthState: () => ({ ...owner, canEnterApp: true }) });
  const baseUrl = await listen(t, server);
  const proxy = createHostIpcProxy({ instanceId: 'fixture-host', token, baseUrl, readOwner: () => ({ ...windowOwner, canEnterApp: true }),
    applyAuthState: state => { windowOwner = state; } });
  const document = { id: 'original-document', signal: new AbortController().signal };
  const invoke = (channel, args = [], caller = document) => proxy.invoke(findHostIpcEntry('skillhub:' + channel), args, caller);
  const scan = (caller = document) => invoke('scan', [{ projects: controls.userSkill ? [] : [{ projectRoot: project, hash: 'fixture' }] }], caller);
  const publish = (version = '1.1.0', caller = document) => invoke('publish', [{
    name, absolutePath, version, isFirstPublish: true, visibility: controls.publishVisibility ?? 'PUBLIC',
  }], caller);

  const work = path.join(profile,'owners',digest(owner.dataOwnerId).slice(0,20),'skillhub-publications');
  const stages = () => fs.existsSync(work) ? fs.readdirSync(work).sort() : [];
  // A scan waits at most 100 ms for recovery. Join the old instance's recovery before replacing it
  // (two instances would recover the same receipt), and the new one's before the caller looks,
  // unless the test holds that recovery on purpose (join=false).
  async function resetRoute(runScan=true, join=true) {
    await drainRecovery();
    held=false; holdGeneration++; route=newRoute();
    if (!runScan) return;
    const result = await scan();
    if (join) await drainRecovery();
    return result;
  }
  await scan();
  if (!controls.userSkill) {
    const renamed = await invoke('rename-local',[{absolutePath,newName:'renamed'}]);
    assert.equal(renamed.success,true);
    name='renamed'; absolutePath=renamed.newAbsolutePath;
  }
  return {profile, name, absolutePath, owner, work, stages, scan, publish, invoke, resetRoute, drain: () => drainRecovery(), commits, requests, requestsOf, held:()=>held, ossBytes,
    queueHeld: () => coexistence?.queue.isHeldForDesktop() ?? false};
}
const capture = promise => promise.catch(error => ({code:error.code,message:error.message}));
test('a user Skill publishes and reconciles after a hold without a project', { timeout: 5000 }, async t => {
  const fixtureState = await fixture(t, { userSkill: true, holdCommit: true });
  assert.equal((await fixtureState.publish()).success, true);
  assert.equal(fixtureState.held(), true);
  assert.equal(fixtureState.stages().length, 1);
  assert.equal(await registry.getInstall(fixtureState.name, fixtureState.absolutePath), null);

  assert.equal((await fixtureState.resetRoute()).success, true);
  for (let attempt = 0; attempt < 10000 && fixtureState.stages().length; attempt++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(fixtureState.stages().length, 0);
  assert.equal((await registry.getInstall(fixtureState.name, fixtureState.absolutePath))?.version, '1.1.0');
  assert.match(fs.readFileSync(path.join(fixtureState.absolutePath, 'SKILL.md'), 'utf8'), /^version: 1.1.0$/m);
  assert.equal(fixtureState.commits.length, 1);
});

test('publishing after rename waits for the refresh already in progress', { timeout: 5000 }, async t => {
  const controls = { publishEntered: Promise.withResolvers() };
  const fixtureState = await fixture(t, controls);
  const pause = controls.pauseScan = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  t.after(pause.release.resolve);
  const refresh = fixtureState.scan();
  await pause.started.promise;
  const publishing = capture(fixtureState.publish());
  await controls.publishEntered.promise;
  pause.release.resolve();
  assert.equal((await refresh).success, true);
  assert.equal((await publishing).success, true);
  assert.equal(fixtureState.commits.length, 1);
});

for (const [mode, title] of [
  ['pending', 'an unchanged pending refresh does not interrupt publication'],
  ['completed', 'a completed refresh that confirms the grant does not interrupt publication'],
  ['omitted', 'a completed refresh that drops a grant stops publication'],
]) {
  test(title, { timeout: 5000 }, async t => {
    const controls = { bInit: Promise.withResolvers(), bRelease: Promise.withResolvers() };
    const fixtureState = await fixture(t, controls);
    t.after(controls.bRelease.resolve);
    const publishing = capture(fixtureState.publish());
    await controls.bInit.promise;
    controls.omitSkill = mode === 'omitted';
    const pause = controls.pauseScan = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    t.after(pause.release.resolve);
    const refresh = fixtureState.scan();
    await pause.started.promise;
    if (mode !== 'pending') {
      pause.release.resolve();
      assert.equal((await refresh).success, true);
    }
    controls.bRelease.resolve();
    const result = await publishing;
    pause.release.resolve();
    assert.equal((await refresh).success, true);
    if (mode === 'omitted') assert.notEqual(result.success, true);
    else assert.equal(result.success, true);
    assert.equal(fixtureState.commits.length, mode === 'omitted' ? 0 : 1);
  });
}
for (const [operation,token] of [['commit',2],['DELETE',1]]) {
  test('P1-1 '+operation+' at actual dispatch', async t=>{
    const f=await fixture(t,{holdOnToken:token});
    const result=await capture(operation==='commit'?f.publish():f.invoke('delete-published',[{name:f.name}],null));
    const count=operation==='commit'?f.commits.length:f.requests.filter(([m])=>m==='DELETE').length;
    console.log('dispatch',operation,{result,count,held:f.held(),stages:f.stages().length});
    assert.equal(f.held(),true); assert.notEqual(result.success,true); assert.equal(count,0);
  });
}
const row=(authorId,version)=>({authorId,version,folderHash:(version==='2.0.0'?'b':'a').repeat(64),installedAt:1,updatedAt:1,origin:'published'});
test('a newer registry entry keeps its snapshot and local file when an old receipt is reconciled', { timeout: 5000 }, async t => {
  const controls = { holdCommit: true };
  const f = await fixture(t, controls);
  const liveMd = path.join(f.absolutePath, 'SKILL.md');
  const oldContent = fs.readFileSync(liveMd, 'utf8');
  await registry.addInstall(f.name, f.absolutePath, row('base', '1.0.0'));
  await writeSnapshot(f.absolutePath, f.name, f.owner.dataOwnerId);
  const snapshot = path.join(getSnapshotPath(f.name, f.owner.dataOwnerId), 'SKILL.md');
  assert.equal((await f.publish()).success, true);
  controls.slowGet = Promise.withResolvers();
  controls.releaseGet = Promise.withResolvers();
  t.after(controls.releaseGet.resolve);
  const refresh = f.resetRoute();
  await controls.slowGet.promise;
  await registry.updateInstall(f.name, f.absolutePath, row('b-author', '2.0.0'));
  controls.releaseGet.resolve();
  assert.equal((await refresh).success, true);
  assert.equal((await registry.getInstall(f.name, f.absolutePath)).version, '2.0.0');
  assert.equal(fs.readFileSync(snapshot, 'utf8'), oldContent);
  assert.equal(fs.readFileSync(liveMd, 'utf8'), oldContent);
  assert.equal(f.stages().length, 0);
});
test('delete and publish cannot dispatch in parallel for one owner', { timeout: 5000 }, async t => {
  const controls = { deleteSeen: Promise.withResolvers(), releaseDelete: Promise.withResolvers(),
    bInit: Promise.withResolvers(), bRelease: Promise.withResolvers() };
  t.after(controls.releaseDelete.resolve);
  t.after(controls.bRelease.resolve);
  const f = await fixture(t, controls);
  const remove = () => f.invoke('delete-published', [{ name: f.name }], null);
  const deleting = capture(remove());
  await controls.deleteSeen.promise;
  const blocked = await capture(f.publish());
  assert.equal(blocked.errorCode, 'PUBLISH_BUSY');
  assert.equal(f.requestsOf('POST', '/publish/init'), 0);
  assert.deepEqual(f.stages(), []);
  controls.releaseDelete.resolve();
  assert.equal((await deleting).success, true);

  const publishing = capture(f.publish());
  await controls.bInit.promise;
  assert.equal((await capture(remove())).code, 'PRECONDITION_FAILED');
  assert.equal(f.requestsOf('DELETE', '/skills/' + f.name), 1);
  controls.bRelease.resolve();
  assert.equal((await publishing).success, true);
  assert.equal(f.commits.length, 1);
  assert.deepEqual(f.stages(), []);
});
test('client mode refuses destructive publication commands without dispatching', async t => {
  const f=await fixture(t,{});
  assert.equal((await f.publish()).success,true);
  const before=f.stages();
  const deleted=await capture(f.invoke('delete-published',[{name:f.name}]));
  assert.equal(deleted.code,'UNSUPPORTED_CAPABILITY');
  assert.equal(f.requests.filter(([m])=>m==='DELETE').length,0,'a refused client command must not dispatch');
  assert.deepEqual(f.stages(),before,'the receipt is untouched');
  const visibility=await capture(f.invoke('set-published-visibility',[{name:f.name,visibility:'private'}]));
  assert.equal(visibility.code,'UNSUPPORTED_CAPABILITY');
  assert.equal(f.requests.filter(([m])=>m==='PATCH').length,0);
});

async function probeExits(f) {
  const result=[];
  for(let i=0;i<2;i++){
    const scan=await f.resetRoute(); assert.equal(scan.success,true);
    const cancelled=await capture(f.invoke('cancel-publish'));
    const receipts=f.stages().length;
    const retry=receipts ? await capture(f.publish()) : undefined;
    result.push({cancelled:cancelled?.success, retry:retry?.code??retry?.success, receipts});
  }
  return result;
}
test('P1-4(b) delete acknowledgement crossing hold keeps history after rebuild',async t=>{
  const controls={holdCommit:true,holdDelete:true};
  const f=await fixture(t,controls);
  assert.equal((await f.publish()).success,true);
  await f.resetRoute(false);
  const before=f.stages(); assert.equal(before.length,1);
  const ack=await capture(f.invoke('delete-published',[{name:f.name}],null));
  assert.equal(ack.success,true);
  assert.equal(f.held(),true);
  const dispatched=f.requestsOf('DELETE','/skills/'+f.name);
  assert.equal(dispatched,1,'the acknowledged DELETE is dispatched once');
  const exits=await probeExits(f);
  // cancel only aborts the publication in flight; the acknowledged receipt is history.
  assert.deepEqual(f.stages(),before,'cancel must keep the historical receipt');
  assert.equal(f.requestsOf('DELETE','/skills/'+f.name),dispatched,'rebuild must not replay DELETE');
  assert.equal(exits[0].retry,'REMOTE_RESULT_UNKNOWN','an unresolved receipt still reserves the name');
  const retry=await capture(f.invoke('delete-published',[{name:f.name}],null));
  assert.equal(retry.errorCode,'SKILL_NOT_FOUND');
  assert.equal(f.requestsOf('DELETE','/skills/'+f.name),dispatched+1,'only the explicit retry dispatches');
  console.log('cross-hold delete',{ack,exits,retry,commits:f.commits.length,requests:f.requests});
});
test('P1-4(b) visibility rejection crossing hold keeps history after rebuild',async t=>{
  const controls={holdVisibility:true};
  const f=await fixture(t,controls);
  const ack=await capture(f.invoke('set-published-visibility',[{name:f.name,visibility:'shared'}],null));
  assert.equal(ack.success,false); assert.equal(ack.errorCode,'NOT_AUTHOR');
  assert.equal(f.held(),true);
  const before=f.stages(); assert.equal(before.length,1);
  const dispatched=f.requestsOf('POST','/set-visibility'); assert.equal(dispatched,1);
  const exits=await probeExits(f);
  // The terminal write was refused by the hold; cancel must not erase the receipt.
  assert.deepEqual(f.stages(),before,'cancel keeps the historical receipt');
  assert.equal(f.requestsOf('POST','/set-visibility'),dispatched,'rebuild must not replay the rejected write');
  assert.equal(exits[0].retry,'REMOTE_RESULT_UNKNOWN','an unresolved receipt still reserves the name');
  const retry=await capture(f.invoke('set-published-visibility',[{name:f.name,visibility:'shared'}],null));
  assert.equal(retry.code,'REMOTE_RESULT_UNKNOWN');
  console.log('cross-hold visibility',{ack,exits,retry,commits:f.commits.length,requests:f.requests});
});

test('an unsent visibility update is cleared after a hold and can be retried', { timeout: 5000 }, async t => {
  const fixtureState = await fixture(t, { holdOnToken: 1, acceptVisibility: true });
  const change = () => fixtureState.invoke('set-published-visibility', [{ name: fixtureState.name, visibility: 'shared' }], null);
  assert.equal((await capture(change())).code, 'PRECONDITION_FAILED');
  assert.equal(fixtureState.held(), true);
  assert.equal(fixtureState.stages().length, 1);
  assert.equal(fixtureState.requestsOf('POST', '/set-visibility'), 0);

  assert.equal((await fixtureState.resetRoute()).success, true);
  assert.deepEqual(fixtureState.requests, []);
  assert.equal(fixtureState.stages().length, 0);
  assert.equal((await change()).success, true);
  assert.equal(fixtureState.requestsOf('POST', '/set-visibility'), 1);
  assert.equal(fixtureState.stages().length, 0);
});

test('an unacknowledged visibility update is not sent again after rebuilding', { timeout: 5000 }, async t => {
  const fixtureState = await fixture(t, { dropVisibility: true });
  const change = () => fixtureState.invoke('set-published-visibility', [{ name: fixtureState.name, visibility: 'shared' }], null);
  assert.notEqual((await capture(change())).success, true);
  assert.equal(fixtureState.requestsOf('POST', '/set-visibility'), 1);
  assert.equal((await fixtureState.resetRoute()).success, true);
  assert.equal((await capture(change())).code, 'REMOTE_RESULT_UNKNOWN');
  assert.equal(fixtureState.requestsOf('POST', '/set-visibility'), 1);
  assert.equal(fixtureState.stages().length, 1);
});
for (const state of ['rejected', 'rejected after scope moved', 'rejected without current visibility', 'pending', 'unknown']) {
  test('unacknowledged public visibility settles according to review state: ' + state, { timeout: 5000 }, async t => {
    const controls = { dropVisibility: true, publishedVisibility: 'shared' };
    const f = await fixture(t, controls);
    await registry.addInstall(f.name, f.absolutePath, { ...row('fixture-author', '1.0.0'), catalogScope: 'team' });
    const before = await registry.getInstall(f.name, f.absolutePath);
    const changeVisibility = visibility => f.invoke('set-published-visibility', [{
      name: f.name, visibility, previousCatalogScope: 'team',
    }], null);
    assert.notEqual((await capture(changeVisibility('public'))).success, true);
    assert.equal(f.stages().length, 1);
    assert.equal(f.requestsOf('POST', '/set-visibility'), 1);

    if (state !== 'unknown') controls.visibilityReview = { requestedVisibility: 'public', status: state === 'pending' ? 'pending' : 'rejected' };
    if (state === 'rejected after scope moved') controls.publishedVisibility = 'private';
    if (state === 'rejected without current visibility') controls.publishedVisibility = undefined;
    const requestsBefore = f.requests.length;
    assert.equal((await f.resetRoute()).success, true);
    assert.ok(f.requests.slice(requestsBefore).every(([method]) => method === 'GET'));
    assert.equal(f.requestsOf('POST', '/set-visibility'), 1);
    const after = await registry.getInstall(f.name, f.absolutePath);
    if (state === 'pending' || state === 'rejected after scope moved') {
      assert.deepEqual(f.stages(), []);
      assert.equal(after?.catalogScope, undefined);
    } else {
      assert.deepEqual(after, before);
      if (state === 'rejected') {
        assert.deepEqual(f.stages(), []);
        controls.dropVisibility = false;
        controls.acceptVisibility = true;
        controls.visibilityResult = 'private';
        assert.equal((await changeVisibility('private')).success, true);
        assert.equal(f.requestsOf('POST', '/set-visibility'), 2);
      } else {
        assert.equal(f.stages().length, 1);
        assert.equal((await capture(changeVisibility('private'))).code, 'REMOTE_RESULT_UNKNOWN');
        assert.equal(f.requestsOf('POST', '/set-visibility'), 1);
      }
    }
  });
}

test('shared visibility recovers from the management view without touching other installs', { timeout: 5000 }, async t => {
  const controls = { dropVisibility: true, managementOnly: true, publishedVisibility: 'shared', hubAuthor: 'hub-team' };
  const f = await fixture(t, controls);
  const installs = [
    [f.absolutePath, 'fixture-author', undefined],
    [f.absolutePath + '-canonical', 'hub-team', undefined],
    [f.absolutePath + '-unrelated', 'other-author', undefined],
    [f.absolutePath + '-moved', 'fixture-author', 'market'],
  ];
  for (const [installPath, author, catalogScope] of installs) {
    await registry.addInstall(f.name, installPath, { ...row(author, '1.0.0'), catalogScope });
  }
  assert.notEqual((await capture(f.invoke('set-published-visibility', [{ name: f.name, visibility: 'shared' }], null))).success, true);
  assert.equal(f.stages().length, 1);

  assert.equal((await f.resetRoute()).success, true);
  assert.deepEqual(f.stages(), []);
  for (const [installPath, author, scope] of installs) {
    const installed = await registry.getInstall(f.name, installPath);
    assert.equal(installed?.authorId, author);
    assert.equal(installed?.catalogScope, author !== 'other-author' && scope === undefined ? 'team' : scope);
  }
  assert.equal(f.requestsOf('POST', '/set-visibility'), 1);
});

test('team publication recovers a pending version from the management view and records its team catalog', { timeout: 5000 }, async t => {
  const f = await fixture(t, { holdCommit: true, managementOnly: true, publishVisibility: 'DEPARTMENT_SCOPED',
    hubVersion: '1.0.0', pendingVersion: { version: '1.1.0', status: 'pending' } });
  assert.equal((await f.publish()).success, true);
  assert.equal(f.stages().length, 1);

  const before = f.requests.length;
  assert.equal((await f.resetRoute()).success, true);
  assert.deepEqual(f.stages(), []);
  const installed = await registry.getInstall(f.name, f.absolutePath);
  assert.equal(installed?.version, '1.1.0');
  assert.equal(installed?.catalogScope, 'team');
  const recoveryRequests = f.requests.slice(before);
  const managedPath = '/api/skills-hub/skills/' + f.name;
  assert.ok(recoveryRequests.every(([method]) => method === 'GET'));
  assert.deepEqual(recoveryRequests.map(([, route]) => route.split('?')[0])
    .filter(route => route === managedPath || route === managedPath + '/files'), [managedPath, managedPath + '/files']);
  assert.equal(f.commits.length, 1);
});

test('pre-commit writes run before the receipt exists and the publication still succeeds',async t=>{
  const controls={bInit:Promise.withResolvers(),bRelease:Promise.withResolvers()};
  const f=await fixture(t,controls);
  const publishing=capture(f.publish());
  const first=await Promise.race([
    publishing.then(result=>({result})),
    controls.bInit.promise.then(()=>({initialized:true})),
  ]);
  assert.equal(first.result,undefined,'the publication must reach its first write before any receipt');
  const stage=f.stages(); assert.equal(stage.length,1);
  assert.equal(fs.existsSync(path.join(f.work,stage[0],'publication.json')),false,
    'the receipt is written only at beforeCommit');
  controls.bRelease.resolve();
  const result=await publishing;
  console.log('pre-commit',{result,commits:f.commits.length});
  assert.equal(result.success,true);
  assert.equal(f.commits.length,1,'uploads before beforeCommit do not need a receipt');
});

for (const restart of [false, true]) {
  test('a rejected commit is terminal before retry init, restart=' + restart, { timeout: 5000 }, async t => {
    const pauseRetry = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    const controls = { versionRace: true, pauseRetry, historyMismatch: true };
    const fixtureState = await fixture(t, controls);
    const publishing = capture(fixtureState.publish());
    let result;
    try {
      await Promise.race([pauseRetry.started.promise, publishing.then(value => assert.fail(JSON.stringify(value)))]);
      assert.equal(fixtureState.commits.length, 1);
      const [stage] = fixtureState.stages();
      const receipt = JSON.parse(fs.readFileSync(path.join(fixtureState.work, stage, 'publication.json'), 'utf8'));
      assert.equal(receipt.terminal, 'rejected');
      if (restart) {
        assert.equal((await fixtureState.resetRoute()).success, true);
        assert.deepEqual(fixtureState.stages(), []);
        assert.equal(fixtureState.requestsOf('GET', '/files?version=1.1.0&includeHashes=1'), 0);
      }
    } finally {
      pauseRetry.release.resolve();
      result = await publishing;
    }
    assert.equal(result.success === true, !restart);
    assert.equal(fixtureState.commits.length, restart ? 1 : 2);
    assert.deepEqual(fixtureState.stages(), []);
  });
}

test('commit is not dispatched when the receipt disappears after beforeCommit',async t=>{
  const f=await fixture(t,{});
  const rename=fs.renameSync;
  let armed=false;
  fs.renameSync=function(from,to,...rest){
    const result=rename.call(this,from,to,...rest);
    if(!armed && typeof to==='string' && to.endsWith('publication.json') && String(from).includes('.cindy-')){
      armed=true; fs.rmSync(to,{force:true});
    }
    return result;
  };
  try {
    const result=await capture(f.publish());
    console.log('lost receipt',{result,commits:f.commits.length,requests:f.requests});
    assert.equal(result.errorCode,'INTERNAL');
    assert.equal(f.commits.length,0,'the commit must not be dispatched without its receipt');
    assert.equal(f.requestsOf('POST','/publish/commit'),0);
  } finally {fs.renameSync=rename;}
});
test('P2-2 two scans join one pair of reads while the proof is blocked', {timeout:30000}, async t=>{
  const controls={holdCommit:true}; const f=await fixture(t,controls);
  assert.equal((await f.publish()).success,true);
  controls.slowGet=Promise.withResolvers(); controls.releaseGet=Promise.withResolvers();
  const first=f.resetRoute(true, false); await controls.slowGet.promise;
  const second=f.scan({ id: 'second-document', signal: new AbortController().signal });
  const samples=await Promise.all([first,second]);
  // Both foreground scans returned while releaseGet is still unresolved: that is
  // the latency bound, observed through the latch instead of a wall clock.
  controls.releaseGet.resolve();
  // Let the deferred recovery flight finish without a real-time wait.
  for(let i=0;i<10000 && f.stages().length;i++) await new Promise(resolve=>setImmediate(resolve));
  const reads=f.requests.filter(([m,r])=>m==='GET' && !r.includes('/scan?'));
  console.log('foreground',{reads,receipts:f.stages().length,commits:f.commits.length});
  for(const scan of samples) assert.equal(scan.success,true);
  assert.equal(reads.length,2,'two scans share one info+files proof');
  assert.equal(f.stages().length,0);
  assert.equal(f.commits.length,1);
});
test('P1-3 initially absent row acquires a successor while held',async t=>{
  const controls={holdCommit:true}; const f=await fixture(t,controls);
  assert.equal((await f.publish()).success,true);controls.holdCommit=false;
  await registry.addInstall(f.name,f.absolutePath,row('b-author','2.0.0'));
  await f.resetRoute(); const final=await registry.getInstall(f.name,f.absolutePath);
  const exits=await probeExits(f);
  console.log('missing baseline',{exits,version:final.version,author:final.authorId,commits:f.commits.length});
  assert.equal(final.version,'2.0.0');assert.equal(exits[0].receipts,0,'reconcile must retire superseded receipt');
  assert.equal(fs.existsSync(getSnapshotPath(f.name, f.owner.dataOwnerId)), false);
});

test('a confirmed publication keeps its receipt until the original source returns', { timeout: 5000 }, async t => {
  const controls = { holdCommit: true };
  const f = await fixture(t, controls);
  assert.equal((await f.publish()).success, true);
  assert.equal(f.stages().length, 1);
  const [stage] = f.stages();
  const moved = f.absolutePath + '-moved';
  fs.renameSync(f.absolutePath, moved);
  assert.equal((await f.resetRoute()).success, true);
  assert.deepEqual(f.stages(), [stage]);
  assert.equal(await registry.getInstall(f.name, f.absolutePath), null);
  assert.equal(f.commits.length, 1);
  assert.equal(fs.existsSync(getSnapshotPath(f.name, f.owner.dataOwnerId)), false);
  assert.doesNotMatch(fs.readFileSync(path.join(moved, 'SKILL.md'), 'utf8'), /^version:/m);

  fs.renameSync(moved, f.absolutePath);
  const requestsBefore = f.requests.length;
  assert.equal((await f.resetRoute()).success, true);
  assert.deepEqual(f.stages(), []);
  assert.equal((await registry.getInstall(f.name, f.absolutePath))?.version, '1.1.0');
  assert.match(fs.readFileSync(path.join(getSnapshotPath(f.name, f.owner.dataOwnerId), 'SKILL.md'), 'utf8'), /^version: 1\.1\.0$/m);
  assert.ok(f.requests.slice(requestsBefore).every(([method]) => method === 'GET'));
  assert.equal(f.commits.length, 1);
});

test('successful publication records published origin for a previously installed Skill', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await registry.addInstall(f.name, f.absolutePath, { ...row('fixture-author', '1.0.0'), origin: 'installed' });
  assert.equal((await f.publish()).success, true);
  const saved = await registry.getInstall(f.name, f.absolutePath);
  assert.equal(saved?.origin, 'published');
  assert.equal(saved?.version, '1.1.0');
  assert.equal(saved?.installedAt, 1);
  assert.deepEqual(f.stages(), []);
});

test('source removal immediately after the registry write does not interrupt the snapshot', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const moved = f.absolutePath + '-moved';
  const registryPath = path.join(f.profile, 'skillhub', 'manifests', f.name + '.json');
  const rename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (from, to) => {
    const result = rename(from, to);
    if (to === registryPath) rename(f.absolutePath, moved);
    return result;
  });
  try {
    assert.equal((await f.publish()).success, true);
  } finally {
    stub.mock.restore();
  }
  assert.equal(fs.existsSync(f.absolutePath), false);
  assert.equal((await registry.getInstall(f.name, f.absolutePath))?.version, '1.1.0');
  const snapshot = getSnapshotPath(f.name, f.owner.dataOwnerId);
  assert.match(fs.readFileSync(path.join(snapshot, 'SKILL.md'), 'utf8'), /^version: 1\.1\.0$/m);
  assert.doesNotMatch(fs.readFileSync(path.join(moved, 'SKILL.md'), 'utf8'), /^version:/m);
  assert.deepEqual(f.stages(), []);
  assert.equal(f.commits.length, 1);
});

for (const state of ['current', 'superseded', 'newer baseline', 'rejected']) {
  test('recovery after the registry write, with no source and a ' + state + ' publication', { timeout: 5000 }, async t => {
    const controls = {};
    const f = await fixture(t, controls);
    const snapshot = getSnapshotPath(f.name, f.owner.dataOwnerId);
    const rename = fs.renameSync;
    const stub = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === snapshot) throw Object.assign(new Error('Fixture snapshot I/O failure'), { code: 'EIO' });
      return rename(from, to);
    });
    try {
      assert.equal((await f.publish()).success, true);
    } finally {
      stub.mock.restore();
    }
    assert.equal(f.stages().length, 1);
    assert.equal(fs.existsSync(snapshot), false);
    const applied = await registry.getInstall(f.name, f.absolutePath);
    assert.equal(applied?.origin, 'published');
    assert.equal(applied?.version, '1.1.0');

    fs.renameSync(f.absolutePath, f.absolutePath + '-moved');
    if (state === 'rejected') {
      controls.hubVersion = '1.0.0';
      controls.pendingVersion = { version: '1.1.0', status: 'rejected' };
    } else if (state !== 'current') {
      controls.hubVersion = '1.2.0';
    }
    const snapshotMd = path.join(snapshot, 'SKILL.md');
    if (state === 'newer baseline') {
      fs.mkdirSync(snapshot, { recursive: true });
      fs.writeFileSync(snapshotMd, 'version: 1.2.0\n');
    }
    assert.equal((await f.resetRoute()).success, true);
    assert.deepEqual(f.stages(), []);
    assert.deepEqual(await registry.getInstall(f.name, f.absolutePath), applied);
    assert.match(fs.readFileSync(snapshotMd, 'utf8'), state === 'newer baseline' ? /^version: 1\.2\.0$/m : /^version: 1\.1\.0$/m);
    assert.equal(f.commits.length, 1);
  });
}

for (const unreadable of ['baseline root', 'newer baseline subdirectory']) {
  test('superseded recovery retains the receipt when it cannot read the ' + unreadable, { timeout: 5000 }, async t => {
    const controls = {};
    const f = await fixture(t, controls);
    const snapshot = getSnapshotPath(f.name, f.owner.dataOwnerId);
    const snapshotMd = path.join(snapshot, 'SKILL.md');
    const original = fs.readFileSync(path.join(f.absolutePath, 'SKILL.md'), 'utf8');
    await registry.addInstall(f.name, f.absolutePath, {
      ...row('fixture-author', '1.0.0'), folderHash: digest('SKILL.md:' + digest(original)),
    });
    fs.mkdirSync(snapshot, { recursive: true });
    fs.writeFileSync(snapshotMd, original);

    const rename = fs.renameSync;
    const stub = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === snapshot && path.basename(from) === 'next-snapshot') throw Object.assign(new Error('Fixture snapshot I/O failure'), { code: 'EIO' });
      return rename(from, to);
    });
    try {
      assert.equal((await f.publish()).success, true);
    } finally {
      stub.mock.restore();
    }
    const applied = await registry.getInstall(f.name, f.absolutePath);
    assert.equal(applied?.version, '1.1.0');
    const stages = f.stages();
    assert.equal(stages.length, 1);
    const newer = unreadable === 'newer baseline subdirectory';
    const unreadableDir = newer ? path.join(snapshot, 'reference') : snapshot;
    const newerFile = path.join(unreadableDir, 'notes.md');
    if (newer) {
      fs.mkdirSync(unreadableDir);
      fs.writeFileSync(newerFile, 'newer baseline');
    }
    controls.hubVersion = '1.2.0';

    const readdir = fs.promises.readdir;
    const readFailure = t.mock.method(fs.promises, 'readdir', async (dir, options) => {
      if (dir === unreadableDir) throw Object.assign(new Error('Fixture directory read failure'), { code: 'EIO' });
      return readdir(dir, options);
    });
    const requestsBefore = f.requests.length;
    try {
      assert.equal((await f.resetRoute()).success, true);
      assert.deepEqual(f.stages(), stages);
      assert.equal(fs.readFileSync(snapshotMd, 'utf8'), original);
    } finally {
      readFailure.mock.restore();
    }

    assert.equal((await f.resetRoute()).success, true);
    assert.deepEqual(f.stages(), []);
    assert.deepEqual(await registry.getInstall(f.name, f.absolutePath), applied);
    if (newer) {
      assert.equal(fs.readFileSync(newerFile, 'utf8'), 'newer baseline');
      assert.equal(fs.readFileSync(snapshotMd, 'utf8'), original);
    } else {
      assert.match(fs.readFileSync(snapshotMd, 'utf8'), /^version: 1\.1\.0$/m);
    }
    assert.ok(f.requests.slice(requestsBefore).every(([method]) => method === 'GET'));
    assert.equal(f.commits.length, 1);
  });
}

for (const holdCommit of [false, true]) {
  test('a long package path finalizes ' + (holdCommit ? 'after a hold' : 'immediately'), { timeout: 5000 }, async t => {
    const longPath = [...Array(3).fill('nested'.repeat(30)), 'README.txt'].join('/');
    const contents = 'publishable file outside the diff UI path limit';
    const controls = { holdCommit, extraFiles: [[longPath, contents]] };
    const f = await fixture(t, controls);
    const source = path.join(f.absolutePath, longPath);
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, contents);

    assert.equal((await f.publish()).success, true);
    if (holdCommit) {
      assert.equal(f.stages().length, 1);
      assert.equal((await f.resetRoute()).success, true);
    }
    assert.deepEqual(f.stages(), []);
    assert.equal((await registry.getInstall(f.name, f.absolutePath))?.version, '1.1.0');
    assert.equal(fs.readFileSync(path.join(getSnapshotPath(f.name, f.owner.dataOwnerId), longPath), 'utf8'), contents);
    assert.equal(f.commits.length, 1);
  });
}

test('recovery gives an untried receipt priority over entries whose cooldown has elapsed', { timeout: 5000 }, async t => {
  const missingNames = new Set(['missing-one', 'missing-two']);
  const f = await fixture(t, { holdCommit: true, missingNames });
  assert.equal((await f.publish()).success, true);
  const [stage] = f.stages();
  const recoverable = path.join(f.work, 'publish-zzzz');
  fs.renameSync(path.join(f.work, stage), recoverable);
  const receipt = JSON.parse(fs.readFileSync(path.join(recoverable, 'publication.json'), 'utf8'));
  for (const name of missingNames) {
    const stageDir = path.join(f.work, 'publish-' + name.replace('-', ''));
    fs.mkdirSync(stageDir);
    fs.writeFileSync(path.join(stageDir, 'publication.json'), JSON.stringify({ ...receipt, name }));
  }
  const readdir = fs.readdirSync;
  const now = Date.now;
  let elapsed = 0;
  const clock = t.mock.method(Date, 'now', () => now() + elapsed);
  const order = t.mock.method(fs, 'readdirSync', (dir, options) => {
    const entries = readdir(dir, options);
    return dir === f.work && options?.withFileTypes ? entries.sort((a, b) => a.name.localeCompare(b.name)) : entries;
  });
  try {
    assert.equal((await f.resetRoute()).success, true);
    assert.equal(f.stages().length, 3);
    assert.equal((await registry.getInstall(f.name, f.absolutePath)), null);
    elapsed += 61_000;
    assert.equal((await f.scan()).success, true);
    await f.drain();
    assert.deepEqual(f.stages(), ['publish-missingone', 'publish-missingtwo']);
    assert.equal((await registry.getInstall(f.name, f.absolutePath))?.version, '1.1.0');
    assert.equal(f.commits.length, 1);
  } finally {
    clock.mock.restore();
    order.mock.restore();
  }
});

for (const [result, remote, recorded] of [
  ['rejected pending', { hubVersion: '1.0.0', pendingVersion: { version: '1.1.0', status: 'rejected' } }, false],
  ['rejected latest', { moderationStatus: 'blocked' }, false],
  ['rejected latest with a newer active review', { moderationStatus: 'blocked', pendingVersion: { version: '1.2.0', status: 'scanning' } }, false],
  ['rejected latest with the same active review version', { moderationStatus: 'blocked', pendingVersion: { version: '1.1.0', status: 'pending' } }, true],
  ...['passed', 'pass', 'approved'].map(status => [status + ' review for the same version', {
    moderationStatus: 'blocked', pendingVersion: { version: '1.1.0', status },
  }, true]),
  ['rejected latest with no explicit status for the same pending version', { moderationStatus: 'blocked', pendingVersion: { version: '1.1.0' } }, false],
  ['rejected same-version review above a published latest', { moderationStatus: 'published', pendingVersion: { version: '1.1.0', status: 'rejected' } }, false],
  ['different rejected pending version', { pendingVersion: { version: '1.2.0', status: 'rejected' } }, true],
  ['active pending above a rejected latest', { hubVersion: '1.0.0', moderationStatus: 'blocked', pendingVersion: { version: '1.1.0' } }, true],
]) {
  test('recovery checks moderation for the exact version: ' + result, { timeout: 5000 }, async t => {
    const controls = { holdCommit: true };
    const f = await fixture(t, controls);
    const liveMd = path.join(f.absolutePath, 'SKILL.md');
    const original = fs.readFileSync(liveMd, 'utf8');
    assert.equal((await f.publish()).success, true);
    const stages = f.stages();
    assert.equal(stages.length, 1);

    // Scan may return while publication recovery is still running.
    const receiptDir = path.join(f.work, stages[0]);
    const retired = Promise.withResolvers();
    const rm = fs.rmSync;
    t.mock.method(fs, 'rmSync', (target, options) => {
      rm(target, options);
      if (target === receiptDir) retired.resolve();
    });

    Object.assign(controls, remote);
    assert.equal((await f.resetRoute()).success, true);
    await retired.promise;
    assert.deepEqual(f.stages(), []);
    assert.equal(f.requestsOf('GET', '/files?version=1.1.0&includeHashes=1'), 1);
    const installed = await registry.getInstall(f.name, f.absolutePath);
    const snapshot = getSnapshotPath(f.name, f.owner.dataOwnerId);
    if (recorded) {
      assert.equal(installed?.version, '1.1.0');
      assert.equal(fs.existsSync(snapshot), true);
    } else {
      assert.equal(installed, null);
      assert.equal(fs.existsSync(snapshot), false);
      assert.equal(fs.readFileSync(liveMd, 'utf8'), original);
    }
    assert.equal(f.commits.length, 1);
    if (result === 'rejected pending') {
      controls.holdCommit = false;
      controls.nextVersion = '1.2.0';
      assert.equal((await f.publish('1.2.0')).success, true);
      assert.deepEqual(f.commits.map(commit => commit.version), ['1.1.0', '1.2.0']);
      assert.deepEqual(f.stages(), []);
    }
  });
}

for (const [hubVersion, recorded] of [['1.1.0', true], ['1.0.0', false]]) {
  test('a newer pending review does not supersede a receipt when the released version is ' + hubVersion, { timeout: 5000 }, async t => {
    const controls = { holdCommit: true, hubVersion, pendingVersion: { version: '1.2.0', status: 'pending' } };
    const f = await fixture(t, controls);
    assert.equal((await f.publish()).success, true);
    const stages = f.stages();
    assert.equal(stages.length, 1);
    assert.equal((await f.resetRoute()).success, true);

    const snapshot = getSnapshotPath(f.name, f.owner.dataOwnerId);
    assert.deepEqual(f.stages(), recorded ? [] : stages);
    assert.equal((await registry.getInstall(f.name, f.absolutePath))?.version, recorded ? '1.1.0' : undefined);
    assert.equal(fs.existsSync(snapshot), recorded);
    if (recorded) assert.match(fs.readFileSync(path.join(f.absolutePath, 'SKILL.md'), 'utf8'), /^version: 1\.1\.0$/m);
    assert.equal(f.commits.length, 1);
  });
}

test('an exact historical match releases the slug without creating an old local baseline', { timeout: 5000 }, async t => {
  const controls = { holdCommit: true };
  const f = await fixture(t, controls);
  const md = path.join(f.absolutePath, 'SKILL.md');
  const original = fs.readFileSync(md, 'utf8');
  assert.equal((await f.publish()).success, true);
  assert.equal(f.stages().length, 1);

  controls.hubVersion = '1.2.0';
  assert.equal((await f.resetRoute()).success, true);
  assert.equal(f.requestsOf('GET', '/files?version=1.1.0&includeHashes=1'), 1);
  assert.deepEqual(f.stages(), []);
  assert.equal(await registry.getInstall(f.name, f.absolutePath), null);
  const snapshot = getSnapshotPath(f.name, f.owner.dataOwnerId);
  assert.equal(fs.existsSync(snapshot), false);
  assert.equal(fs.readFileSync(md, 'utf8'), original);
  assert.equal(f.commits.length, 1);
});

for (const [label, hubVersion, history] of [
  ['different contents', '1.2.0', { historyMismatch: true }],
  ['missing history', '1.2.0', { historyUnavailable: true }],
  ['an older release', '1.0.0', {}],
  ['an ambiguous version', '1_2_0', {}],
  ['a newer rejected latest with an active review', '1.2.0', {
    moderationStatus: 'rejected', pendingVersion: { version: '1.3.0', status: 'pending' },
  }],
  ['a rejected latest hidden by active review without exact historical files', '1.1.0', {
    moderationStatus: 'rejected', pendingVersion: { version: '1.2.0', status: 'pending' }, historyUnavailable: true,
  }],
  ['rejected version with different contents', '1.0.0', {
    pendingVersion: { version: '1.1.0', status: 'failed' }, historyMismatch: true,
  }],
  ['rejected version without historical files', '1.0.0', {
    pendingVersion: { version: '1.1.0', status: 'rejected' }, historyUnavailable: true,
  }],
]) {
  test('inconclusive supersession (' + label + ') retains the receipt', { timeout: 5000 }, async t => {
    const controls = { holdCommit: true };
    const f = await fixture(t, controls);
    assert.equal((await f.publish()).success, true);
    const stages = f.stages();
    assert.equal(stages.length, 1);

    Object.assign(controls, history, { hubVersion });
    assert.equal((await f.resetRoute()).success, true);
    if (history.historyMismatch || history.historyUnavailable) {
      assert.equal(f.requestsOf('GET', '/files?version=1.1.0&includeHashes=1'), 1);
    } else {
      assert.equal(f.requestsOf('GET', '/files?version=1.1.0&includeHashes=1'), 0);
    }
    assert.deepEqual(f.stages(), stages);
    assert.equal((await capture(f.publish())).code, 'REMOTE_RESULT_UNKNOWN');
    assert.equal(await registry.getInstall(f.name, f.absolutePath), null);
    assert.equal(f.commits.length, 1);
  });
}


test('refused before dispatch must not wedge a first publication',async t=>{
  const controls={holdOnToken:2,missing:true};
  const f=await fixture(t,controls);
  const initial=await capture(f.publish());
  assert.equal(f.commits.length,0);assert.equal(f.held(),true);
  const exits=await probeExits(f);
  console.log('never dispatched',{initial,exits,commits:f.commits.length});
  assert.equal(exits[0].receipts,0,'a known unsent attempt must release its name');
});

test('cross-check P1: production package upload delivers the archive while admitted', async t => {
  const controls = { productionUpload: true };
  const f = await fixture(t, controls);
  const result = await capture(f.publish());
  assert.equal(result.success, true);
  assert.equal(f.requestsOf('PUT', '/oss'), 1);
  assert.ok(f.ossBytes[0] > 0, 'the object store received the archive');
  assert.equal(f.commits.length, 1);
});

test('upload reports the dispatch refusal even when the next admission check passes', async t => {
  const f = await fixture(t, { productionUpload: true, refuseUploadOnce: true });
  const result = await capture(f.publish());
  assert.equal(result.code, 'PRECONDITION_FAILED');
  assert.equal(f.requestsOf('PUT', '/oss'), 0);
  assert.equal(f.commits.length, 0);
});
// Ground: reviewer-2 cross-check (cross-check-read-writes-dispatch.md, 4D-4 P1). The
// transport awaited DNS/proxy checks after the last admission check, so a boundary
// queued there still let the object store receive the 181-byte archive.
for (const [mode, code] of [['hold', 'PRECONDITION_FAILED'], ['cycle', 'PRECONDITION_FAILED'], ['owner', 'OWNER_CHANGED']]) {
  test('cross-check P1: '+mode+' after the upload admission check sends nothing to the object store', async t => {
    const controls = { productionUpload: true, atAdmission: mode };
    const f = await fixture(t, controls);
    const result = await capture(f.publish());
    console.log('upload admission', mode, { result, puts: f.requestsOf('PUT', '/oss'), bytes: f.ossBytes, commits: f.commits.length });
    assert.equal(result.code, code);
    assert.equal(f.requestsOf('PUT', '/oss'), 0, 'no PUT reaches the object store');
    assert.equal(f.ossBytes.reduce((sum, n) => sum + n, 0), 0, 'no archive bytes reach the object store');
    assert.equal(f.commits.length, 0);
  });
}
for (const [mode, code] of [['hold', 'PRECONDITION_FAILED'], ['owner', 'OWNER_CHANGED']]) {
  test('cross-check P1: '+mode+' while the package PUT is in flight aborts it', async t => {
    const controls = { productionUpload: true, duringPut: mode };
    const f = await fixture(t, controls);
    const result = await capture(f.publish());
    console.log('in-flight upload', mode, { result, transport: controls.transport, puts: f.requestsOf('PUT', '/oss'), commits: f.commits.length });
    assert.equal(f.requestsOf('PUT', '/oss'), 1, 'the PUT was admitted before the boundary');
    assert.equal(controls.transport, 'AbortError', 'the boundary aborts the PUT before its response is delivered');
    assert.equal(result.code, code);
    assert.equal(f.commits.length, 0);
  });
}
// Ground: reviewer-2 4D-4 convergence review, P2. The in-flight cases above keep their own listener
// set, so dropping main.ts's hold notification left them green while a desktop that opened the
// profile mid-upload let the PUT answer arrive. Entry: production upload port and transport, with
// the hold reached the way main.ts reaches it (coexistence monitor scan → createHostProfileHoldInput
// → input queue hold + profile hold notifier). Minimal input: one desktop PID reported by the scan
// after the object store received the archive. Tier: integration, loopback only.
test('a desktop found while the package PUT is in flight aborts it through the Host hold path', async t => {
  const controls = { productionUpload: true, coexistence: true, duringPut: 'desktop' };
  const f = await fixture(t, controls);
  const result = await capture(f.publish());
  console.log('in-flight upload, desktop scan', { result, transport: controls.transport, commits: f.commits.length });
  assert.equal(f.requestsOf('PUT', '/oss'), 1, 'the PUT was admitted before the desktop appeared');
  assert.equal(f.queueHeld(), true, 'the scan held the input queue');
  assert.equal(controls.transport, 'AbortError', 'the hold notification aborts the PUT before its response is delivered');
  assert.equal(result.code, 'PRECONDITION_FAILED');
  assert.equal(f.commits.length, 0);
});
