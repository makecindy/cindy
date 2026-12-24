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
  const source = createHostProviderGroupRemoteSource({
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

test('usage reports are refused on Host until the per-account usage package lands, so nothing is committed or counted', async t => {
  const { state, remote, source, ask } = setup(t);
  remote.attach(source);
  state.bundle = bundle('a', [], undefined, LIVE_SCOPE);
  const usage = { action: 'usage', seq: 5, sinceDay: null, rows: [USAGE_ROW] };
  await assert.rejects(ask(usage), /UNSUPPORTED_CAPABILITY.*Usage reports are not accepted/);
  await assert.rejects(ask(usage), /UNSUPPORTED_CAPABILITY/, 'a refused sequence is not recorded, so a resend is refused again');
  const part = { action: 'usage-part', seq: 6, sinceDay: null, total: 1, offset: 0, rows: [USAGE_ROW] };
  await assert.rejects(ask(part), /UNSUPPORTED_CAPABILITY/);
  state.held = true;
  await assert.rejects(ask({ ...usage, seq: 7 }), /PRECONDITION_FAILED|UNSUPPORTED_CAPABILITY/);
  const text = fs.readFileSync(path.join(here, 'provider-group-remote.ts'), 'utf8');
  assert.match(text, /replaceReportedUsage: usageRefused,/);
  assert.doesNotMatch(text, /acceptReportedUsage|replaceReported\(/);
});

test('stays dormant: no production module loads the remote assembly and Host device link registers no provider group handler', () => {
  const src = path.resolve(here, '..');
  const files = (fs.readdirSync(src, { recursive: true }) as string[])
    .filter(file => /\.(m?[jt]s)$/.test(file) && !/\.test\.m?[jt]s$/.test(file) && !file.startsWith('test-support'));
  const loaders = files.filter(file => /provider-group-remote(\.[jt]s)?['"]|createHostProviderGroupRemote/.test(fs.readFileSync(path.join(src, file), 'utf8'))
    && file !== path.join('assembly', 'provider-group-remote.ts'));
  assert.deepEqual(loaders, []);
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
