import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import type { RelayConfig } from '../../../desktop/src/main/device-link/selfHostedRelayConfigCore.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { deriveLinuxOsCryptKey } from '../credentials/oscrypt.mjs';
import { createRequestDocumentRegistry } from '../assembly/request-document.js';
import { assembleHostSelfHostedRelayState } from '../assembly/self-hosted-relay-state.js';
import { SELF_HOSTED_RELAY_CHANGED, type HostRelayPush, type HostRelayRuntime } from './selfHostedRelayStateCore.js';

const RELAY = 'a1111111-1111-4111-8111-111111111111';
const OTHER = 'c3333333-3333-4333-8333-333333333333';
const KEY = Buffer.alloc(32, 7).toString('base64url');

function relayConfig(overrides: Partial<RelayConfig> = {}): RelayConfig {
  return {
    version: 2,
    active: { relayId: RELAY, name: 'Home relay', baseUrl: 'https://relay.example.invalid', role: 'owner', origin: 'server',
      deviceId: 'device-a', ownerPublicKey: KEY },
    host: { enabled: true, port: 47900, listenAll: false, externalUrl: null, relayId: null },
    deployments: [
      { sshHostId: 'box', address: '203.0.113.10', baseUrl: 'https://relay.example.invalid', relayId: RELAY, name: 'Home relay',
        ownerPublicKey: KEY, relayVersion: '0.1.0', deployedAt: '2026-12-01T00:00:00.000Z', complete: true },
      { sshHostId: 'spare', address: '203.0.113.11', baseUrl: 'https://spare.example.invalid', relayId: OTHER, name: 'Spare',
        ownerPublicKey: KEY, relayVersion: '0.1.0', deployedAt: '2026-12-02T00:00:00.000Z', complete: false },
    ],
    ...overrides,
  };
}

function tree(root: string) {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else {
        const stat = fs.statSync(file, { bigint: true });
        out.push([path.relative(root, file), stat.mtimeNs, stat.ino,
          createHash('sha256').update(fs.readFileSync(file)).digest('hex')].join(':'));
      }
    }
  };
  walk(root);
  return out;
}

