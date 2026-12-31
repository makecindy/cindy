import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { findHostIpcEntry, hostIpcFingerprint, hostIpcPath, HOST_IPC_CALLER_DOCUMENT_HEADER } from '@cindy/maker-shared/host-ipc-registry';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { createDownloader } from '../../../desktop/src/main/downloader/service.ts';
import { runNativeSkillDestinationPicker, runNativeSkillPicker } from '../../../desktop/src/main/skillhub/nativeLocalPick.ts';
import { registryService } from '../../../desktop/src/main/skillhub/registry/index.ts';
import { createHostWriteAdmission } from '../agent/profile-hold.ts';
import { createHostProfileCoexistenceMonitor } from '../agent/profile-coexistence.ts';
import { createEventHub } from '../events.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { installDevRenumbering } from '../test-support/renumber-dev.ts';
import { createSkillhubHostIpcRoute } from '../skills/skillhub-ipc-route.ts';
import { createHostServer } from '../server.mjs';
import { skillhubIpcBindings } from './skillhub.ts';
import { slowFsScaledTimeout } from '../test-support/slow-fs-timeout.ts';

const instanceId = 'skill-install-fixture';
const token = 'synthetic-loopback-bearer';
const prefix = 'skillhub:';
const md = (name, body = 'Fixture') => ['---', 'name: ' + name, 'description: Fixture Skill', '---', body].join('\n');
const original = md('example', 'Version one');
const update = md('example', 'Version two');
async function pkg(text) {
  return new JSZip().file('SKILL.md', text).generateAsync({ type: 'nodebuffer' });
}

async function listen(server, t) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return 'http://127.0.0.1:' + server.address().port;
}

