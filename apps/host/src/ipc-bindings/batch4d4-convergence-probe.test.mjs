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
import * as registry from '../../../desktop/src/main/skillhub/registry/registryService.ts';
import { getSnapshotPath } from '../../../desktop/src/main/skillhub/snapshot.ts';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createSkillhubMarketFetcher } from '../skills/skillhub-ipc-service.ts';
import { holdError } from '../agent/profile-hold.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { skillhubIpcBindings } from './skillhub.ts';

const digest = data => createHash('sha256').update(data).digest('hex');

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(context, controls = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-skill-publish-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  let absolutePath = path.join(project, '.claude', 'skills', 'fixture');
  let name = 'fixture';
  const original = '---\nname: fixture\ndescription: publish fixture\n---\nhello';
  fs.mkdirSync(absolutePath, { recursive: true });
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(absolutePath, 'SKILL.md'), original);
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  let owner = { dataOwnerId: 'fixture-a', ownerGeneration: 1 };
  let windowOwner = owner;
  let held = false;
  let holdGeneration = 0;
  const commits = [];
  const requests = [];
  const events = createEventHub();
  const assertWritable = () => { if (held) throw holdError('Fixture profile hold'); };
  const enterHold = () => { held = true; holdGeneration++; };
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
    if (route.endsWith('/publish/init')) return reply({nextVersion:'1.1.0', ossKey:'fixture-oss', uploadUrl:hubUrl + '/oss'});
    if (route === '/oss') {
      assert.equal(req.method,'PUT');
      assert.equal(req.headers.authorization,undefined);
      assert.equal(bytes.subarray(0,2).toString(),'PK');
      return res.writeHead(200).end();
    }
    if (route.endsWith('/publish/commit')) {
      commits.push(JSON.parse(bytes));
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
      if (controls.holdVisibility) enterHold();
      return reply({error:{code:'NOT_AUTHOR',message:'Synthetic denial'}},403);
    }
    assert.equal(req.method,'GET');
    if (route.includes('/files?') && controls.aFiles) {controls.aFiles.resolve(); await controls.aRelease.promise;}
    if (controls.slowGet) { controls.slowGet.resolve(); await (controls.releaseGet?.promise ?? Promise.resolve()); }
    if (deleted || controls.missing) return reply({error:{code:'SKILL_NOT_FOUND'}},404);
    if (route.includes('/files?')) {
      const md='---\nname: renamed\ndescription: publish fixture\nversion: 1.1.0\n---\nhello\n';
      return reply({slug:name,version:'1.1.0',files:[{path:'SKILL.md',size:Buffer.byteLength(md),sha256:digest(md),language:'markdown',truncated:false}]});
    }
    return reply({slug:name,version:'1.1.0',visibility:'public',owner:{slug:'fixture-author',name:'Fixture'},isMine:true});
  });
  const hubUrl = await listen(t, hub);
  const logs = [];
  const bindings = () => skillhubIpcBindings({ skillhub: {
    getMaker: () => ({ listCustomizations: async () => ({ errors: [], items: [
      { kind: 'skill', engine: 'claude-code', scope: 'project', name, absolutePath,
        mdPath: path.join(absolutePath, 'SKILL.md'), workingDir: project }, ...(controls.extra?[controls.extra]:[]),
    ] }) }),
    getProjectRoots: async () => [project], getProjectRootsSync: () => [project],
    getManagedSkillRoots: () => [], getBuiltInSkills: () => [],
    isOwnerBoundaryPending: () => false, isOwnerCurrent: stamp =>
      stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration,
    assertWritable, profileHoldGeneration: () => holdGeneration, onUsageRefreshed() {}, onLocalStateChanged() {},
    publication: {
      owner: () => ({ id: owner.dataOwnerId, authorId: 'fixture-author' }),
      canPublish: () => true, policy: () => ({ canWrite: true, allowedVisibilities: ['PUBLIC', 'PRIVATE', 'DEPARTMENT_SCOPED'] }),
      upload: (url, init, check) => { check(); assert.ok(url.startsWith(hubUrl + '/')); return fetch(url, init); },
      pollIntervalMs: 5,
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
  const ipcRoute = { manifest: () => route.manifest(), handle: args => route.handle(args) };
  const token = 'fixture-local-token';
  const server = createHostServer({ instanceId: 'fixture-host', token, isOwnerReady: () => true,
    probe: () => ({}), ipcRoute, events, getAuthState: () => ({ ...owner, canEnterApp: true }) });
  const baseUrl = await listen(t, server);
  const proxy = createHostIpcProxy({ instanceId: 'fixture-host', token, baseUrl, readOwner: () => ({ ...windowOwner, canEnterApp: true }),
    applyAuthState: state => { windowOwner = state; } });
  const document = { id: 'original-document', signal: new AbortController().signal };
  const invoke = (channel, args = [], caller = document) => proxy.invoke(findHostIpcEntry('skillhub:' + channel), args, caller);
  const scan = () => invoke('scan', [{ projects: [{ projectRoot: project, hash: 'fixture' }] }]);
  const publish = (version = '1.1.0', caller = document) => invoke('publish', [{
    name, absolutePath, version, isFirstPublish: true, visibility: 'PUBLIC',
  }], caller);

  const work = path.join(profile,'owners',digest(owner.dataOwnerId).slice(0,20),'skillhub-publications');
  const stages = () => fs.existsSync(work) ? fs.readdirSync(work).sort() : [];
  async function resetRoute(runScan=true) { held=false; holdGeneration++; route=newRoute(); if (runScan) return scan(); }
  await scan();
  const renamed = await invoke('rename-local',[{absolutePath,newName:'renamed'}]);
  assert.equal(renamed.success,true);
  name='renamed'; absolutePath=renamed.newAbsolutePath;
  return {resumeOnly:async()=>{held=false;holdGeneration++;await scan();},profile, project, name, absolutePath, owner, work, stages, scan, publish, invoke, resetRoute, commits, requests, requestsOf, held:()=>held};
}
const capture = promise => promise.catch(error => ({code:error.code,message:error.message}));

const deferred=()=>Promise.withResolvers();
test('cancelling active B while recovery is proving A', {timeout:12000}, async t=>{
  const c={dropCommit:true},f=await fixture(t,c);
  assert.equal((await capture(f.publish())).code,'REMOTE_RESULT_UNKNOWN');
  assert.equal(f.commits.length,1);assert.equal(f.stages().length,1);
  const bPath=path.join(f.project,'.claude','skills','second');
  fs.mkdirSync(bPath);fs.writeFileSync(path.join(bPath,'SKILL.md'),'---\nname: second\ndescription: second skill\n---\nhello');
  c.extra={kind:'skill',engine:'claude-code',scope:'project',name:'second',absolutePath:bPath,mdPath:path.join(bPath,'SKILL.md'),workingDir:f.project};
  c.dropCommit=false;c.aFiles=deferred();c.aRelease=deferred();
  const scanned=f.resetRoute();await c.aFiles.promise;assert.equal((await scanned).success,true);
  c.bInit=deferred();c.bRelease=deferred();
  const b=capture(f.invoke('publish',[{name:'second',absolutePath:bPath,version:'1.1.0',isFirstPublish:true,visibility:'PUBLIC'}]));
  await c.bInit.promise;
  const names=()=>f.stages().flatMap(d=>{try{return [JSON.parse(fs.readFileSync(path.join(f.work,d,'publication.json'))).name]}catch{return []}});
  const before=names();const cancel=await f.invoke('cancel-publish');const after=names();
  c.bRelease.resolve();c.aRelease.resolve();await b;
  await f.resetRoute();
  const row=await registry.getInstall(f.name,f.absolutePath);
  const snapshot=fs.existsSync(getSnapshotPath(f.name,f.owner.dataOwnerId));
  console.log('CROSS', {before,after,cancel,row,snapshot,commits:f.commits.length});
  assert.equal(before.includes(f.name),true);assert.deepEqual(after,before,'cancelling B keeps the historical receipt');assert.equal(row?.version,'1.1.0','remote committed A should reconcile after B is cancelled');
});
test('delete waits for the historical publication receipt and is never replayed', {timeout:12000}, async t=>{
  const c={holdCommit:true,holdDelete:true};const f=await fixture(t,c);
  assert.equal((await f.publish()).success,true);await f.resetRoute(false);
  const before=f.stages();assert.equal(before.length,1);
  c.missing=true;
  assert.equal((await capture(f.invoke('delete-published',[{name:f.name}],null))).code,'REMOTE_RESULT_UNKNOWN');
  await f.resetRoute();const remaining=f.stages();const retry=await capture(f.publish());
  await f.invoke('cancel-publish');
  assert.deepEqual(remaining,before,'a read 404 cannot settle the publication receipt');
  assert.equal(retry.code,'REMOTE_RESULT_UNKNOWN');
  assert.equal(f.requestsOf('DELETE','/skills/'+f.name),0,'the unresolved receipt blocks remote deletion');
  assert.deepEqual(f.stages(),before,'cancel keeps the historical receipt');
  const retired=deferred();
  const receiptDir=path.join(f.work,before[0]);
  const remove=fs.rmSync;
  t.mock.method(fs,'rmSync',(target,options)=>{
    remove(target,options);
    if(target===receiptDir) retired.resolve();
  });
  c.missing=false;
  assert.equal((await f.resetRoute()).success,true);
  await retired.promise;
  assert.equal((await f.invoke('delete-published',[{name:f.name}],null)).success,true);
  assert.equal(f.held(),true,'the hold during deletion does not discard its acknowledgement');
  await f.resetRoute();await f.invoke('cancel-publish');
  assert.equal(f.requestsOf('DELETE','/skills/'+f.name),1,'rebuild and cancel never replay DELETE');
  assert.equal(f.commits.length,1,'management does not replay the historical publication');
  assert.deepEqual(f.stages(),[],'the publication receipt settles before deletion');
});
for(const rebuild of [true,false]) test('pre-dispatch retry without cancel rebuild='+rebuild,async t=>{
  const c={holdOnToken:2,missing:true};const f=await fixture(t,c);
  const first=await capture(f.publish());assert.equal(f.commits.length,0);assert.equal(f.held(),true);
  if(rebuild)await f.resetRoute();else await f.resumeOnly();
  const stages=f.stages().length;const retry=await capture(f.publish());console.log('NO SEND',{first,stages,retry,commits:f.commits.length,rebuild});assert.equal(retry.success,true);
});
test('empty baseline successor settles without cancel',async t=>{
 const f=await fixture(t,{holdCommit:true});assert.equal((await f.publish()).success,true);
 await registry.addInstall(f.name,f.absolutePath,{authorId:'successor',version:'2.0.0',folderHash:'b'.repeat(64),installedAt:1,updatedAt:1,origin:'published'});
 await f.resetRoute();assert.equal(f.stages().length,0);assert.equal((await registry.getInstall(f.name,f.absolutePath)).version,'2.0.0');
});