class TestRuntime implements HostRelayRuntime {
  generation = 1;
  controller = new AbortController();
  listeners = new Set<() => void>();
  hostRunning = false;
  constructor(readonly owner: string) {}
  get signal() { return this.controller.signal; }
  facts() {
    return { hostRunning: this.hostRunning, hostError: null, joinLink: null, pendingRequests: [], tenants: null,
      join: { status: 'idle' as const }, deployJob: null, accountRelays: [] };
  }
  agentNet = { identityRefused: () => false, reenrollmentApprovalRequired: () => false, refusalReason: () => null,
    identityUnreadable: () => false, sharingVaultUnreadable: () => false, active: () => false };
  connectionIssue() { return null; }
  bundledRelayVersion() { return '0.2.0'; }
  onChange(listener: () => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  changed() { for (const listener of this.listeners) listener(); }
}

async function fixture(t: TestContext, options: { runtime?: boolean } = {}) {
  const profileDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'host-relay-state-'));
  t.after(() => fs.promises.rm(profileDir, { recursive: true, force: true }));
  const key = deriveLinuxOsCryptKey('test-only-relay-state-keyring');
  let store: Awaited<ReturnType<typeof createPreparedLinuxCredentialStore>> | null =
    await createPreparedLinuxCredentialStore({ userDataDir: profileDir, keyPromise: Promise.resolve(key) });
  const settingsStore = createDeviceLinkSettingsStore({ getUserDataDir: () => profileDir,
    ...createAvailabilityPolicy(async () => {}), preserveUnreadable: false });
  let owner: HostIpcOwnerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
  let boundary = false;
  let held = false;
  let hold = 1;
  const runtimes = new Map<string, TestRuntime>();
  if (options.runtime !== false) runtimes.set('owner-a', new TestRuntime('owner-a'));
  const pushes: HostRelayPush[] = [];
  const relayRecordCalls: string[] = [];
  let gate: Promise<void> | null = null;
  const watchers = new Map<string, () => void>();
  const registry = createRequestDocumentRegistry();
  const credentialStore = () => store && {
    async relayRecord(...args: Parameters<NonNullable<typeof store>['relayRecord']>) {
      relayRecordCalls.push(args[1]);
      if (gate) await gate;
      return store!.relayRecord(...args);
    },
  };
  let bound = credentialStore();
  const relay = assembleHostSelfHostedRelayState({
    profileDir,
    admission: { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => boundary, profileHoldGeneration: () => hold },
    isHeldForDesktop: () => held,
    captureDocument: ctx => registry.capture(ctx, () => owner, { assertCurrent() {} }),
    authenticated: () => true,
    credentialStore: () => bound,
    deviceLinkSettings: () => settingsStore.readDeviceLinkSettings(true),
    relayRuntime: id => runtimes.get(id) ?? null,
    publish: event => pushes.push(event),
    watchFile(file, onChange) { watchers.set(file, onChange); return () => watchers.delete(file); },
  });

  const writeConfig = (config: RelayConfig, id = owner.dataOwnerId ?? '') => {
    const file = ownerScopedPath(profileDir, id, 'device-link-relay', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(config));
    return file;
  };
  const writeSecrets = (relayId: string, value: unknown, id = owner.dataOwnerId ?? '') => {
    const file = ownerScopedPath(profileDir, id, 'device-link-relay', 'secrets', relayId + '.enc');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, store!.encrypt(JSON.stringify(value)), { mode: 0o600 });
  };

  function window(name: string) {
    const lifetime = new AbortController();
    const registration = { connection: Symbol(name), document: name, owner: { ...owner }, signal: lifetime.signal };
    let authorized = true;
    const request = (replyChecks: Array<() => boolean> = []) => {
      const ctx: HostIpcHandlerContext = {
        caller: 'local', callerDocument: name, owner: { ...registration.owner }, signal: new AbortController().signal,
        assertCallerAuthorized() { if (!authorized) throw Object.assign(new Error('caller revoked'), { code: 'PERMISSION_DENIED' }); },
        registerReplyCheck(check: () => boolean) { replyChecks.push(check); }, onReplyFinished() {},
      } as HostIpcHandlerContext;
      registry.bindAuthenticatedRequest(ctx, registration);
      return ctx;
    };
    return {
      request,
      close: () => lifetime.abort(),
      revoke: () => { authorized = false; },
      invoke: (raw: unknown) => relay.invoke(request(), raw),
      open: () => relay.openWindow(request()),
    };
  }

  return {
    profileDir, relay, pushes, relayRecordCalls, watchers, runtimes, settingsStore, writeConfig, writeSecrets, window,
    runtime: () => runtimes.get(owner.dataOwnerId ?? ''),
    owner: () => owner,
    switchOwner(next: string) { owner = { dataOwnerId: next, ownerGeneration: owner.ownerGeneration + 1 }; },
    bumpGeneration() { owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 }; },
    setBoundary(value: boolean) { boundary = value; },
    hold() { held = true; hold++; },
    unhold() { held = false; hold++; },
    replaceCredentials() { bound = credentialStore(); },
    dropCredentials() { store = null; bound = null; },
    gate(promise: Promise<void> | null) { gate = promise; },
  };
}

async function rejects(promise: Promise<unknown> | (() => unknown), code: string, message?: RegExp) {
  await assert.rejects(async () => (typeof promise === 'function' ? promise() : promise),
    (error: { code?: string; message?: string }) => {
      assert.equal(error.code, code, String(error.message));
      if (message) assert.match(String(error.message), message);
      return true;
    });
}