async function createFixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-skill-install-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  commitVolatileAppSession('cloud', 'fixture-owner', true);
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const target = name => path.join(project, '.agents', 'skills', name);
  const skillMd = () => fs.readFileSync(path.join(target('example'), 'SKILL.md'), 'utf8');
  const journals = path.join(profile, 'skillhub', 'install-switches');
  const document = { id: 'window-a', signal: new AbortController().signal };
  const other = { ...document, id: 'window-b' };
  const state = {
    body: await pkg(original),
    held: false,
    allowed: true,
    archiveHook: async () => {},
    detailHook: async () => {},
    badChecksum: false,
    archiveRequests: 0,
    verifiedArchives: 0,
    requests: 0,
    loseInstallReply: false,
  };
  let generation = 0;
  const errors = [];
  const refreshed = [];
  const broker = await listen(http.createServer(async (req, res) => {
    if (req.url === '/archive') {
      state.archiveRequests++;
      const bytes = state.body;
      res.writeHead(200, { 'content-length': bytes.length });
      res.write(bytes.subarray(0, 8));
      await state.archiveHook();
      if (!res.destroyed) res.end(bytes.subarray(8));
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/api/skills-hub/skills/example/download')) {
      const sha = createHash('sha256').update(state.body).digest('hex');
      res.end(JSON.stringify({ url: broker + '/archive', fileSize: state.body.length, zipSha256: state.badChecksum ? '0'.repeat(64) : sha, fileHash: sha }));
    } else if (req.url === '/api/skills-hub/skills/batch-detail') {
      await state.detailHook();
      res.end(JSON.stringify({ items: [{ slug: 'example', owner: { slug: 'author' } }] }));
    } else {
      res.writeHead(404).end('{}');
    }
  }), t);
  const downloader = createDownloader();
  const hub = createEventHub();
  let recover, drainInstalls, handoff, isDraining;
  const handoffKinds = [];
  const { reason, assertWritable } = createHostWriteAdmission(
    () => state.held ? 'Fixture profile held' : null, () => isDraining?.() ?? false,
  );
  const setHold = value => { state.held = value; generation++; };
  function startHandoff(desktopHold) {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const run = transition => handoff(desktopHold ? 'profile' : 'owner', transition, async () => {
      const draining = drainInstalls();
      entered.resolve();
      await Promise.all([draining, release.promise]);
    });
    let done;
    if (desktopHold) {
      const monitor = createHostProfileCoexistenceMonitor({
        scan: async () => [123], registryDir: path.join(root, 'fixture-no-watch'), log: { warn() {} },
        message: 'Fixture profile held', isCurrent: () => true, holdHandoff: run,
        input: { isHeldForDesktop: () => state.held, holdForDesktop: () => setHold(true), releaseDesktopHold: async () => false },
        getPlugins: () => null, refreshPlugins() {}, setState() {}, onInputReleased() {},
      });
      done = monitor.scanNow().finally(() => monitor.stop());
    } else done = run(() => {});
    return { entered: entered.promise, async finish() {
      release.resolve();
      await done;
      if (desktopHold) setHold(false);
    } };
  }
  const buildBindings = () => skillhubIpcBindings({ skillhub: {
    getMaker: () => ({ listCustomizations: async () => ({ errors: [], items: ['example', 'local', 'local/nested'].flatMap(name => {
      const absolutePath = target(name);
      const mdPath = path.join(absolutePath, 'SKILL.md');
      return fs.existsSync(mdPath) ? [{ kind: 'skill', engine: 'claude-code', scope: 'project', name, absolutePath, mdPath, workingDir: project }] : [];
    }) }) }),
    getBuiltInSkills: () => [], getManagedSkillRoots: () => [],
    getProjectRoots: async () => state.allowed ? [project] : [], getProjectRootsSync: () => state.allowed ? [project] : [],
    readCloudUserId: () => 'owner', canUseInstallCloud: () => true, assertWritable, profileHoldGeneration: () => generation,
    onUsageRefreshed: () => {}, onUninstallRecoveryError: error => errors.push(error),
    getProjectSkillMaker: () => ({ listAgentSkills: async (_agent, options) => { refreshed.push({ project: options.workingDir }); return []; } }),
    registerInstallRecovery: (callback, drain) => { recover = callback; drainInstalls = drain; },
    registerUninstallHandoff: (callback, draining) => {
      handoff = (kind, transition, stopWriters) => {
        handoffKinds.push(kind);
        return callback(kind, transition, stopWriters);
      };
      isDraining = draining;
    },
    installProgress: ({ owner, document }, progress) => hub.publishNativeProgress({ document, ownerStamp: owner, progress }),
    fetch: () => async (route, options) => {
      const response = await fetch(broker + route, { ...options, body: options?.body ? JSON.stringify(options.body) : undefined });
      if (!response.ok) throw Object.assign(new Error('fixture broker rejected'), { statusCode: response.status });
      return response.json();
    },
    installDownload: async (options, check) => {
      const result = await downloader({ ...options, request: async (url, init) => {
        check();
        assert.equal(url, broker + '/archive');
        return { response: await fetch(url, init) };
      } });
      state.verifiedArchives++;
      return result;
    },
  } });
  const bindings = buildBindings();
  const entries = ['scan', 'install', 'cancel-install', 'pick-destination', 'pick-local', 'import-local'].map(name => findHostIpcEntry(prefix + name));
  const route = createSkillhubHostIpcRoute({ instanceId, entries, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable,
    allowOwnerDrainSettlement: () => isDraining?.('owner') ?? false,
    bindings: Object.fromEntries(entries.map(entry => [entry.channel, bindings[entry.channel]])),
    log(event) { assert.notEqual(event.outcome, 'result_mismatch', event.detail); } });
  const host = await listen(createHostServer({ token, instanceId, ipcRoute: route, events: hub, profileHold: reason,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    webAuth: { accepts: cookie => cookie === 'fixture-web', onRevoke: () => () => {} }, probe: () => ({}), isOwnerReady: () => true }), t);
  const proxy = createHostIpcProxy({ baseUrl: host, token, instanceId,
    fetch: async (url, options) => {
      const response = await fetch(url, options);
      if (state.loseInstallReply && new URL(url).pathname === hostIpcPath(prefix + 'install')) {
        await response.body?.cancel();
        throw new TypeError('fixture lost reply after Host responded');
      }
      return response;
    },
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }), applyAuthState: () => {} });
  const invoke = (channel, input, caller = document) => {
    state.requests++;
    return proxy.invoke(findHostIpcEntry(prefix + channel), [input], caller);
  };
  const install = (version = '1', options = {}, caller) => invoke('install', { name: 'example', version,
    installPath: target('example'), ...options }, caller);
  const scan = () => invoke('scan', { projects: [{ projectRoot: project, hash: 'fixture' }] });
  const fingerprint = (ignoreLocks = false) => {
    const hash = createHash('sha256');
    for (const name of fs.readdirSync(root, { recursive: true }).sort()) {
      if (ignoreLocks && /\.lock(?:$|[.-])/.test(path.basename(name))) continue;
      hash.update(name);
      const file = path.join(root, name);
      if (fs.lstatSync(file, { bigint: true }).isFile()) hash.update(fs.readFileSync(file));
    }
    return hash.digest('hex');
  };
  return {
    root, profile, project, target, skillMd, journals, document, other, state,
    errors, refreshed, hub, setHold, startHandoff, handoffKinds, isDraining, recover,
    entries, bindings, host, assertWritable, invoke, install, scan, fingerprint,
  };
}

