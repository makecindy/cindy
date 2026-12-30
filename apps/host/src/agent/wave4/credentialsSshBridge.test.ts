import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { addManagedHostWithInclude, MANAGED_CONFIG_MARKER, readSshConfigDetailed } from '@cindy/maker-remote-ssh';
import { checkHostIpcValue, findHostIpcEntry, type HostIpcSchema } from '@cindy/maker-shared/host-ipc-registry';
import { Session } from '../../../../../packages/maker-core/src/session.js';
import { CLIENT_REGISTRY_DIRECTORY } from '../../../../desktop/src/main/host-cutover-launch.js';
import { createCloudLoginWindowAdapter } from '../../../../desktop/src/main/host-window-adapters/m8CloudLoginWindow.js';
import { createM7LocalSettingsSnapshot, type LocalSettingsWriter } from '../../../../desktop/src/main/host-window-adapters/m7LocalSettingsSnapshot.js';
import { createCloudClientHttp } from '../../../../desktop/src/main/cloud-settings-client/transport.js';
import { tx } from '../../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import { PluginWriteAccessGate } from '../../../../desktop/src/main/maker-ipc/pluginWriteAccessGate.js';
import { createProfileHostKeyStore } from '../../../../desktop/src/main/remote-ssh/profileHostKeyStore.js';
import { sshDirectoryWriterLockPath, withSshDirectoryWriterLock } from '../../../../desktop/src/main/remote-ssh/sshDirectoryWriterLockCore.js';
import { commitSshHostPrefs, readSshHostPrefsSnapshot, sshHostPrefsPath } from '../../../../desktop/src/main/remote-ssh/sshHostPrefsCore.js';
import { createSshAccessController } from '../../../../desktop/src/main/ssh-access/sshAccessController.js';
import { emptySshDeviceTarget } from '../../../../desktop/src/main/ssh-access/sshDeviceAccessRecord.js';
import { acceptLegalTerms, createLspPreferences } from '../../../../desktop/src/main/stage5LocalPreferencesCore.js';
import { CLOUD_CLIENT_CHANNELS as c } from '../../../../desktop/src/shared/cloudSettingsChannels.js';
import { cloudClientOpenSchema } from '../../../../desktop/src/shared/cloudSettingsClient.js';
import { settingsWebCommandSchema } from '../../../../desktop/src/shared/settingsWeb.js';
import type { CloudLoginWindowState } from '../../../../desktop/src/shared/cloudLoginWindow.js';
import { LEGAL_TERMS_VERSION } from '../../../../desktop/src/shared/legalTermsVersion.js';
import { createCredentialStore } from '../../credentials/store.mjs';
import { lockDomainKey } from '../../device-link/fsDomainKey.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createReleasedSshLaunchFence } from '../../ssh/sshLaunchFenceCore.js';
import { admitHostProfile } from '../handover-admission.js';
import type { TaskRecoveryRuntime } from '../m7/taskRecoveryOwner.js';
import {
  createWave4CredentialsSshBridge,
  WAVE4_CLOUD_WINDOW_CHANNELS,
  WAVE4_CREDENTIALS_CHANNELS,
  WAVE4_SSH_CHANNELS,
  type SshDeviceAuthority,
  type Wave4CredentialsSshPorts,
} from './credentialsSshBridge.js';

const run = promisify(execFile);
const hostDir = fileURLToPath(new URL('../../../', import.meta.url));
const logger = { child() { return this; }, trace() {}, debug() {}, info() {}, warn() {}, error() {} };