test('the original window reads the same relay state Desktop projects from the owner document and secrets', async t => {
  const f = await fixture(t);
  f.writeConfig(relayConfig());
  f.writeSecrets(RELAY, { credential: 'device-credential', seed: 'seed-a' });
  await f.settingsStore.writeDeviceLinkSetting('agentNetEnabled', true);
  await f.settingsStore.writeDeviceLinkSetting('agentNetOnlyEncrypted', true);
  const { state } = await f.window('settings').invoke({ type: 'state' });
  assert.equal(state.mode, 'self-hosted');
  assert.deepEqual(state.relay, { name: 'Home relay', baseUrl: 'https://relay.example.invalid', role: 'owner', origin: 'server', relayId: RELAY });
  assert.equal(state.connection, 'device-link');
  assert.equal(state.available, true);
  assert.equal(state.agentNetEnabled, true);
  assert.equal(state.agentNetOnlyEncrypted, true);
  assert.equal(state.agentNetRemoved, false);
  assert.deepEqual(state.host, { enabled: true, running: false, error: null, port: 47900, listenAll: false, externalUrl: null,
    suggestedUrls: [] });
  assert.deepEqual(state.deployments.map(d => [d.relayId, d.active, d.relayVersion, d.upgradeAvailable]),
    [[RELAY, true, '0.1.0', true], [OTHER, false, '', false]]);
  assert.equal(state.bundledRelayVersion, '0.2.0');
  assert.deepEqual(state.join, { status: 'idle' });
  assert.deepEqual(f.relayRecordCalls, [RELAY]);
});

test('unreadable or missing secrets fall back to the official relay exactly like Desktop', async t => {
  const f = await fixture(t);
  f.writeConfig(relayConfig());
  let { state } = await f.window('settings').invoke({ type: 'state' });
  assert.equal(state.mode, 'official');
  assert.equal(state.relay, null);
  assert.equal(state.connection, undefined);
  assert.deepEqual(state.deployments.map(d => d.active), [false, false]);
  f.writeSecrets(RELAY, { credential: '', seed: 'seed-a' });
  ({ state } = await f.window('settings').invoke({ type: 'state' }));
  assert.equal(state.mode, 'official');
  f.writeSecrets(RELAY, { credential: 'device-credential', seed: 'seed-a' });
  ({ state } = await f.window('settings').invoke({ type: 'state' }));
  assert.equal(state.mode, 'self-hosted');
  fs.writeFileSync(ownerScopedPath(f.profileDir, 'owner-a', 'device-link-relay', 'config.json'), '{not json');
  ({ state } = await f.window('settings').invoke({ type: 'state' }));
  assert.equal(state.mode, 'official');
  assert.deepEqual(state.deployments, []);
  assert.equal(state.host.port, 47820);
});

test('two windows keep separate sessions and a closed or revoked window cannot read', async t => {
  const f = await fixture(t);
  f.writeConfig(relayConfig({ active: null }));
  const a = f.window('window-a');
  const b = f.window('window-b');
  const sessionA = a.open();
  const sessionB = b.open();
  assert.equal(sessionA.document, 'window-a');
  assert.equal(sessionB.document, 'window-b');
  assert.equal((await sessionA.read()).mode, 'official');
  a.close();
  await rejects(sessionA.read(), 'PRECONDITION_FAILED', /retired/);
  await rejects(a.invoke({ type: 'state' }), 'PRECONDITION_FAILED');
  assert.equal((await sessionB.read()).mode, 'official');
  b.revoke();
  await rejects(sessionB.read(), 'PERMISSION_DENIED');
  assert.equal((await f.window('window-c').invoke({ type: 'state' })).state.mode, 'official');
});