test('Skill installation, local import and cancellation through the Host route', {
  concurrency: false,
  timeout: slowFsScaledTimeout(12_000, 'install, import and cancellation share the profile and Host route'),
}, async t => {
  t = lifoCleanup(t);
  const {
    root, profile, project, target, skillMd, journals, document, other, state,
    errors, refreshed, hub, setHold, startHandoff, handoffKinds, isDraining, recover,
    entries, bindings, host, assertWritable, invoke, install, scan, fingerprint,
  } = await createFixture(t);
  const ready = Promise.withResolvers();
  const webReady = Promise.withResolvers();
  const seen = [];
  const web = [];
  const owner = getActiveDataOwnerPushStamp();
  for (const [headers, captured, signal] of [
    [{ authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId,
      'x-cindy-host-owner': owner.dataOwnerId ?? '',
      'x-cindy-host-owner-generation': String(owner.ownerGeneration) }, seen, ready],
    [{ cookie: 'fixture-web' }, web, webReady],
  ]) {
    const stream = startHostEventStream({ nativeSkillProgress: true,
      open: (query, signal) => fetch(host + '/events' + query, { headers, signal }),
      onState: state => { if (state.status === 'connected') signal.resolve(); }, onEvent: event => captured.push(event),
      onError: error => signal.reject(error),
    });
    t.after(() => stream.stop());
  }
  await Promise.all([ready.promise, webReady.promise]);

  const before = fingerprint();
  setHold(true);
  await assert.rejects(install(), { code: 'PRECONDITION_FAILED' });
  assert.equal(fingerprint(), before);
  assert.equal(state.archiveRequests, 0);
  const picked = await runNativeSkillPicker({ check() {}, pick: async () => ({ canceled: true, filePaths: [] }),
    inspect: filePath => invoke('pick-local', { filePath }) });
  assert.deepEqual(picked, { success: true, canceled: true });
  assert.equal(state.requests, 1);
  setHold(false);

  state.badChecksum = true;
  assert.equal((await install()).errorCode, 'CHECKSUM_MISMATCH');
  assert.equal(fs.existsSync(profile), false);
  assert.deepEqual(fs.readdirSync(project), []);
  state.badChecksum = false;
  assert.equal((await install()).success, true);
  assert.deepEqual(refreshed, [{ project }]);
  assert.equal(skillMd(), original);
  assert.equal(fs.realpathSync.native(path.join(project, '.claude', 'skills', 'example')), target('example'));
  assert.equal((await registryService.getInstall('example', target('example'))).version, '1');
  await scan();
  assert.ok(seen.some(event => event.channel === 'skillhub:install-progress'
    && event.payload.document === document.id && event.ownerStamp.ownerGeneration === owner.ownerGeneration));
  assert.equal(web.some(event => event.channel === 'skillhub:install-progress'), false);

  const seed = path.join(root, 'SKILL.md');
  fs.writeFileSync(seed, md('local'));
  const pick = () => runNativeSkillPicker({ check() {}, pick: async () => ({ canceled: false, filePaths: [seed] }),
    inspect: filePath => invoke('pick-local', { filePath }) });
  const selected = await pick();
  const use = (input = selected, doc) => invoke('import-local', { grantToken: input.grantToken, installPath: target('local') }, doc);
  await assert.rejects(use(selected, other), { code: 'PERMISSION_DENIED' });
  const beforeImportHold = fingerprint();
  setHold(true);
  await assert.rejects(use(), { code: 'PRECONDITION_FAILED' });
  assert.equal(fingerprint(), beforeImportHold);
  setHold(false);
  fs.writeFileSync(seed, md('local', 'Changed'));
  await assert.rejects(use(), { code: 'PRECONDITION_FAILED' });
  const localDir = target('local');
  fs.mkdirSync(localDir);
  const localNotes = path.join(localDir, 'notes.txt');
  fs.writeFileSync(localNotes, 'Keep my notes');
  const nestedDir = path.join(localDir, 'nested');
  const nestedManifest = path.join(nestedDir, 'SKILL.md');
  fs.mkdirSync(nestedDir);
  fs.writeFileSync(nestedManifest, md('nested'));
  const namespaceScan = await scan();
  assert.ok(namespaceScan.skills.some(skill => skill.absolutePath === nestedDir));
  const namespacePick = await pick();
  await assert.rejects(invoke('import-local', {
    grantToken: namespacePick.grantToken, installPath: localDir, force: true,
  }), { code: 'PRECONDITION_FAILED' });
  assert.equal(fs.readFileSync(nestedManifest, 'utf8'), md('nested'));
  const linkedSource = path.join(root, 'linked-skill');
  fs.renameSync(nestedDir, linkedSource);
  await scan();
  fs.symlinkSync(linkedSource, nestedDir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(invoke('import-local', {
    grantToken: namespacePick.grantToken, installPath: localDir, force: true,
  }), { code: 'PRECONDITION_FAILED' });
  assert.equal(fs.readFileSync(nestedManifest, 'utf8'), md('nested'));
  fs.unlinkSync(nestedDir);
  const retry = await pick();
  assert.equal((await use(retry)).errorCode, 'CONFLICT_USER_OWNED');
  assert.deepEqual(fs.readdirSync(localDir), ['notes.txt']);
  assert.equal(fs.readFileSync(localNotes, 'utf8'), 'Keep my notes');
  assert.equal((await invoke('import-local', {
    grantToken: retry.grantToken, installPath: localDir, force: true,
  })).success, true);
  assert.equal(fs.readFileSync(path.join(localDir, 'SKILL.md'), 'utf8'), md('local', 'Changed'));
  assert.equal(fs.existsSync(localNotes), false);
  const unscannedSkill = await pick();
  await assert.rejects(invoke('import-local', {
    grantToken: unscannedSkill.grantToken, installPath: localDir, force: true,
  }), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(refreshed, [{ project }, { project }]);
  assert.equal((await registryService.getInstall('local', target('local'))).origin, 'imported');

  state.body = await pkg(update);
  const heldDownloads = [];
  for (const desktopHold of [false, true]) {
    for (const phase of ['download', 'publication']) {
      const reached = Promise.withResolvers();
      const resume = Promise.withResolvers();
      const pause = () => { reached.resolve(); return resume.promise; };
      if (phase === 'download') state.archiveHook = pause;
      else state.detailHook = pause;
      const pending = install('2', { force: true });
      await reached.promise;
      const bytes = fingerprint(true);
      const downloads = state.verifiedArchives;
      const transition = startHandoff(desktopHold);
      await transition.entered;
      try {
        assert.equal(state.held, desktopHold);
        assert.equal(isDraining(), true);
        resume.resolve();
        await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
        await assert.rejects(recover(getActiveDataOwnerPushStamp()), { code: 'PRECONDITION_FAILED' });
        assert.equal(fingerprint(true), bytes, phase);
        assert.equal(skillMd(), original);
        assert.equal((await registryService.getInstall('example', target('example'))).version, '1');
        if (phase === 'download') heldDownloads.push({ desktopHold, count: state.verifiedArchives - downloads });
      } finally {
        resume.resolve();
        await transition.finish();
        state.archiveHook = state.detailHook = async () => {};
      }
      await recover(getActiveDataOwnerPushStamp());
      await scan();
    }
  }
  assert.deepEqual(heldDownloads, [{ desktopHold: false, count: 0 }, { desktopHold: true, count: 0 }]);
  assert.deepEqual([...new Set(handoffKinds)].sort(), ['owner', 'profile']);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  state.archiveHook = async () => { started.resolve(); await release.promise; };
  const pending = install('2', { force: true }, document);
  await started.promise;
  assert.deepEqual(await invoke('cancel-install', { name: 'example' }, other), { success: false });
  assert.deepEqual(await invoke('cancel-install', { name: 'example' }), { success: true });
  assert.equal((await pending).errorCode, 'CANCELLED');
  release.resolve();
  state.archiveHook = async () => {};
  assert.equal(skillMd(), original);

  const preCommit = Promise.withResolvers();
  const releaseCommit = Promise.withResolvers();
  t.after(() => releaseCommit.resolve());
  state.detailHook = async () => { preCommit.resolve(); await releaseCommit.promise; };
  const cancelledBeforeSwap = install('2', { force: true });
  await preCommit.promise;
  assert.deepEqual(await invoke('cancel-install', { name: 'example' }), { success: true });
  releaseCommit.resolve();
  assert.equal((await cancelledBeforeSwap).errorCode, 'CANCELLED');
  assert.equal(skillMd(), original);

  state.detailHook = async () => { await scan(); };
  await assert.rejects(install('2', { force: true }), { code: 'PRECONDITION_FAILED' });
  assert.equal(skillMd(), original);
  state.detailHook = async () => { state.allowed = false; };
  await assert.rejects(install('2', { force: true }), { code: 'PERMISSION_DENIED' });
  state.allowed = true;
  state.detailHook = async () => {};
  assert.equal(skillMd(), original);

  const selectedEntry = findHostIpcEntry(prefix + 'install');
  const oldStamp = getActiveDataOwnerPushStamp();
  state.detailHook = async () => { commitVolatileAppSession('cloud', 'fixture-owner', true); };
  const switched = await fetch(host + hostIpcPath(selectedEntry.channel), {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token,
      'x-cindy-host-instance': instanceId, 'x-cindy-ipc-contract': hostIpcFingerprint(selectedEntry),
      [HOST_IPC_CALLER_DOCUMENT_HEADER]: document.id },
    body: JSON.stringify({ owner: oldStamp, args: [{ name: 'example', version: '2', installPath: target('example'), force: true }] }),
  });
  assert.equal(switched.status, 409);
  assert.equal((await switched.json()).error.code, 'owner_scope_changed');
  await recover(getActiveDataOwnerPushStamp());
  assert.equal(skillMd(), original);
  assert.deepEqual(fs.readdirSync(journals), []);
  state.detailHook = async () => {};
  await scan();

  assert.deepEqual(errors, []);

  await t.test('an unlisted install root needs a fresh native selection from this document', async subtest => {
    const directory = path.join(root, 'not-a-project');
    fs.mkdirSync(directory);
    const options = { installPath: path.join(directory, '.agents', 'skills', 'example') };
    const pickDestination = (name, authorize = selection => invoke('pick-destination', selection)) =>
      runNativeSkillDestinationPicker([name], { check() {}, pick: async () => ({ canceled: false, filePaths: [directory] }), authorize });
    const grantOptions = ({ installPath, destinationGrantToken }) => ({ installPath, destinationGrantToken });
    const archivesBefore = state.archiveRequests;
    await assert.rejects(install('6', options), { code: 'PERMISSION_DENIED' });
    await assert.rejects(runNativeSkillDestinationPicker([{ name: 'example', directory }], {
      check: assert.fail, pick: assert.fail, authorize: assert.fail,
    }), { code: 'INVALID_PARAMS' });
    const olderEntries = entries.filter(entry => entry.channel !== prefix + 'pick-destination');
    const olderHost = await listen(createHostServer({ token, instanceId,
      ipcRoute: createSkillhubHostIpcRoute({ instanceId, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable,
        entries: olderEntries, bindings: Object.fromEntries(olderEntries.map(entry => [entry.channel, bindings[entry.channel]])) }),
      webAuth: { accepts: () => false, onRevoke: () => () => {} }, probe: () => ({}), isOwnerReady: () => true }), subtest);
    const olderRequests = [];
    const olderProxy = createHostIpcProxy({ baseUrl: olderHost, token, instanceId,
      readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }), applyAuthState() {},
      fetch(url, init) { olderRequests.push(new URL(url).pathname); return fetch(url, init); } });
    await assert.rejects(pickDestination('example', selection =>
      olderProxy.invoke(findHostIpcEntry(prefix + 'pick-destination'), [selection], document)), { code: 'UNSUPPORTED_CAPABILITY' });
    assert.equal(olderRequests.length, 1);
    await pickDestination('example', async selection => {
      const channel = prefix + 'pick-destination';
      const response = await fetch(host + hostIpcPath(channel), {
        method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: document.id, 'x-cindy-host-owner': owner.dataOwnerId,
          'x-cindy-host-owner-generation': String(owner.ownerGeneration) },
        body: JSON.stringify({ fingerprint: hostIpcFingerprint(findHostIpcEntry(channel)), args: [selection] }),
      });
      assert.equal((await response.json()).error.code, 'host_instance_required');
    });

    const selectedDirectory = grantOptions(await pickDestination('example'));
    assert.equal(selectedDirectory.installPath, options.installPath);
    await assert.rejects(install('6', selectedDirectory, other), { code: 'PERMISSION_DENIED' });
    const displaced = directory + '-displaced';
    fs.renameSync(directory, displaced);
    fs.mkdirSync(directory);
    await assert.rejects(install('6', selectedDirectory), { code: 'PRECONDITION_FAILED' });
    await pickDestination('example', async selection => {
      const displacedAgain = directory + '-before-host';
      fs.renameSync(directory, displacedAgain);
      fs.mkdirSync(directory);
      await assert.rejects(invoke('pick-destination', selection), { code: 'PRECONDITION_FAILED' });
    });
    assert.deepEqual(fs.readdirSync(directory), []);
    assert.deepEqual(fs.readdirSync(displaced), []);
    assert.equal(state.archiveRequests, archivesBefore);

    assert.equal((await install('6', grantOptions(await pickDestination('example')))).success, true);
    assert.equal(fs.readFileSync(path.join(options.installPath, 'SKILL.md'), 'utf8'), update);
    await assert.rejects(install('7', { ...options, force: true }), { code: 'PERMISSION_DENIED' });
    await assert.rejects(install('7', { ...grantOptions(await pickDestination('example')), force: true }), { code: 'PRECONDITION_FAILED' });
    assert.equal(fs.readFileSync(path.join(options.installPath, 'SKILL.md'), 'utf8'), update);

    const { grantToken } = await pick();
    const importSelection = grantOptions(await pickDestination('local'));
    await assert.rejects(invoke('import-local', { grantToken, installPath: importSelection.installPath }), { code: 'PERMISSION_DENIED' });
    assert.equal((await invoke('import-local', { grantToken, ...importSelection })).success, true);
    assert.equal(fs.readFileSync(path.join(importSelection.installPath, 'SKILL.md'), 'utf8'), md('local', 'Changed'));
  });
});

