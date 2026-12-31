import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DeviceLinkClient, PROTOCOL_VERSION } from '@cindy/device-link';
import WebSocket from 'ws';
import { findHostIpcEntry, hostIpcFingerprint, hostIpcPath, HOST_IPC_CALLER_DOCUMENT_HEADER } from '@cindy/maker-shared/host-ipc-registry';
import { createSkillhubHostIpcRoute } from '../skills/skillhub-ipc-route.ts';
import { createSkillhubUninstall } from '../skills/skillhub-uninstall.ts';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { installDevRenumbering } from '../test-support/renumber-dev.ts';
import { createHostWriteAdmission } from '../agent/profile-hold.ts';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.ts';
import { createHostDeviceLink } from '../device-link.ts';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import JSZip from 'jszip';
import { createHostGhostManager } from '../plugins-installed.ts';
import { createHostPluginRuntime } from '../plugins/runtime.ts';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import { configureGhostSnapshotProcess, stopGuardedGhostSnapshotWrites } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.ts';
import { createHostProfileCoexistenceMonitor } from '../agent/profile-coexistence.ts';
import { skillhubIpcBindings } from './skillhub.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';

import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.ts';
import { registryService } from '../../../desktop/src/main/skillhub/registry/index.ts';
import { fileIdentity, readUninstallCleanup, writeUninstallCleanup } from '../../../desktop/src/main/skillhub/uninstallJournal.ts';
import { nativeTrashStage, runNativeSkillUninstall, withNativeSkillTrashLock } from '../../../desktop/src/main/skillhub/nativeTrash.ts';
import { slowFsScaledTimeout } from '../test-support/slow-fs-timeout.ts';

const channel = 'skillhub:uninstall';
const token = 'synthetic-skill-test';
const instanceId = 'uninstall-host';
const document = { id: 'first-window', signal: new AbortController().signal };
const entry = findHostIpcEntry(channel);