test('remote callers, a missing Host relay runtime and Desktop-owned commands are refused without touching files', async t => {
  const f = await fixture(t);
  f.writeConfig(relayConfig());
  f.writeSecrets(RELAY, { credential: 'device-credential', seed: 'seed-a' });
  await f.settingsStore.writeDeviceLinkSetting('agentNetEnabled', false);
  const before = tree(f.profileDir);
  const win = f.window('settings');
  await rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'desk', channel: 'self-hosted-relay:command' },
    () => win.invoke({ type: 'state' })), 'PERMISSION_DENIED', /local only/);
  assert.throws(() => runDeviceLinkInvokeContext({ controllerDeviceId: 'desk', channel: 'self-hosted-relay:command' },
    () => win.open()), (error: { code?: string }) => error.code === 'PERMISSION_DENIED');
  for (const command of [
    { type: 'set-agent-net', enabled: true }, { type: 'use-official' }, { type: 'enable-host', port: 47901, listenAll: false, externalUrl: null },
    { type: 'deploy', sshHostId: 'box', address: '203.0.113.10', name: 'Relay', replaceExisting: true },
    { type: 'reset-unreadable-agent-net-credentials' }, { type: 'forget-deployment', relayId: RELAY },
  ]) {
    await rejects(win.invoke(command), 'PRECONDITION_FAILED', /still served by Desktop/);
  }
  await rejects(win.invoke({ type: 'deploy', sshHostId: 'box' }), 'INVALID_PARAMS');
  f.runtimes.clear();
  await rejects(win.invoke({ type: 'state' }), 'PRECONDITION_FAILED', /not owned by this Host/);
  assert.deepEqual(f.relayRecordCalls, []);
  assert.deepEqual(tree(f.profileDir), before);
  assert.equal(f.settingsStore.readDeviceLinkSettings(true).agentNetEnabled, false);

  const production = await fixture(t, { runtime: false });
  production.writeConfig(relayConfig());
  await rejects(production.window('settings').invoke({ type: 'state' }), 'PRECONDITION_FAILED', /not owned by this Host/);
  production.dropCredentials();
  production.runtimes.set('owner-a', new TestRuntime('owner-a'));
  await rejects(production.window('settings').invoke({ type: 'state' }), 'CREDENTIAL_STORAGE_UNAVAILABLE');
});

test('owner, hold, runtime and credential generations bind each read and withhold late replies', async t => {
  const f = await fixture(t);
  f.writeConfig(relayConfig());
  f.writeSecrets(RELAY, { credential: 'device-credential', seed: 'seed-a' });
  const cases: Array<[string, () => void, string]> = [
    ['owner generation', () => f.bumpGeneration(), 'PRECONDITION_FAILED'],
    ['account switch', () => f.switchOwner('owner-b'), 'PRECONDITION_FAILED'],
    ['owner boundary', () => f.setBoundary(true), 'OWNER_CHANGED'],
    ['hold', () => f.hold(), 'PRECONDITION_FAILED'],
    ['runtime generation', () => { f.runtime()!.generation++; }, 'PRECONDITION_FAILED'],
    ['runtime retired', () => f.runtime()!.controller.abort(), 'PRECONDITION_FAILED'],
    ['credential writer', () => f.replaceCredentials(), 'CREDENTIAL_STORAGE_UNAVAILABLE'],
  ];
  for (const [name, change, code] of cases) {
    const session = f.window('settings-' + name).open();
    const late = Promise.withResolvers<void>();
    f.gate(late.promise);
    const pending = session.read();
    await new Promise(resolve => setImmediate(resolve));
    change();
    late.resolve();
    f.gate(null);
    await rejects(pending, code);
    await rejects(session.read(), code);
    f.setBoundary(false);
    f.unhold();
    if (f.owner().dataOwnerId !== 'owner-a') f.switchOwner('owner-a');
    const runtime = new TestRuntime('owner-a');
    f.runtimes.set('owner-a', runtime);
    assert.equal((await f.window('fresh-' + name).invoke({ type: 'state' })).state.mode, 'self-hosted', name);
  }
});