test('Skill installation recovers interrupted updates through the Host route', {
  concurrency: false,
  timeout: slowFsScaledTimeout(12_000, 'interrupted updates and four cold recoveries share the on-disk install history'),
}, async t => {
  t = lifoCleanup(t);
  const { root, profile, project, target, skillMd, journals, state, errors, setHold, recover, invoke, install, scan } =
    await createFixture(t);
  assert.equal((await install()).success, true);
  await scan();
  state.body = await pkg(update);

  const rename = fs.renameSync;
  function interrupt(when) {
    return t.mock.method(fs, 'renameSync', (from, to) => {
      rename(from, to);
      if (!state.held && when(from, to)) {
        setHold(true);
      }
    });
  }
  let hook = interrupt((from, to) => from === target('example') && path.basename(to).startsWith('.xdt-replacing-'));
  await assert.rejects(install('2', { force: true }), { code: 'PRECONDITION_FAILED' });
  hook.mock.restore();
  assert.equal(fs.existsSync(target('example')), false);
  setHold(false);
  await recover(getActiveDataOwnerPushStamp());
  assert.equal(skillMd(), original);
  await scan();

  hook = interrupt((from, to) => path.basename(from).startsWith('.xdt-installing-') && to === target('example'));
  await assert.rejects(install('2', { force: true }), { code: 'PRECONDITION_FAILED' });
  hook.mock.restore();
  assert.equal(skillMd(), update);
  assert.equal(fs.readdirSync(journals).length, 1);
  const [rollbackJournal] = fs.readdirSync(journals);
  const conflict = path.join(path.dirname(target('example')), '.xdt-install-conflict-' + path.basename(rollbackJournal, '.json'));
  const userFile = 'notes-added-during-hold.md';
  fs.writeFileSync(path.join(target('example'), userFile), 'User notes preserved');
  setHold(false);
  const appData = path.join(root, 'app-data');
  const source = (relative) => JSON.stringify(new URL(relative, import.meta.url).href);
  const coldRecover = (busyLink = false) => promisify(execFile)(process.execPath, [
    '--import', new URL('../loaders/test-region.mjs', import.meta.url).href, '--import', 'tsx',
    '--input-type=module', '--eval', [
      'import fs from "node:fs";',
      'import { recoverSkillInstalls } from ' + source('../../../desktop/src/main/skillhub/installTransaction.ts') + ';',
      'import { configureUserDataDir, configureAppDataDir } from ' + source('../../../desktop/src/main/userDataPath.ts') + ';',
      'configureUserDataDir(' + JSON.stringify(profile) + ');',
      'configureAppDataDir(' + JSON.stringify(appData) + ');',
      ...(busyLink ? ['const link = fs.symlinkSync; let busy = false;',
        'fs.symlinkSync = (...args) => {',
        'if (!busy && String(args[1]) === ' + JSON.stringify(discoveryLink) + ') {',
        'busy = true; throw Object.assign(new Error("fixture read contention"), { code: "EBUSY" });',
        '} return link(...args); };'] : []),
      'await recoverSkillInstalls("fixture-owner", () => {}, error => { throw error; });',
    ].join(' '),
  ], { timeout: 8_000, signal: t.signal });
  await coldRecover();
  assert.equal(skillMd(), original);
  assert.equal(fs.readFileSync(path.join(conflict, userFile), 'utf8'), 'User notes preserved');
  assert.equal((await registryService.getInstall('example', target('example'))).version, '1');
  const discoveryLink = path.join(project, '.claude', 'skills', 'example');
  fs.unlinkSync(discoveryLink);
  assert.deepEqual(fs.readdirSync(journals), []);

  await scan();
  hook = interrupt((from, to) => path.dirname(to) === journals && Boolean(JSON.parse(fs.readFileSync(to, 'utf8')).entry));
  await assert.rejects(install('2', { force: true }), { code: 'PRECONDITION_FAILED' });
  hook.mock.restore();
  assert.equal(skillMd(), update);
  assert.equal((await registryService.getInstall('example', target('example'))).version, '1');
  setHold(false);
  const downloaded = state.archiveRequests;
  await assert.rejects(coldRecover(true), error => {
    assert.match(String(error.stderr), /EBUSY/);
    return true;
  });
  assert.equal(fs.existsSync(discoveryLink), false);
  assert.equal(fs.readdirSync(journals).length, 1);
  assert.equal((await registryService.getInstall('example', target('example'))).version, '2');
  await coldRecover();
  assert.equal(state.archiveRequests, downloaded);
  assert.equal(fs.realpathSync.native(discoveryLink), target('example'));
  assert.equal((await registryService.getInstall('example', target('example'))).version, '2');
  const backups = path.join(profile, 'skillhub', 'backups', 'example');
  const [old] = fs.readdirSync(backups);
  assert.equal(fs.readFileSync(path.join(backups, old, 'SKILL.md'), 'utf8'), original);
  assert.deepEqual(fs.readdirSync(journals), []);
  assert.deepEqual(await invoke('cancel-install', { name: 'example' }), { success: false });
  assert.deepEqual(errors, []);

  await scan();
  state.loseInstallReply = true;
  await assert.rejects(install('3', { force: true }), { code: 'RESULT_UNKNOWN' });
  assert.equal(state.archiveRequests, downloaded + 1);
  assert.equal((await registryService.getInstall('example', target('example'))).version, '3');

  state.loseInstallReply = false;
  const prior = await registryService.getInstall('example', target('example'));
  await registryService.removeInstall('example', target('example'));
  await registryService.addInstall('example', discoveryLink, prior);
  await scan();
  const viaLink = { installPath: discoveryLink, force: true, skipBackup: true };
  assert.equal((await install('4', viaLink)).success, true);
  assert.ok(fs.lstatSync(discoveryLink).isSymbolicLink());
  assert.equal(fs.realpathSync.native(discoveryLink), target('example'));
  assert.equal(await registryService.getInstall('example', target('example')), null);
  assert.equal((await registryService.getInstall('example', discoveryLink)).version, '4');

  await scan();
  hook = interrupt((from, to) => path.dirname(to) === journals && Boolean(JSON.parse(fs.readFileSync(to, 'utf8')).entry));
  await assert.rejects(install('5', { force: true, skipBackup: true }), { code: 'PRECONDITION_FAILED' });
  hook.mock.restore();
  setHold(false);
  await coldRecover();
  assert.equal(fs.realpathSync.native(discoveryLink), target('example'));
  assert.equal(await registryService.getInstall('example', target('example')), null);
  assert.equal((await registryService.getInstall('example', discoveryLink)).version, '5');

  const outsideSkill = path.join(root, 'other-project', '.agents', 'skills', 'example');
  fs.mkdirSync(outsideSkill, { recursive: true });
  fs.writeFileSync(path.join(outsideSkill, 'SKILL.md'), original);
  fs.unlinkSync(discoveryLink);
  fs.symlinkSync(outsideSkill, discoveryLink, process.platform === 'win32' ? 'junction' : 'dir');
  const beforeRejected = state.archiveRequests;
  await assert.rejects(install('6', viaLink), { code: 'PRECONDITION_FAILED' });
  assert.equal(state.archiveRequests, beforeRejected);
  assert.equal(fs.readFileSync(path.join(outsideSkill, 'SKILL.md'), 'utf8'), original);
});