test('native Skill uninstall credentials and both restart outcomes over production loopback HTTP', { timeout: slowFsScaledTimeout(15_000, 'credentials and both restart outcomes run as one stateful scenario whose slowed file writes add up past the plain budget') }, async t => {
  t = lifoCleanup(t);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-uninstall-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(path.join(root, 'profile'));
  configureAppDataDir(path.join(root, 'app-data'));
  commitVolatileAppSession('cloud', 'skill-owner');
  let held = false;
  let generation = 0;
  let recover;
  let handoff;
  let isDraining;
  let enteredHandoff = () => {};
  const refreshed = [];
  let beforeRefreshMaker = () => {};
  const turnControlCalls = [];
  const timers = new Map();
  let clock = Date.now();
  const advance = ms => {
    clock += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.due > clock || !timers.delete(id)) continue;
      timer.run();
    }
  };
  let beforeProjectRead = async () => {};
  const { reason, assertWritable } = createHostWriteAdmission(
    () => held ? 'Profile is held' : null, () => isDraining?.('owner') ?? false,
  );
  let plugins, pluginCalls = 0;
  let skillPath = path.join(root, '.agents', 'skills', 'example');
  let mdPath = path.join(skillPath, 'SKILL.md');
  const seed = () => {
    fs.mkdirSync(skillPath, { recursive: true });
    fs.writeFileSync(mdPath, ['---', 'name: example', 'description: Fixture skill', '---', 'Body'].join(String.fromCharCode(10)));
  };
  seed();
  const all = skillhubIpcBindings({ skillhub: {
    getMaker: () => ({ listCustomizations: async () => ({ errors: [], items: [{ kind: 'skill', engine: 'claude-code',
      scope: 'project', name: 'example', absolutePath: skillPath, mdPath, workingDir: root }] }) }),
    getBuiltInSkills: () => [], getManagedSkillRoots: () => [],
    registerUninstallRecovery: work => { recover = work; },
    registerUninstallHandoff: (work, draining) => {
      handoff = (transition, kind = 'owner') => work(kind, transition, stopGuardedGhostSnapshotWrites);
      isDraining = draining;
    },
    uninstallNow: () => clock,
    uninstallSchedule(run, delay) {
      const id = Symbol();
      timers.set(id, { run, due: clock + delay });
      return () => timers.delete(id);
    },
    getProjectSkillMaker: () => {
      beforeRefreshMaker();
      return { listAgentSkills: async (engine, options) => {
        assert.equal(engine, 'codex');
        assert.equal(options.forceReload, true);
        refreshed.push({ owner: getActiveDataOwnerPushStamp(), project: options.workingDir });
        return { skills: [] };
      } };
    },
    getProjectRoots: async () => { await beforeProjectRead(); return [root]; }, getProjectRootsSync: () => [root],
    assertWritable, profileHoldGeneration: () => generation,
    fetch: () => assert.fail('SkillHub market should be untouched'), onUsageRefreshed: () => {},
  } });
  const entries = ['skillhub:scan', 'skillhub:set-enabled', channel, 'skillhub:retry-uninstall-cleanup'].map(value => findHostIpcEntry(value));
  const route = createSkillhubHostIpcRoute({ instanceId, entries, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, allowOwnerDrainSettlement: () => isDraining('owner'),
    bindings: Object.fromEntries(entries.map(item => [item.channel, all[item.channel]])),
    log: event => assert.notEqual(event.outcome, 'result_mismatch', event.detail),
  });
  const server = createHostServer({ token, instanceId, probe: () => ({}), isOwnerReady: () => !isAppSessionBoundaryPending(), ipcRoute: route,
    isNativeSkillDraining: () => isDraining(),
    profileHold: reason, setPluginEnabled: (...args) => { pluginCalls++; return plugins.setEnabled(...args); },
    input: { stop: () => { turnControlCalls.push('stop'); return { ok: true }; } },
    interactions: { respond: () => { turnControlCalls.push('respond'); return true; } },
    refreshAuth: () => { turnControlCalls.push('renew'); return { ok: true }; },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const controlTurn = async endpoint => {
    const response = await fetch(baseUrl + endpoint, { method: 'POST', headers: {
      authorization: 'Bearer ' + token, 'content-type': 'application/json',
    }, body: '{}' });
    return response.status;
  };
  const proxy = createHostIpcProxy({ baseUrl, token, instanceId,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }), applyAuthState: () => {} });
  const invoke = input => proxy.invoke(entry, [input], document);
  const scan = async () => {
    const result = await proxy.invoke(findHostIpcEntry('skillhub:scan'), [{ projects: [{ projectRoot: root, hash: 'fixture' }] }], document);
    assert.ok(result.skills.some(skill => skill.absolutePath === skillPath));
    return result;
  };
  const prepare = async () => {
    await scan();
    return (await invoke({ phase: 'prepare', absolutePath: skillPath, identity: fileIdentity(skillPath) })).token;
  };
  const claim = (id, nonce = randomUUID()) => invoke({ phase: 'claim', token: id, identity: fileIdentity(skillPath), nonce });
  const begin = (id, nonce) => invoke({ phase: 'begin', token: id, identity: fileIdentity(skillPath), nonce });
  const retry = id => proxy.invoke(findHostIpcEntry('skillhub:retry-uninstall-cleanup'), [id], document);
  const stage = id => path.join(nativeTrashStage(skillPath, id), path.basename(skillPath));
  const setHold = value => { held = value; generation++; };
  const holdThroughMonitor = () => {
    const monitor = createHostProfileCoexistenceMonitor({
      scan: async () => [123], registryDir: path.join(root, 'fixture-no-watch'), log: { warn() {} },
      message: 'Fixture profile held', isCurrent: () => true, holdHandoff: work => { const flight = handoff(work, 'profile'); enteredHandoff(); return flight; },
      input: { isHeldForDesktop: () => held, holdForDesktop: () => setHold(true), releaseDesktopHold: async () => false },
      getPlugins: () => null, refreshPlugins() {}, setState() {}, onInputReleased() {},
    });
    return monitor.scanNow().finally(() => monitor.stop());
  };
  const request = (input, owner = getActiveDataOwnerPushStamp(), doc) => fetch(baseUrl + hostIpcPath(channel), {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token,
      'x-cindy-host-instance': instanceId, 'x-cindy-ipc-contract': hostIpcFingerprint(entry),
      ...(doc ? { [HOST_IPC_CALLER_DOCUMENT_HEADER]: doc } : {}) }, body: JSON.stringify({ args: [input], owner }),
  });
  const prepareInput = () => ({ phase: 'prepare', absolutePath: skillPath, identity: fileIdentity(skillPath) });
  const absent = await request(prepareInput());
  assert.equal(absent.status, 501);
  assert.equal((await absent.json()).error.code, 'UNSUPPORTED_CAPABILITY');
  const fingerprint = () => {
    const hash = createHash('sha256');
    for (const entry of fs.readdirSync(root, { recursive: true }).sort()) {
      const file = path.join(root, entry);
      const stat = fs.lstatSync(file, { bigint: true });
      hash.update(entry);
      if (stat.isFile()) hash.update(fs.readFileSync(file));
      if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(file));
    }
    return hash.digest('hex');
  };
  await scan();
  const beforeHold = fingerprint();
  held = true;
  generation++;
  assert.equal((await request(prepareInput(), getActiveDataOwnerPushStamp(), document.id)).status, 409);
  assert.equal(fs.existsSync(path.join(root, 'profile', 'skillhub', 'uninstall-cleanups')), false);
  assert.equal(fingerprint(), beforeHold);
  held = false;
  generation++;

  beforeProjectRead = async () => { generation += 2; };
  const switchedHold = await request(prepareInput(), getActiveDataOwnerPushStamp(), document.id);
  beforeProjectRead = async () => {};
  assert.equal(switchedHold.status, 409);
  assert.equal((await switchedHold.json()).error.code, 'PRECONDITION_FAILED');
  assert.equal(fs.existsSync(path.join(root, 'profile', 'skillhub', 'uninstall-cleanups')), false);
  assert.equal(fingerprint(), beforeHold);

  let trashes = 0;
  let requests = 0;
  const trashItem = async source => { trashes++; fs.renameSync(source, path.join(root, randomUUID())); };
  const native = () => runNativeSkillUninstall({ absolutePath: skillPath }, { document: document.id, check: () => {},
    confirm: async () => false, invoke: async value => { requests++; return invoke(value); }, trashItem });
  assert.equal((await native()).errorCode, 'CANCELLED');
  assert.equal(requests, 0);
  assert.equal(trashes, 0);
  const linked = path.join(root, '.agents', 'skills', 'link');
  fs.symlinkSync(skillPath, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(() => runNativeSkillUninstall({ absolutePath: linked }, { document: document.id, check: () => {},
    confirm: async () => assert.fail('Cannot approve a linked path'), invoke, trashItem }), { code: 'PRECONDITION_FAILED' });
  fs.unlinkSync(linked);

  const swappedLock = await prepare();
  await withNativeSkillTrashLock(swappedLock, document.id, () => {}, nonce => claim(swappedLock, nonce));
  await withNativeSkillTrashLock(swappedLock, document.id, () => {}, nonce =>
    assert.rejects(() => begin(swappedLock, nonce), { code: 'PRECONDITION_FAILED' }));
  await recover(getActiveDataOwnerPushStamp(), 'restarted-host');
  assert.equal(readUninstallCleanup(swappedLock, false), null);

  const id = await prepare();
  assert.equal(readUninstallCleanup(id, false).phase, 'pending-trash');
  const other = await request({ phase: 'claim', token: id, identity: fileIdentity(skillPath), nonce: randomUUID() }, getActiveDataOwnerPushStamp(), 'second-window');
  assert.equal(other.status, 409);
  await assert.rejects(() => claim(id), { code: 'PRECONDITION_FAILED' });
  await withNativeSkillTrashLock(id, 'other-document', () => {}, nonce =>
    assert.rejects(() => claim(id, nonce), { code: 'PRECONDITION_FAILED' }));
  await withNativeSkillTrashLock(id, document.id, () => {}, async nonce => {
    await assert.rejects(() => claim(id), { code: 'PRECONDITION_FAILED' });
    await claim(id, nonce);
    await assert.rejects(() => claim(id, nonce), { code: 'PRECONDITION_FAILED' });
    await begin(id, nonce);
    await recover(getActiveDataOwnerPushStamp(), 'restarted-host');
    assert.equal(readUninstallCleanup(id, false).phase, 'pending-trash');
    fs.renameSync(skillPath, stage(id));
    await trashItem(stage(id));
  });
  const oldHostOwner = getActiveDataOwnerPushStamp();
  const modules = [new URL('../skills/skillhub-uninstall.ts', import.meta.url),
    new URL('../../../desktop/src/main/userDataPath.ts', import.meta.url),
    new URL('../../../desktop/src/main/appSessionState.ts', import.meta.url)];
  const script = [
    'import { createSkillhubUninstall } from ' + JSON.stringify(modules[0].href) + ';',
    'import { configureUserDataDir, configureAppDataDir } from ' + JSON.stringify(modules[1].href) + ';',
    'import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from ' + JSON.stringify(modules[2].href) + ';',
    'configureUserDataDir(' + JSON.stringify(path.join(root, 'profile')) + ');',
    'configureAppDataDir(' + JSON.stringify(path.join(root, 'app-data')) + ');',
    'commitVolatileAppSession("cloud", "skill-owner");',
    'const recovery = createSkillhubUninstall({ readCloudUserId: () => null, isOwnerCurrent: () => true,',
    'isOwnerBoundaryPending: () => false, assertWritable: () => {}, profileHoldGeneration: () => 0,',
    'onError: error => { throw error; } });',
    'await recovery.recover(getActiveDataOwnerPushStamp(), "restarted-host");',
  ].join(' ');
  await promisify(execFile)(process.execPath, [
    '--import', new URL('../loaders/test-region.mjs', import.meta.url).href, '--import', 'tsx',
    '--import', new URL('../loaders/register-raw.mjs', import.meta.url).href,
    '--input-type=module', '--eval', script,
  ], { timeout: 8_000 });
  assert.deepEqual(getActiveDataOwnerPushStamp(), oldHostOwner);
  advance(30_000);
  assert.equal(readUninstallCleanup(id, false), null);
  assert.equal(fs.existsSync(skillPath), false);
  assert.equal(trashes, 1);

  seed();
  const unchanged = await prepare();
  const stamp = getActiveDataOwnerPushStamp();
  commitVolatileAppSession('cloud', 'skill-owner', true);
  const stale = await request({ phase: 'claim', token: unchanged, identity: fileIdentity(skillPath), nonce: randomUUID() }, stamp, document.id);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, 'owner_scope_changed');
  const attemptedAdoption = await request({ phase: 'claim', token: unchanged, identity: fileIdentity(skillPath), nonce: randomUUID() }, getActiveDataOwnerPushStamp(), document.id);
  assert.equal(attemptedAdoption.status, 409);
  assert.equal((await attemptedAdoption.json()).error.code, 'owner_scope_changed');
  await recover(getActiveDataOwnerPushStamp(), 'restarted-host');
  assert.equal(readUninstallCleanup(unchanged, false), null);
  assert.equal(fs.existsSync(mdPath), true);
  assert.equal(trashes, 1);

  await scan();
  for (const replacedByLink of [false, true]) {
    const initial = fileIdentity(skillPath);
    const moved = path.join(root, randomUUID());
    const attempt = runNativeSkillUninstall({ absolutePath: skillPath }, { document: document.id, check: () => {}, confirm: async () => true,
      invoke: async input => {
        const reply = await invoke(input);
        if (input.phase === 'claim') {
          fs.renameSync(skillPath, moved);
          if (replacedByLink) fs.symlinkSync(moved, skillPath, process.platform === 'win32' ? 'junction' : 'dir');
          else seed();
        }
        return reply;
      }, trashItem });
    await assert.rejects(attempt, { code: 'PRECONDITION_FAILED' });
    assert.notEqual(fileIdentity(skillPath), initial);
    assert.equal(trashes, 1);
    fs.rmSync(skillPath, { recursive: true });
    fs.renameSync(moved, skillPath);
    await recover(getActiveDataOwnerPushStamp(), 'restarted-host');
    await scan();
  }
  await registryService.addInstall('example', skillPath, {
    version: '1', authorId: 'fixture', origin: 'installed', folderHash: '', installedAt: 1, updatedAt: 1,
  });
  const backup = path.join(root, 'profile', 'skillhub', 'manifests-backup');
  const displacedBackup = path.join(root, 'registry-backup');
  fs.renameSync(backup, displacedBackup);
  fs.symlinkSync(displacedBackup, backup, process.platform === 'win32' ? 'junction' : 'dir');
  const removed = await runNativeSkillUninstall({ absolutePath: skillPath }, { document: document.id, check: () => {}, confirm: async () => true, invoke, trashItem });
  assert.equal(removed.success, true);
  assert.equal(typeof removed.cleanupToken, 'string');
  assert.equal(trashes, 2);
  fs.unlinkSync(backup);
  fs.renameSync(displacedBackup, backup);
  const retried = await retry(removed.cleanupToken);
  assert.deepEqual(retried, { complete: true });
  assert.equal(trashes, 2);
  assert.equal(await registryService.readManifest('example', { readOnly: true }), null);

  assert.deepEqual(refreshed.pop(), { owner: getActiveDataOwnerPushStamp(), project: root });

  seed();
  await scan();
  const run = (invokeNative, trash = trashItem, clocks = {}) => runNativeSkillUninstall({ absolutePath: skillPath }, {
    ...clocks, document: document.id, check() {}, confirm: async () => true, invoke: invokeNative, trashItem: trash,
  });
  await assert.rejects(() => run(async input => {
    const reply = await invoke(input);
    if (input.phase === 'claim') await holdThroughMonitor();
    return reply;
  }), { code: 'PRECONDITION_FAILED' });
  assert.equal(trashes, 2);
  assert.equal(fs.existsSync(mdPath), true);
  setHold(false);
  await recover(getActiveDataOwnerPushStamp(), instanceId);

  await scan();
  let holdFlight;
  const running = Promise.withResolvers();
  enteredHandoff = running.resolve;
  const releaseTrash = Promise.withResolvers();
  let holdComplete = false;
  const active = run(invoke, async source => {
    holdFlight = holdThroughMonitor().then(() => { holdComplete = true; });
    await releaseTrash.promise;
    assert.equal(holdComplete, false);
    assert.equal(path.basename(source), 'example');
    assert.ok(path.basename(path.dirname(source)).startsWith('.cindy-uninstall-'));
    await trashItem(source);
  });
  await running.promise;
  enteredHandoff = () => {};
  assert.equal(held, true);
  assert.equal(isDraining(), true);
  assert.equal(isDraining('owner'), false);
  const turnControlPaths = ['/api/input/stop', '/api/interactions/respond', '/api/auth/refresh'];
  for (const endpoint of turnControlPaths) assert.equal(await controlTurn(endpoint), 200, endpoint);
  assert.deepEqual(turnControlCalls, ['stop', 'respond', 'renew']);
  const drainingBytes = fingerprint();
  await assert.rejects(proxy.invoke(findHostIpcEntry('skillhub:set-enabled'), [{ absolutePath: skillPath, enabled: false }], document),
    { code: 'PRECONDITION_FAILED' });
  assert.equal(fingerprint(), drainingBytes);
  releaseTrash.resolve();
  assert.equal((await active).success, true);
  await holdFlight;
  assert.equal(held, true);
  assert.equal(trashes, 3);
  assert.deepEqual(refreshed, []);
  setHold(false);
  await recover(getActiveDataOwnerPushStamp(), instanceId);
  assert.deepEqual(refreshed, [{ owner: getActiveDataOwnerPushStamp(), project: root }]);

  seed();
  const interrupted = await prepare();
  const activeStamp = getActiveDataOwnerPushStamp();
  await withNativeSkillTrashLock(interrupted, document.id, () => {}, async nonce => {
    await claim(interrupted, nonce);
    await begin(interrupted, nonce);
    const before = fileIdentity(skillPath);
    fs.renameSync(skillPath, stage(interrupted));
    const draining = handoff(() => setHold(true));
    advance(30_000);
    await draining;
    await new Promise(resolve => setImmediate(resolve));
    assert.ok([...timers.values()].some(timer => timer.due <= clock + 100), 'busy expired lease scheduled another recovery pass');
    assert.equal(held, true);
    assert.equal(fileIdentity(stage(interrupted)), before);
  });
  setHold(false);
  const expiredBytes = fingerprint();
  await assert.rejects(invoke({ phase: 'settle', token: interrupted }), { code: 'PRECONDITION_FAILED' });
  assert.equal(fingerprint(), expiredBytes);
  advance(100);
  assert.equal(fs.existsSync(mdPath), true);
  await recover(activeStamp, 'restarted-host');
  assert.equal(readUninstallCleanup(interrupted, false), null);
  assert.equal(fs.existsSync(mdPath), true);
  assert.equal(trashes, 3);

  await scan();
  const rename = fs.renameSync;
  const displaced = path.join(root, 'preserved-original');
  let swapped;
  const replace = t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (from !== skillPath || !path.basename(path.dirname(to)).startsWith('.cindy-uninstall-')) return;
    swapped = to;
    rename(to, displaced);
    fs.mkdirSync(to);
  });
  const unsafe = await run(invoke);
  replace.mock.restore();
  assert.equal(unsafe.success, false);
  assert.equal(trashes, 3);
  assert.ok(swapped && fs.existsSync(swapped));
  fs.rmdirSync(swapped);
  rename(displaced, swapped);
  await recover(activeStamp, 'restarted-host');
  assert.equal(fs.existsSync(mdPath), true);

  const expiredRetry = await prepare();
  await withNativeSkillTrashLock(expiredRetry, document.id, () => {}, async nonce => {
    await claim(expiredRetry, nonce);
    await begin(expiredRetry, nonce);
    fs.renameSync(skillPath, stage(expiredRetry));
  });
  clock += 30_001;
  const staleReplyBytes = fingerprint();
  await assert.rejects(invoke({ phase: 'settle', token: expiredRetry }), { code: 'PRECONDITION_FAILED' });
  assert.equal(fingerprint(), staleReplyBytes);
  assert.deepEqual(await retry(expiredRetry), { complete: true });
  const immediateHandoff = handoff(() => true);
  assert.equal(await Promise.race([immediateHandoff, new Promise(resolve => setImmediate(() => resolve(false)))]), true);

  const deadlineToken = await prepare();
  await withNativeSkillTrashLock(deadlineToken, document.id, () => {}, async nonce => {
    await claim(deadlineToken, nonce);
    await begin(deadlineToken, nonce);
    const alreadyScheduled = new Set(timers.keys());
    const stillDraining = handoff(() => true);
    const [id, hardDeadline] = [...timers].find(([id]) => !alreadyScheduled.has(id)) ?? [];
    assert.ok(hardDeadline, 'handoff owns a separate deadline');
    clock += 30_000;
    timers.delete(id);
    hardDeadline.run();
    assert.equal(await stillDraining, true);
  });
  await recover(getActiveDataOwnerPushStamp(), 'restarted-host');

  await scan();
  let changedLock;
  const lockBytes = await run(async input => {
    const reply = await invoke(input);
    if (input.phase === 'begin') {
      changedLock = path.join(root, 'app-data', 'Cindy', 'shared-skill-mutation-locks', 'native-trash', input.token + '.lock');
      const lock = JSON.parse(fs.readFileSync(changedLock, 'utf8'));
      fs.writeFileSync(changedLock, JSON.stringify({ ...lock, pid: 1_000_000_000 }));
    }
    return reply;
  });
  assert.equal(lockBytes.success, false);
  assert.equal(trashes, 3);
  fs.unlinkSync(changedLock);

  const legacy = await prepare();
  const previous = readUninstallCleanup(legacy, false);
  writeUninstallCleanup({ ...previous, phase: 'prepared', nativeTrash: undefined });
  assert.ok((await scan()).pendingCleanups.some(item => item.token === legacy));
  assert.deepEqual(await retry(legacy), { complete: true, source: skillPath });
  assert.equal((await runNativeSkillUninstall({ absolutePath: skillPath }, {
    document: document.id, check() {}, confirm: async () => false, invoke, trashItem,
  })).success, false);
  assert.deepEqual(await retry(legacy), { complete: false });
  assert.equal(trashes, 3);
  assert.equal(fs.existsSync(mdPath), true);

  const gone = await prepare();
  const prior = readUninstallCleanup(gone, false);
  writeUninstallCleanup({ ...prior, phase: 'prepared', nativeTrash: undefined });
  rename(skillPath, path.join(root, 'embedded-trash'));
  assert.deepEqual(await retry(gone), { complete: true });
  assert.equal(readUninstallCleanup(gone, false), null);
  assert.equal(trashes, 3);

  for (const changed of [false, true]) {
    seed();
    const linkReceipt = await prepare();
    const prior = readUninstallCleanup(linkReceipt, false);
    const external = path.join(root, randomUUID());
    fs.renameSync(skillPath, external);
    fs.symlinkSync(external, skillPath, process.platform === 'win32' ? 'junction' : 'dir');
    writeUninstallCleanup({ ...prior, phase: 'prepared', nativeTrash: undefined, linkOnly: true,
      resolved: external, sourceIdentity: fileIdentity(external, true),
      operationIdentity: fileIdentity(skillPath), links: [{ path: skillPath, value: fs.readlinkSync(skillPath), identity: fileIdentity(skillPath) }],
    });
    if (changed) {
      const successor = path.join(root, randomUUID());
      fs.mkdirSync(successor);
      fs.unlinkSync(skillPath);
      fs.symlinkSync(successor, skillPath, process.platform === 'win32' ? 'junction' : 'dir');
      const listing = await proxy.invoke(findHostIpcEntry('skillhub:scan'), [], document);
      assert.ok(listing.pendingCleanups.some(item => item.token === linkReceipt));
      assert.deepEqual(await retry(linkReceipt), { complete: true });
      assert.equal(fs.realpathSync.native(skillPath), successor);
    } else {
      await recover(getActiveDataOwnerPushStamp(), 'restarted-host');
      assert.equal(fs.realpathSync.native(skillPath), external);
    }
    assert.equal(readUninstallCleanup(linkReceipt, false), null);
    assert.ok(fs.existsSync(path.join(external, 'SKILL.md')));
    fs.unlinkSync(skillPath);
  }

  skillPath = path.join(root, '.agents', 'skills', 'example.md');
  mdPath = skillPath;
  fs.writeFileSync(skillPath, '---\nname: example\ndescription: fixture\n---\nOriginal');
  await scan();
  let stagedFile;
  const link = fs.linkSync;
  const racingSuccessor = t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === skillPath) {
      stagedFile = from;
      fs.writeFileSync(to, 'Successor', { flag: 'wx' });
    }
    return link(from, to);
  });
  const restored = await run(invoke, async () => { throw new Error('fixture OS did not trash'); });
  racingSuccessor.mock.restore();
  assert.equal(restored.success, false);
  assert.equal(fs.readFileSync(skillPath, 'utf8'), 'Successor');
  assert.match(fs.readFileSync(stagedFile, 'utf8'), /Original/);
  fs.unlinkSync(skillPath);
  await recover(getActiveDataOwnerPushStamp(), 'restarted-host');
  assert.match(fs.readFileSync(skillPath, 'utf8'), /Original/);

  const profileDir = path.join(root, 'profile');
  const hostHello = Promise.withResolvers();
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'desktop'],
    onHello: id => { if (id === 'host') hostHello.resolve(); },
  });
  t.after(() => relay.close());
  const deviceLink = createHostDeviceLink({
    profileDir, worktree: createHostWorktreeLifecycle(profileDir), version: 'test', getWsUrl: () => relay.url,
    profileHold: () => held ? 'Profile is held' : null, businessWriteHold: reason,
    getToken: async () => 'synthetic-host', canRegister: () => true,
    subscribe: () => () => {}, invoke: () => assert.fail('Filesystem browsing is directly registered'),
  });
  t.after(() => deviceLink.stop());
  await deviceLink.setEnabled(true);
  await hostHello.promise;
  const controller = new DeviceLinkClient({
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-desktop',
    getHello: () => ({ deviceName: 'fixture', platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (url, headers) => new WebSocket(url, { headers }),
  });
  t.after(() => controller.stop());
  controller.start();
  await controller.waitUntilOnline(3000);
  await controller.openLink('host', { controllerName: 'fixture', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });

  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profileDir, ownerId: 'skill-owner' });
  t.after(() => manager.disposeNotificationIndex());
  const zip = new JSZip().file('ghost.json', JSON.stringify({
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'drain-fixture',
    name: 'Drain fixture', kind: 'chip', version: '1.0.0', entry: 'main.js',
    skill: { items: [{ dir: 'skills/demo', name: 'demo', description: 'Approved fixture' }] },
  })).file('main.js', '').file('skills/demo/SKILL.md', '---\nname: demo\ndescription: Approved fixture\n---\nApproved body\n');
  const archive = path.join(root, 'fixture.cindy');
  fs.writeFileSync(archive, await zip.generateAsync({ type: 'nodebuffer' }));
  const { ghost } = await manager.install(archive, { namespace: null, uiCapabilityApproved: true });
  assert.ok(ghost);
  const pluginId = installedGhostStoragePart(ghost);
  plugins = await createHostPluginRuntime({
    profileDir, ownerId: 'skill-owner', manager, assertWritable, isProfileHeld: () => Boolean(reason()),
    assets: { bridgeSource: '', executablePath: null, nodeWorker: '', libraryWorker: '', close: async () => {} },
    credentials: { read: () => null, write() {}, remove() {} },
    getLoginEmail: () => null, getSession: () => undefined, invalidateFileConfirmations() {}, requestFileConfirmation: async () => false,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }), publish() {},
  });
  t.after(() => plugins.close());
  const setPluginEnabled = enabled => fetch(baseUrl + '/api/ghosts/set-enabled', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ id: pluginId, enabled }),
  });
  const disable = () => setPluginEnabled(false);
  const committing = Promise.withResolvers();
  const resumePlugin = Promise.withResolvers();
  const persist = manager.setEnabled.bind(manager);
  const blockCommit = t.mock.method(manager, 'setEnabled', async (...args) => {
    committing.resolve();
    await resumePlugin.promise;
    return persist(...args);
  });
  const admittedBeforeDrain = disable();
  await committing.promise;
  let ownerHandoff, duringDrain;
  const child = path.join(root, 'blocked-project');
  await scan();
  const drained = await run(invoke, async source => {
    ownerHandoff = handoff(() => true);
    for (const endpoint of turnControlPaths) assert.equal(await controlTurn(endpoint), 409, endpoint);
    assert.deepEqual(turnControlCalls, ['stop', 'respond', 'renew']);
    const bytes = fingerprint();
    const read = async response => ({ status: response.status, body: await response.json() });
    const dispatched = pluginCalls;
    const fresh = await read(await disable());
    resumePlugin.resolve();
    const preAdmitted = await read(await admittedBeforeDrain);
    const mkdir = await controller.invoke('host', { channel: 'fs:mkdir-p', args: [{ path: child }] });
    const stat = await controller.invoke('host', { channel: 'fs:stat-path', args: [{ path: root }] });
    duringDrain = { held, draining: isDraining(), fresh, preAdmitted, dispatched: pluginCalls - dispatched, unchanged: fingerprint() === bytes,
      enabled: manager.findInstalledInstance(pluginId).enabled, mkdir, stat };
    await trashItem(source);
  });
  blockCommit.mock.restore();
  assert.equal(duringDrain.held, false);
  assert.equal(duringDrain.draining, true);
  for (const reply of [duringDrain.fresh, duringDrain.preAdmitted]) {
    assert.equal(reply.status, 409, JSON.stringify(reply.body));
  }
  assert.equal(duringDrain.dispatched, 0);
  assert.equal(duringDrain.mkdir.ok, false, JSON.stringify(duringDrain.mkdir));
  assert.equal(fs.existsSync(child), false);
  assert.equal(duringDrain.stat.ok, true);
  assert.equal(duringDrain.unchanged, true);
  assert.equal(duringDrain.enabled, true);
  assert.equal(drained.success, true);
  assert.equal(await ownerHandoff, true);

  fs.writeFileSync(skillPath, '---\nname: example\ndescription: fixture\n---\nClock rollback');
  await scan();
  let elapsed = 0;
  const trashCount = trashes;
  await assert.rejects(run(async input => {
    const reply = await invoke(input);
    if (input.phase === 'begin') {
      const transition = handoff(() => true);
      elapsed += 30_000;
      advance(30_000);
      clock -= 60_000;
      assert.equal(await transition, true);
    }
    return reply;
  }, trashItem, { wallNow: () => clock, monotonicNow: () => elapsed }), { code: 'PRECONDITION_FAILED' });
  assert.equal(trashes, trashCount);
  assert.match(fs.readFileSync(skillPath, 'utf8'), /Clock rollback/);
  await recover(getActiveDataOwnerPushStamp(), 'after-monotonic-host');

  assert.equal((await disable()).status, 200);
  const snapshots = path.join(ownerScopedPath(profileDir, 'skill-owner'), 'ghost-install-state', 'skill-snapshots');
  const originalMkdir = fs.promises.mkdir;
  const snapshotsDuringHold = [];
  for (const desktopHold of [false, true]) {
    fs.rmSync(snapshots, { recursive: true, force: true });
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const pauseSnapshot = t.mock.method(fs.promises, 'mkdir', async (dir, opts) => {
      const value = await originalMkdir(dir, opts);
      if (dir === snapshots) { entered.resolve(); await resume.promise; }
      return value;
    });
    await scan();
    let transition;
    const finished = await run(invoke, async source => {
      const pending = setPluginEnabled(true);
      await Promise.race([entered.promise, pending.then(async response => assert.fail('Did not enter mkdir: ' + response.status + ' ' + await response.clone().text()))]);
      const draining = Promise.withResolvers();
      enteredHandoff = draining.resolve;
      transition = desktopHold ? holdThroughMonitor() : handoff(() => {});
      if (desktopHold) await draining.promise;
      assert.equal(isDraining(), true);
      assert.equal(held, desktopHold);
      resume.resolve();
      const rejected = await pending;
      const rejection = await rejected.json();
      assert.equal(rejected.status, 409, JSON.stringify(rejection));
      assert.equal(rejection.error, 'PRECONDITION_FAILED');
      snapshotsDuringHold.push({ desktopHold, entries: fs.readdirSync(snapshots, { recursive: true }) });
      assert.equal(manager.findInstalledInstance(pluginId).enabled, false);
      await trashItem(source);
    });
    pauseSnapshot.mock.restore();
    assert.equal(finished.success, true);
    await transition;
    enteredHandoff = () => {};
    if (desktopHold) setHold(false);
    if (!desktopHold) fs.writeFileSync(skillPath, '---\nname: example\ndescription: fixture\n---\nSnapshot interleave');
  }
  assert.deepEqual(snapshotsDuringHold, [{ desktopHold: false, entries: [] }, { desktopHold: true, entries: [] }]);
  assert.equal((await setPluginEnabled(true)).status, 200);
  assert.ok(fs.readdirSync(snapshots, { recursive: true }).some(file => file.endsWith('SKILL.md')));
  assert.equal(manager.findInstalledInstance(pluginId).enabled, true);

  skillPath = path.join(root, '.agents', 'skills', 'example');
  mdPath = path.join(skillPath, 'SKILL.md');
  seed();
  await scan();
  let ownerDrain;
  let releaseOwnerBoundary;
  let settledToken;
  try {
    await assert.rejects(run(input => {
      if (input.phase === 'settle') settledToken = input.token;
      return invoke(input);
    }, async source => {
      releaseOwnerBoundary = beginAppSessionBoundary();
      ownerDrain = handoff(() => true);
      assert.equal(await controlTurn('/api/input/stop'), 409);
      assert.equal((await request(prepareInput(), getActiveDataOwnerPushStamp(), document.id)).status, 409);
      await trashItem(source);
    }), { code: 'OWNER_CHANGED' });
    assert.equal(await ownerDrain, true);
    assert.ok(settledToken);
    assert.equal(readUninstallCleanup(settledToken, false), null);
  } finally {
    releaseOwnerBoundary?.();
  }

  seed();
  await registryService.addInstall('example', skillPath, {
    version: '1', authorId: 'fixture', origin: 'installed', folderHash: '', installedAt: 1, updatedAt: 1,
  });
  const expiring = await prepare();
  await withNativeSkillTrashLock(expiring, document.id, () => {}, async nonce => {
    await claim(expiring, nonce);
    await begin(expiring, nonce);
    fs.renameSync(skillPath, stage(expiring));
    await trashItem(stage(expiring));
  });
  const removingRegistry = Promise.withResolvers();
  const releaseRegistry = Promise.withResolvers();
  const registryFile = path.join(root, 'profile', 'skillhub', 'manifests', 'example.json');
  const readFile = fs.promises.readFile.bind(fs.promises);
  const registryMock = t.mock.method(fs.promises, 'readFile', async (...args) => {
    if (args[0] === registryFile) {
      removingRegistry.resolve();
      await releaseRegistry.promise;
    }
    return readFile(...args);
  });
  const releaseExpiredBoundary = beginAppSessionBoundary();
  let transitioned = false;
  const expiryHandoff = handoff(() => { transitioned = true; });
  try {
    advance(30_000);
    await Promise.race([removingRegistry.promise, expiryHandoff.then(() => assert.fail('Owner changed before cleanup'))]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(transitioned, false);
  } finally {
    releaseRegistry.resolve();
    await expiryHandoff;
    releaseExpiredBoundary();
    registryMock.mock.restore();
  }
  assert.equal(transitioned, true);
  assert.equal(readUninstallCleanup(expiring, false), null);

  skillPath = path.join(root, '.agents', 'skills', 'shutdown-fixture');
  mdPath = path.join(skillPath, 'SKILL.md');
  seed();
  await scan();
  const previousOwner = getActiveDataOwnerPushStamp();
  const refreshCount = refreshed.length;
  beforeRefreshMaker = () => {
    beforeRefreshMaker = () => {};
    commitVolatileAppSession('cloud', 'skill-owner', true);
  };
  await assert.rejects(run(invoke, trashItem), { code: 'OWNER_CHANGED' });
  assert.equal(getActiveDataOwnerPushStamp().dataOwnerId, previousOwner.dataOwnerId);
  assert.notEqual(getActiveDataOwnerPushStamp().ownerGeneration, previousOwner.ownerGeneration);
  assert.equal(fs.existsSync(mdPath), false);
  assert.equal(refreshed.length, refreshCount);
  for (const stopping of [false, true]) {
    seed();
    await scan();
    const enteredTrash = Promise.withResolvers();
    const finishTrash = Promise.withResolvers();
    const uninstalling = run(invoke, async source => {
      enteredTrash.resolve();
      await finishTrash.promise;
      await trashItem(source);
    });
    await Promise.race([enteredTrash.promise, uninstalling.then(() => assert.fail('Expected an active trash lease'))]);
    if (!stopping) server.freezeOwnerRequests();
    const boundary = handoff(() => {});
    const stopped = stopping ? server.stopAccepting(boundary) : boundary;
    try {
      const blocked = await fetch(baseUrl + '/sessions', { headers: { authorization: 'Bearer ' + token } });
      assert.equal(blocked.status, stopping ? 503 : 409);
      assert.equal((await request(prepareInput(), getActiveDataOwnerPushStamp(), document.id)).status, 409);
    } finally {
      finishTrash.resolve();
    }
    assert.equal((await uninstalling).success, true);
    await stopped;
    assert.equal(server.listening, !stopping);
    if (!stopping) server.resumeOwnerRequests();
  }
});