test('the change feed publishes owner-stamped state once per change and drops stale, held or switched results', async t => {
  const f = await fixture(t);
  const file = f.writeConfig(relayConfig({ active: null }));
  const feed = f.relay.startChangeFeed();
  t.after(() => feed.dispose());
  assert.ok(f.watchers.has(file));
  feed.notify();
  await feed.settled();
  assert.equal(f.pushes.length, 1);
  assert.equal(f.pushes[0]!.channel, SELF_HOSTED_RELAY_CHANGED);
  assert.deepEqual(f.pushes[0]!.ownerStamp, { dataOwnerId: 'owner-a', ownerGeneration: 3 });
  feed.notify();
  await feed.settled();
  assert.equal(f.pushes.length, 1);

  f.writeConfig(relayConfig({ active: null, host: { ...relayConfig().host, port: 48000 } }));
  f.watchers.get(file)!();
  await feed.settled();
  assert.equal(f.pushes.length, 2);
  assert.equal(f.pushes[1]!.payload.host.port, 48000);

  f.runtime()!.hostRunning = true;
  f.runtime()!.changed();
  await feed.settled();
  assert.equal(f.pushes.length, 3);
  assert.equal(f.pushes[2]!.payload.host.running, true);

  f.hold();
  f.writeConfig(relayConfig({ active: null, host: { ...relayConfig().host, port: 48001 } }));
  feed.notify();
  await feed.settled();
  assert.equal(f.pushes.length, 3);
  f.unhold();
  feed.notify();
  await feed.settled();
  assert.equal(f.pushes.length, 4);
  assert.equal(f.pushes[3]!.payload.host.port, 48001);

  f.writeConfig(relayConfig());
  f.writeSecrets(RELAY, { credential: 'device-credential', seed: 'seed-a' });
  const late = Promise.withResolvers<void>();
  f.gate(late.promise);
  feed.notify();
  await new Promise(resolve => setImmediate(resolve));
  f.switchOwner('owner-b');
  late.resolve();
  f.gate(null);
  await feed.settled();
  assert.equal(f.pushes.length, 4);
  assert.ok(f.pushes.every(push => push.ownerStamp.dataOwnerId === 'owner-a'));

  f.runtimes.set('owner-b', new TestRuntime('owner-b'));
  const fileB = f.writeConfig(relayConfig({ active: null, host: { ...relayConfig().host, port: 49000 } }), 'owner-b');
  feed.notify();
  await feed.settled();
  assert.ok(f.watchers.has(fileB));
  assert.ok(!f.watchers.has(file));
  assert.equal(f.pushes.length, 5);
  assert.deepEqual(f.pushes[4]!.ownerStamp, { dataOwnerId: 'owner-b', ownerGeneration: 4 });
  assert.equal(f.pushes[4]!.payload.host.port, 49000);

  f.runtimes.delete('owner-b');
  feed.notify();
  await feed.settled();
  assert.equal(f.pushes.length, 5);
  feed.dispose();
  assert.equal(f.watchers.size, 0);
});

const replyIsCurrent = (checks: Array<() => boolean>) => checks.every(check => { try { return check(); } catch { return false; } });

for (const change of ['no change', 'window closed', 'same account new generation', 'brief hold', 'runtime retired',
  'runtime replaced', 'changed store'] as const) {
  test('the final reply writeout is withheld after ' + change + ' and a new request still reads', async t => {
    const f = await fixture(t);
    f.writeConfig(relayConfig({ active: null }));
    const win = f.window('settings');
    const checks: Array<() => boolean> = [];
    const { state } = await f.relay.invoke(win.request(checks), { type: 'state' });
    assert.equal(state.host.running, false);
    assert.ok(checks.length >= 2, 'document and relay lease reply checks are both registered');
    assert.equal(replyIsCurrent(checks), true);
    switch (change) {
      case 'window closed': win.close(); break;
      case 'same account new generation': f.bumpGeneration(); break;
      case 'brief hold': f.hold(); f.unhold(); break;
      case 'runtime retired': f.runtime()!.controller.abort(); break;
      case 'runtime replaced': f.runtimes.set('owner-a', new TestRuntime('owner-a')); break;
      case 'changed store': f.replaceCredentials(); break;
    }
    assert.equal(replyIsCurrent(checks), change === 'no change');
    if (change === 'runtime retired') f.runtimes.set('owner-a', new TestRuntime('owner-a'));
    const fresh: Array<() => boolean> = [];
    const next = await f.relay.invoke(f.window('fresh').request(fresh), { type: 'state' });
    assert.equal(next.state.mode, 'official');
    assert.equal(replyIsCurrent(fresh), true);
    await rejects(f.relay.invoke(f.window('fresh-command').request(), { type: 'use-official' }), 'PRECONDITION_FAILED',
      /still served by Desktop/);
  });
}