async function host(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-bridge-')));
  const root = path.join(dir, 'CindyHost', resolveHostRegion());
  const importSource = path.join(dir, 'source');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const state = { held: false, cutover: true, hold: 1, writable: true, authorized: true, released: false,
    owner: { dataOwnerId: 'A', ownerGeneration: 1 } };
  const occupancy = await admitHostProfile(root, path.join(root, 'migrations'), {
    target: root, importSource,
    assertCurrent() { assert(state.cutover, 'CUTOVER_RETIRED'); },
    async verifyRetirement(profile) {
      return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  const resources: (() => void)[] = [];
  const cleanup = (fn: () => void) => { resources.push(fn); };
  cleanup(() => occupancy.release());
  t.after(() => {
    let firstError: unknown;
    for (const dispose of resources.reverse()) {
      try { dispose(); }
      catch (error) { firstError ??= error; }
    }
    if (process.platform === 'linux') {
      if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    if (firstError !== undefined) throw firstError;
  });
  const windows = new Map<string, { document: object; retired: AbortController }>();
  const open = (name: string) => {
    const opened = { document: {}, retired: new AbortController() };
    windows.set(name, opened);
    return opened;
  };
  const navigate = (name: string) => {
    windows.get(name)!.retired.abort();
    return open(name);
  };
  const window: Wave4CredentialsSshPorts['window'] = {
    profileDir: root,
    admission: () => state.released ? null : occupancy.admission,
    owner: () => state.owner,
    profileHoldGeneration: () => state.hold,
    assertWritable() { if (!state.writable) throw new Error('PROFILE_HELD'); },
    localWindow(ctx) {
      const current = windows.get(String(ctx.callerDocument));
      return current ? { document: current.document, signal: current.retired.signal,
        assertCurrent: () => current.retired.signal.throwIfAborted() } : null;
    },
  };
  const checks: (() => boolean)[] = [];
  const revoked = new Set<string>();
  const context = (name: string, signal?: AbortSignal): HostIpcHandlerContext => ({
    caller: 'local', nativeHostInstance: 'host-a', callerDocument: name, owner: state.owner,
    signal: signal ?? new AbortController().signal,
    assertCallerAuthorized() { if (!state.authorized || revoked.has(name)) throw new Error('caller retired'); },
    registerReplyCheck: check => checks.push(check),
  });
  const hold = () => { state.held = true; state.writable = false; state.hold++; };
  const unhold = () => { state.held = false; state.writable = true; };
  const account = () => { state.owner = { dataOwnerId: 'B', ownerGeneration: state.owner.ownerGeneration + 1 }; };
  return { dir, root, occupancy, state, revoked, window, open, navigate, windows, context, hold, unhold, account, checks, cleanup };
}

type Host = Awaited<ReturnType<typeof host>>;
type Bridge = ReturnType<typeof createWave4CredentialsSshBridge>;
const invoke = (h: Host, bridge: Bridge, channel: keyof Bridge['handlers'], name: string, ...args: unknown[]) =>
  bridge.handlers[channel](args, h.context(name));
const invokeWithSignal = (h: Host, bridge: Bridge, channel: keyof Bridge['handlers'], name: string, signal: AbortSignal, ...args: unknown[]) =>
  bridge.handlers[channel](args, h.context(name, signal));

test('registers exactly the bridged keys and fails closed when no original executor is injected', async t => {
  const h = await host(t);
  h.open('main');
  const bridge = createWave4CredentialsSshBridge({ window: h.window });
  const keys = Object.keys(bridge.handlers).sort();
  assert.deepEqual(keys, [...WAVE4_CREDENTIALS_CHANNELS, ...WAVE4_SSH_CHANNELS, ...WAVE4_CLOUD_WINDOW_CHANNELS].sort());
  assert.equal(new Set(keys).size, 32);
  for (const absent of ['auth:enter-local', 'auth:exit-local', 'maker:remote-ssh:cc-mgr-dismiss-pending-upgrade',
    'safe-storage-store', 'maker:claude-oauth:login', 'local-agent:connections', 'maker:remote-ssh:generate-key'])
    assert.equal(absent in bridge.handlers, false, absent);
  for (const key of keys)
    await assert.rejects(bridge.handlers[key as keyof Bridge['handlers']]([{}], h.context('main')), /UNSUPPORTED_CAPABILITY/, key);
  assert.throws(() => bridge.captureOwnerCredentials({ write: ['token'] }, () => {}), /UNSUPPORTED_CAPABILITY/);
});

async function preferences(t: TestContext) {
  const h = await host(t);
  const original = h.open('settings');
  const file = path.join(h.root, 'lsp-mode-settings.json');
  const consent = path.join(h.root, 'legal-terms-consent.json');
  const initial = '{"enabled":false}';
  fs.writeFileSync(file, initial);
  const hooks = { queued: () => {}, committed: () => {} };
  const prefs = createLspPreferences(() => file, logger);
  let tail = Promise.resolve();
  let accepted = '';
  const writer: LocalSettingsWriter = {
    profile: h.root,
    withPreferenceWriter(fn) {
      const result = tail.then(() => { hooks.queued(); return fn(); });
      tail = result.then(() => {}, () => {});
      return result;
    },
    acceptCurrentLegalTerms(check) {
      acceptLegalTerms(LEGAL_TERMS_VERSION, {
        acceptSession(version) { accepted = version; },
        alreadySaved: () => fs.existsSync(consent),
        save(acceptedVersion) {
          check();
          fs.writeFileSync(consent, JSON.stringify({ acceptedVersion }));
        },
        saved: () => hooks.committed(), persistFailed(error) { throw error; },
      }, check);
    },
    analyticsSettingsPayload: () => ({ analyticsEnabled: true, analyticsEnabledCustomized: false, privacyConsentAccepted: true,
      allowed: true, legalTermsUpdateRequired: accepted !== LEGAL_TERMS_VERSION }),
    writeLspModeEnabled(enabled, check) {
      prefs.write(enabled, check);
      hooks.committed();
    },
    readLspModeSettings: () => prefs.read(),
    async developerServer() { return { development: false, ownerAvailable: true, started: false }; },
  };
  const snapshot = createM7LocalSettingsSnapshot(writer, { document: original.document,
    assertCurrent() { original.retired.signal.throwIfAborted(); }, send() {} });
  const bridge = createWave4CredentialsSshBridge({ window: h.window,
    preferences: { settings: document => document === original.document ? snapshot : null } });
  return { h, bridge, hooks, file, consent, initial };
}

test('preference writes bind the original window and deliver after a post-commit hold', async t => {
  const f = await preferences(t);
  f.hooks.committed = () => f.h.hold();
  assert.deepEqual(await invoke(f.h, f.bridge, 'maker:lsp-mode:set', 'settings', true), { effective: 'next-session' });
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).enabled, true);
  assert.equal(f.h.checks.at(-1)!(), true);
  f.h.navigate('settings');
  assert.equal(f.h.checks.at(-1)!(), false);
});

for (const reason of ['hold', 'navigation', 'account', 'lease'] as const) {
  test('preference writes queued behind a ' + reason + ' leave the original bytes', async t => {
    const f = await preferences(t);
    f.hooks.queued = () => {
      if (reason === 'hold') f.h.hold();
      else if (reason === 'navigation') f.h.navigate('settings');
      else if (reason === 'account') f.h.account();
      else f.h.occupancy.release();
    };
    const results = await Promise.allSettled([
      invoke(f.h, f.bridge, 'maker:lsp-mode:set', 'settings', true),
      invoke(f.h, f.bridge, 'analytics:legal-terms-accept', 'settings'),
    ]);
    assert.deepEqual(results.map(result => result.status), ['rejected', 'rejected']);
    assert.equal(fs.readFileSync(f.file, 'utf8'), f.initial);
    assert.equal(fs.existsSync(f.consent), false);
  });
}

async function recovery(t: TestContext) {
  const h = await host(t);
  const original = h.open('task');
  const db = new Database(path.join(h.dir, 'owner.sqlite'));
  h.cleanup(() => db.close());
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, permission_mode TEXT, status TEXT, plan_mode_enabled INTEGER,
    updated_at INTEGER, active_turn_started_at INTEGER, last_turn_ended_at INTEGER, source TEXT,
    remote_host_id TEXT, orca_role TEXT, agent_kind TEXT);
    CREATE TABLE plugin_task_requests(id TEXT PRIMARY KEY, plugin_id TEXT, operation TEXT, payload TEXT, revision INTEGER,
      request_key TEXT, fingerprint TEXT, target_id TEXT, created_at INTEGER);
    CREATE TABLE messages(session_id TEXT, role TEXT);
    CREATE TABLE bot_session_links(session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER);
    INSERT INTO sessions VALUES ('task','ask','active',0,1,NULL,NULL,'plugin',NULL,NULL,'codex');
    INSERT INTO plugin_task_requests VALUES ('task','plugin','create','{}',1,'key','fp','target',1)`);
  const saved = () => db.prepare('SELECT permission_mode FROM sessions').pluck().get();
  const configFile = path.join(h.dir, 'plugin-settings.json');
  fs.writeFileSync(configFile, JSON.stringify({ mode: 'ask', revision: 'cfg' }));
  const state = { install: 'approval-1', atConfirm: () => {} };
  const effects = { dispatch: [] as string[], writes: [] as string[], configs: 0, published: 0, confirms: 0 };
  const session = new Session({
    id: 'task', workDir: h.dir, agentKind: 'codex', permissionMode: 'ask', logger: logger as never,
    capabilities: { permissionModes: [{ id: 'ask' }, { id: 'acceptEdits' }], setPermissionModeMidSession: { supported: true } } as never,
    handle: { setInteractionResolver() {}, async setPermissionMode(mode: string) { effects.dispatch.push(mode); } } as unknown as
      ConstructorParameters<typeof Session>[0]['handle'],
  });
  const gate = new PluginWriteAccessGate();
  await gate.request(JSON.stringify(['plugin', 'task']), JSON.stringify(['A', 7, state.install]), 'acceptEdits', false,
    async () => ({ granted: false }));
  const runtime: TaskRecoveryRuntime = {
    gate, userId: 'A', clientEpoch: 7,
    client: {
      async query<T>(sql: string, params: unknown[] = []) { return db.prepare(sql).all(...params) as T[]; },
      async tx(name, args, _options, preSend) {
        preSend?.();
        const result = tx(db, { name, args }) as { updated: boolean };
        effects.writes.push(args.mode);
        return result;
      },
    },
    session: id => id === session.id ? session : undefined,
    approvedInstallRevision: plugin => plugin === 'plugin' ? state.install : null,
    configuration: () => JSON.parse(fs.readFileSync(configFile, 'utf8')),
    updateConfiguration(_plugin, mode, beforeWrite) {
      beforeWrite();
      fs.writeFileSync(configFile, JSON.stringify({ mode, revision: 'updated' }));
      effects.configs++;
    },
    publish() { effects.published++; },
    async ensureQueueRestored() {},
    queueReadyAndEmpty: () => true, hasRuns: async () => false,
    async drainPersistQueue() {},
    completeOperation: apply => apply(),
  };
  const bridge = createWave4CredentialsSshBridge({ window: h.window, tasks: {
    runtime: () => runtime,
    async confirm(document, plugin, id, mode, check) {
      assert.equal(document, original.document);
      assert.deepEqual([plugin, id, mode], ['plugin', 'task', 'acceptEdits']);
      check();
      effects.confirms++;
      state.atConfirm();
      return true;
    },
  } });
  return { h, bridge, state, effects, saved, runtime };
}

test('task recovery grants through the original window and live runtime', async t => {
  const f = await recovery(t);
  assert.deepEqual(await invoke(f.h, f.bridge, 'maker:get-plugin-write-access-recovery', 'task', 'task'), { granted: false, available: true });
  assert.deepEqual(await invoke(f.h, f.bridge, 'maker:retry-plugin-write-access', 'task', 'task'),
    { granted: true, available: false, mode: 'acceptEdits' });
  assert.equal(f.saved(), 'acceptEdits');
  assert.deepEqual(f.effects, { dispatch: ['acceptEdits'], writes: ['acceptEdits'], configs: 1, published: 1, confirms: 1 });
});

for (const reason of ['installation', 'epoch', 'navigation', 'account', 'hold'] as const) {
  test('task recovery confirmation followed by ' + reason + ' dispatches nothing', async t => {
    const f = await recovery(t);
    assert.deepEqual(await invoke(f.h, f.bridge, 'maker:get-plugin-write-access-recovery', 'task', 'task'), { granted: false, available: true });
    f.state.atConfirm = () => {
      if (reason === 'installation') f.state.install = 'approval-2';
      else if (reason === 'epoch') f.runtime.clientEpoch++;
      else if (reason === 'navigation') f.h.navigate('task');
      else if (reason === 'account') f.h.account();
      else f.h.hold();
    };
    await assert.rejects(invoke(f.h, f.bridge, 'maker:retry-plugin-write-access', 'task', 'task'));
    assert.deepEqual(f.effects, { dispatch: [], writes: [], configs: 0, published: 0, confirms: 1 });
    assert.equal(f.saved(), 'ask');
  });
}

async function sshFixture(t: TestContext) {
  const h = await host(t);
  h.open('ssh');
  const homeDir = path.join(h.dir, 'home');
  const sshDir = path.join(homeDir, '.ssh');
  await Promise.all([sshDir, path.join(homeDir, '.cindy', '.locks')].map(dir => fsp.mkdir(dir, { recursive: true })));
  const managed = path.join(sshDir, 'cindy.conf');
  const configuration = MANAGED_CONFIG_MARKER + '\nHost fixture\n    HostName fixture.invalid\n    User someuser\n';
  await fsp.writeFile(managed, configuration);
  const userConfig = path.join(sshDir, 'config');
  await fsp.writeFile(userConfig, 'Include cindy.conf\n');
  const parsed = await readSshConfigDetailed(userConfig, { managedConfigPath: managed });
  const original = { id: 'fixture', getStatus: () => 'ready', config: parsed.hosts[0]!,
    captureReadyHostKey: async () => ({ fingerprint: 'fixture', assertCurrent() {} }),
    async exec() { throw new Error('unexpected remote command'); } };
  const counts = { reloads: 0, connects: 0 };
  const hooks = { fence: () => {}, refresh: async () => {} };
  let device: SshDeviceAuthority | null = null;
  const ports: NonNullable<Wave4CredentialsSshPorts['ssh']> = {
    directory: { homeDir, profileDir: h.root, accountInfo: () => ({ homedir: homeDir }) as never, captureWriteAdmission: () => () => {},
      captureLaunchFence: () => { hooks.fence(); return { profileDirs: [h.root], assertCurrent() {} }; } },
    pool: { get: (id: string) => id === 'fixture' ? original : undefined, captureActionTarget: async () => () => {},
      connect() { counts.connects++; throw new Error('unexpected dial'); } } as never,
    noSessionReferences() {},
    async refreshAfterEdit() { await hooks.refresh(); counts.reloads++; return { config: original.config } as never; },
    authorizedDirectory: () => false,
    selectedRoot: () => null,
    git: { findProjects: async () => [], isCurrentOwner: () => true },
    loadModel: async () => async () => ({ ok: true, text: 'draft branch' }),
    device: () => device,
  };
  const bridge = createWave4CredentialsSshBridge({ window: h.window, ssh: ports });
  const edit = { id: 'fixture', hostname: 'edited.invalid', user: 'someuser' };
  return { h, bridge, hooks, counts, ports, managed, userConfig, configuration, sshDir, edit,
    setDevice: (next: SshDeviceAuthority | null) => { device = next; } };
}

test('SSH edits commit through the real directory lease and refuse a concurrent writer', async t => {
  const f = await sshFixture(t);
  let second: Promise<unknown> | undefined;
  f.hooks.refresh = async () => {
    second ??= invoke(f.h, f.bridge, 'maker:remote-ssh:remove', 'ssh', { id: 'fixture' });
    await second.catch(() => {});
  };
  const result = await invoke(f.h, f.bridge, 'maker:remote-ssh:update', 'ssh', f.edit) as { host: unknown };
  assert.ok(result.host);
  await assert.rejects(second!);
  const text = await fsp.readFile(f.managed, 'utf8');
  assert.match(text, /edited\.invalid/);
  assert.match(text, /Host fixture/);
  assert.equal(f.counts.reloads, 1);
  assert.equal(f.counts.connects, 0);
});

for (const reason of ['hold', 'navigation', 'account', 'lease'] as const) {
  test('SSH edits interrupted by ' + reason + ' inside the directory lock write nothing', async t => {
    const f = await sshFixture(t);
    f.hooks.fence = () => {
      if (reason === 'hold') f.h.hold();
      else if (reason === 'navigation') f.h.navigate('ssh');
      else if (reason === 'account') f.h.account();
      else f.h.state.released = true;
    };
    for (const [channel, payload] of [['maker:remote-ssh:update', f.edit], ['maker:remote-ssh:add', { ...f.edit, id: 'other' }],
      ['maker:remote-ssh:remove', { id: 'fixture' }]] as const)
      await assert.rejects(invoke(f.h, f.bridge, channel, 'ssh', payload));
    assert.equal(await fsp.readFile(f.managed, 'utf8'), f.configuration);
    assert.equal(await fsp.readFile(f.userConfig, 'utf8'), 'Include cindy.conf\n');
    assert.equal(f.counts.reloads, 0);
  });
}

const packagedRelease = { version: '0.1.200', commit: 'c'.repeat(40) };

function attachToPackagedHost(f: Awaited<ReturnType<typeof sshFixture>>, release: { version: string; commit: string } | null = packagedRelease) {
  Object.assign(f.ports.directory, { captureLaunchFence: createReleasedSshLaunchFence(() => release) });
  const homeDir = path.dirname(f.sshDir);
  const lockPath = sshDirectoryWriterLockPath(homeDir)!;
  const hostKeys = createProfileHostKeyStore(f.h.root);
  const prefsFile = sshHostPrefsPath(f.h.root);
  const files = [f.userConfig, f.managed, prefsFile, hostKeys.filePath];
  const bytes = () => Promise.all(files.map(file => fsp.readFile(file, 'utf8').catch(() => null)));
  const desktopPin = (i: number, hold?: { entered(): void; until: Promise<void> }) => withSshDirectoryWriterLock(async () => {
    hostKeys.reload();
    const alias = 'cindy-device-' + i;
    hold?.entered();
    await hold?.until;
    await hostKeys.pin(alias, 'SHA256:device-' + i, await hostKeys.get(alias));
    await addManagedHostWithInclude({ id: 'device-' + i, hostname: 'device-' + i + '.invalid', port: 22, user: 'someuser',
      authMethod: 'key', identityFile: path.join(f.h.root, 'ssh-access', 'id_ed25519'), hostKeyAlias: alias,
      strictHostKeyChecking: true, source: 'ssh-config', managedByCindy: true }, f.userConfig, f.managed);
    await commitSshHostPrefs(f.h.root, { type: 'patch', hostId: 'device-' + i, patch: { displayName: 'Device ' + i } },
      { warn() {} }, { assertWritable() {} });
  }, { lockPath });
  return { lockPath, hostKeys, bytes, desktopPin };
}

const code = (error: unknown) => (error as { code?: unknown }).code;

test('the attached Desktop and a packaged Host contend for the same SSH directory lock', async t => {
  const f = await sshFixture(t);
  const homeDir = path.dirname(f.sshDir);
  const { lockPath } = attachToPackagedHost(f);
  const domain = lockDomainKey('ssh-directory-writer', () => ({ homedir: homeDir }));
  assert.equal(domain.kind, 'key');
  assert.equal(domain.kind === 'key' && domain.lockPath, lockPath);
});

test('Host SSH edits and attached Desktop device pins interleave without losing entries', async t => {
  const f = await sshFixture(t);
  const { hostKeys, desktopPin } = attachToPackagedHost(f);
  const original = f.ports.pool.get('fixture')!;
  const known = new Map<string, unknown>();
  Object.assign(f.ports.pool, { get: (id: string) => id === 'fixture' ? original : known.get(id) });
  let sawBusy!: () => void;
  const busySeen = new Promise<void>(resolve => { sawBusy = resolve; });
  let busy = 0;
  const hostWrite = async (channel: 'maker:remote-ssh:add' | 'maker:remote-ssh:update' | 'maker:remote-ssh:remove', payload: { id: string }) => {
    for (;;) {
      try {
        await invoke(f.h, f.bridge, channel, 'ssh', payload);
        break;
      } catch (error) {
        if (code(error) !== 'SSH_CONFIG_CONCURRENT_MODIFICATION' || busy > 500) throw error;
        busy++;
        sawBusy();
        await new Promise(resolve => setTimeout(resolve, 2));
      }
    }
    if (channel !== 'maker:remote-ssh:add') return;
    const parsed = await readSshConfigDetailed(f.userConfig, { managedConfigPath: f.managed });
    const config = parsed.hosts.find(entry => entry.id === payload.id)!;
    known.set(payload.id, { ...original, id: payload.id, config });
  };
  let entered!: () => void;
  const inside = new Promise<void>(resolve => { entered = resolve; });
  const desktop = (async () => {
    await desktopPin(0, { entered, until: busySeen });
    for (const i of [1, 2, 3]) {
      await desktopPin(i);
      await new Promise(resolve => setImmediate(resolve));
    }
  })();
  const host = (async () => {
    await inside;
    await hostWrite('maker:remote-ssh:add', { id: 'host-0', hostname: 'host-0.invalid', user: 'someuser' } as { id: string });
    await hostWrite('maker:remote-ssh:add', { id: 'host-1', hostname: 'host-1.invalid', user: 'someuser' } as { id: string });
    await hostWrite('maker:remote-ssh:update', f.edit);
    await hostWrite('maker:remote-ssh:add', { id: 'host-2', hostname: 'host-2.invalid', user: 'someuser' } as { id: string });
    await hostWrite('maker:remote-ssh:remove', { id: 'host-0' });
  })();
  await Promise.all([host, desktop]);
  assert.ok(busy > 0);
  const parsed = await readSshConfigDetailed(f.userConfig, { managedConfigPath: f.managed });
  assert.equal(parsed.diagnostic, null);
  assert.deepEqual(parsed.hosts.map(entry => entry.id).sort(),
    ['device-0', 'device-1', 'device-2', 'device-3', 'fixture', 'host-1', 'host-2']);
  assert.equal(parsed.hosts.find(entry => entry.id === 'fixture')!.hostname, 'edited.invalid');
  assert.equal((await fsp.readFile(f.userConfig, 'utf8')).split(/\r?\n/).filter(line => /^Include\s/.test(line)).length, 1);
  hostKeys.reload();
  assert.deepEqual([...(await hostKeys.readSnapshot()).entries()].sort(),
    [0, 1, 2, 3].map(i => ['cindy-device-' + i, 'SHA256:device-' + i]));
  const { prefs } = readSshHostPrefsSnapshot(f.h.root, { warn() {} }, true);
  for (const i of [0, 1, 2, 3]) assert.equal(prefs['device-' + i]?.displayName, 'Device ' + i);
  assert.equal(prefs['host-0'], undefined);
  assert.equal(f.counts.connects, 0);
});

test('Host SSH edits fail closed without writing while the attached Desktop holds the SSH directory lock', async t => {
  const f = await sshFixture(t);
  const { bytes, desktopPin, lockPath } = attachToPackagedHost(f);
  const before = await bytes();
  let release!: () => void;
  let entered!: () => void;
  const inside = new Promise<void>(resolve => { entered = resolve; });
  const held = withSshDirectoryWriterLock(async () => {
    entered();
    await new Promise<void>(resolve => { release = resolve; });
  }, { lockPath });
  await inside;
  try {
    for (const [channel, payload] of [['maker:remote-ssh:update', f.edit], ['maker:remote-ssh:add', { ...f.edit, id: 'other' }],
      ['maker:remote-ssh:remove', { id: 'fixture' }]] as const) {
      await assert.rejects(invoke(f.h, f.bridge, channel, 'ssh', payload), error => code(error) === 'SSH_CONFIG_CONCURRENT_MODIFICATION');
    }
    assert.deepEqual(await bytes(), before);
    assert.equal(f.counts.reloads, 0);
  } finally {
    release();
    await held;
  }
  await desktopPin(0);
  await invoke(f.h, f.bridge, 'maker:remote-ssh:update', 'ssh', f.edit);
  assert.match(await fsp.readFile(f.managed, 'utf8'), /edited\.invalid[\s\S]*device-0\.invalid|device-0\.invalid[\s\S]*edited\.invalid/);
  assert.equal(f.counts.reloads, 1);
});

test('Host SSH edits accept an attached client registration and refuse a live standalone Desktop on the same profile', async t => {
  const f = await sshFixture(t);
  const { bytes } = attachToPackagedHost(f);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
  t.after(() => { child.kill(); });
  await once(child, 'spawn');
  const register = async (directory: string, record: object) => {
    await fsp.mkdir(path.join(directory, '.dev-instances'), { recursive: true, mode: 0o700 });
    const file = path.join(directory, '.dev-instances', child.pid + '.json');
    await fsp.writeFile(file, JSON.stringify({ pid: child.pid, userDataDir: directory, ...record }));
    return file;
  };
  await register(path.join(f.h.root, CLIENT_REGISTRY_DIRECTORY), { runtime: 'client' });
  await invoke(f.h, f.bridge, 'maker:remote-ssh:update', 'ssh', f.edit);
  assert.match(await fsp.readFile(f.managed, 'utf8'), /edited\.invalid/);
  const standalone = await register(f.h.root, {});
  const before = await bytes();
  for (const [channel, payload] of [['maker:remote-ssh:add', { ...f.edit, id: 'other' }], ['maker:remote-ssh:remove', { id: 'fixture' }]] as const) {
    await assert.rejects(invoke(f.h, f.bridge, channel, 'ssh', payload), error => code(error) === 'UNSUPPORTED_CAPABILITY');
  }
  assert.deepEqual(await bytes(), before);
  await fsp.rm(standalone);
  await invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', { ...f.edit, id: 'other' });
  assert.match(await fsp.readFile(f.managed, 'utf8'), /Host other/);
});

for (const release of [null, { version: '0.1.200', commit: '' }, { version: '', commit: 'c'.repeat(40) }]) {
  test('Host SSH edits stay unavailable without a packaged release identity (' + JSON.stringify(release) + ')', async t => {
    const f = await sshFixture(t);
    const { bytes } = attachToPackagedHost(f, release);
    const before = await bytes();
    for (const [channel, payload] of [['maker:remote-ssh:update', f.edit], ['maker:remote-ssh:add', { ...f.edit, id: 'other' }],
      ['maker:remote-ssh:remove', { id: 'fixture' }]] as const) {
      await assert.rejects(invoke(f.h, f.bridge, channel, 'ssh', payload), error => code(error) === 'UNSUPPORTED_CAPABILITY');
    }
    assert.deepEqual(await bytes(), before);
    assert.equal(f.counts.reloads, 0);
  });
}

test('Host SSH add creates the SSH directory for a first host on a fresh account', async t => {
  const f = await sshFixture(t);
  const homeDir = path.dirname(f.sshDir);
  Object.assign(f.ports.directory, { captureLaunchFence: createReleasedSshLaunchFence(() => packagedRelease) });
  await fsp.rm(f.sshDir, { recursive: true, force: true });
  await fsp.rm(path.join(homeDir, '.cindy'), { recursive: true, force: true });
  const added = await invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', {
    id: 'fresh', displayName: 'Fresh', hostname: 'fresh.invalid', user: 'someuser',
  }) as { host: unknown };
  assert.ok(added.host);
  if (process.platform !== 'win32') {
    assert.equal((await fsp.stat(f.sshDir)).mode & 0o777, 0o700);
  }
  assert.match(await fsp.readFile(f.userConfig, 'utf8'), /Include/);
  assert.match(await fsp.readFile(f.managed, 'utf8'), /Host fresh/);
});

test('Host SSH add fails closed without creating the SSH directory or home directory', async t => {
  const freshPayload = { id: 'fresh', displayName: 'Fresh', hostname: 'fresh.invalid', user: 'someuser' };
  const exists = (target: string) => fs.existsSync(target);

  for (const failure of [AbortSignal.abort().reason, new Error('PROFILE_HELD')]) {
    const f = await sshFixture(t);
    attachToPackagedHost(f, packagedRelease);
    await fsp.rm(f.sshDir, { recursive: true, force: true });
    f.ports.noSessionReferences = () => { throw failure; };
    const warn = t.mock.method(console, 'warn', () => {});
    try {
      await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', freshPayload),
        error => error === failure);
      assert.equal(warn.mock.callCount(), 0);
      assert.equal(exists(f.sshDir), false);
    } finally {
      warn.mock.restore();
    }
  }

  {
    const f = await sshFixture(t);
    attachToPackagedHost(f, null);
    await fsp.rm(f.sshDir, { recursive: true, force: true });
    await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', freshPayload),
      error => code(error) === 'UNSUPPORTED_CAPABILITY');
    assert.equal(exists(f.sshDir), false);
  }

  {
    const f = await sshFixture(t);
    const homeDir = path.dirname(f.sshDir);
    attachToPackagedHost(f, null);
    await fsp.rm(homeDir, { recursive: true, force: true });
    await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', freshPayload),
      error => (error as { name?: unknown; reason?: unknown }).name === 'SshDirectoryWriteUnavailableError'
        && (error as { reason?: unknown }).reason === 'unavailable');
    assert.equal(exists(homeDir), false);
    assert.equal(exists(f.sshDir), false);
  }

  {
    const f = await sshFixture(t);
    const homeDir = path.dirname(f.sshDir);
    attachToPackagedHost(f, packagedRelease);
    await fsp.rm(homeDir, { recursive: true, force: true });
    await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', freshPayload),
      error => (error as { name?: unknown; reason?: unknown }).name === 'SshDirectoryWriteUnavailableError'
        && (error as { reason?: unknown }).reason === 'unavailable');
    assert.equal(exists(homeDir), false);
    assert.equal(exists(f.sshDir), false);
  }

  {
    const f = await sshFixture(t);
    attachToPackagedHost(f, packagedRelease);
    await fsp.rm(f.sshDir, { recursive: true, force: true });
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
    t.after(() => { child.kill(); });
    await once(child, 'spawn');
    const registry = path.join(f.h.root, '.dev-instances');
    await fsp.mkdir(registry, { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(registry, child.pid + '.json'), JSON.stringify({ pid: child.pid, userDataDir: f.h.root }));
    await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', freshPayload),
      error => code(error) === 'UNSUPPORTED_CAPABILITY');
    assert.equal(exists(f.sshDir), false);
  }

  {
    const f = await sshFixture(t);
    const { lockPath } = attachToPackagedHost(f, packagedRelease);
    await fsp.rm(f.sshDir, { recursive: true, force: true });
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const held = withSshDirectoryWriterLock(async () => {
      entered.resolve();
      await release.promise;
    }, { lockPath });
    await entered.promise;
    try {
      await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', freshPayload),
        error => code(error) === 'SSH_CONFIG_CONCURRENT_MODIFICATION');
      assert.equal(exists(f.sshDir), false);
    } finally {
      release.resolve();
      await held;
    }
  }

  if (process.platform !== 'win32') {
    const f = await sshFixture(t);
    attachToPackagedHost(f, packagedRelease);
    await fsp.rm(f.sshDir, { recursive: true, force: true });
    const statfs = fs.statfsSync;
    const mock = t.mock.method(fs, 'statfsSync', (file: fs.PathLike, options?: fs.StatFsOptions) => {
      const value = statfs(file, options as never);
      return { ...value, type: options?.bigint ? 0x6969n : 0x6969 };
    });
    try {
      await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', freshPayload),
        error => (error as { name?: unknown; reason?: unknown }).name === 'SshDirectoryWriteUnavailableError'
          && (error as { reason?: unknown }).reason === 'unavailable');
    } finally {
      mock.mock.restore();
    }
    assert.equal(exists(f.sshDir), false);
  }

  {
    const f = await sshFixture(t);
    attachToPackagedHost(f, packagedRelease);
    await fsp.rm(f.sshDir, { recursive: true, force: true });
    await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', { ...f.edit, id: 'fixture' }),
      error => code(error) === 'ALREADY_EXISTS');
    assert.equal(exists(f.sshDir), false);
    await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:update', 'ssh', f.edit),
      error => (error as { name?: unknown; reason?: unknown }).name === 'SshDirectoryWriteUnavailableError'
        && (error as { reason?: unknown }).reason === 'unavailable');
    await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:remove', 'ssh', { id: 'fixture' }),
      error => (error as { name?: unknown; reason?: unknown }).name === 'SshDirectoryWriteUnavailableError'
        && (error as { reason?: unknown }).reason === 'unavailable');
    assert.equal(exists(f.sshDir), false);
  }

  if (process.platform !== 'win32') {
    const f = await sshFixture(t);
    attachToPackagedHost(f, packagedRelease);
    await fsp.rm(f.sshDir, { recursive: true, force: true });
    const missingTarget = path.join(path.dirname(f.sshDir), 'missing-ssh-target');
    await fsp.symlink(missingTarget, f.sshDir);
    await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', freshPayload),
      error => (error as { name?: unknown; reason?: unknown }).name === 'SshDirectoryWriteUnavailableError'
        && (error as { reason?: unknown }).reason === 'unavailable');
    assert.equal((await fsp.lstat(f.sshDir)).isSymbolicLink(), true);
    assert.equal(exists(missingTarget), false);
  }

  {
    const f = await sshFixture(t);
    attachToPackagedHost(f, packagedRelease);
    await fsp.rm(f.sshDir, { recursive: true, force: true });
    const warnings: unknown[][] = [];
    const warn = t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args); });
    const mkdirSync = fs.mkdirSync;
    const target = path.join(fs.realpathSync(path.dirname(f.sshDir)), path.basename(f.sshDir));
    const mock = t.mock.method(fs, 'mkdirSync', (dir: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
      if (path.resolve(String(dir)) === target) {
        throw Object.assign(new Error('permission denied: ' + target), { code: 'EACCES' });
      }
      return mkdirSync(dir, options as never);
    });
    try {
      await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', freshPayload),
        error => code(error) === 'SSH_CONFIG_IO_FAILED');
    } finally {
      mock.mock.restore();
      warn.mock.restore();
    }
    assert.deepEqual(warnings, [['SSH directory mkdir failed', { code: 'EACCES' }]]);
    assert.equal(exists(f.sshDir), false);
  }

  if (process.platform !== 'win32') {
    for (const kind of ['home', 'ancestor', 'renamed'] as const) {
      const f = await sshFixture(t);
      const accountHome = path.join(f.h.dir, 'account-home');
      const oldBase = path.join(f.h.dir, `old-${kind}`);
      const newBase = path.join(f.h.dir, `new-${kind}`);
      const linkPath = path.join(f.h.dir, `link-${kind}`);
      const oldHome = kind === 'home' ? oldBase : path.join(oldBase, 'home');
      const newHome = kind === 'home' ? newBase : path.join(newBase, 'home');
      const logicalHome = kind === 'home' ? linkPath : path.join(linkPath, 'home');
      await Promise.all([
        fsp.mkdir(path.join(accountHome, '.cindy', '.locks'), { recursive: true }),
        fsp.mkdir(oldHome, { recursive: true }),
        fsp.mkdir(kind === 'renamed' ? newBase : newHome, { recursive: true }),
      ]);
      await fsp.symlink(oldBase, linkPath);
      const baseFence = createReleasedSshLaunchFence(() => packagedRelease);
      let retargeted = false;
      const bridge = createWave4CredentialsSshBridge({
        window: f.h.window,
        ssh: {
          ...f.ports,
          directory: {
            ...f.ports.directory,
            homeDir: logicalHome,
            accountInfo: () => ({ homedir: accountHome }) as never,
            captureLaunchFence(sshDir: string) {
              const fence = baseFence(sshDir);
              if (!fence) return null;
              return {
                profileDirs: fence.profileDirs,
                assertCurrent() {
                  fence.assertCurrent();
                  if (!retargeted) {
                    retargeted = true;
                    fs.unlinkSync(linkPath);
                    if (kind === 'renamed') {
                      fs.renameSync(oldHome, newHome);
                      fs.mkdirSync(oldHome);
                    }
                    fs.symlinkSync(newBase, linkPath);
                  }
                },
              };
            },
          },
        },
      });
      await assert.rejects(invoke(f.h, bridge, 'maker:remote-ssh:add', 'ssh', freshPayload),
        error => (error as { name?: unknown; reason?: unknown }).name === 'SshDirectoryWriteUnavailableError'
          && (error as { reason?: unknown }).reason === 'expired');
      assert.equal(retargeted, true);
      assert.equal(exists(path.join(oldHome, '.ssh')), false);
      assert.equal(exists(path.join(newHome, '.ssh')), false);
    }
  }
});

test('SSH host write contracts accept the settings page payloads and reply with the list host shape', () => {
  const entry = (channel: string) => findHostIpcEntry(channel)!;
  const [add, update, remove, list] = ['maker:remote-ssh:add', 'maker:remote-ssh:update', 'maker:remote-ssh:remove',
    'maker:remote-ssh:list'].map(entry);
  const base = { id: 'studio', displayName: 'Studio', hostname: '192.0.2.10', user: 'someuser', port: 22, authMethod: 'key' as const,
    identityFile: '~/.ssh/id_ed25519' };
  const proxies = [null, { enabled: true, mode: 'env', proxyUrl: 'http://127.0.0.1:7890' },
    { enabled: true, mode: 'tunnel', localHost: '127.0.0.1', localPort: 7890, remotePort: 17890 }];
  for (const agentProxy of proxies) {
    assert.equal(checkHostIpcValue(add!.params[0]!, { ...base, identityFile: undefined, agentProxy }), null);
    assert.equal(checkHostIpcValue(update!.params[0]!, { ...base, identityFileUnchanged: true, agentProxy }), null);
  }
  assert.notEqual(checkHostIpcValue(add!.params[0]!, { ...base, identityFileUnchanged: true }), null);
  assert.notEqual(checkHostIpcValue(add!.params[0]!, { ...base, agentProxy: { enabled: true, mode: 'tunnel', proxyUrl: 'x' } }), null);
  assert.equal(checkHostIpcValue(remove!.params[0]!, { id: 'studio' }), null);
  assert.notEqual(checkHostIpcValue(remove!.params[0]!, { id: 'studio', force: true }), null);
  assert.equal(checkHostIpcValue(remove!.result, { ok: true }), null);
  const listHost = (list!.result as unknown as { properties: { hosts: { items: HostIpcSchema } } }).properties.hosts.items;
  for (const saved of [add!, update!]) {
    const variants = (saved.result as { variants: readonly HostIpcSchema[] }).variants;
    assert.deepEqual((variants[0] as unknown as { properties: { host: HostIpcSchema } }).properties.host, listHost);
    assert.equal(checkHostIpcValue(saved.result, { ok: true }), null);
    assert.equal(saved.access, 'write');
  }
});

test('SSH device hosts restore requires the same device authority instance until publication', async t => {
  const f = await sshFixture(t);
  await assert.rejects(invoke(f.h, f.bridge, 'ssh-device-hosts:request', 'ssh', { operation: 'read' }), /UNSUPPORTED_CAPABILITY/);
  const record = path.join(f.sshDir, 'devices.json');
  const initial = JSON.stringify({ version: 1, keyDeviceId: null,
    targets: { desktop: { ...emptySshDeviceTarget(1), userDeleted: true } } });
  await fsp.writeFile(record, initial);
  let invocations = 0;
  const controller = createSshAccessController({
    ownerScope: () => 'first', recordPath: () => record, keyDir: () => null,
    invoke: async () => { invocations++; throw new Error('unexpected refresh'); },
    tunnels: { ensure: async () => 0, port: () => null, retain() {} },
    log: { warn() {}, info() {} },
  } as unknown as Parameters<typeof createSshAccessController>[0]);
  controller.activate();
  f.h.cleanup(() => controller.deactivate());
  const binding = { accessTarget: null, accessController: controller as typeof controller | null };
  f.setDevice(binding);
  const [item] = await invoke(f.h, f.bridge, 'ssh-device-hosts:request', 'ssh', { operation: 'read' }) as { state: string }[];
  assert.equal(item!.state, 'user-deleted');
  const replies = f.h.checks.slice();
  assert.ok(replies.length && replies.every(check => check()));
  binding.accessController = null;
  assert.equal(replies.every(check => check()), false);
  binding.accessController = controller;
  const write = fsp.writeFile.bind(fsp);
  const mock = t.mock.method(fsp, 'writeFile', async (dest: Parameters<typeof fsp.writeFile>[0], ...args: unknown[]) => {
    await (write as (...values: unknown[]) => Promise<void>)(dest, ...args);
    if (String(dest).startsWith(record + '.') && String(dest).endsWith('.tmp'))
      f.setDevice({ accessTarget: null, accessController: controller });
  });
  await assert.rejects(invoke(f.h, f.bridge, 'ssh-device-hosts:request', 'ssh', { operation: 'restore', deviceId: 'desktop' }));
  mock.mock.restore();
  assert.equal(await fsp.readFile(record, 'utf8'), initial);
  assert.equal(replies.every(check => check()), false);
  assert.equal(invocations, 0);
});

async function cloudLogin(t: TestContext) {
  const h = await host(t);
  h.open('opener');
  h.open('login');
  const server = new DatabaseSync(path.join(h.dir, 'remote.sqlite'));
  h.cleanup(() => server.close());
  server.exec('CREATE TABLE verified(device TEXT NOT NULL)');
  const opener = { id: 4, revision: 1 }, loginWindow = { id: 7, revision: 1 };
  let active: NonNullable<CloudLoginWindowState['target']> | undefined;
  let generation = 0, checkOpener: (() => void) | undefined;
  const counts = { sent: 0, completed: 0 };
  const hooks = { beforeSend: () => {}, afterCommit: () => {} };
  const cloud = { key: 'cloud-a', generation: 1 };
  const deviceId = 'cloud-device-example';
  const adapter = createCloudLoginWindowAdapter<typeof opener>({
    manager: {
      nextGeneration: () => ++generation,
      present(_sender, target, _epoch, check) { check(); checkOpener = check; active = target; return loginWindow; },
      assertSender(sender) { assert.equal(sender, loginWindow, 'wrong sender'); },
      assertCurrent(sender, epoch) {
        this.assertSender(sender); assert.equal(epoch, generation); assert(active); checkOpener!(); return active;
      },
      focus() { assert(active); },
      reset() { active = undefined; generation++; },
      controller: { markRendererReady() {} },
    },
    isOpener: sender => sender === opener, revision: sender => sender.revision,
    completed() { counts.completed++; },
    authority: () => ({ assertCurrent() {}, assertWritable() {} }),
    async candidates() { return [{ deviceId, ordinal: 1, name: deviceId, loginRequired: true }]; },
    async attemptFetch() {
      return Response.json({ continueUrl: '/instance-login/#attemptId=' + 'a'.repeat(24) + '&attemptSecret=' + 's'.repeat(43) });
    },
    login: {
      identity: () => ({ key: cloud.key, generation: cloud.generation, accessToken: 'synthetic', baseUrl: 'https://example.invalid' }),
      http: createCloudClientHttp({ async guardedFetch(url, init, check) {
        const p = new URL(String(url)).pathname;
        if (p.endsWith('/manage/instances')) {
          const id = active!.deviceId;
          return Response.json({ instances: [{ instanceId: 'instance', deviceId: id, customLabel: null, nameSequence: 1,
            status: { instanceId: 'instance', deviceId: id, desiredState: 'running', runtimeState: 'missing', image: 'test',
              readiness: { ready: false }, updateAvailable: false, latestReleaseTag: null, upgrade: { state: 'idle' },
              loginRequired: true, ownership: { orgSlug: null } } }] });
        }
        if (p.endsWith('/personal/prepare-code')) { check?.(); return Response.json({ status: 'prepared' }); }
        assert(p.endsWith('/personal/verify'));
        hooks.beforeSend(); check?.();
        counts.sent++;
        server.prepare('INSERT INTO verified VALUES (?)').run(active!.deviceId);
        hooks.afterCommit();
        return Response.json({ status: 'ready' });
      } }),
      loginAuth: () => ({ baseUrl: 'https://example.invalid', client: {
        async getProviders() { return { region: 'cn', attribution: 'phone', phone: true, email: false, social: [] }; },
        async discover() { return []; }, async discoverSsoOrg() { throw new Error('unexpected discovery'); },
        async requestCode() {},
      } }) as never,
    },
  });
  const senders = new Map<string, typeof opener>([['opener', opener], ['login', loginWindow]]);
  const bridge = createWave4CredentialsSshBridge({ window: h.window, cloudLogin: {
    window: () => adapter,
    ownerKey: () => cloud.key, ownerGeneration: () => cloud.generation, boundaryPending: () => false,
    holdGeneration: () => h.state.hold,
    assertWritable() { if (!h.state.writable) throw new Error('PROFILE_HELD'); },
    document(windowDocument) {
      for (const [name, sender] of senders) {
        if (h.windows.get(name)?.document !== windowDocument) continue;
        const { id, revision } = sender;
        return adapter.identify(sender, { id, revision, assertCurrent() { assert.equal(revision, sender.revision, 'DOCUMENT_CHANGED'); } });
      }
      return null;
    },
  } });
  const call = (name: string, channel: keyof Bridge['handlers'], payload: unknown, signal?: AbortSignal) =>
    signal ? invokeWithSignal(h, bridge, channel, name, signal, payload) : invoke(h, bridge, channel, name, payload);
  async function start(openSignal?: AbortSignal) {
    await call('opener', 'cloud-login-window:open', { deviceId }, openSignal);
    const { generation: epoch } = await call('login', 'cloud-login-window:ready', {}) as { generation: number };
    const { handle } = await call('login', 'cloud-login-window:start', { generation: epoch }) as { handle: string };
    const prepared = await call('login', 'cloud-login-window:dispatch', { generation: epoch, handle,
      action: { type: 'request-code', kind: 'phone', identifier: 'fixture' } }) as { state: { step: string } };
    assert.equal(prepared.state.step, 'verification-code');
    return { epoch, handle };
  }
  const verify = (epoch: number, handle: string, name = 'login', signal?: AbortSignal) =>
    call(name, 'cloud-login-window:dispatch', { generation: epoch, handle,
      action: { type: 'verify-code', kind: 'phone', identifier: 'fixture', code: '123456' } }, signal) as Promise<{ complete: boolean; errorCode?: string }>;
  return { h, bridge, call, start, verify, hooks, counts, cloud, loginWindow,
    writes: () => server.prepare('SELECT device FROM verified').all().length };
}

test('cloud login verification is a one-shot receipt bound to the login window', async t => {
  const f = await cloudLogin(t);
  await assert.rejects(f.call('login', 'cloud-login-window:ready', { extra: true }), /INVALID_PARAMS/);
  const openSignal = new AbortController();
  const { epoch, handle } = await f.start(openSignal.signal);
  openSignal.abort();
  await assert.rejects(f.call('opener', 'cloud-login-window:poll', { generation: epoch, handle }));
  assert.equal((await f.verify(epoch, handle)).complete, true);
  assert.equal(f.writes(), 1);
  await assert.rejects(f.verify(epoch, handle));
  assert.equal(f.counts.sent, 1);
  assert.equal(f.counts.completed, 1);
});

for (const scenario of [
  'post-commit hold', 'pre-send hold', 'pre-send caller revoked', 'pre-send host account',
  'pre-send signal abort', 'pre-send window navigation',
  'post-commit caller revoked', 'post-commit navigation', 'post-commit account',
] as const) {
  test('cloud login verification with ' + scenario, async t => {
    const f = await cloudLogin(t);
    const { epoch, handle } = await f.start();
    const requestSignal = new AbortController();
    if (scenario === 'post-commit hold') f.hooks.afterCommit = () => f.h.hold();
    if (scenario === 'pre-send hold') f.hooks.beforeSend = () => f.h.hold();
    if (scenario === 'pre-send caller revoked') f.hooks.beforeSend = () => { f.h.state.authorized = false; };
    if (scenario === 'pre-send host account') f.hooks.beforeSend = () => f.h.account();
    if (scenario === 'pre-send signal abort') f.hooks.beforeSend = () => requestSignal.abort();
    if (scenario === 'pre-send window navigation') f.hooks.beforeSend = () => { f.h.navigate('login'); };
    if (scenario === 'post-commit caller revoked') f.hooks.afterCommit = () => { f.h.state.authorized = false; };
    if (scenario === 'post-commit navigation') f.hooks.afterCommit = () => { f.loginWindow.revision++; f.h.navigate('login'); };
    if (scenario === 'post-commit account') f.hooks.afterCommit = () => { f.cloud.generation++; };
    const response = f.verify(epoch, handle, 'login', requestSignal.signal);
    const preSend = scenario.startsWith('pre-send');
    if (scenario === 'post-commit hold') assert.equal((await response).complete, true);
    else if (scenario === 'pre-send hold') {
      const value = await response;
      assert.equal(value.complete, false);
      assert.ok(value.errorCode);
    } else await assert.rejects(response);
    assert.equal(f.writes(), preSend ? 0 : 1);
    assert.equal(f.counts.sent, preSend ? 0 : 1);
    assert.equal(f.counts.completed, Number(scenario === 'post-commit hold'));
  });
}

const deviceId = 'cloud-a';
const instanceId = 'instance-a';
const target = { deviceId, instanceId, customLabel: 'Cloud A', nameSequence: 1, status: {
  deviceId, instanceId, desiredState: 'stopped', runtimeState: 'stopped',
  image: 'registry.example.test/cloud:0.1.108@sha256:' + 'a'.repeat(64), readiness: { ready: false },
  updateAvailable: false, latestReleaseTag: '0.1.108', upgrade: { state: 'idle' }, observedAtMs: 100 } };
const settingsValue = { maker: true, claudeCode: true, codex: true, pi: true };
const scopeError = /CLOUD_SETTINGS_SCOPE_CHANGED/;

async function cloudSettings(t: TestContext) {
  const h = await host(t);
  h.open('a');
  h.open('b');
  const db = new DatabaseSync(path.join(h.dir, 'settings.sqlite'));
  h.cleanup(() => db.close());
  db.exec('CREATE TABLE changes(id TEXT PRIMARY KEY, session TEXT, request TEXT UNIQUE, response TEXT)');
  const sessions = new Map<string, { runtimeId: string; operationId: string }>();
  const failures: unknown[] = [];
  const hooks = { afterCommit: () => {}, beforeDispatch: () => {} };
  async function serve(req: IncomingMessage, res: ServerResponse) {
    const url = req.url!;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    const send = (result: unknown) => { res.end(JSON.stringify(result)); };
    if (url === '/instance-login/api/manage/instances') return send({ instances: [target] });
    if (url.endsWith('/sessions')) {
      const sessionId = randomUUID();
      sessions.set(sessionId, { runtimeId: randomUUID(), operationId: randomUUID() });
      return send({ instanceId, deviceId, sessionId, runtimeId: sessions.get(sessionId)!.runtimeId, domains: ['memory'], managementV1: true });
    }
    const sessionId = url.split('/')[6]!;
    const session = sessions.get(sessionId);
    assert.ok(session);
    if (req.method === 'DELETE') { sessions.delete(sessionId); return send({}); }
    if (url.endsWith('/heartbeat')) return send({});
    assert.equal(body.runtimeId, session.runtimeId);
    const command = settingsWebCommandSchema.parse(body.command);
    const { operationId } = session;
    const reply = (result: object) => ({ requestId: body.requestId, status: 'complete', result: { ok: true, ...result } });
    if (command.kind === 'read') {
      session.operationId = randomUUID();
      return send(reply({ settings: { domain: 'memory', revision: 'r1', status: 'ready', operationId: session.operationId, value: settingsValue,
        defaults: settingsValue, isCustomized: false, customizedKeys: [] } }));
    }
    const saved = reply({ receipt: { status: 'saved', saved: true, operationId, domain: 'memory', revision: 'r2',
      application: 'next_agent_start' } });
    if (command.kind === 'update') {
      db.prepare('INSERT INTO changes VALUES(?,?,?,?)').run(operationId, sessionId, body.requestId, JSON.stringify(saved));
      hooks.afterCommit();
      return send(saved);
    }
    assert.equal(command.kind, 'receipt');
    assert.ok(db.prepare('SELECT id FROM changes WHERE id=? AND session=?').get(operationId, sessionId));
    send(saved);
  }
  const http = createServer((req, res) => {
    void serve(req, res).catch(error => { failures.push(error); res.destroy(); });
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  h.cleanup(() => { http.close(); http.closeAllConnections(); });
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const endpoint = 'http://127.0.0.1:' + address.port;
  const identity = { key: 'owner', generation: 17, baseUrl: 'https://fixture.invalid', accessToken: 'fixture' };
  const lifetime = new AbortController();
  h.cleanup(() => lifetime.abort());
  const bridge = createWave4CredentialsSshBridge({ window: h.window, cloudSettings: {
    lifetime: lifetime.signal,
    identity: () => ({ ...identity }),
    async outboundFetch(input, init, guard) {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://fixture.invalid');
      await Promise.resolve();
      hooks.beforeDispatch();
      guard!();
      return fetch(endpoint + url.pathname, init);
    },
    keepAlive: () => () => {},
  } });
  h.cleanup(() => bridge.dispose());
  const call = (name: string, channel: keyof Bridge['handlers'], payload: unknown, signal?: AbortSignal) =>
    signal ? invokeWithSignal(h, bridge, channel, name, signal, payload) : invoke(h, bridge, channel, name, payload);
  async function prepare(name: string) {
    const { handle } = cloudClientOpenSchema.parse(await call(name, c.open, { deviceId }));
    const read = await call(name, c.read, { handle, domains: ['memory'] }) as { settings: { operationId: string } }[];
    const operationId = read[0]!.settings.operationId;
    return { handle, operationId,
      save: (signal?: AbortSignal) => call(name, c.save, { handle, change: { operationId, domain: 'memory', set: { maker: false }, expectedRevision: 'r1' } }, signal),
      receipt: (from = name) => call(from, c.receipt, { handle, operationId }) };
  }
  return { h, bridge, hooks, identity, prepare, call, errors: () => assert.deepEqual(failures, []),
    writes: () => Number(db.prepare('SELECT count(*) AS n FROM changes').get()!.n) };
}

test('cloud settings receipts are one-shot per original window and survive a post-commit hold', async t => {
  const f = await cloudSettings(t);
  const left = await f.prepare('a');
  f.hooks.afterCommit = () => f.h.hold();
  const saved = await left.save() as { receipt: { status: string } };
  assert.equal(saved.receipt.status, 'saved');
  assert.equal(f.writes(), 1);
  f.h.unhold();
  f.hooks.afterCommit = () => {};
  await assert.rejects(left.save(), /NOT_READY/);
  await assert.rejects(left.receipt('b'), scopeError);
  assert.deepEqual(await left.receipt(), saved);
  assert.equal(f.writes(), 1);
  f.errors();
});

for (const reason of ['hold', 'hold generation', 'navigation', 'account', 'cloud account', 'caller revoked', 'signal abort'] as const) {
  test('cloud settings save after ' + reason + ' sends nothing', async t => {
    const f = await cloudSettings(t);
    const left = await f.prepare('a');
    const requestSignal = new AbortController();
    f.hooks.beforeDispatch = () => {
      if (reason === 'hold') f.h.hold();
      else if (reason === 'hold generation') { f.h.hold(); f.h.unhold(); }
      else if (reason === 'navigation') f.h.navigate('a');
      else if (reason === 'account') f.h.account();
      else if (reason === 'caller revoked') f.h.revoked.add('a');
      else if (reason === 'signal abort') requestSignal.abort();
      else f.identity.key = 'other';
    };
    await assert.rejects(left.save(requestSignal.signal));
    assert.equal(f.writes(), 0);
    f.errors();
  });
}

test('cloud settings single-request revocation or abort leaves sibling windows and document session reuse intact', async t => {
  const f = await cloudSettings(t);
  const left = await f.prepare('a');
  const right = await f.prepare('b');
  const aborted = new AbortController();
  f.hooks.beforeDispatch = () => aborted.abort();
  await assert.rejects(left.save(aborted.signal), scopeError);
  assert.equal(f.writes(), 0);
  f.hooks.beforeDispatch = () => {};
  const nextRead = await f.call('a', c.read, { handle: left.handle, domains: ['memory'] }) as { settings: { operationId: string } }[];
  f.hooks.beforeDispatch = () => f.h.revoked.add('a');
  await assert.rejects(f.call('a', c.save, { handle: left.handle,
    change: { operationId: nextRead[0]!.settings.operationId, domain: 'memory', set: { maker: false }, expectedRevision: 'r1' } }), scopeError);
  assert.equal(f.writes(), 0);
  f.hooks.beforeDispatch = () => {};
  const savedRight = await right.save() as { receipt: { status: string } };
  assert.equal(savedRight.receipt.status, 'saved');
  assert.equal(f.writes(), 1);
  f.h.revoked.delete('a');
  const retryRead = await f.call('a', c.read, { handle: left.handle, domains: ['memory'] }) as { settings: { operationId: string } }[];
  const savedLeft = await f.call('a', c.save, { handle: left.handle,
    change: { operationId: retryRead[0]!.settings.operationId, domain: 'memory', set: { maker: false }, expectedRevision: 'r1' } }) as { receipt: { status: string } };
  assert.equal(savedLeft.receipt.status, 'saved');
  assert.equal(f.writes(), 2);
  f.errors();
});

for (const reason of ['account', 'cloud account'] as const) {
  test('after a ' + reason + ' switch the same window drops its old handle and opens a fresh session', async t => {
    const f = await cloudSettings(t);
    const old = await f.prepare('a');
    if (reason === 'account') f.h.account();
    else f.identity.key = 'other';
    await assert.rejects(old.save());
    const next = await f.prepare('a');
    assert.notEqual(next.handle, old.handle);
    assert.equal((await next.save() as { receipt: { status: string } }).receipt.status, 'saved');
    assert.equal(f.writes(), 1);
    f.errors();
  });
}

async function credentials(t: TestContext) {
  const h = await host(t);
  const userDataDir = path.join(h.dir, 'credentials');
  const store = await createCredentialStore({ userDataDir,
    codec: { encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString() } });
  const source = { store, ownerId: 'A', databaseEpoch: 1 };
  const bridge = createWave4CredentialsSshBridge({ window: h.window, credentials: { source: () => ({ ...source }) } });
  const record = (key: string) => path.join(userDataDir, 'safe-storage', key + '.enc');
  return { h, bridge, source, store, record };
}

test('owner credentials project only granted keys and pass the original check into the store commit', async t => {
  const f = await credentials(t);
  const projection = f.bridge.captureOwnerCredentials({ read: ['seen'], write: ['token'] }, () => {});
  projection.write('token', 'value-1');
  assert.equal(projection.read('token'), 'value-1');
  assert.throws(() => projection.write('seen', 'x'), /PERMISSION_DENIED/);
  assert.throws(() => projection.read('other'), /PERMISSION_DENIED/);
  assert.equal(fs.existsSync(f.record('seen')), false);
  f.h.hold();
  assert.equal(projection.read('token'), 'value-1');
  assert.throws(() => projection.write('token', 'value-2'));
  assert.throws(() => projection.remove('token'));
  assert.equal(f.store.read('token'), 'value-1');
});

for (const reason of ['epoch', 'account', 'lease', 'caller'] as const) {
  test('owner credential writes after ' + reason + ' change nothing', async t => {
    const f = await credentials(t);
    let current = true;
    const projection = f.bridge.captureOwnerCredentials({ write: ['token'] }, () => assert.ok(current, 'caller retired'));
    projection.write('token', 'value-1');
    if (reason === 'epoch') f.source.databaseEpoch++;
    else if (reason === 'account') f.h.account();
    else if (reason === 'lease') f.h.occupancy.release();
    else current = false;
    assert.throws(() => projection.write('token', 'value-2'));
    assert.throws(() => projection.remove('token'));
    assert.equal(f.store.read('token'), 'value-1');
  });
}

test('the bridge module imports in plain Node without Electron modules', async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-import-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const target = pathToFileURL(fileURLToPath(new URL('./credentialsSshBridge.ts', import.meta.url))).href;
  const script = [
    "import { registerHooks } from 'node:module';",
    'const seen = [];',
    "registerHooks({ resolve(specifier, context, next) { if (/^(node:)?(electron|original-fs)$/.test(specifier)) { seen.push(specifier); throw new Error('forbidden ' + specifier); } return next(specifier, context); } });",
    'const mod = await import(' + JSON.stringify(target) + ');',
    'process.stdout.write(JSON.stringify({ seen, exports: Object.keys(mod).sort(), electron: process.versions.electron ?? null }));',
  ].join('\n');
  const { stdout } = await run(process.execPath, ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    '--input-type=module', '-e', script], { cwd: hostDir, timeout: 60_000, env: { ...process.env, HOME: home, TMPDIR: home } });
  assert.deepEqual(JSON.parse(stdout), { seen: [], electron: null, exports: ['WAVE4_CLOUD_WINDOW_CHANNELS',
    'WAVE4_CREDENTIALS_CHANNELS', 'WAVE4_SSH_CHANNELS', 'createWave4CredentialsSshBridge'] });
});

test('SSH settings refuse an absent launch fence before reading the user configuration', async t => {
  const f = await sshFixture(t);
  delete f.ports.directory.captureLaunchFence;
  const read = t.mock.method(fsp, 'readFile');
  const bridge = createWave4CredentialsSshBridge({ window: f.h.window, ssh: f.ports });
  for (const action of ['add', 'update', 'remove'] as const)
    await assert.rejects(invoke(f.h, bridge, `maker:remote-ssh:${action}`, 'ssh', f.edit), /UNSUPPORTED_CAPABILITY/);
  assert.ok(!read.mock.calls.some(call => String(call.arguments[0]) === f.managed));
  assert.equal(f.counts.reloads, 0);
});

test('SSH settings keep a newer preference revision across a committed configuration reload', async t => {
  const f = await sshFixture(t);
  const prefs = path.join(f.h.root, 'ssh-host-prefs.json');
  const successor = JSON.stringify({ fixture: { displayName: 'Successor' } });
  f.hooks.refresh = async () => fsp.writeFile(prefs, successor);
  await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:update', 'ssh',
    { ...f.edit, displayName: 'Old' }), /SSH_HOST_PREFS_WRITE_FAILED/);
  assert.equal(fs.readFileSync(prefs, 'utf8'), successor);
  assert.match(fs.readFileSync(f.managed, 'utf8'), /edited\.invalid/);
  assert.equal(f.counts.reloads, 1);
});

test('SSH settings stop a preference-only publication when the original window retires during staging', async t => {
  const f = await sshFixture(t);
  const prefs = path.join(f.h.root, 'ssh-host-prefs.json');
  const chmod = fs.chmodSync;
  let staged = false;
  t.mock.method(fs, 'chmodSync', (file: fs.PathLike, mode: fs.Mode) => {
    chmod(file, mode);
    if (path.dirname(String(file)) === f.h.root && path.basename(String(file)).startsWith('.cindy-')) {
      staged = true;
      f.h.navigate('ssh');
    }
  });
  await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:update', 'ssh',
    { ...f.edit, hostname: 'fixture.invalid', displayName: 'New' }));
  assert.ok(staged);
  assert.equal(fs.existsSync(prefs), false);
  assert.equal(fs.readFileSync(f.managed, 'utf8'), f.configuration);
});

test('SSH settings deliver a committed edit across hold exactly once, retaining the original reply guard', async t => {
  const f = await sshFixture(t);
  const prefs = path.join(f.h.root, 'ssh-host-prefs.json');
  const rename = fs.renameSync;
  const samples: number[] = [];
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    const start = performance.now();
    rename(from, to);
    if (String(to) === prefs) {
      samples.push(performance.now() - start);
      f.h.hold();
    }
  });
  const result = await invoke(f.h, f.bridge, 'maker:remote-ssh:update', 'ssh',
    { ...f.edit, displayName: 'Saved' }) as { host: { config: { displayName: string } } };
  assert.equal(samples.length, 1);
  assert.equal(result.host.config.displayName, 'Saved');
  assert.equal(JSON.parse(fs.readFileSync(prefs, 'utf8')).fixture.displayName, 'Saved');
  assert.equal(f.counts.reloads, 1);
  assert.ok(f.h.checks.length && f.h.checks.every(check => check()));
  f.h.account();
  assert.equal(f.h.checks.every(check => check()), false);
  const mark = Symbol.for('cindy.testSlowFs');
  const slow = Reflect.get(globalThis, mark);
  if (slow) {
    assert.ok(Reflect.has(rename, mark));
    t.diagnostic(`SSH.settings seed=${slow.seed} pid=${process.pid} preferenceRenameMs=${samples[0]!.toFixed(3)}`);
  }
});

test('SSH settings reject an included alias change while preference staging is in progress', async t => {
  const f = await sshFixture(t);
  const replacement = f.configuration.replace('fixture.invalid', 'other.invalid');
  const chmod = fs.chmodSync;
  t.mock.method(fs, 'chmodSync', (file: fs.PathLike, mode: fs.Mode) => {
    chmod(file, mode);
    if (path.dirname(String(file)) === f.h.root && path.basename(String(file)).startsWith('.cindy-'))
      fs.writeFileSync(f.managed, replacement);
  });
  await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:update', 'ssh',
    { ...f.edit, hostname: 'fixture.invalid', displayName: 'New' }), /SSH_CONFIG_CONCURRENT_MODIFICATION/);
  assert.equal(fs.readFileSync(f.managed, 'utf8'), replacement);
  assert.equal(fs.existsSync(path.join(f.h.root, 'ssh-host-prefs.json')), false);
});

test('SSH settings bind delayed replies to the original admission, alias and saved preference', async t => {
  const f = await sshFixture(t);
  await invoke(f.h, f.bridge, 'maker:remote-ssh:update', 'ssh', { ...f.edit, displayName: 'Saved' });
  const valid = () => f.h.checks.length > 0 && f.h.checks.every(check => check());
  assert.ok(valid());
  f.h.state.released = true;
  assert.equal(valid(), false);
  f.h.state.released = false;
  const prefs = path.join(f.h.root, 'ssh-host-prefs.json');
  const bytes = fs.readFileSync(prefs);
  fs.writeFileSync(prefs, '{}');
  assert.equal(valid(), false);
  fs.writeFileSync(prefs, bytes);
  assert.ok(valid());
  fs.writeFileSync(f.managed, f.configuration);
  assert.equal(valid(), false);
  assert.equal(f.counts.reloads, 1);
});

for (const drift of ['glob', 'alias', 'redirect', 'retire', 'hold']) {
  test('SSH add rejects ' + drift + ' before the first managed file publish', async t => {
    const f = await sshFixture(t);
    const included = path.join(f.sshDir, 'team-first.conf');
    const other = path.join(f.sshDir, 'team-second.conf');
    const duplicate = 'Host another\n    HostName conflict.invalid\n';
    fs.writeFileSync(included, '# team\n');
    const original = 'Include team-*.conf\nInclude cindy.conf\n';
    fs.writeFileSync(f.userConfig, original);
    const write = fsp.writeFile;
    let staged = 0;
    t.mock.method(fsp, 'writeFile', async (...args: Parameters<typeof write>) => {
      await write(...args);
      if (!String(args[0]).startsWith(path.join(f.sshDir, '.cindy.conf.cindy-'))) return;
      staged++;
      if (drift === 'glob') fs.writeFileSync(other, duplicate);
      if (drift === 'alias') fs.writeFileSync(included, duplicate);
      if (drift === 'redirect') fs.writeFileSync(f.userConfig, 'Include elsewhere.conf\n');
      if (drift === 'retire') f.h.navigate('ssh');
      if (drift === 'hold') f.h.hold();
    });
    const rename = t.mock.method(fsp, 'rename');
    await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', { ...f.edit, id: 'another' }));
    assert.equal(staged, 1);
    assert.equal(rename.mock.calls.filter(call => call.arguments[1] === f.managed).length, 0);
    assert.equal(fs.readFileSync(f.managed, 'utf8'), f.configuration);
    assert.equal(fs.readFileSync(f.userConfig, 'utf8'), drift === 'redirect' ? 'Include elsewhere.conf\n' : original);
    assert.equal(f.counts.reloads, 0);
  });
}

for (const successor of [false, true]) {
  test('SSH add compensates a failed Include without changing a successor ' + successor, async t => {
    const f = await sshFixture(t);
    const original = '# existing config\n';
    const replacement = f.configuration + '# newer owner\n';
    fs.writeFileSync(f.userConfig, original);
    const write = fsp.writeFile;
    let failed = false;
    t.mock.method(fsp, 'writeFile', async (...args: Parameters<typeof write>) => {
      if (String(args[0]).startsWith(path.join(f.sshDir, '.config.cindy-'))) {
        assert.match(fs.readFileSync(f.managed, 'utf8'), /Host another/);
        failed = true;
        if (successor) fs.writeFileSync(f.managed, replacement);
        throw new Error('synthetic Include failure');
      }
      return write(...args);
    });
    await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', { ...f.edit, id: 'another' }));
    assert.ok(failed);
    assert.equal(fs.readFileSync(f.managed, 'utf8'), successor ? replacement : f.configuration);
    assert.equal(fs.readFileSync(f.userConfig, 'utf8'), original);
    assert.equal(f.counts.reloads, 0);
  });
}

test('SSH add detects a same-byte managed file replacement before publication', async t => {
  const f = await sshFixture(t);
  const write = fsp.writeFile;
  let replaced = false;
  t.mock.method(fsp, 'writeFile', async (...args: Parameters<typeof write>) => {
    await write(...args);
    if (String(args[0]).startsWith(path.join(f.sshDir, '.cindy.conf.cindy-'))) {
      fs.renameSync(f.managed, f.managed + '.prior');
      fs.writeFileSync(f.managed, f.configuration);
      replaced = true;
    }
  });
  await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', { ...f.edit, id: 'another' }));
  assert.ok(replaced);
  assert.equal(fs.readFileSync(f.managed, 'utf8'), f.configuration);
  assert.equal(f.counts.reloads, 0);
});

for (const pattern of ['cindy.conf', '*.conf']) {
  test('SSH first add accepts its own new Include match for ' + pattern, async t => {
    const f = await sshFixture(t);
    fs.unlinkSync(f.managed);
    fs.writeFileSync(f.userConfig, 'Include ' + pattern + '\n');
    fs.writeFileSync(path.join(f.sshDir, 'team.conf'), 'Host other\n    HostName other.invalid\n');
    await invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', { ...f.edit, id: 'another' });
    const view = await readSshConfigDetailed(f.userConfig, { managedConfigPath: f.managed });
    assert.equal(view.hosts.filter(host => host.id === 'another' && host.managedByCindy).length, 1);
    assert.equal(f.counts.reloads, 1);
    assert.equal(f.counts.connects, 0);
  });
}

test('SSH first add rejects a second new Include match during publication', async t => {
  const f = await sshFixture(t);
  fs.unlinkSync(f.managed);
  fs.writeFileSync(f.userConfig, 'Include *.conf\n');
  const other = path.join(f.sshDir, 'other.conf');
  const rename = fsp.rename;
  t.mock.method(fsp, 'rename', async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (args[1] === f.managed) fs.writeFileSync(other, 'Host other\n');
  });
  await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', { ...f.edit, id: 'another' }),
    /SSH_CONFIG_CONCURRENT_MODIFICATION/);
  assert.equal(fs.readFileSync(other, 'utf8'), 'Host other\n');
  assert.equal(fs.readFileSync(f.managed, 'utf8'), '');
  assert.equal(fs.readFileSync(f.userConfig, 'utf8'), 'Include *.conf\n');
  assert.equal(f.counts.reloads, 0);
});

for (const alias of [false, true]) {
  test('SSH add accepts its own publication and retains an unrelated Include, alternate spelling ' + alias, async t => {
    const f = await sshFixture(t);
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
    const samples: number[] = [];
    if (slow && alias) {
      const rename = fsp.rename;
      assert.ok(Reflect.has(rename, Symbol.for('cindy.testSlowFs')));
      t.mock.method(fsp, 'rename', async (...args: Parameters<typeof rename>) => {
        const start = performance.now();
        await rename(...args);
        if (args[1] === f.managed || args[1] === f.userConfig) samples.push(performance.now() - start);
      });
    }
    if (alias) fs.symlinkSync(f.sshDir, path.join(f.sshDir, '..', 'alternate'), 'junction');
    fs.writeFileSync(f.userConfig, 'Include team.conf\n' + (alias ? 'Include ../alternate/cindy.conf\n' : ''));
    fs.writeFileSync(path.join(f.sshDir, 'team.conf'), 'Host other\n    HostName other.invalid\n');
    f.ports.refreshAfterEdit = async (id, _change, _original, check) => {
      const view = await readSshConfigDetailed(f.userConfig, { managedConfigPath: f.managed });
      check();
      const config = view.hosts.find(host => host.id === id);
      assert.ok(config);
      return { config, autoConnect: false, agentProxy: null } as Awaited<ReturnType<typeof f.ports.refreshAfterEdit>>;
    };
    const result = await invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh',
      { ...f.edit, id: 'another', displayName: 'Project' }) as { host: { config: { id: string; displayName: string } } };
    assert.equal(result.host.config.id, 'another');
    assert.equal(result.host.config.displayName, 'Project');
    if (slow && alias) {
      assert.equal(samples.length, 2);
      assert.ok(samples.every(ms => ms > 0));
      t.diagnostic(`SSH.add seed=${slow.seed} pid=${process.pid} managedMs=${samples[0]!.toFixed(3)} includeMs=${samples[1]!.toFixed(3)}`);
    }
    assert.match(fs.readFileSync(f.userConfig, 'utf8'), /Include team.conf/);
    assert.equal(fs.readFileSync(f.managed, 'utf8').match(/Host another/g)?.length, 1);
    assert.equal(f.counts.connects, 0);
  });
}

test('SSH add rejects a replacement with identical bytes during Include publication without rolling it back', async t => {
  const f = await sshFixture(t);
  const original = '# existing config\n';
  fs.writeFileSync(f.userConfig, original);
  const write = fsp.writeFile;
  let successor: bigint | undefined;
  t.mock.method(fsp, 'writeFile', async (...args: Parameters<typeof write>) => {
    await write(...args);
    if (!String(args[0]).startsWith(path.join(f.sshDir, '.config.cindy-'))) return;
    fs.renameSync(f.managed, f.managed + '.prior');
    fs.copyFileSync(f.managed + '.prior', f.managed);
    successor = fs.statSync(f.managed, { bigint: true }).ino;
  });
  await assert.rejects(invoke(f.h, f.bridge, 'maker:remote-ssh:add', 'ssh', { ...f.edit, id: 'another' }),
    /SSH_CONFIG_CONCURRENT_MODIFICATION/);
  assert.equal(fs.statSync(f.managed, { bigint: true }).ino, successor);
  assert.deepEqual(fs.readFileSync(f.managed), fs.readFileSync(f.managed + '.prior'));
  assert.equal(fs.readFileSync(f.userConfig, 'utf8'), original);
  assert.equal(f.counts.reloads, 0);
});

test('the task bridge cannot borrow another registered window observation', async t => {
  const f = await recovery(t);
  f.h.open('other');
  const get = 'maker:get-plugin-write-access-recovery';
  const retry = 'maker:retry-plugin-write-access';
  assert.deepEqual(await invoke(f.h, f.bridge, get, 'task', 'task'), { granted: false, available: true });
  await assert.rejects(invoke(f.h, f.bridge, retry, 'other', 'task'), /Task permission request changed/);
  assert.equal(f.effects.confirms, 0);
  assert.equal(f.saved(), 'ask');
  assert.deepEqual(await invoke(f.h, f.bridge, retry, 'task', 'task'),
    { granted: true, available: false, mode: 'acceptEdits' });
  assert.equal(f.effects.confirms, 1);
});
