import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { PROVIDER_GROUP_REMOTE_CHANNEL, providerShareGuestPeer, sharedTaskGuestPeer } from '@cindy/device-link';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import type { ProviderGroupLinkedCommands } from '../agent/wave4/providerGroup/commandCore.js';
import {
  createHostProviderGroupRemote, createHostProviderGroupRemoteSource, isSameAccountGroupController, type HostProviderGroupRemoteBundle,
} from './provider-group-remote.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const LOCAL = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const GROUP: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
const GET = { action: 'manage-group', command: { action: 'get', providerId: 'anthropic' } };

function owner(t: TestContext) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-remote-')));
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: tmp, ownerId: 'owner-a' });
  t.after(() => { configureHostOwner({ userDataDir: tmp, ownerId: null }); fs.rmSync(tmp, { recursive: true, force: true }); });
}

const LIVE_SCOPE = { isCurrent: () => true, router: {}, externalLoad: {} } as unknown as NonNullable<ReturnType<HostProviderGroupRemoteBundle['runtime']['ownerScope']>>;
const USAGE_ROW = ['2026-12-23', 'anthropic', 'local', 'claude-code', 'm', 1, 10, 5, 0, 0, 0.1, 1_766_000_000_000];

function bundle(name: string, calls: string[], gate?: Promise<void>, scope: typeof LIVE_SCOPE | null = null): HostProviderGroupRemoteBundle {
  const inbound: ProviderGroupLinkedCommands = {
    async read(link, raw) {
      calls.push(name + ':read:' + (raw as { action: string }).action);
      await gate;
      link?.assertCurrent();
      return { providerId: 'anthropic', config: GROUP, members: [] };
    },
    async conditionalWrite() { calls.push(name + ':write'); return { providerId: 'anthropic', config: GROUP, members: [] }; },
    async rebalance() { calls.push(name + ':rebalance'); return { ok: true }; },
    async bindFastPolicy() { calls.push(name + ':bind'); },
  };
  return {
    command: { inbound },
    runtime: { ownerScope: () => scope, captureRemoteAccess: () => () => true },
    policy: { check() {} },
  };
}

function setup(t: TestContext) {
  owner(t);
  const state = { bundle: null as HostProviderGroupRemoteBundle | null, held: false, generation: 0 };
  const remote = createHostProviderGroupRemote();
  const source = createHostProviderGroupRemoteSource({ readLocalReservePercent: () => 0, 
    bundle: () => state.bundle,
    localDeviceId: () => 'host-self',
    isProfileHeld: () => state.held,
    holdGeneration: () => state.generation,
    isRemoteAllowed: () => true,
    readGroup: id => (id === 'anthropic' ? GROUP : null),
  });
  const ask = (raw: unknown = GET, controller = 'peer') => runDeviceLinkInvokeContext({ channel: PROVIDER_GROUP_REMOTE_CHANNEL, controllerDeviceId: controller },
    () => remote.handler.handle(controller, raw));
  return { state, remote, source, ask };
}

test('one handler answers through the current bundle and refuses while no owner or narrowed commands are there', async t => {
  const { state, remote, source, ask } = setup(t);
  await assert.rejects(ask(), /not ready/);
  const detach = remote.attach(source);
  await assert.rejects(ask(), /not ready/);
  const calls: string[] = [];
  state.bundle = bundle('a', calls);
  const reply = await ask() as { result: { providerId: string } };
  assert.equal(reply.result.providerId, 'anthropic');
  state.bundle = { ...bundle('b', calls), command: {} };
  await assert.rejects(ask(), /not ready/);
  state.bundle = bundle('c', calls);
  await ask();
  assert.deepEqual(calls, ['a:read:get', 'c:read:get']);
  assert.equal(remote.handler.sharedGroupSize('anthropic'), 1);
  await detach();
  await assert.rejects(ask(), /not ready/);
  assert.equal(remote.handler.sharedGroupSize('anthropic'), null);
});