test('Skill uninstall recovery survives reboot st_dev drift while rejecting same-run drift and replaced entries', {
  skip: process.platform === 'win32',
  timeout: slowFsScaledTimeout(15_000, 'reboot st_dev drift uninstall recovery exercises rollback, post-trash cleanup, legacy links and same-run rejection'),
}, async t => {
  t = lifoCleanup(t);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-uninstall-dev-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dev = await installDevRenumbering(t, root);
  configureUserDataDir(path.join(root, 'profile'));
  configureAppDataDir(path.join(root, 'app-data'));
  commitVolatileAppSession('cloud', 'skill-owner');

  let recover;
  let clock = Date.now();
  const refreshed = [];
  const errors = [];
  let skillPath = path.join(root, '.agents', 'skills', 'example');
  let mdPath = path.join(skillPath, 'SKILL.md');
  const claudeLink = path.join(root, '.claude', 'skills', 'example');
  const seed = (body = 'Body') => {
    skillPath = path.join(root, '.agents', 'skills', 'example');
    mdPath = path.join(skillPath, 'SKILL.md');
    fs.mkdirSync(skillPath, { recursive: true });
    fs.writeFileSync(mdPath, ['---', 'name: example', 'description: Fixture skill', '---', body].join('\n'));
    fs.mkdirSync(path.dirname(claudeLink), { recursive: true });
    if (fs.lstatSync(claudeLink, { bigint: true, throwIfNoEntry: false })) fs.unlinkSync(claudeLink);
    fs.symlinkSync(skillPath, claudeLink, 'dir');
  };
  seed('Version A');

  const { reason, assertWritable } = createHostWriteAdmission(() => null, () => false);
  const all = skillhubIpcBindings({ skillhub: {
    getMaker: () => ({ listCustomizations: async () => ({ errors: [], items: [{ kind: 'skill', engine: 'claude-code',
      scope: 'project', name: 'example', absolutePath: skillPath, mdPath, workingDir: root }] }) }),
    getBuiltInSkills: () => [], getManagedSkillRoots: () => [],
    registerUninstallRecovery: work => { recover = work; },
    onUninstallRecoveryError: error => errors.push(error),
    uninstallNow: () => clock,
    uninstallSchedule: () => () => {},
    getProjectSkillMaker: () => ({ listAgentSkills: async () => { refreshed.push(root); return { skills: [] }; } }),
    getProjectRoots: async () => [root], getProjectRootsSync: () => [root],
    assertWritable, profileHoldGeneration: () => 0,
    fetch: () => assert.fail('SkillHub market should be untouched'), onUsageRefreshed: () => {},
  } });
  const entries = ['skillhub:scan', channel, 'skillhub:retry-uninstall-cleanup'].map(value => findHostIpcEntry(value));
  const route = createSkillhubHostIpcRoute({ instanceId, entries, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, allowOwnerDrainSettlement: () => false,
    bindings: Object.fromEntries(entries.map(item => [item.channel, all[item.channel]])),
    log: event => assert.notEqual(event.outcome, 'result_mismatch', event.detail),
  });
  const server = createHostServer({ token, instanceId, probe: () => ({}), isOwnerReady: () => true, ipcRoute: route, profileHold: reason });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const proxy = createHostIpcProxy({ baseUrl, token, instanceId,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }), applyAuthState: () => {} });
  const invoke = input => proxy.invoke(entry, [input], document);
  const scan = () => proxy.invoke(findHostIpcEntry('skillhub:scan'), [{ projects: [{ projectRoot: root, hash: 'fixture' }] }], document);
  const prepare = async () => {
    await scan();
    return (await invoke({ phase: 'prepare', absolutePath: skillPath, identity: fileIdentity(skillPath) })).token;
  };
  const stageFile = id => path.join(nativeTrashStage(skillPath, id), path.basename(skillPath));

  const rollbackToken = await prepare();
  await withNativeSkillTrashLock(rollbackToken, document.id, () => {}, async nonce => {
    await invoke({ phase: 'claim', token: rollbackToken, identity: fileIdentity(skillPath), nonce });
    await invoke({ phase: 'begin', token: rollbackToken, identity: fileIdentity(skillPath), nonce });
    fs.renameSync(skillPath, stageFile(rollbackToken));
  });
  dev.bump([path.dirname(skillPath), nativeTrashStage(skillPath, rollbackToken), stageFile(rollbackToken)]);
  await recover(getActiveDataOwnerPushStamp(), 'after-reboot-host');
  assert.deepEqual(errors, []);
  assert.match(fs.readFileSync(mdPath, 'utf8'), /Version A/);
  assert.equal(fs.existsSync(nativeTrashStage(skillPath, rollbackToken)), false);
  assert.equal(readUninstallCleanup(rollbackToken, false), null);

  await registryService.addInstall('example', skillPath, {
    version: '1', authorId: 'fixture', origin: 'installed', folderHash: '', installedAt: 1, updatedAt: 1,
  });
  const removedToken = await prepare();
  await withNativeSkillTrashLock(removedToken, document.id, () => {}, async nonce => {
    await invoke({ phase: 'claim', token: removedToken, identity: fileIdentity(skillPath), nonce });
    await invoke({ phase: 'begin', token: removedToken, identity: fileIdentity(skillPath), nonce });
    fs.renameSync(skillPath, stageFile(removedToken));
    fs.rmSync(stageFile(removedToken), { recursive: true });
  });
  const refreshedBefore = refreshed.length;
  dev.bump([path.dirname(skillPath), nativeTrashStage(skillPath, removedToken), claudeLink]);
  await recover(getActiveDataOwnerPushStamp(), 'after-reboot-host-2');
  assert.deepEqual(errors, []);
  assert.equal(fs.existsSync(nativeTrashStage(skillPath, removedToken)), false);
  assert.equal(fs.lstatSync(claudeLink, { bigint: true, throwIfNoEntry: false }), undefined);
  assert.equal(await registryService.getInstall('example', skillPath), null);
  assert.equal(readUninstallCleanup(removedToken, false), null);
  assert.equal(refreshed.length, refreshedBefore + 1);

  seed('Version B');
  const replacedToken = await prepare();
  await withNativeSkillTrashLock(replacedToken, document.id, () => {}, async nonce => {
    await invoke({ phase: 'claim', token: replacedToken, identity: fileIdentity(skillPath), nonce });
    await invoke({ phase: 'begin', token: replacedToken, identity: fileIdentity(skillPath), nonce });
    fs.renameSync(skillPath, stageFile(replacedToken));
  });
  dev.bump([path.dirname(skillPath), nativeTrashStage(skillPath, replacedToken), stageFile(replacedToken)]);
  const realStaged = stageFile(replacedToken);
  const backupStaged = path.join(root, 'real-staged-backup');
  fs.renameSync(realStaged, backupStaged);
  fs.mkdirSync(realStaged, { recursive: true });
  fs.writeFileSync(path.join(realStaged, 'SKILL.md'), 'impostor');
  await recover(getActiveDataOwnerPushStamp(), 'after-reboot-host-3');
  assert.equal(fs.existsSync(skillPath), false);
  assert.notEqual(readUninstallCleanup(replacedToken, false), null);
  fs.rmSync(realStaged, { recursive: true });
  fs.renameSync(backupStaged, realStaged);
  await recover(getActiveDataOwnerPushStamp(), 'after-reboot-host-3');
  assert.match(fs.readFileSync(mdPath, 'utf8'), /Version B/);
  assert.equal(readUninstallCleanup(replacedToken, false), null);

  const sameRunToken = await prepare();
  await withNativeSkillTrashLock(sameRunToken, document.id, () => {}, async nonce => {
    await invoke({ phase: 'claim', token: sameRunToken, identity: fileIdentity(skillPath), nonce });
    await invoke({ phase: 'begin', token: sameRunToken, identity: fileIdentity(skillPath), nonce });
    fs.renameSync(skillPath, stageFile(sameRunToken));
    fs.rmSync(stageFile(sameRunToken), { recursive: true });
    dev.bump([path.dirname(skillPath), nativeTrashStage(skillPath, sameRunToken)]);
  });
  const settled = await invoke({ phase: 'settle', token: sameRunToken });
  assert.equal(settled.success, false);
  assert.equal(settled.cleanupToken, sameRunToken);
  assert.notEqual(readUninstallCleanup(sameRunToken, false), null);
  await recover(getActiveDataOwnerPushStamp(), 'after-reboot-host-4');
  assert.equal(readUninstallCleanup(sameRunToken, false), null);

  seed('Legacy Removed');
  const legacyRemovedToken = randomUUID();
  const legacySourceId = fileIdentity(skillPath, true);
  const legacyLinkId = fileIdentity(claudeLink);
  fs.rmSync(skillPath, { recursive: true });
  writeUninstallCleanup({
    version: 2,
    token: legacyRemovedToken,
    ownerId: 'skill-owner',
    phase: 'removed',
    lockNames: ['example'],
    skillName: 'example',
    resolved: skillPath,
    sourceIdentity: legacySourceId,
    operationPath: skillPath,
    operationIdentity: legacySourceId,
    linkOnly: false,
    registryMatch: null,
    links: [{ path: claudeLink, value: skillPath, identity: legacyLinkId }],
    activation: null,
    undoIgnore: false,
    deferIgnore: true,
    cloudUserId: null,
  });
  dev.bump([path.dirname(skillPath), claudeLink]);
  await recover(getActiveDataOwnerPushStamp(), 'after-reboot-host-5');
  assert.deepEqual(errors, []);
  assert.equal(fs.lstatSync(claudeLink, { bigint: true, throwIfNoEntry: false }), undefined);
  assert.equal(readUninstallCleanup(legacyRemovedToken, false), null);

  seed('Legacy Prepared');
  const legacyPreparedToken = randomUUID();
  const legacyPreparedId = fileIdentity(skillPath);
  const legacyPreparedSourceId = fileIdentity(skillPath, true);
  writeUninstallCleanup({
    version: 2,
    token: legacyPreparedToken,
    ownerId: 'skill-owner',
    phase: 'prepared',
    lockNames: ['example'],
    skillName: 'example',
    resolved: skillPath,
    sourceIdentity: legacyPreparedSourceId,
    operationPath: skillPath,
    operationIdentity: legacyPreparedId,
    linkOnly: false,
    registryMatch: null,
    links: [],
    activation: null,
    undoIgnore: false,
    deferIgnore: true,
    cloudUserId: null,
  });
  dev.bump([path.dirname(skillPath), skillPath]);
  await scan();
  const retried = await proxy.invoke(findHostIpcEntry('skillhub:retry-uninstall-cleanup'), [legacyPreparedToken], document);
  assert.deepEqual(retried, { complete: true, source: skillPath });
  assert.equal(readUninstallCleanup(legacyPreparedToken, false), null);

  seed('Mid Async Drift');
  const midAsyncToken = await prepare();
  await withNativeSkillTrashLock(midAsyncToken, document.id, () => {}, async nonce => {
    await invoke({ phase: 'claim', token: midAsyncToken, identity: fileIdentity(skillPath), nonce });
    await invoke({ phase: 'begin', token: midAsyncToken, identity: fileIdentity(skillPath), nonce });
    fs.renameSync(skillPath, stageFile(midAsyncToken));
    fs.rmSync(stageFile(midAsyncToken), { recursive: true });
  });
  const midAsyncStage = nativeTrashStage(skillPath, midAsyncToken);
  dev.bump([path.dirname(skillPath), midAsyncStage, claudeLink]);
  const origRmdir = fs.rmdirSync;
  let bumpedAfterRmdir = false;
  const rmdirMock = t.mock.method(fs, 'rmdirSync', (dir, options) => {
    const out = origRmdir(dir, options);
    if (!bumpedAfterRmdir && dir === midAsyncStage) {
      bumpedAfterRmdir = true;
      dev.bump([path.dirname(skillPath), claudeLink]);
    }
    return out;
  });
  await recover(getActiveDataOwnerPushStamp(), 'after-reboot-host-mid-async');
  rmdirMock.mock.restore();
  assert.equal(bumpedAfterRmdir, true);
  assert.equal(fs.lstatSync(claudeLink, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink(), true);
  assert.notEqual(readUninstallCleanup(midAsyncToken, false), null);
  await recover(getActiveDataOwnerPushStamp(), 'after-reboot-host-mid-async');
  assert.equal(fs.lstatSync(claudeLink, { bigint: true, throwIfNoEntry: false }), undefined);
  assert.equal(readUninstallCleanup(midAsyncToken, false), null);

  seed('Child Dev Mismatch');
  const childDevToken = await prepare();
  await withNativeSkillTrashLock(childDevToken, document.id, () => {}, async nonce => {
    await invoke({ phase: 'claim', token: childDevToken, identity: fileIdentity(skillPath), nonce });
    await invoke({ phase: 'begin', token: childDevToken, identity: fileIdentity(skillPath), nonce });
    fs.renameSync(skillPath, stageFile(childDevToken));
  });
  const childDevStage = nativeTrashStage(skillPath, childDevToken);
  dev.bump([path.dirname(skillPath), childDevStage, stageFile(childDevToken)]);
  dev.bumpPath([childDevStage]);
  await recover(getActiveDataOwnerPushStamp(), 'after-reboot-host-child-dev');
  assert.equal(fs.existsSync(skillPath), false);
  assert.equal(fs.existsSync(stageFile(childDevToken)), true);
  assert.notEqual(readUninstallCleanup(childDevToken, false), null);
  dev.clearPathShifts();
  await recover(getActiveDataOwnerPushStamp(), 'after-reboot-host-child-dev');
  assert.match(fs.readFileSync(mdPath, 'utf8'), /Child Dev Mismatch/);
  assert.equal(readUninstallCleanup(childDevToken, false), null);

  fs.rmSync(skillPath, { recursive: true, force: true });
  skillPath = path.join(root, '.agents', 'skills', 'example.md');
  mdPath = skillPath;
  fs.writeFileSync(skillPath, '---\nname: example\ndescription: Fixture skill\n---\nSingle File Original');
  const singleFileToken = await prepare();
  await withNativeSkillTrashLock(singleFileToken, document.id, () => {}, async nonce => {
    await invoke({ phase: 'claim', token: singleFileToken, identity: fileIdentity(skillPath), nonce });
    await invoke({ phase: 'begin', token: singleFileToken, identity: fileIdentity(skillPath), nonce });
    fs.renameSync(skillPath, stageFile(singleFileToken));
  });
  fs.linkSync(stageFile(singleFileToken), skillPath);
  dev.bump([path.dirname(skillPath), nativeTrashStage(skillPath, singleFileToken), stageFile(singleFileToken), skillPath]);
  dev.bumpPath([skillPath]);
  await recover(getActiveDataOwnerPushStamp(), 'after-reboot-host-single-file');
  assert.equal(fs.existsSync(stageFile(singleFileToken)), true);
  assert.notEqual(readUninstallCleanup(singleFileToken, false), null);
  dev.clearPathShifts();
  await recover(getActiveDataOwnerPushStamp(), 'after-reboot-host-single-file');
  assert.equal(fs.existsSync(stageFile(singleFileToken)), false);
  assert.match(fs.readFileSync(skillPath, 'utf8'), /Single File Original/);
  assert.equal(readUninstallCleanup(singleFileToken, false), null);
  fs.unlinkSync(skillPath);

  seed('Legacy Authorize Drift');
  const legacyAuthDriftToken = randomUUID();
  const legacyAuthOpId = fileIdentity(skillPath);
  const legacyAuthSrcId = fileIdentity(skillPath, true);
  writeUninstallCleanup({
    version: 2,
    token: legacyAuthDriftToken,
    ownerId: 'skill-owner',
    phase: 'prepared',
    lockNames: ['example'],
    skillName: 'example',
    resolved: skillPath,
    sourceIdentity: legacyAuthSrcId,
    operationPath: skillPath,
    operationIdentity: legacyAuthOpId,
    linkOnly: false,
    registryMatch: null,
    links: [],
    activation: null,
    undoIgnore: false,
    deferIgnore: true,
    cloudUserId: null,
  });
  dev.bump([path.dirname(skillPath), skillPath]);
  const directRemoval = createSkillhubUninstall({
    readCloudUserId: () => null,
    isOwnerCurrent: () => true,
    isOwnerBoundaryPending: () => false,
    assertWritable: () => {},
    profileHoldGeneration: () => 0,
    onError: error => errors.push(error),
  });
  const driftedRetry = await directRemoval.retry(
    {
      owner: getActiveDataOwnerPushStamp(),
      signal: document.signal,
      nativeHostInstance: 'restarted-retry-host',
      callerDocument: document.id,
    },
    legacyAuthDriftToken,
    async () => {
      dev.bump([path.dirname(skillPath), skillPath]);
    },
  );
  assert.deepEqual(driftedRetry, { complete: false });
  assert.notEqual(readUninstallCleanup(legacyAuthDriftToken, false), null);
});