test('Skill installation recovers interrupted updates after a reboot changes st_dev while rejecting same-run drift and replaced entries', {
  concurrency: false,
  skip: process.platform === 'win32',
  timeout: slowFsScaledTimeout(18_000, 'same-run rejection and restarted-process reboot st_dev drift recovery'),
}, async t => {
  t = lifoCleanup(t);
  const { root, profile, project, target, skillMd, journals, state, errors, setHold, recover, install, scan } =
    await createFixture(t);
  const dev = await installDevRenumbering(t, root);
  const appData = path.join(root, 'app-data');
  const modules = [
    new URL('../../../desktop/src/main/userDataPath.ts', import.meta.url).href,
    new URL('../../../desktop/src/main/skillhub/installTransaction.ts', import.meta.url).href,
    new URL('../test-support/renumber-dev.ts', import.meta.url).href,
  ];
  const runRestartedRecovery = body => promisify(execFile)(process.execPath, [
    '--import', new URL('../loaders/test-region.mjs', import.meta.url).href,
    '--import', 'tsx',
    '--import', new URL('../loaders/register-raw.mjs', import.meta.url).href,
    '--input-type=module', '--eval', [
      'import assert from "node:assert/strict";',
      'import fs from "node:fs";',
      'import path from "node:path";',
      `import { configureUserDataDir, configureAppDataDir } from ${JSON.stringify(modules[0])};`,
      `import { recoverSkillInstalls } from ${JSON.stringify(modules[1])};`,
      `import { installDevRenumbering } from ${JSON.stringify(modules[2])};`,
      `const root = ${JSON.stringify(root)};`,
      `const profile = ${JSON.stringify(profile)};`,
      `const appData = ${JSON.stringify(appData)};`,
      `const journals = ${JSON.stringify(journals)};`,
      `const targetDir = ${JSON.stringify(target('example'))};`,
      'configureUserDataDir(profile);',
      'configureAppDataDir(appData);',
      'const dev = await installDevRenumbering({ after() {} }, root);',
      ...body,
    ].join('\n'),
  ], {
    timeout: slowFsScaledTimeout(10_000, 'restarted host install recovery subprocess'),
    signal: t.signal,
  });

  assert.equal((await install()).success, true);
  await scan();
  state.body = await pkg(update);

  function interrupt(when) {
    const wrappedRename = fs.renameSync;
    return t.mock.method(fs, 'renameSync', (from, to) => {
      wrappedRename(from, to);
      if (!state.held && when(from, to)) setHold(true);
    });
  }

  const rollbackRecordedDev = String(fs.lstatSync(path.dirname(target('example')), { bigint: true }).dev);
  let hook = interrupt((from, to) => from === target('example') && path.basename(to).startsWith('.xdt-replacing-'));
  await assert.rejects(install('2', { force: true }), { code: 'PRECONDITION_FAILED' });
  hook.mock.restore();
  assert.equal(fs.existsSync(target('example')), false);
  assert.equal(fs.readdirSync(journals).length, 1);

  setHold(false);
  dev.bump([path.dirname(target('example'))]);
  await recover(getActiveDataOwnerPushStamp());
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /Skill installation root changed/);
  assert.equal(fs.existsSync(target('example')), false);
  assert.equal(fs.readdirSync(journals).length, 1);
  errors.length = 0;

  await runRestartedRecovery([
    `const recordedDev = ${rollbackRecordedDev}n;`,
    'do { dev.bump([path.dirname(targetDir)]); } while (fs.lstatSync(path.dirname(targetDir), { bigint: true }).dev === recordedDev);',
    'await recoverSkillInstalls("fixture-owner", () => {}, error => { throw error; });',
  ]);
  assert.equal(skillMd(), original);
  assert.deepEqual(fs.readdirSync(journals), []);
  await scan();

  const discoveryLink = path.join(project, '.claude', 'skills', 'example');
  fs.unlinkSync(discoveryLink);
  const commitRecordedDev = String(fs.lstatSync(path.dirname(target('example')), { bigint: true }).dev);
  hook = interrupt((from, to) => path.dirname(to) === journals && Boolean(JSON.parse(fs.readFileSync(to, 'utf8')).entry));
  await assert.rejects(install('2', { force: true }), { code: 'PRECONDITION_FAILED' });
  hook.mock.restore();
  assert.equal(skillMd(), update);
  assert.equal(fs.readdirSync(journals).length, 1);

  setHold(false);
  dev.bump([path.dirname(target('example')), target('example')]);
  await recover(getActiveDataOwnerPushStamp());
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /Skill installation root changed/);
  assert.equal(fs.readdirSync(journals).length, 1);
  errors.length = 0;

  await runRestartedRecovery([
    `const recordedDev = ${commitRecordedDev}n;`,
    'do { dev.bump([path.dirname(targetDir), targetDir]); } while (fs.lstatSync(path.dirname(targetDir), { bigint: true }).dev === recordedDev);',
    'const savedTarget = targetDir + "-real";',
    'fs.renameSync(targetDir, savedTarget);',
    'fs.mkdirSync(targetDir, { recursive: true });',
    'fs.writeFileSync(path.join(targetDir, "SKILL.md"), "impostor");',
    'const childErrors = [];',
    'await recoverSkillInstalls("fixture-owner", () => {}, error => childErrors.push(error));',
    'assert.equal(childErrors.length, 1);',
    'assert.match(String(childErrors[0]), /Skill install objects changed during recovery/);',
    'assert.equal(fs.readdirSync(journals).length, 1);',
    'fs.rmSync(targetDir, { recursive: true });',
    'fs.renameSync(savedTarget, targetDir);',
    'await recoverSkillInstalls("fixture-owner", () => {}, error => { throw error; });',
  ]);
  assert.deepEqual(errors, []);
  assert.equal(skillMd(), update);
  assert.equal(fs.realpathSync.native(discoveryLink), target('example'));
  assert.equal((await registryService.getInstall('example', target('example'))).version, '2');
  const backups = path.join(profile, 'skillhub', 'backups', 'example');
  const [archived] = fs.readdirSync(backups);
  assert.equal(fs.readFileSync(path.join(backups, archived, 'SKILL.md'), 'utf8'), original);
  assert.deepEqual(fs.readdirSync(journals), []);
});