test('a request that started on a bundle never answers success after the bundle changes or a profile hold starts', async t => {
  const { state, remote, source, ask } = setup(t);
  remote.attach(source);
  const calls: string[] = [];
  for (const change of [
    () => { state.bundle = bundle('next', calls); },
    () => { state.generation++; },
    () => { state.held = true; },
  ]) {
    state.held = false;
    const gate = Promise.withResolvers<void>();
    state.bundle = bundle('old', calls, gate.promise);
    const pending = ask();
    await new Promise(resolve => setImmediate(resolve));
    change();
    gate.resolve();
    await assert.rejects(pending, /no longer current|not current/);
  }
  state.held = false;
  state.bundle = bundle('fresh', calls);
  assert.equal((await ask() as { result: { providerId: string } }).result.providerId, 'anthropic');
});

test('detaching waits for in-flight inbound requests and refuses new ones', async t => {
  const { state, remote, source, ask } = setup(t);
  const detach = remote.attach(source);
  const gate = Promise.withResolvers<void>(), calls: string[] = [];
  state.bundle = bundle('a', calls, gate.promise);
  const pending = ask().then(() => 'ok', () => 'refused');
  await new Promise(resolve => setImmediate(resolve));
  let done = false;
  const closing = detach().then(() => { done = true; });
  for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  await assert.rejects(ask(), /not ready/);
  gate.resolve();
  await closing;
  assert.equal(await pending, 'refused');
});

test('the same-account check matches the desktop dispatch gate', () => {
  assert.equal(isSameAccountGroupController('peer-1'), true);
  assert.equal(isSameAccountGroupController(providerShareGuestPeer('share-1', 'member-1', 'guest-pc')), false);
});

test('a computer on this account reaches the commands; a share guest or a shared-task peer is refused before any command runs', async t => {
  const { state, remote, source, ask } = setup(t);
  remote.attach(source);
  const calls: string[] = [];
  state.bundle = bundle('a', calls);
  for (const peer of [providerShareGuestPeer('share-1', 'member-1', 'guest-pc'), sharedTaskGuestPeer('task-1', 'member-1', 'guest-pc')]) {
    await assert.rejects(ask(GET, peer), /PERMISSION_DENIED/);
  }
  assert.deepEqual(calls, []);
  await ask();
  assert.deepEqual(calls, ['a:read:get']);
});

test('usage reports are refused on Host until a usage writer is injected, including multi-part first chunks, so nothing is committed or buffered', async t => {
  const { state, remote, source, ask } = setup(t);
  remote.attach(source);
  state.bundle = bundle('a', [], undefined, LIVE_SCOPE);
  const usage = { action: 'usage', seq: 5, sinceDay: null, rows: [USAGE_ROW] };
  await assert.rejects(ask(usage), /UNSUPPORTED_CAPABILITY.*Usage reports are not accepted/);
  await assert.rejects(ask(usage), /UNSUPPORTED_CAPABILITY/, 'a refused sequence is not recorded, so a resend is refused again');
  const part = { action: 'usage-part', seq: 6, sinceDay: null, total: 1, offset: 0, rows: [USAGE_ROW] };
  await assert.rejects(ask(part), /UNSUPPORTED_CAPABILITY/);
  const multiPart = { action: 'usage-part', seq: 7, sinceDay: null, total: 2, offset: 0, rows: [USAGE_ROW] };
  await assert.rejects(ask(multiPart), /UNSUPPORTED_CAPABILITY/);
  state.held = true;
  await assert.rejects(ask({ ...usage, seq: 8 }), /PRECONDITION_FAILED|UNSUPPORTED_CAPABILITY/);
  const text = fs.readFileSync(path.join(here, 'provider-group-remote.ts'), 'utf8');
  assert.match(text, /markCommitted\(sources\.acceptReportedUsage!\(controller, report, admit\), applied => applied === true\)/);
  assert.doesNotMatch(text, /markCommitted\(commands\.bindFastPolicy/);
  assert.doesNotMatch(text, /replaceReported\(/);
});

test('stays dormant: no production module loads the remote assembly and Host device link registers no provider group handler', () => {
  const src = path.resolve(here, '..');
  const files = (fs.readdirSync(src, { recursive: true }) as string[])
    .filter(file => /\.(m?[jt]s)$/.test(file) && !/\.test\.m?[jt]s$/.test(file) && !file.startsWith('test-support'));
  const loaders = files.filter(file => /provider-group-remote(\.[jt]s)?['"]|createHostProviderGroupRemote/.test(fs.readFileSync(path.join(src, file), 'utf8'))
    && file !== path.join('assembly', 'provider-group-remote.ts'));
  assert.deepEqual(loaders, [path.join('assembly', 'provider-group-owner.ts')]);
  for (const file of ['device-link.ts', 'main.ts']) {
    assert.doesNotMatch(fs.readFileSync(path.join(src, file), 'utf8'), /setProviderGroupRemoteHandler\(|providerGroupRemote:/, file);
  }
});

test('the remote assembly binds pick fast policy through the bundle, maps bound reserve to this computer\'s session id, and passes no continuity or continuity preparation, so continuity is refused', async t => {
  const { state, remote, source, ask } = setup(t);
  remote.attach(source);
  state.bundle = bundle('a', []);
  await assert.rejects(ask({ action: 'continuity-prepare' }), /UNSUPPORTED_CAPABILITY.*cannot continue group sessions/);
  const text = fs.readFileSync(path.join(here, 'provider-group-remote.ts'), 'utf8');
  const sources = text.slice(text.indexOf('createProviderGroupInbound({'), text.indexOf('live = { bundle, inbound, lifetime };'));
  assert.ok(sources.includes('management:'));
  assert.match(sources, /bindFastPolicy: \(input, link\) => commands\.bindFastPolicy\(link, input\)/);
  assert.doesNotMatch(sources, /prepareContinuity|continuity\s*:/);
  assert.match(sources, /\.\.\.\(sources\.readBoundSubscriptionBelowReserve \? \{ readBoundReserve: readBoundReserve\(sources\.readBoundSubscriptionBelowReserve\) \} : \{\}\),/);
  assert.match(text, /read\(request\.providerId, hostSessionIdFor\(controller, request\.sessionId\), request\.model, request\.reservePercent\)/);
  assert.equal(text.match(/createProviderGroupInbound\(/g)?.length, 1);
});

test('committed conditional writes and rebalance choices return their result even if hold or bundle changes before reply, while pick, pre-commit changes and reads still fail closed', async t => {
  const { state, remote, source, ask } = setup(t);
  let detach = remote.attach(source);
  const save = { action: 'manage-group', command: { action: 'save-if-current', providerId: 'anthropic', expectedConfig: GROUP, config: { ...GROUP, autoSwitch: false } } };
  const pref = { action: 'rebalance-preference', sessionId: 's1', enabled: false };
  const decision = { action: 'rebalance-decision', sessionId: 's1', memberKey: 'local', remember: true, clientId: 'c1' };
  const pick = { action: 'pick', providerId: 'anthropic', agentKind: 'claude-code', model: 'm', sessionId: 's1', exclude: [] };

  const makeBundle = (opts: {
    onWrite?: (link: { assertBeforeCommit(): void }) => Promise<void> | void;
    onRebalance?: (link: { assertBeforeCommit(): void }) => Promise<void> | void;
    onBind?: (link: { assertBeforeCommit(): void }) => Promise<void> | void;
    pickKind?: 'member' | 'none';
    readGate?: Promise<void>;
  }): HostProviderGroupRemoteBundle => {
    const router = {
      async pick(input: { onPicked?: (memberKey: string) => void }) {
        if (opts.pickKind === 'none') return { kind: 'none' as const };
        input.onPicked?.('local');
        return { kind: 'member' as const, member: LOCAL, label: 'This' };
      },
    };
    const scope = {
      isCurrent: () => true,
      router,
      externalLoad: { recordPick() {} },
    } as unknown as NonNullable<ReturnType<HostProviderGroupRemoteBundle['runtime']['ownerScope']>>;
    const inbound: ProviderGroupLinkedCommands = {
      async read(link) {
        await opts.readGate;
        link?.assertCurrent();
        return { providerId: 'anthropic', config: GROUP, members: [] };
      },
      async conditionalWrite(link) {
        link.assertBeforeCommit();
        await opts.onWrite?.(link);
        return { providerId: 'anthropic', config: { ...GROUP, autoSwitch: false }, members: [] };
      },
      async rebalance(link) {
        link.assertBeforeCommit();
        await opts.onRebalance?.(link);
        return { ok: true };
      },
      async bindFastPolicy(link) {
        link.assertBeforeCommit();
        await opts.onBind?.(link);
      },
    };
    return {
      command: { inbound },
      runtime: { ownerScope: () => scope, captureRemoteAccess: () => () => true },
      policy: { check() {} },
    };
  };

  for (const afterCommit of [
    () => { state.held = true; },
    () => { state.generation++; },
    () => { state.bundle = makeBundle({}); },
    () => {
      state.bundle = makeBundle({});
      void ask(GET).catch(() => {});
    },
  ]) {
    state.held = false;
    state.bundle = makeBundle({ onWrite: () => { afterCommit(); } });
    const saved = await ask(save) as { result: { config: ProviderGroupConfig } };
    assert.equal(saved.result.config.autoSwitch, false);

    state.held = false;
    state.bundle = makeBundle({ onRebalance: () => { afterCommit(); } });
    assert.deepEqual(await ask(pref), { ok: true });

    state.held = false;
    state.bundle = makeBundle({ onRebalance: () => { afterCommit(); } });
    assert.deepEqual(await ask(decision), { ok: true });
  }

  state.held = false;
  let closing: Promise<void> | undefined;
  state.bundle = makeBundle({ onWrite: () => { closing = detach(); } });
  const closedReply = await ask(save) as { result: { config: ProviderGroupConfig } };
  await closing;
  assert.equal(closedReply.result.config.autoSwitch, false);

  const fresh = createHostProviderGroupRemoteSource({ readLocalReservePercent: () => 0, 
    bundle: () => state.bundle,
    localDeviceId: () => 'host-self',
    isProfileHeld: () => state.held,
    holdGeneration: () => state.generation,
    isRemoteAllowed: () => true,
    readGroup: id => (id === 'anthropic' ? GROUP : null),
  });
  detach = remote.attach(fresh);

  for (const afterBind of [
    () => { state.generation++; },
    () => { state.bundle = makeBundle({}); },
    () => { state.held = true; },
  ]) {
    state.held = false;
    state.bundle = makeBundle({ onBind: () => { afterBind(); } });
    await assert.rejects(ask(pick), { code: 'PRECONDITION_FAILED' });
  }
  state.held = false;
  let pickClosing: Promise<void> | undefined;
  state.bundle = makeBundle({ onBind: () => { pickClosing = detach(); } });
  await assert.rejects(ask(pick), { code: 'PRECONDITION_FAILED' });
  await pickClosing;

  const afterPickClose = createHostProviderGroupRemoteSource({ readLocalReservePercent: () => 0, 
    bundle: () => state.bundle,
    localDeviceId: () => 'host-self',
    isProfileHeld: () => state.held,
    holdGeneration: () => state.generation,
    isRemoteAllowed: () => true,
    readGroup: id => (id === 'anthropic' ? GROUP : null),
  });
  detach = remote.attach(afterPickClose);

  state.held = false;
  state.bundle = makeBundle({});
  const validPick = await ask(pick) as { kind: string; member?: { key: string } };
  assert.equal(validPick.kind, 'member');
  assert.equal(validPick.member?.key, 'local');

  state.held = false;
  const noneGate = Promise.withResolvers<void>();
  state.bundle = {
    ...makeBundle({ pickKind: 'none' }),
    runtime: {
      ownerScope: () => ({
        isCurrent: () => true,
        router: { async pick() { await noneGate.promise; return { kind: 'none' }; } },
        externalLoad: { recordPick() {} },
      }) as unknown as NonNullable<ReturnType<HostProviderGroupRemoteBundle['runtime']['ownerScope']>>,
      captureRemoteAccess: () => () => true,
    },
  };
  const pendingNone = ask(pick);
  await new Promise(resolve => setImmediate(resolve));
  state.generation++;
  noneGate.resolve();
  await assert.rejects(pendingNone, /no longer current/);

  state.held = false;
  let committedWrites = 0;
  const writeGate = Promise.withResolvers<void>();
  state.bundle = {
    ...makeBundle({}),
    command: {
      inbound: {
        ...makeBundle({}).command.inbound!,
        async conditionalWrite(link) {
          await writeGate.promise;
          link.assertBeforeCommit();
          committedWrites++;
          return { providerId: 'anthropic', config: GROUP, members: [] };
        },
      },
    },
  };
  const pendingWrite = ask(save);
  await new Promise(resolve => setImmediate(resolve));
  state.bundle = makeBundle({});
  writeGate.resolve();
  await assert.rejects(pendingWrite, { code: 'PRECONDITION_FAILED' });
  assert.equal(committedWrites, 0);

  state.held = false;
  const readGate = Promise.withResolvers<void>();
  const writeDone = Promise.withResolvers<void>();
  state.bundle = makeBundle({
    readGate: readGate.promise,
    onWrite: () => { state.held = true; writeDone.resolve(); },
  });
  const concurrentRead = ask(GET);
  await new Promise(resolve => setImmediate(resolve));
  const concurrentWrite = await ask(save) as { result: { config: ProviderGroupConfig } };
  await writeDone.promise;
  readGate.resolve();
  assert.equal(concurrentWrite.result.config.autoSwitch, false);
  await assert.rejects(concurrentRead, /no longer current|not current/);
  await detach();
});

test('forwards readLocalReservePercent into remote group picks and bound-reserve checks', async t => {
  const { state, remote, ask } = setup(t);
  let seenLocalReserve: number | undefined;
  let seenBoundReserve: number | undefined;
  const source = createHostProviderGroupRemoteSource({
    bundle: () => state.bundle,
    localDeviceId: () => 'host-device-1',
    isProfileHeld: () => false,
    holdGeneration: () => 0,
    isRemoteAllowed: () => true,
    readGroup: () => GROUP,
    readLocalReservePercent: () => 20,
    readBoundSubscriptionBelowReserve: async (_providerId, _sessionId, _model, reserve) => {
      seenBoundReserve = reserve;
      return reserve >= 20;
    },
  });
  const detach = remote.attach(source);
  state.bundle = {
    policy: { check() {} },
    runtime: {
      captureRemoteAccess: () => () => true,
      ownerScope: () => ({
        isCurrent: () => true,
        externalLoad: { recordPick() {}, replaceLeases() {} },
        router: {
          async pick(input: { localReservePercent?: number }) {
            seenLocalReserve = input.localReservePercent;
            return { kind: 'unavailable' };
          },
          markCooling() {},
        },
      } as never),
    },
    command: {
      inbound: {
        bindFastPolicy: async () => {},
        read: async () => ({}),
        rebalance: async () => ({ ok: true }),
        conditionalWrite: async () => ({}),
      },
    },
  };
  await ask({ action: 'pick', providerId: 'anthropic', agentKind: 'claude-code', model: 'claude-sonnet-4-5', sessionId: 's1', exclude: [] });
  assert.equal(seenLocalReserve, 20);
  const bound = await ask({ action: 'bound-reserve', providerId: 'anthropic', sessionId: 's1', model: 'claude-sonnet-4-5', reservePercent: 5 }) as { belowReserve?: boolean };
  assert.equal(seenBoundReserve, 20);
  assert.equal(bound.belowReserve, true);
  await detach();
});
