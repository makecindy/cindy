import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RelayConfig } from '../selfHostedRelayConfig';
import { parseRelayConfig, serializeRelayConfig } from '../selfHostedRelayConfigCore';
import type { SelfHostedRelayCommand, SelfHostedRelayCommandResult } from '../../../shared/selfHostedRelay';
import { RELAY_VERSION } from '../../../../../../packages/device-link-relay/src/version';
import { RELAY_DEPLOY_STEPS } from '../../../shared/selfHostedRelay';
import { resetClientEndpointsForTest } from '../../clientEndpointsService.js';
import { TEST_CLIENT_ENDPOINTS } from '../../../test/vitest/clientEndpointsFixture.js';

const h = vi.hoisted(() => ({
  save: vi.fn(),
  owner: 'account-a',
  generation: 0,
  boundaryPending: false,
  config: new Map<string, RelayConfig>(),
  handlers: new Map<string, (event: unknown, raw: unknown) => Promise<SelfHostedRelayCommandResult>>(),
  invalidated: () => {},
  stable: new Set<() => void>(),
  authChanged: () => {},
  write: vi.fn(),
  deleteSecrets: vi.fn(),
  forgetSharingRelay: vi.fn(),
  restart: vi.fn(),
  deploy: vi.fn(),
  uninstall: vi.fn(),
  startServer: vi.fn(),
  beforeHostStart: null as (() => void) | null,
  relayLock: { held: false, acquired: 0 },
  files: new Map<string, string>(),
  watchers: new Set<{ directory: string; listener: (event: string, name: string | null) => void }>(),
  onlyEncrypted: false,
  agentNetEnabled: false,
  invoke: vi.fn(),
  switchSettings: {} as Record<string, unknown>,
  switchMetadataWrite: vi.fn(),
  settingsCommitGate: vi.fn(),
  settingsCommitted: vi.fn(),
  prefs: new Map<string, unknown>(),
  secrets: new Map<string, { credential: string; seed: string; agentNet?: unknown }>(),
  agentNet: vi.fn(async (_method: string, _path: string, _body?: unknown): Promise<unknown> => ({})),
  createTenant: vi.fn(),
  writeSecrets: vi.fn(),
  revoked: vi.fn(async () => false),
  removedListener: null as (() => void) | null,
  identityRefused: false,
  identityRefusalReason: null as string | null,
  identityRefusedListener: null as (() => void) | null,
  identityUnreadable: false,
  reenrollmentApprovalRequired: false,
  sharingVaultUnreadable: false,
  sharingVaultUnreadableListener: null as (() => void) | null,
  secureStorage: true,
  backupOfficialIdentity: vi.fn(async () => true),
  backupSharingVaults: vi.fn(() => 1),
  clearLocalIdentityRefusal: vi.fn(),
  noteIdentityRefused: vi.fn(),
  noteReenrollmentApprovalRequired: vi.fn(),
  rejoinOfficialAgentNet: vi.fn(async (): Promise<'rejoined' | 'skipped'> => 'rejoined'),
  rejoin: vi.fn(async (): Promise<{ agentNet: 'rejoined' | 'skipped' | 'failed' | 'requires-approval' }> => ({ agentNet: 'rejoined' })),
  onDispatch: null as ((type: string) => void) | null,
}));

vi.mock('electron', () => ({
  app: { on: vi.fn(), getVersion: () => 'test' },
  dialog: { showSaveDialog: h.save },
  ipcMain: {
    handle: (key: string, fn: never) => h.handlers.set(key, fn),
    removeHandler: (key: string) => h.handlers.delete(key),
    on: () => undefined,
    removeAllListeners: () => undefined,
  },
}));
vi.mock('../relayCommandExecutorCore.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../relayCommandExecutorCore.js')>();
  const dispatchRelayCommand: typeof actual.dispatchRelayCommand = (actions, command) => {
    h.onDispatch?.(command.type);
    return actual.dispatchRelayCommand(actions, command);
  };
  return { ...actual, dispatchRelayCommand };
});
vi.mock('node:fs', () => ({ default: {
  existsSync: () => true,
  mkdirSync: () => undefined,
  rmSync: (file: string) => { h.files.delete(file); },
  readFileSync: (file: string) => {
    const text = h.files.get(file);
    if (text === undefined) throw Object.assign(new Error(`missing ${file}`), { code: 'ENOENT' });
    return text;
  },
  writeFileSync: (file: string, text: string) => { h.files.set(file, String(text)); },
  renameSync: (from: string, to: string) => {
    h.files.set(to, h.files.get(from)!);
    h.files.delete(from);
  },
}, watch: (directory: string, _options: object, listener: (event: string, name: string | null) => void) => {
  const entry = { directory, listener: AsyncLocalStorage.bind(listener) };
  h.watchers.add(entry);
  const watcher = { on: () => watcher, close: () => { h.watchers.delete(entry); } };
  return watcher;
}, }));
vi.mock('../ownership.js', () => ({
  createSqliteExclusiveFileLock: () => {
    let mine = false;
    return {
      tryAcquire: () => {
        if (mine) return true;
        if (h.relayLock.held) return false;
        h.relayLock.held = mine = true;
        h.relayLock.acquired += 1;
        return true;
      },
      release: () => { if (mine) h.relayLock.held = mine = false; },
      isHeld: () => mine,
    };
  },
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => `${h.owner}:${h.generation}`,
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: h.owner, generation: h.generation }),
  isAppSessionBoundaryPending: () => h.boundaryPending,
  onAppSessionInvalidated: (cb: () => void) => {
    h.invalidated = cb;
    return () => { if (h.invalidated === cb) h.invalidated = () => {}; };
  },
  onAppSessionStable: (cb: () => void) => {
    h.stable.add(cb);
    return () => { h.stable.delete(cb); };
  },
}));
vi.mock('../../authManager.js', () => ({
  getAuthState: () => ({ isAuthenticated: true }),
  getCurrentUserId: () => h.owner,
  getCurrentMembershipDisplayName: () => (h.owner === 'account-a' ? 'Alice' : 'Bob'),
  getDeviceId: () => 'test-device',
  getActiveAuthRealm: () => 'global',
  onAuthStateChange: (cb: () => void) => {
    h.authChanged = cb;
    return () => { if (h.authChanged === cb) h.authChanged = () => {}; };
  },
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn(), isTrustedAppRendererWindow: () => true }));
vi.mock('../../utils/ipcValidate.js', () => ({ throwIpcError: (code: string) => { throw new Error(code); } }));
vi.mock('../invoke-context.js', () => ({ getDeviceLinkInvokeContext: () => null }));
vi.mock('../deviceName.js', () => ({ deviceName: () => 'Test computer' }));
vi.mock('../providerShareApi.js', () => ({ providerShareLinkApp: () => 'cindy' }));
vi.mock('../agentNetSharing.js', () => ({
  forgetAgentNetSharingRelay: h.forgetSharingRelay,
  agentNetSharingVaultUnreadable: () => h.sharingVaultUnreadable,
  backupUnreadableAgentNetSharingVaults: h.backupSharingVaults,
  onAgentNetSharingVaultUnreadableChange: (listener: () => void) => {
    h.sharingVaultUnreadableListener = listener;
    return () => { if (h.sharingVaultUnreadableListener === listener) h.sharingVaultUnreadableListener = null; };
  },
}));
vi.mock('../agentNetOfficial.js', () => ({
  backupUnreadableOfficialAgentNetIdentity: h.backupOfficialIdentity,
}));
vi.mock('../settings-store.desktop.js', () => {
  const read = (): Record<string, unknown> => ({ keepAwake: true, agentNetEnabled: h.agentNetEnabled, agentNetOnlyEncrypted: h.onlyEncrypted, ...h.switchSettings });
  const waitForCommit = async (key: string) => {
    if (key === 'agentNetChangedBy') await h.switchMetadataWrite();
    await h.settingsCommitGate(key);
  };
  const commit = (key: string, value: unknown) => {
    if (key === 'agentNetOnlyEncrypted') h.onlyEncrypted = value === true;
    if (key === 'agentNetEnabled') h.agentNetEnabled = value === true;
    if (key === 'agentNetPendingSwitch' || key === 'agentNetChangedBy' || key === 'agentNetRemoved') {
      h.switchSettings[key] = value;
    }
    h.settingsCommitted(key, value);
  };
  return { readDeviceLinkSettings: read,
    writeDeviceLinkSetting: async (key: string, value: unknown) => { await waitForCommit(key); commit(key, value); },
    updateDeviceLinkSetting: async (key: string, updater: (value: unknown) => unknown) => {
      await waitForCommit(key);
      const value = updater(read()[key]);
      commit(key, value);
      return value;
    },
  };
});
vi.mock('../selfHostedRelayFrameAuth.js', () => ({ refreshRelayCertificatesSoon: vi.fn() }));
vi.mock('../relayAccountPreferences.js', () => ({
  readAccountPreference: async (key: string) => ({ value: structuredClone(h.prefs.get(key) ?? null), revision: 0 }),
  updateAccountPreference: async (key: string, update: (value: unknown) => unknown) => {
    const next = update(structuredClone(h.prefs.get(key) ?? null));
    if (next !== undefined) h.prefs.set(key, structuredClone(next));
  },
}));
vi.mock('../index.js', () => ({
  broadcast: vi.fn(), getDeviceLinkConnectionIssue: () => null,
  remoteBackgroundInvoke: h.invoke,
  getDeviceLinkPeerLinks: () => ({ links: [] }),
  restartDeviceLinkForRelayChange: h.restart, setKeepAwakeEnabled: vi.fn(), setRemoteTerminalEnabled: vi.fn(), rejoinThisDevice: h.rejoin,
}));
vi.mock('@cindy/device-link-relay', () => ({
  createDeviceCredential: () => ({ credential: 'fake-credential' }),
  hashSecret: () => 'fake-hash', initializeRelay: vi.fn(), startRelayServer: h.startServer,
}));
vi.mock('../selfHostedRelayDeploy.js', () => ({
  bundledRelayVersion: () => RELAY_VERSION, deployRelayToServer: h.deploy, uninstallRelayFromServer: h.uninstall,
  checkRelayServer: vi.fn(), RelayDeployError: class extends Error {},
}));
vi.mock('../selfHostedRelayConfig.js', () => ({
  readRelayConfig: () => structuredClone(h.config.get(h.owner)),
  writeRelayConfig: (value: RelayConfig) => {
    h.write(h.owner, structuredClone(value));
    h.config.set(h.owner, structuredClone(value));
  },
  readRelaySecrets: (relayId: string) => h.secrets.get(relayId) ?? { credential: 'fake-credential', seed: 'A'.repeat(43) },
  writeRelaySecrets: h.writeSecrets, deleteRelaySecrets: h.deleteSecrets,
  activeSelfHostedRelay: () => {
    const active = h.config.get(h.owner)?.active;
    const credential = active ? h.secrets.get(active.relayId)?.credential ?? 'fake-credential' : '';
    return active ? { ...active, credential, signingSeed: 'A'.repeat(43) } : null;
  },
  activeRelayOrigin: () => h.config.get(h.owner)?.active?.origin ?? null,
  secureStorageAvailable: () => h.secureStorage, installSelfHostedRelayRouting: vi.fn(),
  relayDataPath: (...parts: string[]) => {
    if (parts.length === 1 && parts[0] === 'host' && h.beforeHostStart) {
      const hook = h.beforeHostStart;
      h.beforeHostStart = null;
      hook();
    }
    return ['relay-data', h.owner, ...parts].join('/');
  },
  readHostNotificationBridgeConfig: () => undefined,
}));

vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({
  outboundFetch: (input: string, init?: RequestInit) => fetch(input, init),
  createOutboundHttpAgent: async () => undefined,
}));
vi.mock('../agentNetRuntime.js', () => ({
  agentNetClientForRelay: (_relayId: string, base: string) => ({
    base,
    request: (method: string, path: string, body?: unknown) => h.agentNet(method, path, body),
    directory: () => h.agentNet('GET', '/directory'),
  }),
  approveAgentNetMember: () => ({ certificate: 'member' }),
  createAgentNetTenantRequest: h.createTenant,
  isAgentNetActive: () => false,
  ensureOwnerAgentNetBootstrap: vi.fn(),
  memberAgentNetIdentity: vi.fn(),
  memberAgentNetSecrets: vi.fn(),
  officialAgentNetRemoved: h.revoked,
  onAgentNetRemoved: (listener: () => void) => {
    h.removedListener = listener;
    return () => { if (h.removedListener === listener) h.removedListener = null; };
  },
  agentNetIdentityRefused: () => h.identityRefused,
  agentNetIdentityRefusalReason: () => h.identityRefusalReason,
  agentNetIdentityUnreadable: () => h.identityUnreadable,
  agentNetReenrollmentApprovalRequired: () => h.reenrollmentApprovalRequired,
  clearAgentNetLocalIdentityRefusal: h.clearLocalIdentityRefusal,
  noteAgentNetIdentityRefused: h.noteIdentityRefused,
  noteAgentNetReenrollmentApprovalRequired: h.noteReenrollmentApprovalRequired,
  rejoinOfficialAgentNet: h.rejoinOfficialAgentNet,
  onAgentNetIdentityRefusedChange: (listener: () => void) => {
    h.identityRefusedListener = listener;
    return () => { if (h.identityRefusedListener === listener) h.identityRefusedListener = null; };
  },
}));

import {
  buildRelayJoinLink, computeRelayPairProof, createRelayPairSecret, parseRelayAccountOffers, parseRelayJoinLink, relayAccountTag, relayPublicKeyOf,
} from '@cindy/device-link';
import { createJoinRequest, createTenantJoinRequest, generateIdentity } from '@cindy/agent-net-relay';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { nodeRelayAuthCrypto } from '@cindy/device-link/node-relay-crypto';
import {
  agentNetSwitchRemoteHandler, getState, handOverSelfHostedRelayHost, notifyRelayAccountPreferenceChanged, reclaimSelfHostedRelayHost, registerSelfHostedRelayIpc,
  resumeSelfHostedRelayHost, setSelfHostedRelayHostRoute,
} from '../selfHostedRelayRuntime';
import { ensureOwnerAgentNetBootstrap } from '../agentNetRuntime.js';
import { readRelayHandover, writeRelayHandover, type RelayHandoverRecord } from '../selfHostedRelayHandoverCore.js';

const handoverFile = (owner = h.owner) => `relay-data/${owner}/host-handover.json`;
const handoverPhase = (owner = h.owner) => {
  const read = readRelayHandover(handoverFile(owner));
  return read.status === 'record' ? read.record.phase : read.status;
};
function handoverChanged(owner = h.owner) {
  for (const watcher of [...h.watchers]) {
    if (watcher.directory === `relay-data/${owner}`) watcher.listener('rename', 'host-handover.json');
  }
}

function hostRecord(owner: string, record: Partial<RelayHandoverRecord>) {
  const read = readRelayHandover(handoverFile(owner));
  if (read.status !== 'record') throw new Error('no handover to change');
  writeRelayHandover(handoverFile(owner), { ...read.record, hostInstance: 'synthetic-host', updatedAt: Date.now(), ...record });
}

function sessionStable() {
  h.boundaryPending = false;
  for (const listener of [...h.stable]) listener();
}

function hostReturns(owner = h.owner) {
  const read = readRelayHandover(handoverFile(owner));
  if (read.status !== 'record') throw new Error('no handover to return');
  writeRelayHandover(handoverFile(owner), { ...read.record, phase: 'returned', hostInstance: 'synthetic-host', updatedAt: Date.now() });
}

function emptyConfig(): RelayConfig {
  return { version: 2, active: null, host: { enabled: false, port: 47820, listenAll: false, externalUrl: null, relayId: null }, deployments: [] };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const command = (value: SelfHostedRelayCommand) => h.handlers.get('self-hosted-relay:command')!({}, value);
const deployCommand: SelfHostedRelayCommand = {
  type: 'deploy', sshHostId: 'test-server', address: '203.0.113.10', name: 'Test relay', replaceExisting: false,
};

async function switchOwner(owner: string) {
  h.invalidated();
  h.owner = owner;
  h.generation += 1;
  h.authChanged();
  await vi.runAllTimersAsync();
}

let disposeRelay: () => Promise<void>;

beforeEach(async () => {
  resetClientEndpointsForTest(TEST_CLIENT_ENDPOINTS);
  h.relayLock = { held: false, acquired: 0 };
  h.files = new Map();
  h.watchers = new Set();
  h.stable = new Set();
  h.beforeHostStart = null;
  h.onlyEncrypted = false;
  h.agentNetEnabled = false;
  h.switchSettings = {};
  h.switchMetadataWrite.mockReset();
  h.switchMetadataWrite.mockResolvedValue(undefined);
  h.settingsCommitGate.mockReset(); h.settingsCommitGate.mockResolvedValue(undefined);
  h.settingsCommitted.mockReset();
  h.invoke.mockResolvedValue({ ok: true, result: { enabled: false, confirmWithinMs: null } });
  h.prefs = new Map();
  h.secrets = new Map();
  h.agentNet.mockReset();
  h.agentNet.mockResolvedValue({});
  h.revoked.mockReset(); h.revoked.mockResolvedValue(false);
  h.identityRefused = false;
  h.identityRefusalReason = null;
  h.identityRefusedListener = null;
  h.identityUnreadable = false;
  h.reenrollmentApprovalRequired = false;
  h.sharingVaultUnreadable = false;
  h.sharingVaultUnreadableListener = null;
  h.secureStorage = true;
  h.backupOfficialIdentity.mockReset(); h.backupOfficialIdentity.mockResolvedValue(true);
  h.backupSharingVaults.mockReset(); h.backupSharingVaults.mockReturnValue(1);
  h.clearLocalIdentityRefusal.mockReset();
  h.noteIdentityRefused.mockReset();
  h.noteReenrollmentApprovalRequired.mockReset();
  h.rejoinOfficialAgentNet.mockReset(); h.rejoinOfficialAgentNet.mockResolvedValue('rejoined');
  h.rejoin.mockReset(); h.rejoin.mockResolvedValue({ agentNet: 'rejoined' });
  vi.useFakeTimers();
  vi.clearAllMocks();
  h.owner = 'account-a';
  h.generation += 1;
  h.boundaryPending = false;
  h.config = new Map([['account-a', emptyConfig()], ['account-b', emptyConfig()]]);
  disposeRelay = registerSelfHostedRelayIpc();
  await vi.runAllTimersAsync();
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const deploymentOf = (owner = 'account-a', sshHostId = 'test-server') =>
  h.config.get(owner)!.deployments.find((deployment) => deployment.sshHostId === sshHostId);

it('refuses to send a disable when the controller cannot reconnect over Device Link', async () => {
  h.agentNetEnabled = true;
  h.onlyEncrypted = true;
  const probe = await command({ type: 'peer-agent-net', deviceId: 'target', request: { action: 'status' } });
  expect(probe.peer).toMatchObject({ ok: true, controllerBlock: 'ENCRYPTION_REQUIRED' });
  h.invoke.mockClear();
  const result = await command({ type: 'peer-agent-net', deviceId: 'target', request: { action: 'set', enabled: false, switchId: 'switch-strict-controller' } });
  expect(result.peer).toMatchObject({ ok: false, message: expect.stringContaining('[AGENT_NET_SWITCH_CONTROLLER_ENCRYPTION_REQUIRED]') });
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.onlyEncrypted).toBe(true);
});

it('persists the previous setting and reconnects when the remote enable is never confirmed', async () => {
  const handler = agentNetSwitchRemoteHandler()!;
  const accepted = await handler.handle({ action: 'set', enabled: true, switchId: 'switch-no-node' }, 'controller', 'Other computer');
  if (!accepted || typeof accepted !== 'object' || !('confirmWithinMs' in accepted) || typeof accepted.confirmWithinMs !== 'number') throw new Error('expected a confirmation deadline');
  await vi.advanceTimersByTimeAsync(400);
  expect(getState().agentNetEnabled).toBe(true);
  await vi.advanceTimersByTimeAsync(accepted.confirmWithinMs);
  expect(getState().agentNetEnabled).toBe(false);
  expect(h.switchSettings.agentNetPendingSwitch).toBeNull();
  expect(h.restart).toHaveBeenCalledTimes(2);
});

it('exposes and enforces the V2-only relay restriction on both ends of a switch-back', async () => {
  h.agentNetEnabled = true;
  h.config.get('account-a')!.active = {
    relayId: 'v2-only-relay', name: 'Shared network', baseUrl: 'https://relay.invalid', origin: 'join', role: 'member',
    deviceId: 'test-device', ownerPublicKey: 'A'.repeat(43),
  };
  h.secrets.set('v2-only-relay', { credential: '', seed: 'fixture-seed', agentNet: {} });
  const target = agentNetSwitchRemoteHandler()!;
  await expect(target.handle({ action: 'status' }, 'controller', 'Other computer')).resolves.toMatchObject({ disableBlocked: 'V2_ONLY_RELAY' });
  const probe = await command({ type: 'peer-agent-net', deviceId: 'target', request: { action: 'status' } });
  expect(probe.peer).toMatchObject({ ok: true, controllerBlock: 'V2_ONLY_RELAY' });
  h.invoke.mockClear();
  const request = { action: 'set' as const, enabled: false, switchId: 'switch-v2-only-relay' };
  await expect(target.handle(request, 'controller', 'Other computer')).rejects.toThrow('[AGENT_NET_SWITCH_V2_ONLY_RELAY]');
  const result = await command({ type: 'peer-agent-net', deviceId: 'target', request });
  expect(result.peer).toMatchObject({ ok: false, message: expect.stringContaining('[AGENT_NET_SWITCH_V2_ONLY_RELAY]') });
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.agentNetEnabled).toBe(true);
});

it('rejoins a removed computer before its own switch turns Agent-Net on, never for a remote switch', async () => {
  const order: string[] = [];
  const rejoin = async () => { order.push(`rejoin while on=${h.agentNetEnabled}`); return { agentNet: 'rejoined' as const }; };
  h.rejoin.mockImplementation(rejoin);
  h.restart.mockImplementation(() => { order.push(`restart while on=${h.agentNetEnabled}`); });
  const fails = (message: string) => async () => { await rejoin(); throw new Error(message); };
  const agentNetLater = async () => { await rejoin(); return { agentNet: 'failed' as const }; };
  for (const [revoked, outcome, shown, expected] of [
    [false, null, undefined, ['restart while on=true']],
    [true, null, 'rejoined', ['rejoin while on=false', 'restart while on=true']],
    [true, agentNetLater, 'agent-net-unavailable', ['rejoin while on=false', 'restart while on=true']],
    [true, fails('DEVICE_REJOIN_UNSUPPORTED'), 'unsupported', ['rejoin while on=false', 'restart while on=true']],
    [true, fails('AGENT_NET_REQUEST_TIMEOUT'), 'failed', ['rejoin while on=false', 'restart while on=true']],
  ] as const) {
    h.agentNetEnabled = false; order.length = 0; h.rejoin.mockClear();
    h.revoked.mockResolvedValue(revoked);
    if (outcome) h.rejoin.mockImplementationOnce(outcome);
    const result = await command({ type: 'set-agent-net', enabled: true });
    expect(result.error).toBeUndefined();
    expect(result.rejoin).toBe(shown);
    if (revoked) expect(h.rejoin).toHaveBeenCalledWith({ agentNet: true });
    expect(h.agentNetEnabled).toBe(true);
    expect(order).toEqual(expected);
  }

  h.agentNetEnabled = false; h.revoked.mockResolvedValue(true); h.rejoin.mockClear();
  await agentNetSwitchRemoteHandler()!.handle({ action: 'set', enabled: true, switchId: 'switch-removed' }, 'controller', 'Other computer');
  await vi.advanceTimersByTimeAsync(400);
  expect(h.agentNetEnabled).toBe(true);
  expect(h.rejoin).not.toHaveBeenCalled();
});

it('turns Agent-Net off with the removed note when this computer was removed, until the person turns it on again', async () => {
  h.agentNetEnabled = true;
  h.removedListener!(); h.removedListener!();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.agentNetEnabled).toBe(false);
  expect(getState()).toMatchObject({ agentNetEnabled: false, agentNetRemoved: true });
  expect(h.restart).toHaveBeenCalledTimes(1);
  h.removedListener!();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.restart).toHaveBeenCalledTimes(1);
  const result = await command({ type: 'set-agent-net', enabled: true });
  expect(result.state).toMatchObject({ agentNetEnabled: true, agentNetRemoved: false });
});

it('rejects an old account local switch queued behind a remote write without enabling under the new account', async () => {
  const metadata = deferred<void>();
  h.switchMetadataWrite.mockImplementationOnce(() => metadata.promise);
  const remote = agentNetSwitchRemoteHandler()!.handle({ action: 'set', enabled: true, switchId: 'switch-owner-a' }, 'controller', 'Other computer')
    .then(() => null, (error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.switchMetadataWrite).toHaveBeenCalledTimes(1);
  const pending = structuredClone(h.switchSettings.agentNetPendingSwitch);
  const local = command({ type: 'set-agent-net', enabled: true });
  await vi.advanceTimersByTimeAsync(0);
  h.invalidated();
  h.owner = 'account-b'; h.generation += 1;
  h.authChanged();
  metadata.resolve();
  await remote;
  await expect(local).rejects.toThrow('OWNER_CHANGED');
  expect.soft(h.switchSettings.agentNetPendingSwitch).toEqual(pending);
  expect.soft(h.agentNetEnabled).toBe(false);
  expect.soft(h.restart).not.toHaveBeenCalled();
});

it('keeps recovery when the account expires while a local cancellation waits to commit', async () => {
  await agentNetSwitchRemoteHandler()!.handle({ action: 'set', enabled: true, switchId: 'switch-clear-owner' }, 'controller', 'Other computer');
  await vi.advanceTimersByTimeAsync(400);
  const pending = structuredClone(h.switchSettings.agentNetPendingSwitch);
  const entered = deferred<void>(); const release = deferred<void>();
  h.settingsCommitGate.mockImplementation(async (key: string) => {
    if (key === 'agentNetPendingSwitch') { entered.resolve(); await release.promise; }
  });
  const local = command({ type: 'set-agent-net', enabled: false });
  await entered.promise;
  h.invalidated(); h.owner = 'account-b'; h.generation += 1; h.authChanged();
  release.resolve();
  await expect(local).rejects.toThrow('OWNER_CHANGED');
  expect(h.switchSettings.agentNetPendingSwitch).toEqual(pending);
  await vi.advanceTimersByTimeAsync(75_000);
  expect(h.agentNetEnabled).toBe(false);
  expect(h.switchSettings.agentNetPendingSwitch).toBeNull();
});

it('arms recovery when the account expires just after the initial pending record commits', async () => {
  h.settingsCommitted.mockImplementation((key: string, value: unknown) => {
    if (key === 'agentNetPendingSwitch' && value !== null) {
      h.invalidated(); h.owner = 'account-b'; h.generation += 1; h.authChanged();
    }
  });
  await expect(agentNetSwitchRemoteHandler()!.handle({ action: 'set', enabled: true, switchId: 'switch-initial-commit' }, 'controller', 'Other computer')).rejects.toThrow();
  h.settingsCommitted.mockReset();
  expect(h.agentNetEnabled).toBe(false);
  await vi.advanceTimersByTimeAsync(75_000);
  expect(h.switchSettings.agentNetPendingSwitch).toBeNull();
});

it('does not discard recovery before applying a local selection when the account expires after cleanup commits', async () => {
  await agentNetSwitchRemoteHandler()!.handle({ action: 'set', enabled: true, switchId: 'switch-clear-resume' }, 'controller', 'Other computer');
  await vi.advanceTimersByTimeAsync(400);
  h.settingsCommitted.mockImplementation((key: string, value: unknown) => {
    if (key === 'agentNetPendingSwitch' && value === null) {
      h.invalidated(); h.owner = 'account-b'; h.generation += 1; h.authChanged();
    }
  });
  await expect(command({ type: 'set-agent-net', enabled: false })).rejects.toThrow('OWNER_CHANGED');
  await vi.advanceTimersByTimeAsync(75_000);
  expect(h.agentNetEnabled).toBe(false);
});

it('reports missing Agent-Net identity on the selected self-hosted relay before accepting a switch', async () => {
  h.config.get('account-a')!.active = {
    relayId: 'legacy-relay', name: 'Legacy relay', baseUrl: 'https://relay.invalid', origin: 'join', role: 'member',
    deviceId: 'test-device', ownerPublicKey: 'A'.repeat(43),
  };
  const handler = agentNetSwitchRemoteHandler()!;
  await expect(handler.handle({ action: 'status' }, 'controller', 'Other computer')).resolves.toMatchObject({ blocked: 'RELAY_IDENTITY_MISSING' });
  await expect(handler.handle({ action: 'set', enabled: true, switchId: 'switch-legacy' }, 'controller', 'Other computer')).rejects.toThrow('[AGENT_NET_SWITCH_NOT_READY]');
  expect(h.restart).not.toHaveBeenCalled();
});

it('commits the encrypted-only policy through the existing IPC and reconnects with the new rule', async () => {
  const result = await command({ type: 'set-agent-net-encryption', enabled: true });
  expect(result.error).toBeUndefined(); expect(result.state.agentNetOnlyEncrypted).toBe(true);
  expect(h.restart).toHaveBeenCalledTimes(1);
  expect((await command({ type: 'state' })).state.agentNetOnlyEncrypted).toBe(true);
});

it('records a completed deployment without switching, and switches only when asked', async () => {
  h.deploy.mockResolvedValue({ relayVersion: '0.2.0' });
  await command(deployCommand);
  await vi.runAllTimersAsync();
  expect(deploymentOf()?.complete).toBe(true);
  expect(h.config.get('account-a')?.active).toBeNull();
  expect(getState().deployJob).toMatchObject({ status: 'done', relayId: deploymentOf()!.relayId });
  expect(getState().deployments[0]).toMatchObject({ active: false, relayVersion: '0.2.0' });
  expect(h.restart).not.toHaveBeenCalled();
  await command({ type: 'use-deployment', relayId: deploymentOf()!.relayId });
  expect(h.config.get('account-a')?.active).toMatchObject({ origin: 'server', relayId: deploymentOf()!.relayId });
  expect(h.restart).toHaveBeenCalledOnce();
});

it('keeps one relay per server and deploys to another server alongside the one in use', async () => {
  h.deploy.mockResolvedValue({ relayVersion: '0.2.0' });
  await command(deployCommand);
  await vi.runAllTimersAsync();
  const first = deploymentOf()!;
  await command({ type: 'use-deployment', relayId: first.relayId });
  h.restart.mockClear();
  h.deploy.mockImplementationOnce(async (params: DeployParams) => {
    params.onServerChange?.();
    return { relayVersion: '0.2.0' };
  });
  await command({ ...deployCommand, sshHostId: 'other-server', address: '203.0.113.20', name: 'Second relay' });
  await vi.runAllTimersAsync();
  const config = h.config.get('account-a')!;
  expect(config.deployments.map((deployment) => deployment.sshHostId)).toEqual(['test-server', 'other-server']);
  expect(config.active?.relayId).toBe(first.relayId);
  expect(h.deleteSecrets).not.toHaveBeenCalled();
  expect(h.uninstall).not.toHaveBeenCalled();
  expect(h.restart).not.toHaveBeenCalled();
  h.deploy.mockResolvedValueOnce({ relayVersion: '0.2.0' });
  await command(deployCommand);
  await vi.runAllTimersAsync();
  expect(h.deploy.mock.calls.at(-1)![0].init.relayId).toBe(first.relayId);
  expect(h.config.get('account-a')!.deployments).toHaveLength(2);
});

it('renames a deployment locally, including the route in use and a deployment still running', async () => {
  h.deploy.mockResolvedValueOnce({ relayVersion: '0.2.0' });
  await command(deployCommand);
  await vi.runAllTimersAsync();
  const relayId = deploymentOf()!.relayId;
  await command({ type: 'use-deployment', relayId });
  h.restart.mockClear();
  expect((await command({ type: 'rename-deployment', relayId, name: 'Office relay' })).error).toBeUndefined();
  expect(deploymentOf()?.name).toBe('Office relay');
  expect(h.config.get('account-a')?.active?.name).toBe('Office relay');
  expect(h.restart).not.toHaveBeenCalled();
  const upgrading = deferred<{ relayVersion: string }>();
  h.deploy.mockReturnValueOnce(upgrading.promise);
  await command({ type: 'upgrade-deployment', relayId });
  await command({ type: 'rename-deployment', relayId, name: 'Home relay' });
  upgrading.resolve({ relayVersion: '0.2.1' });
  await vi.runAllTimersAsync();
  expect(deploymentOf()).toMatchObject({ name: 'Home relay', relayVersion: '0.2.1' });
  expect(h.config.get('account-a')?.active?.name).toBe('Home relay');
  expect(h.restart).toHaveBeenCalledOnce();
  expect((await command({ type: 'rename-deployment', relayId: '00000000-0000-4000-8000-000000000000', name: 'X' })).error).toBe('NO_DEPLOYMENT');
});

it.each(['0.5.0', '0.5.1', '0.5.2', '0.5.3'])('offers the bundled update to an existing %s relay and clears it after upgrading', async relayVersion => {
  h.deploy.mockResolvedValueOnce({ relayVersion });
  await command(deployCommand);
  await vi.runAllTimersAsync();
  expect((await command({ type: 'state' })).state.deployments[0]?.upgradeAvailable).toBe(true);
  h.deploy.mockResolvedValueOnce({ relayVersion: RELAY_VERSION });
  await command({ type: 'upgrade-deployment', relayId: deploymentOf()!.relayId });
  await vi.runAllTimersAsync();
  expect((await command({ type: 'state' })).state.deployments[0]).toMatchObject({
    relayVersion: RELAY_VERSION, upgradeAvailable: false,
  });
});

it('reads the deployed relay status with the owner credential and rejects another relay’s answer', async () => {
  h.deploy.mockResolvedValue({ relayVersion: '0.2.0' });
  await command(deployCommand);
  await vi.runAllTimersAsync();
  const relayId = deploymentOf()!.relayId;
  let features: string[] | null = ['tenants-v1'];
  const fetchMock = vi.fn(async (url: string) => url.endsWith('/api/agent-net/info')
    ? new Response(JSON.stringify({ features }), { status: features ? 200 : 404 })
    : new Response(JSON.stringify({ relayId, devices: 3, online: 2, certificateExpiresAt: '2026-11-04T00:00:00.000Z' })));
  vi.stubGlobal('fetch', fetchMock);
  const status = await command({ type: 'deployment-status', relayId });
  expect(status.deploymentStatus).toEqual({
    online: true, devices: 3, onlineDevices: 2, certificateExpiresAt: '2026-11-04T00:00:00.000Z', agentNet: true, tenants: true,
  });
  expect(fetchMock).toHaveBeenCalledWith(
    'https://203.0.113.10/api/device-link/relay/admin/status',
    expect.objectContaining({ headers: { authorization: 'CindyRelay fake-credential' } }),
  );
  features = null;
  expect((await command({ type: 'deployment-status', relayId })).deploymentStatus).toMatchObject({ online: true, agentNet: false, tenants: false });
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ relayId: 'another-relay', devices: 9 })));
  expect((await command({ type: 'deployment-status', relayId })).deploymentStatus).toEqual({ online: false });
});

it('publishes deployment progress while work is pending and retains it after failure', async () => {
  const pending = deferred<{ relayVersion: string }>();
  h.deploy.mockReturnValueOnce(pending.promise);
  await command(deployCommand);
  const params = h.deploy.mock.calls[0][0];
  params.onStep('runtime');
  params.onProgress('runtime-download');
  const running = getState().deployJob!;
  expect(running).toMatchObject({ status: 'running', step: 'runtime', startedAt: expect.any(Number) });
  expect(running.logs?.at(-1)).toMatchObject({ step: 'runtime', message: 'runtime-download' });
  await vi.advanceTimersByTimeAsync(5_000);
  pending.reject(new Error('connection lost'));
  await vi.runAllTimersAsync();
  const failed = getState().deployJob!;
  expect(failed).toMatchObject({ status: 'failed', step: 'runtime', error: 'DEPLOY_FAILED' });
  expect(failed.finishedAt! - failed.startedAt!).toBe(5_000);
  expect(failed.logs).toEqual(running.logs);
});

type DeployParams = { onServerChange?: () => void };
const failAfterServerChange = async (params: DeployParams) => {
  params.onServerChange?.();
  throw new Error('connection lost');
};

it('keeps no deployment record when deployment stops before changing the server', async () => {
  h.deploy.mockRejectedValueOnce(new Error('ports busy'));
  await command(deployCommand);
  await vi.runAllTimersAsync();
  expect(h.config.get('account-a')!.deployments).toEqual([]);
  expect(getState().deployJob).toMatchObject({ status: 'failed', serverChanged: false, target: { sshHostId: 'test-server' } });
  await command({ type: 'dismiss-deploy-job' });
  expect(getState().deployJob).toBeNull();
});

it('keeps an unfinished deployment when deploying to another server', async () => {
  h.deploy.mockImplementationOnce(failAfterServerChange);
  await command(deployCommand);
  await vi.runAllTimersAsync();
  const previous = structuredClone(deploymentOf()!);
  h.deploy.mockImplementationOnce(async (params: DeployParams) => {
    params.onServerChange?.();
    return { relayVersion: '0.2.0' };
  });
  await command({ ...deployCommand, sshHostId: 'other-server' });
  await vi.runAllTimersAsync();
  expect(getState().deployJob).toMatchObject({ status: 'done', steps: [...RELAY_DEPLOY_STEPS] });
  expect(h.uninstall).not.toHaveBeenCalled();
  expect(h.deleteSecrets).not.toHaveBeenCalled();
  expect(deploymentOf()).toEqual(previous);
  expect(deploymentOf('account-a', 'other-server')).toMatchObject({ complete: true });
});

it('resumes an incomplete persisted deployment with the same relay identity', async () => {
  h.deploy.mockImplementationOnce(failAfterServerChange);
  await command(deployCommand);
  await vi.runAllTimersAsync();
  const previous = structuredClone(deploymentOf()!);
  await switchOwner('account-b');
  await switchOwner('account-a');
  expect(getState().deployJob).toBeNull();
  expect(getState().deployments[0]?.relayVersion).toBe('');
  h.deploy.mockResolvedValueOnce({ relayVersion: '0.2.0' });
  await command(deployCommand);
  await vi.runAllTimersAsync();
  expect(h.deploy.mock.calls.at(-1)![0].init.relayId).toBe(previous.relayId);
  expect(deploymentOf()?.complete).toBe(true);
});

it('keeps an existing completed deployment usable when in-place redeploy fails before configure', async () => {
  h.deploy.mockResolvedValueOnce({ relayVersion: '0.2.0' });
  await command(deployCommand);
  await vi.runAllTimersAsync();
  const existing = structuredClone(deploymentOf()!);
  expect(existing.complete).toBe(true);

  h.deploy.mockImplementationOnce(async (params: DeployParams & { onStep?: (step: string) => void }) => {
    params.onStep?.('check');
    params.onServerChange?.();
    params.onStep?.('runtime');
    throw new Error('runtime download failed');
  });
  await command({ ...deployCommand, name: 'Updated relay' });
  await vi.runAllTimersAsync();

  expect(deploymentOf()).toMatchObject({
    relayId: existing.relayId,
    name: existing.name,
    relayVersion: '0.2.0',
    complete: true,
  });
  expect(deploymentOf()?.updateIncomplete).toBeUndefined();
  expect(getState().deployments[0]).toMatchObject({
    relayId: existing.relayId,
    relayVersion: '0.2.0',
  });
  expect(getState().deployments[0]?.updateIncomplete).toBeUndefined();
  expect(getState().deployJob).toMatchObject({
    action: 'deploy',
    status: 'failed',
    step: 'runtime',
    relayId: existing.relayId,
    serverChanged: true,
  });

  const switched = await command({ type: 'use-deployment', relayId: existing.relayId });
  expect(switched.error).toBeUndefined();
  expect(h.config.get('account-a')?.active?.relayId).toBe(existing.relayId);
});

it('marks updateIncomplete without breaking the existing deployment when in-place redeploy fails after configure', async () => {
  h.deploy.mockResolvedValueOnce({ relayVersion: '0.2.0' });
  await command(deployCommand);
  await vi.runAllTimersAsync();
  const existing = structuredClone(deploymentOf()!);

  h.deploy.mockImplementationOnce(async (params: DeployParams & { onStep?: (step: string) => void }) => {
    params.onStep?.('check');
    params.onServerChange?.();
    params.onStep?.('runtime');
    params.onStep?.('upload');
    params.onStep?.('configure');
    params.onStep?.('certificate');
    throw new Error('certificate timed out');
  });
  await command({ ...deployCommand, address: '203.0.113.11', name: 'Updated relay' });
  await vi.runAllTimersAsync();

  expect(deploymentOf()).toMatchObject({
    relayId: existing.relayId,
    address: existing.address,
    name: existing.name,
    relayVersion: '0.2.0',
    complete: true,
    updateIncomplete: true,
  });
  expect(getState().deployments[0]).toMatchObject({
    relayId: existing.relayId,
    relayVersion: '0.2.0',
    updateIncomplete: true,
  });

  await command({ type: 'dismiss-deploy-job' });
  expect(getState().deployJob).toBeNull();
  expect(getState().deployments[0]).toMatchObject({
    relayId: existing.relayId,
    relayVersion: '0.2.0',
    updateIncomplete: true,
  });

  const switched = await command({ type: 'use-deployment', relayId: existing.relayId });
  expect(switched.error).toBeUndefined();

  h.deploy.mockResolvedValueOnce({ relayVersion: '0.3.0' });
  await command({ ...deployCommand, address: '203.0.113.11', name: 'Updated relay' });
  await vi.runAllTimersAsync();

  expect(deploymentOf()).toMatchObject({
    relayId: existing.relayId,
    address: '203.0.113.11',
    name: 'Updated relay',
    relayVersion: '0.3.0',
    complete: true,
  });
  expect(deploymentOf()?.updateIncomplete).toBeUndefined();
  expect(getState().deployments[0]?.updateIncomplete).toBeUndefined();
});

it('marks updateIncomplete when upgrade fails after configure and clears it after retry succeeds', async () => {
  h.deploy.mockResolvedValueOnce({ relayVersion: '0.2.0' });
  await command(deployCommand);
  await vi.runAllTimersAsync();
  const relayId = deploymentOf()!.relayId;

  h.deploy.mockImplementationOnce(async (params: DeployParams & { onStep?: (step: string) => void }) => {
    params.onServerChange?.();
    params.onStep?.('configure');
    throw new Error('restart failed');
  });
  await command({ type: 'upgrade-deployment', relayId });
  await vi.runAllTimersAsync();

  expect(deploymentOf()).toMatchObject({ relayId, relayVersion: '0.2.0', complete: true, updateIncomplete: true });
  expect(getState().deployments[0]).toMatchObject({ relayId, relayVersion: '0.2.0', updateIncomplete: true });

  h.deploy.mockResolvedValueOnce({ relayVersion: RELAY_VERSION });
  await command({ type: 'upgrade-deployment', relayId });
  await vi.runAllTimersAsync();

  expect(deploymentOf()).toMatchObject({ relayId, relayVersion: RELAY_VERSION, complete: true });
  expect(deploymentOf()?.updateIncomplete).toBeUndefined();
});

it.each(['resolve', 'reject'] as const)('ignores an old deployment that later %s after a new account starts its own', async (outcome) => {
  const old = deferred<{ relayVersion: string }>();
  const next = deferred<{ relayVersion: string }>();
  h.deploy.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
  await command(deployCommand);
  const oldStep = h.deploy.mock.calls[0][0].onStep;
  const oldProgress = h.deploy.mock.calls[0][0].onProgress;
  await switchOwner('account-b');
  expect(getState().deployJob).toBeNull();
  await command(deployCommand);
  const before = structuredClone(h.config.get('account-b'));
  h.write.mockClear();
  if (outcome === 'resolve') old.resolve({ relayVersion: '0.2.0' });
  else old.reject(new Error('old server failed'));
  await vi.runAllTimersAsync();
  expect(h.write).not.toHaveBeenCalled();
  expect(h.config.get('account-b')).toEqual(before);
  expect(getState().deployJob?.status).toBe('running');
  expect(() => oldStep('upload')).toThrow();
  const currentJob = getState().deployJob;
  oldProgress('runtime-download');
  expect(getState().deployJob).toEqual(currentJob);
  next.resolve({ relayVersion: '0.2.0' });
  await vi.runAllTimersAsync();
  expect(getState().deployJob?.status).toBe('done');
});

it('does not clear a new account’s settings when an old member leave finishes', async () => {
  const leaving = deferred<Response>();
  vi.stubGlobal('fetch', vi.fn(() => leaving.promise));
  h.config.get('account-a')!.active = {
    relayId: 'old-relay', name: 'Old relay', baseUrl: 'https://relay.invalid', origin: 'join', role: 'member',
    deviceId: 'test-device', ownerPublicKey: 'A'.repeat(43),
  };
  const pending = command({ type: 'use-official' });
  await switchOwner('account-b');
  h.write.mockClear();
  leaving.resolve(new Response(null, { status: 204 }));
  await expect(pending).rejects.toThrow('OWNER_CHANGED');
  expect(h.write).not.toHaveBeenCalled();
  expect(h.deleteSecrets).not.toHaveBeenCalled();
  expect(h.restart).not.toHaveBeenCalled();
});

it('closes a local relay that finishes starting after its owner leaves', async () => {
  const starting = deferred<{ port: number; close: ReturnType<typeof vi.fn> }>();
  const close = vi.fn(async () => {});
  h.config.get('account-a')!.host.relayId = 'existing-relay';
  h.startServer.mockReturnValueOnce(starting.promise);
  const pending = command({ type: 'enable-host', port: 47820, listenAll: false, externalUrl: null });
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledOnce();
  await switchOwner('account-b');
  h.write.mockClear();
  starting.resolve({ port: 47820, close });
  await expect(pending).rejects.toThrow('OWNER_CHANGED');
  expect(close).toHaveBeenCalledWith({ retire: false });
  expect(getState().host.running).toBe(false);
  expect(h.write).not.toHaveBeenCalled();
});

it('applies the configured public media address and restarts when it changes', async () => {
  const close = vi.fn(async () => {});
  h.startServer.mockResolvedValue({ port: 47820, close });
  h.config.get('account-a')!.host.relayId = 'existing-relay';
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ name: 'Home relay' }))));
  try {
    for (const externalUrl of ['https://relay.home.example', 'https://new-relay.home.example']) {
      const result = await command({ type: 'enable-host', port: 47820, listenAll: true, externalUrl });
      expect(result.error).toBeUndefined();
      expect(result.state.host.running).toBe(true);
      expect(h.startServer).toHaveBeenLastCalledWith(expect.objectContaining({
        publicUrl: externalUrl, trustProxyHeaders: false,
      }));
    }
    expect(h.startServer).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
  } finally { await command({ type: 'disable-host' }); }
});

const saveLocalRelay = (port: number) => command({ type: 'enable-host', port, listenAll: false, externalUrl: null });

async function runningLocalRelay() {
  h.config.get(h.owner)!.host.relayId = RELAY_ID;
  h.startServer.mockImplementation(async ({ port }: { port: number }) => ({ port, close: vi.fn(async () => {}) }));
  const info = vi.fn(async () => Response.json({ name: 'Home relay' }));
  vi.stubGlobal('fetch', info);
  expect((await saveLocalRelay(47820)).error).toBeUndefined();
  h.write.mockClear();
  return info;
}

async function expectLocalRelayAfterRestart(port: number) {
  expect(h.relayLock.held).toBe(false);
  const saved = serializeRelayConfig(h.config.get(h.owner)!);
  h.config.set(h.owner, parseRelayConfig(JSON.parse(saved)));
  h.startServer.mockClear();
  disposeRelay = registerSelfHostedRelayIpc();
  await vi.runAllTimersAsync();
  expect(getState()).toMatchObject({
    mode: 'self-hosted', relay: { origin: 'host', relayId: RELAY_ID, baseUrl: 'http://127.0.0.1:' + port },
    host: { enabled: true, running: true, port, listenAll: false, externalUrl: null },
  });
  expect(h.startServer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ port }));
  await disposeRelay();
  h.startServer.mockReset();
}

async function withPendingLocalSave(
  check: (saving: Promise<SelfHostedRelayCommandResult>, release: ReturnType<typeof deferred<Response>>) => Promise<void>,
) {
  const info = await runningLocalRelay();
  const entered = deferred<void>();
  const release = deferred<Response>();
  info.mockImplementationOnce(() => { entered.resolve(); return release.promise; });
  const saving = saveLocalRelay(47821);
  try {
    await expect(Promise.race([entered.promise, saving])).resolves.toBeUndefined();
    await check(saving, release);
  } finally {
    release.resolve(Response.json({ name: 'Home relay' }));
    await Promise.allSettled([saving]);
    await disposeRelay();
  }
}

it('keeps the last complete local relay settings when quit interrupts the final save', async () => {
  await withPendingLocalSave(async (saving, release) => {
    await disposeRelay();
    await disposeRelay();
    release.resolve(Response.json({ name: 'Home relay' }));
    await expect(saving).rejects.toThrow('PRECONDITION_FAILED');
    expect(h.write).not.toHaveBeenCalled();
  });
  await expectLocalRelayAfterRestart(47820);
});

it.each(['disable-host', 'use-official'] as const)('keeps the listener stopped when %s interrupts a local relay restart', async type => {
  await runningLocalRelay();
  const starting = deferred<{ port: number; close: ReturnType<typeof vi.fn> }>();
  const entered = deferred<void>();
  h.startServer.mockClear().mockImplementationOnce(() => { entered.resolve(); return starting.promise; });
  const saving = saveLocalRelay(47822).catch((error: Error) => error.message);
  await entered.promise;
  const stopping = command({ type });
  await vi.advanceTimersByTimeAsync(0);
  starting.resolve({ port: 47822, close: vi.fn(async () => {}) });
  const [result] = await Promise.all([saving, stopping]);
  expect(getState()).toMatchObject({ mode: 'official', host: { enabled: false, running: false } });
  expect(h.startServer).toHaveBeenCalledOnce();
  expect(result).toBe('PRECONDITION_FAILED');
});

it('does not let an older interrupted restart overwrite a newer local relay save', async () => {
  await runningLocalRelay();
  const starting = deferred<{ port: number; close: ReturnType<typeof vi.fn> }>();
  const entered = deferred<void>();
  const lateClose = vi.fn(async () => {});
  h.startServer.mockImplementationOnce(() => { entered.resolve(); return starting.promise; });
  const outcome = (saving: Promise<SelfHostedRelayCommandResult>) =>
    saving.then(result => ({ result }), (error: unknown) => ({ error: (error as Error).message }));
  const older = outcome(saveLocalRelay(47822));
  await entered.promise;
  const newer = outcome(saveLocalRelay(47821));
  await vi.advanceTimersByTimeAsync(0);
  starting.resolve({ port: 47822, close: lateClose });
  const [olderOutcome, newerOutcome] = await Promise.all([older, newer]);
  expect(olderOutcome).toMatchObject({ error: 'PRECONDITION_FAILED' });
  expect(newerOutcome).toMatchObject({
    result: {
      state: {
        mode: 'self-hosted',
        relay: { origin: 'host', relayId: RELAY_ID, baseUrl: 'http://127.0.0.1:47821' },
        host: { enabled: true, running: true, port: 47821 },
      },
    },
  });
  expect('error' in newerOutcome).toBe(false);
  expect(lateClose).toHaveBeenCalledWith({ retire: false });
  expect(h.write).toHaveBeenCalledOnce();
  expect(h.config.get(h.owner)).toMatchObject({
    host: { enabled: true, port: 47821 },
    active: { origin: 'host', relayId: RELAY_ID, baseUrl: 'http://127.0.0.1:47821' },
  });
  expect(getState()).toMatchObject({
    mode: 'self-hosted',
    relay: { origin: 'host', relayId: RELAY_ID, baseUrl: 'http://127.0.0.1:47821' },
    host: { enabled: true, running: true, port: 47821 },
  });
  await disposeRelay();
  await expectLocalRelayAfterRestart(47821);
});

it('keeps the running local relay when saving a port that cannot start fails', async () => {
  await runningLocalRelay();
  h.startServer.mockImplementation(async ({ port }: { port: number }) => {
    if (port === 47821) throw Object.assign(new Error('address already in use'), { code: 'EADDRINUSE' });
    return { port, close: vi.fn(async () => {}) };
  });
  const result = await saveLocalRelay(47821);
  expect(result.error).toBe('PORT_IN_USE');
  expect(result.state).toMatchObject({
    mode: 'self-hosted',
    relay: { origin: 'host', relayId: RELAY_ID, baseUrl: 'http://127.0.0.1:47820' },
    host: { enabled: true, running: true, port: 47820 },
  });
  expect(h.write).not.toHaveBeenCalled();
  await disposeRelay();
  await expectLocalRelayAfterRestart(47820);
});

it.each(['desktop', 'host'])('refuses a late %s local relay save after quit', async source => {
  await runningLocalRelay();
  const gate = deferred<void>();
  const routed = vi.fn();
  const detach = source === 'host' ? setSelfHostedRelayHostRoute({
    async command(_raw, _event, local) { routed(); await gate.promise; return local(); },
    view: () => null,
    async reclaim() {},
  }) : null;
  const pending = detach ? saveLocalRelay(47820) : null;
  try {
    await disposeRelay();
    gate.resolve();
    if (pending) await expect(pending).rejects.toThrow('PRECONDITION_FAILED');
    await expect(saveLocalRelay(47820)).rejects.toThrow('PRECONDITION_FAILED');
    expect(routed).toHaveBeenCalledTimes(detach ? 1 : 0);
    expect(h.write).not.toHaveBeenCalled();
  } finally {
    gate.resolve();
    detach?.();
    if (pending) await Promise.allSettled([pending]);
    await disposeRelay();
  }
  await expectLocalRelayAfterRestart(47820);
});

it.each(['fails', 'succeeds'])('keeps a newer save on the same listener when the older info request %s', async outcome => {
  await withPendingLocalSave(async (older, release) => {
    expect((await saveLocalRelay(47821)).error).toBeUndefined();
    if (outcome === 'fails') {
      release.reject(new Error('info failed'));
      await expect(older).rejects.toThrow('info failed');
    } else {
      release.resolve(Response.json({ name: 'Stale relay name' }));
      await expect(older).rejects.toThrow('PRECONDITION_FAILED');
    }
    expect(h.write).toHaveBeenCalledOnce();
    expect(h.startServer).toHaveBeenCalledTimes(2);
    expect(h.startServer).toHaveBeenLastCalledWith(expect.objectContaining({ port: 47821 }));
    expect(getState().relay).toMatchObject({ name: 'Home relay', baseUrl: 'http://127.0.0.1:47821' });
  });
  await expectLocalRelayAfterRestart(47821);
});

it('keeps the last complete local relay settings when the final write fails', async () => {
  await runningLocalRelay();
  h.write.mockImplementation((_owner: string, next: RelayConfig) => {
    if (next.active?.origin === 'host') throw new Error('write failed');
  });
  try {
    await expect(saveLocalRelay(47821)).rejects.toThrow('write failed');
    expect(h.startServer).toHaveBeenLastCalledWith(expect.objectContaining({ port: 47820 }));
    expect(getState().host.running).toBe(true);
  } finally { h.write.mockReset(); }
  await disposeRelay();
  await expectLocalRelayAfterRestart(47820);
});

it('keeps completed local relay settings across normal quit', async () => {
  await runningLocalRelay();
  expect((await saveLocalRelay(47821)).error).toBeUndefined();
  expect(h.write).toHaveBeenCalledOnce();
  await disposeRelay();
  await expectLocalRelayAfterRestart(47821);
});

it('waits for the relay to close once on quit without retiring it', async () => {
  const closing = deferred<void>();
  const close = vi.fn(() => closing.promise);
  h.startServer.mockResolvedValueOnce({ port: 47820, close });
  h.config.get('account-a')!.host.relayId = 'existing-relay';
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ name: 'Home relay' }))));
  await command({ type: 'enable-host', port: 47820, listenAll: false, externalUrl: null });
  const done = vi.fn();
  const shutdown = disposeRelay().then(done);
  await disposeRelay();
  expect(close).toHaveBeenCalledExactlyOnceWith({ retire: false });
  expect(done).not.toHaveBeenCalled();
  closing.resolve();
  await shutdown;
  expect(done).toHaveBeenCalledOnce();
});

it('starts the enabled local relay once the sign-in session boundary ends', async () => {
  h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
  h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'existing-relay' };
  h.boundaryPending = true;
  h.generation += 1;
  registerSelfHostedRelayIpc();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.startServer).not.toHaveBeenCalled();
  h.boundaryPending = false;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(h.startServer).toHaveBeenCalledOnce();
  expect(getState().host.running).toBe(true);
  await command({ type: 'disable-host' });
});

it('closes the previous account’s local relay at once when the switch lands inside a session boundary', async () => {
  const closingA = deferred<void>();
  const closeA = vi.fn(() => closingA.promise);
  h.startServer.mockResolvedValueOnce({ port: 47820, close: closeA }).mockResolvedValueOnce({ port: 47820, close: vi.fn(async () => {}) });
  for (const owner of ['account-a', 'account-b']) h.config.get(owner)!.host = { ...emptyConfig().host, enabled: true, relayId: `${owner}-relay` };
  h.generation += 1;
  registerSelfHostedRelayIpc();
  await vi.advanceTimersByTimeAsync(0);
  expect(getState().host.running).toBe(true);
  h.boundaryPending = true;
  h.invalidated();
  h.owner = 'account-b';
  h.generation += 1;
  h.authChanged();
  await vi.advanceTimersByTimeAsync(0);
  expect(closeA).toHaveBeenCalledWith({ retire: false });
  expect(h.startServer).toHaveBeenCalledOnce();
  h.boundaryPending = false;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(h.startServer).toHaveBeenCalledOnce();
  closingA.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.startServer).toHaveBeenCalledTimes(2);
  expect(getState().host.running).toBe(true);
  await command({ type: 'disable-host' });
});

it('does not remove another account’s deployment after a delayed uninstall', async () => {
  h.deploy.mockResolvedValueOnce({ relayVersion: '0.2.0' });
  await command(deployCommand);
  await vi.runAllTimersAsync();
  const uninstall = deferred<void>();
  h.uninstall.mockReturnValueOnce(uninstall.promise);
  await command({ type: 'uninstall-deployment', relayId: deploymentOf()!.relayId, removeData: true });
  await switchOwner('account-b');
  h.write.mockClear();
  h.deleteSecrets.mockClear();
  uninstall.resolve();
  await vi.runAllTimersAsync();
  expect(h.write).not.toHaveBeenCalled();
  expect(h.deleteSecrets).not.toHaveBeenCalled();
  expect(getState().deployJob).toBeNull();
});

it('auto-approves only the device and key registered in the account and leaves others for the owner', async () => {
  const relayId = '55555555-5555-4555-8555-555555555555';
  const ownerPublicKey = relayPublicKeyOf(nodeRelayAuthCrypto, 'A'.repeat(43))!;
  const phoneKey = relayPublicKeyOf(nodeRelayAuthCrypto, 'Q'.repeat(43))!;
  const otherKey = relayPublicKeyOf(nodeRelayAuthCrypto, 'w'.repeat(43))!;
  h.config.get('account-a')!.active = {
    relayId, name: 'Home relay', baseUrl: 'https://203.0.113.10', role: 'owner', origin: 'server', deviceId: 'test-device', ownerPublicKey,
  };
  h.prefs.set('relay.join.v1', {
    v: 1,
    requests: { phone: { requestId: '66666666-6666-4666-8666-666666666666', deviceName: 'Phone', platform: 'ios', relayId,
      ownerDeviceId: 'test-device', publicKey: phoneKey, createdAt: Date.now() } },
    invites: {},
  });
  const registered = '77777777-7777-4777-8777-777777777777';
  const swapped = '88888888-8888-4888-8888-888888888888';
  let pairRequests: Array<Record<string, string>> = [];
  const approved: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/relay/admin/join-codes')) return new Response(JSON.stringify({ code: 'J'.repeat(43) }));
    if (path.endsWith('/relay/admin/pair-requests')) return new Response(JSON.stringify({ requests: pairRequests }));
    const decision = /pair-requests\/([^/]+)\/approve$/.exec(path);
    if (decision) {
      approved.push(decision[1]);
      pairRequests = pairRequests.filter((request) => request.requestId !== decision[1]);
      return new Response('{}');
    }
    return new Response('{}', { status: 404 });
  }));

  notifyRelayAccountPreferenceChanged('relay.join.v1');
  await vi.advanceTimersByTimeAsync(100);
  const invite = (h.prefs.get('relay.join.v1') as { invites: Record<string, { link: string }> }).invites.phone;
  const link = parseRelayJoinLink(invite.link)!;
  expect(link.ownerPublicKey).toBe(ownerPublicKey);
  expect(h.prefs.get('relay.join.v1')).toMatchObject({ invites: { phone: { requestId: '66666666-6666-4666-8666-666666666666' } } });
  expect((h.prefs.get('relay.join.v1') as { invites: Record<string, { pending?: true }> }).invites.phone.pending).toBeUndefined();

  const proof = (publicKey: string) => computeRelayPairProof(nodeRelayAuthCrypto, link.pairSecret, { relayId, deviceId: 'phone', publicKey });
  pairRequests = [
    { requestId: registered, deviceId: 'phone', deviceName: 'Phone', verifyCode: '1111', publicKey: phoneKey, proof: proof(phoneKey) },
    { requestId: swapped, deviceId: 'phone', deviceName: 'Phone', verifyCode: '2222', publicKey: otherKey, proof: proof(otherKey) },
  ];
  await vi.advanceTimersByTimeAsync(2_100);
  expect(approved).toEqual([registered]);
  expect(getState().pendingRequests.map((request) => request.requestId)).toEqual([swapped]);
  await command({ type: 'use-official' });
});

it('shares the relay with another account only for a request proven to come from its own link, and can stop sharing', async () => {
  const relayId = '55555555-5555-4555-8555-555555555555';
  h.config.get('account-a')!.active = {
    relayId, name: 'Home relay', baseUrl: 'https://203.0.113.10', role: 'owner', origin: 'server', deviceId: 'test-device',
    ownerPublicKey: relayPublicKeyOf(nodeRelayAuthCrypto, 'A'.repeat(43))!,
  };
  h.secrets.set(relayId, { credential: 'fake-credential', seed: 'A'.repeat(43), agentNet: {} });
  const invite = 'T'.repeat(32);
  let tenantRequests: unknown[] = [];
  let tenants = [{ networkId: 'private:' + randomUUID(), accountName: 'Alice', devices: 2, online: true, createdAt: Date.now() }];
  const calls: string[] = [];
  h.agentNet.mockImplementation(async (method: string, path: string) => {
    calls.push(`${method} ${path}`);
    if (path === '/join-codes') return { joinCode: 'V'.repeat(32), expiresAt: Date.now() + 300_000 };
    if (path === '/tenant-invites') return { inviteCode: invite, expiresAt: Date.now() + 300_000 };
    if (path === '/join-requests') return { requests: [] };
    if (path === '/tenant-requests') return { requests: tenantRequests };
    if (path === '/tenants' && method === 'GET') return { tenants };
    if (method === 'DELETE' && path.startsWith('/tenants/')) {
      tenants = tenants.filter((tenant) => '/tenants/' + encodeURIComponent(tenant.networkId) !== path);
      return { ok: true };
    }
    return {};
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/api/agent-net/info') return new Response(JSON.stringify({ features: ['tenants-v1'] }));
    if (path.endsWith('/relay/admin/join-codes')) return new Response(JSON.stringify({ code: 'J'.repeat(43) }));
    if (path.endsWith('/relay/admin/pair-requests')) return new Response(JSON.stringify({ requests: [] }));
    return new Response('{}', { status: 404 });
  }));

  const event = { senderFrame: {} };
  const scheduleInterval = globalThis.setInterval;
  const timerSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation((callback, delay, ...args) =>
    scheduleInterval(AsyncLocalStorage.bind(callback), delay, ...args));
  const shared = await h.handlers.get('self-hosted-relay:command')!(event, { type: 'create-join-link', fresh: true })
    .finally(() => timerSpy.mockRestore());
  event.senderFrame = {};
  expect(shared.state.joinLink?.otherAccounts).toBe(true);
  const link = parseRelayJoinLink(shared.state.joinLink!.link)!;
  expect(link).toMatchObject({ tenantCode: invite, ownerAccountTag: relayAccountTag(nodeRelayAuthCrypto, 'account-a') });
  const ask = (pairingSecret: string) => createTenantJoinRequest({
    root: generateKeyPairSync('ed25519').privateKey, identity: generateIdentity('bob-pc'), networkId: 'private:' + randomUUID(),
    subject: 'account-b', name: 'Home relay', accountName: 'Bob', deviceName: 'Bob PC', inviteCode: invite, pairingSecret,
  });
  const genuine = ask(link.pairSecret);
  const forged = ask('F'.repeat(43));
  tenantRequests = [{ request: genuine, requestedAt: Date.now() }, { request: forged, requestedAt: Date.now() }];
  await vi.advanceTimersByTimeAsync(2_100);
  expect(getState().pendingRequests.map((request) => [request.requestId, request.accountName, request.verified])).toEqual([
    ['tenant:' + genuine.requestId, 'Bob', true],
    ['tenant:' + forged.requestId, 'Bob', false],
  ]);
  expect((await command({ type: 'decide', requestId: 'tenant:' + forged.requestId, approve: true })).error).toBe('PAIR_PROOF_INVALID');
  expect(calls).not.toContain(`POST /tenant-requests/${forged.requestId}/approve`);
  expect((await command({ type: 'decide', requestId: 'tenant:' + genuine.requestId, approve: true })).error).toBeUndefined();
  expect(calls).toContain(`POST /tenant-requests/${genuine.requestId}/approve`);

  await command({ type: 'refresh-account-relays' });
  const alice = getState().tenants!.find((tenant) => tenant.accountName === 'Alice')!;
  expect(alice).toMatchObject({ devices: 2, online: true });
  await command({ type: 'revoke-tenant', tenantId: alice.tenantId });
  expect(calls).toContain('DELETE /tenants/' + encodeURIComponent('private:' + alice.tenantId));
  expect(getState().tenants).toEqual([]);
  await command({ type: 'use-official' });
});

it('joins a relay shared by another account as its own network only after approval, and offers it to this account’s devices', async () => {
  await switchOwner('account-b');
  const link = buildRelayJoinLink({
    baseUrl: 'https://203.0.113.10', code: 'J'.repeat(43), ownerPublicKey: relayPublicKeyOf(nodeRelayAuthCrypto, 'A'.repeat(43))!,
    pairSecret: createRelayPairSecret(nodeRelayAuthCrypto), app: 'cindy', agentNetCode: 'V'.repeat(32),
    tenantCode: 'T'.repeat(32), ownerAccountTag: relayAccountTag(nodeRelayAuthCrypto, 'account-a'), ownerName: 'Alice',
  });
  const networks: string[] = [];
  h.createTenant.mockImplementation((networkId: string, _seed: string, input: { inviteCode: string }) => {
    networks.push(networkId);
    return { requestId: randomUUID(), inviteCode: input.inviteCode, pairingProof: 'P'.repeat(43) };
  });
  const statuses = ['rejected'];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/api/device-link/relay/info') {
      return new Response(JSON.stringify({ relayId: 'relay', name: 'Alice relay', protocolVersion: 1, features: ['pairing-v1', 'device-signatures-v1'] }));
    }
    if (path === '/api/agent-net/tenant-join') {
      const body = JSON.parse(String(init?.body)) as { requestId: string };
      return new Response(JSON.stringify({ requestId: body.requestId, pollToken: 'poll' }), { status: 202 });
    }
    if (path === '/api/agent-net/tenant-join/status') return new Response(JSON.stringify({ status: statuses.shift() ?? 'pending' }));
    return new Response('{}', { status: 404 });
  }));
  h.agentNet.mockResolvedValue([]);

  await command({ type: 'join', link });
  await vi.advanceTimersByTimeAsync(2_100);
  expect(getState().join).toMatchObject({ status: 'failed', error: 'REJECTED' });
  expect(h.deleteSecrets).toHaveBeenCalledWith(networks[0]);
  expect(h.config.get('account-b')!.active).toBeNull();

  statuses.push('pending', 'approved');
  await command({ type: 'join', link });
  await vi.advanceTimersByTimeAsync(2_100);
  expect(getState().join).toMatchObject({ status: 'waiting', relayName: 'Alice relay' });
  await vi.advanceTimersByTimeAsync(2_100);
  const networkId = networks[1];
  expect(h.config.get('account-b')!.active).toMatchObject({
    relayId: networkId, role: 'owner', origin: 'join', baseUrl: 'https://203.0.113.10', shared: { ownerName: 'Alice' },
  });
  expect(h.deleteSecrets).not.toHaveBeenCalledWith(networkId);
  expect(getState().relay).toMatchObject({ role: 'owner', origin: 'join', shared: { ownerName: 'Alice' } });
  await vi.advanceTimersByTimeAsync(100);
  expect(parseRelayAccountOffers(h.prefs.get('relay.offers.v1'))).toEqual([
    expect.objectContaining({ ownerDeviceId: 'test-device', relayId: networkId, kind: 'shared', sharedBy: 'Alice' }),
  ]);

  h.secrets.set(networkId, { credential: '', seed: 'A'.repeat(43), agentNet: {} });
  const calls: string[] = [];
  h.agentNet.mockImplementation(async (method: string, path: string) => { calls.push(`${method} ${path}`); return {}; });
  await command({ type: 'use-official' });
  expect(calls).toContain('DELETE /tenants/' + encodeURIComponent('private:' + networkId));
  expect(h.deleteSecrets).toHaveBeenCalledWith(networkId);
  expect(h.forgetSharingRelay).toHaveBeenCalledWith(networkId);
});

it('reports an offline owner computer within seconds, but keeps waiting once that computer has acknowledged', async () => {
  const relayId = '55555555-5555-4555-8555-555555555555';
  h.prefs.set('relay.offers.v1', { v: 1, offers: { 'other-pc': {
    ownerDeviceName: 'Other PC', relayId, name: 'Home relay', baseUrl: 'https://203.0.113.10',
    ownerPublicKey: relayPublicKeyOf(nodeRelayAuthCrypto, 'A'.repeat(43))!, kind: 'server', updatedAt: Date.now(),
  } } });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new URL(url).pathname === '/api/device-link/relay/info'
    ? new Response(JSON.stringify({ relayId, name: 'Home relay', protocolVersion: 1, features: ['pairing-v1', 'device-signatures-v1'] }))
    : new Response('{}', { status: 404 })));
  await command({ type: 'refresh-account-relays' });

  await command({ type: 'join-account-relay', ownerDeviceId: 'other-pc', relayId });
  await vi.advanceTimersByTimeAsync(14_500);
  expect(getState().join).toMatchObject({ status: 'failed', error: 'OWNER_UNAVAILABLE', accountRelayId: relayId });

  await command({ type: 'join-account-relay', ownerDeviceId: 'other-pc', relayId });
  await vi.advanceTimersByTimeAsync(100);
  const board = h.prefs.get('relay.join.v1') as { v: 1; requests: Record<string, { requestId: string }>; invites: Record<string, unknown> };
  board.invites['test-device'] = { requestId: board.requests['test-device'].requestId, relayId, pending: true, expiresAt: Date.now() + 600_000 };
  await vi.advanceTimersByTimeAsync(14_500);
  expect(getState().join).toMatchObject({ status: 'connecting', accountRelayId: relayId });
  await vi.advanceTimersByTimeAsync(32_000);
  expect(getState().join).toMatchObject({ status: 'failed', error: 'OWNER_UNAVAILABLE' });
});

it('exposes agentNetIdentityRefused and reason in getState() and reacts to refusal changes', () => {
  h.agentNetEnabled = true;
  expect(getState().agentNetIdentityRefused).toBeUndefined();
  expect(getState().agentNetIdentityRefusedReason).toBeUndefined();

  h.identityRefused = true;
  h.identityRefusalReason = 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL';
  h.identityRefusedListener?.();
  expect(getState().agentNetIdentityRefused).toBe(true);
  expect(getState().agentNetIdentityRefusedReason).toBe('reenrollment-approval');

  h.identityRefusalReason = 'AGENT_NET_UPGRADE_403';
  h.identityRefusedListener?.();
  expect(getState().agentNetIdentityRefused).toBe(true);
  expect(getState().agentNetIdentityRefusedReason).toBe('refused');

  h.identityRefused = false;
  h.identityRefusalReason = 'UNTRUSTED_ENROLLMENT';
  h.identityRefusedListener?.();
  expect(getState()).toMatchObject({
    agentNetIdentityRefused: true,
    agentNetIdentityRefusedReason: 'enrollment-untrusted',
  });

  h.identityRefusalReason = null;
  h.identityRefusedListener?.();
  expect(getState().agentNetIdentityRefused).toBeUndefined();
  expect(getState().agentNetIdentityRefusedReason).toBeUndefined();
});

it('exposes agentNetLocalCredentialsUnreadable and backs up unreadable credentials on explicit reset command', async () => {
  h.agentNetEnabled = true;
  h.identityRefused = true;
  h.identityRefusalReason = 'AGENT_NET_IDENTITY_UNREADABLE';
  h.identityUnreadable = true;
  h.sharingVaultUnreadable = true;
  h.sharingVaultUnreadableListener?.();

  expect(getState()).toMatchObject({
    agentNetIdentityRefused: true,
    agentNetIdentityRefusedReason: 'identity-unreadable',
    agentNetLocalCredentialsUnreadable: { identity: true, sharingVault: true },
  });

  h.secureStorage = false;
  expect(getState().agentNetLocalCredentialsUnreadable).toBeUndefined();
  await expect(command({ type: 'reset-unreadable-agent-net-credentials' })).rejects.toThrow(
    'CREDENTIAL_STORAGE_UNAVAILABLE',
  );
  expect(h.backupOfficialIdentity).not.toHaveBeenCalled();
  expect(h.backupSharingVaults).not.toHaveBeenCalled();

  h.secureStorage = true;
  h.backupOfficialIdentity.mockImplementationOnce(async () => {
    h.identityUnreadable = false;
    return true;
  });
  h.backupSharingVaults.mockImplementationOnce(() => {
    h.sharingVaultUnreadable = false;
    return 1;
  });
  h.clearLocalIdentityRefusal.mockImplementationOnce(() => {
    h.identityRefused = false;
    h.identityRefusalReason = null;
  });

  const result = await command({ type: 'reset-unreadable-agent-net-credentials' });
  expect(result.error).toBeUndefined();
  expect(result.credentialReset).toBe('rejoined');
  expect(result.state.agentNetLocalCredentialsUnreadable).toBeUndefined();
  expect(result.state.agentNetIdentityRefused).toBeUndefined();
  expect(h.backupOfficialIdentity).toHaveBeenCalledTimes(1);
  expect(h.backupSharingVaults).toHaveBeenCalledTimes(1);
  expect(h.clearLocalIdentityRefusal).toHaveBeenCalledTimes(1);
  expect(h.rejoinOfficialAgentNet).toHaveBeenCalledWith({ force: true });
  expect(h.restart).toHaveBeenCalledTimes(1);

  h.onlyEncrypted = true;
  h.identityUnreadable = true;
  h.backupOfficialIdentity.mockImplementationOnce(async () => {
    h.identityUnreadable = false;
    return true;
  });
  h.backupSharingVaults.mockReturnValueOnce(0);
  h.rejoinOfficialAgentNet.mockRejectedValueOnce(
    Object.assign(new Error('approval required'), { code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL' }),
  );
  h.noteReenrollmentApprovalRequired.mockImplementationOnce(() => {
    h.reenrollmentApprovalRequired = true;
  });

  const approvalResult = await command({ type: 'reset-unreadable-agent-net-credentials' });
  expect(approvalResult.credentialReset).toBe('requires-approval');
  expect(approvalResult.state.agentNetLocalCredentialsUnreadable).toBeUndefined();
  expect(approvalResult.state.agentNetIdentityRefused).toBe(true);
  expect(approvalResult.state.agentNetIdentityRefusedReason).toBe('reenrollment-approval');
  expect(h.noteReenrollmentApprovalRequired).toHaveBeenCalledTimes(1);
  expect(h.noteIdentityRefused).toHaveBeenCalledWith('DEVICE_REENROLLMENT_REQUIRES_APPROVAL');
});

it('completes legacy pairing decision when pending poll removes the completed Agent-Net request mid-flight, while rejecting replacement', async () => {
  const relayId = '55555555-5555-4555-8555-555555555555';
  const ownerPublicKey = relayPublicKeyOf(nodeRelayAuthCrypto, 'A'.repeat(43))!;
  h.config.get('account-a')!.active = {
    relayId, name: 'Home relay', baseUrl: 'https://203.0.113.10', role: 'owner', origin: 'server', deviceId: 'test-device', ownerPublicKey,
  };
  h.secrets.set(relayId, { credential: 'fake-credential', seed: 'A'.repeat(43), agentNet: {} });
  const joinCode = 'V'.repeat(32);
  let joinRequests: ReturnType<typeof createJoinRequest>[] = [];
  let pairRequests: Array<Record<string, string>> = [];
  const legacyCalls: string[] = [];
  let onV2Decision: ((method: string, path: string) => Promise<void>) | null = null;
  h.agentNet.mockImplementation(async (method: string, path: string) => {
    if (path === '/join-codes') return { joinCode, expiresAt: Date.now() + 300_000 };
    if (path === '/join-requests') return { requests: joinRequests };
    if (path === '/tenant-requests') return { requests: [] };
    if (method === 'POST' && path.startsWith('/join-requests/')) {
      await onV2Decision?.(method, path);
      return { ok: true };
    }
    return {};
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/api/agent-net/info') return new Response(JSON.stringify({ features: [] }));
    if (path.endsWith('/relay/admin/join-codes')) return new Response(JSON.stringify({ code: 'J'.repeat(43) }));
    if (path.endsWith('/relay/admin/pair-requests')) return new Response(JSON.stringify({ requests: pairRequests }));
    const match = /pair-requests\/([^/]+)\/(approve|reject)$/.exec(path);
    if (match) {
      legacyCalls.push(`${match[2]}:${match[1]}`);
      pairRequests = pairRequests.filter((request) => request.requestId !== match[1]);
      return new Response('{}');
    }
    return new Response('{}', { status: 404 });
  }));

  const created = await command({ type: 'create-join-link', fresh: true });
  const link = parseRelayJoinLink(created.state.joinLink!.link)!;
  const makePair = (requestId: string, deviceId: string, identity = generateIdentity(deviceId)) => {
    const v2 = createJoinRequest(identity, 'private:' + relayId, joinCode, deviceId, link.pairSecret);
    const legacy = {
      requestId, deviceId, deviceName: deviceId, verifyCode: '1111', publicKey: identity.signingKey,
      proof: computeRelayPairProof(nodeRelayAuthCrypto, link.pairSecret, { relayId, deviceId, publicKey: identity.signingKey }),
    };
    return { identity, v2, legacy };
  };

  const approved = makePair('11111111-1111-4111-8111-111111111111', 'phone-a');
  const rejected = makePair('22222222-2222-4222-8222-222222222222', 'phone-b');
  const replaced = makePair('33333333-3333-4333-8333-333333333333', 'phone-c');
  pairRequests = [approved.legacy, rejected.legacy, replaced.legacy];
  joinRequests = [approved.v2, rejected.v2, replaced.v2];
  await vi.advanceTimersByTimeAsync(2_100);

  for (const [entry, approve, expectedCall] of [
    [approved, true, `approve:${approved.legacy.requestId}`],
    [rejected, false, `reject:${rejected.legacy.requestId}`],
  ] as const) {
    const v2Gate = deferred<void>();
    onV2Decision = async () => {
      joinRequests = joinRequests.filter((r) => r.requestId !== entry.v2.requestId);
      await v2Gate.promise;
    };
    const deciding = command({ type: 'decide', requestId: entry.legacy.requestId, approve });
    await vi.advanceTimersByTimeAsync(2_100);
    v2Gate.resolve();
    const res = await deciding;
    expect(res.error).toBeUndefined();
    expect(legacyCalls).toContain(expectedCall);
  }

  const replacementV2 = createJoinRequest(replaced.identity, 'private:' + relayId, joinCode, 'phone-c-new', link.pairSecret);
  const replaceGate = deferred<void>();
  onV2Decision = async () => {
    joinRequests = [replacementV2];
    await replaceGate.promise;
  };
  const decidingReplaced = command({ type: 'decide', requestId: replaced.legacy.requestId, approve: true });
  await vi.advanceTimersByTimeAsync(2_100);
  replaceGate.resolve();
  expect((await decidingReplaced).error).toBe('FAILED');
  expect(legacyCalls).not.toContain(`approve:${replaced.legacy.requestId}`);
  await command({ type: 'use-official' });
});

async function isolatedRuntime() {
  const runtime = await import('../selfHostedRelayRuntime');
  const agentNetRuntime = await import('../agentNetRuntime.js');
  const dispose = runtime.registerSelfHostedRelayIpc();
  await vi.runAllTimersAsync();
  return { runtime, agentNetRuntime, dispose };
}

it('keeps the local relay data locked when a start that finishes after its owner leaves cannot confirm its close', async () => {
  // reset-modules: an unconfirmed relay stop lasts until the Desktop process restarts, so each case starts a fresh process
  vi.resetModules();
  const { runtime } = await isolatedRuntime();
  const starting = deferred<{ port: number; close: ReturnType<typeof vi.fn> }>();
  const close = vi.fn(async () => { throw new Error('close not confirmed'); });
  h.config.get('account-a')!.host.relayId = 'existing-relay';
  h.config.get('account-b')!.host = { ...emptyConfig().host, enabled: true, relayId: 'account-b-relay' };
  h.startServer.mockReturnValueOnce(starting.promise);
  const pending = command({ type: 'enable-host', port: 47820, listenAll: false, externalUrl: null });
  await vi.runAllTimersAsync();
  await switchOwner('account-b');
  starting.resolve({ port: 47820, close });
  await expect(pending).rejects.toThrow('OWNER_CHANGED');
  await vi.runAllTimersAsync();
  expect(close).toHaveBeenCalledExactlyOnceWith({ retire: false });
  expect(h.relayLock.held).toBe(true);
  expect(h.startServer).toHaveBeenCalledOnce();
  expect(runtime.getState().host.running).toBe(false);
  expect((await runtime.handOverSelfHostedRelayHost({ owner: 'account-b' })).status).toBe('unconfirmed');
  expect(h.relayLock.held).toBe(true);
});

it('keeps the local relay data locked when a partial Agent-Net start cannot close what it opened', async () => {
  // reset-modules: an unconfirmed relay stop lasts until the Desktop process restarts, so each case starts a fresh process
  vi.resetModules();
  const { agentNetRuntime } = await isolatedRuntime();
  h.agentNetEnabled = true;
  h.config.get('account-a')!.host.relayId = 'existing-relay';
  const close = vi.fn(async () => { throw new Error('close not confirmed'); });
  h.startServer.mockResolvedValue({ port: 47820, localUrl: 'http://127.0.0.1:47820', close });
  vi.mocked(agentNetRuntime.ensureOwnerAgentNetBootstrap).mockImplementationOnce(() => { throw new Error('bootstrap failed'); });
  const first = await command({ type: 'enable-host', port: 47820, listenAll: false, externalUrl: null });
  expect(first.error).toBe('START_FAILED');
  expect(close).toHaveBeenCalledOnce();
  expect(h.relayLock.held).toBe(true);
  const second = await command({ type: 'enable-host', port: 47820, listenAll: false, externalUrl: null });
  expect(second.error).toBe('START_FAILED');
  expect(h.startServer).toHaveBeenCalledOnce();
  expect(second.state.host.running).toBe(false);
});

it('releases the local relay data after a partial Agent-Net start closes everything it opened', async () => {
  h.agentNetEnabled = true;
  h.config.get('account-a')!.host.relayId = 'existing-relay';
  const close = vi.fn(async () => {});
  h.startServer.mockResolvedValue({ port: 47820, localUrl: 'http://127.0.0.1:47820', close });
  vi.mocked(ensureOwnerAgentNetBootstrap).mockImplementationOnce(() => { throw new Error('bootstrap failed'); });
  const first = await command({ type: 'enable-host', port: 47820, listenAll: false, externalUrl: null });
  expect(first.error).toBe('START_FAILED');
  expect(close).toHaveBeenCalledOnce();
  expect(h.relayLock.held).toBe(false);
  h.agentNetEnabled = false;
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ name: 'Home relay' }))));
  const second = await command({ type: 'enable-host', port: 47820, listenAll: false, externalUrl: null });
  expect(second.error).toBeUndefined();
  expect(second.state.host.running).toBe(true);
  expect(h.relayLock.held).toBe(true);
  await command({ type: 'disable-host' });
  expect(h.relayLock.held).toBe(false);
});

it('hands the local relay over only after a confirmed stop, retires the original window and stays stopped until the same handover returns', async () => {
  const close = vi.fn(async () => {});
  h.startServer.mockResolvedValue({ port: 47820, close });
  h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'existing-relay' };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ name: 'Home relay' }))));
  const starting = deferred<{ port: number; close: typeof close }>();
  h.startServer.mockReturnValueOnce(starting.promise);
  const original = command({ type: 'enable-host', port: 47821, listenAll: false, externalUrl: null });
  await vi.runAllTimersAsync();
  const handing = handOverSelfHostedRelayHost({ owner: 'account-a' });
  starting.resolve({ port: 47821, close });
  await expect(original).rejects.toThrow('PRECONDITION_FAILED');
  const proof = await handing;
  expect(proof).toEqual({ status: 'released', handoverId: expect.any(String), owner: 'account-a',
    lockFile: 'relay-data/account-a/host-runner.lock.db', releasedAt: expect.any(Number) });
  if (proof.status !== 'released' || !('handoverId' in proof)) throw new Error('expected a released handover');
  expect(handoverPhase()).toBe('released');
  expect(close).toHaveBeenCalledWith({ retire: false });
  expect(h.relayLock.held).toBe(false);
  expect(getState().host.running).toBe(false);
  const calls = h.startServer.mock.calls.length;
  await switchOwner('account-a');
  await command({ type: 'state' });
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(calls);
  expect(await resumeSelfHostedRelayHost(proof.handoverId)).toBe('not-returned');
  expect(h.startServer).toHaveBeenCalledTimes(calls);
  hostReturns();
  expect(await resumeSelfHostedRelayHost('another-handover')).toBe('mismatch');
  expect(h.startServer).toHaveBeenCalledTimes(calls);
  expect(await resumeSelfHostedRelayHost(proof.handoverId)).toBe('resumed');
  expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
  expect(getState().host.running).toBe(true);
  expect(h.relayLock.held).toBe(true);
  expect(handoverPhase()).toBe('none');
  await command({ type: 'disable-host' });
});

it('resumes the local relay by itself only when Host marks the same handover returned, and stops watching once resumed or the account changes', async () => {
  h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
  for (const owner of ['account-a', 'account-b']) h.config.get(owner)!.host = { ...emptyConfig().host, enabled: true, relayId: `${owner}-relay` };
  expect(await resumeSelfHostedRelayHost('no-handover')).toBe('resumed');
  const proof = await handOverSelfHostedRelayHost({ owner: 'account-a' });
  if (proof.status !== 'released' || !('handoverId' in proof)) throw new Error('expected a released handover');
  const calls = h.startServer.mock.calls.length;
  expect(h.watchers.size).toBe(1);

  hostRecord('account-a', { phase: 'host-running' });
  handoverChanged();
  hostRecord('account-a', { handoverId: 'another-handover', phase: 'returned' });
  handoverChanged();
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(calls);
  expect(getState().host.running).toBe(false);

  h.relayLock.held = true;
  hostRecord('account-a', { handoverId: proof.handoverId, phase: 'returned' });
  handoverChanged();
  await vi.advanceTimersByTimeAsync(100);
  expect(h.startServer).toHaveBeenCalledTimes(calls);
  expect(h.watchers.size).toBe(1);
  h.relayLock.held = false;
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
  expect(getState().host.running).toBe(true);
  expect(h.relayLock.held).toBe(true);
  expect(handoverPhase()).toBe('none');
  expect(h.watchers.size).toBe(0);

  expect((await handOverSelfHostedRelayHost({ owner: 'account-a' })).status).toBe('released');
  expect(h.watchers.size).toBe(1);
  await switchOwner('account-b');
  expect(h.watchers.size).toBe(0);
  expect(handoverPhase('account-a')).toBe('released');
});

it('refuses to hand the local relay over while its stop is unconfirmed', async () => {
  // reset-modules: an unconfirmed relay stop lasts until the Desktop process restarts, so each case starts a fresh process
  vi.resetModules();
  const { runtime } = await isolatedRuntime();
  const close = vi.fn(async () => { throw new Error('close not confirmed'); });
  h.startServer.mockResolvedValue({ port: 47820, close });
  h.config.get('account-a')!.host.relayId = 'existing-relay';
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ name: 'Home relay' }))));
  expect((await command({ type: 'enable-host', port: 47820, listenAll: false, externalUrl: null })).state.host.running).toBe(true);
  const handed = await runtime.handOverSelfHostedRelayHost({ owner: 'account-a' });
  expect(handed).toEqual({ status: 'unconfirmed', handoverId: expect.any(String) });
  expect(handoverPhase()).toBe('stopping');
  expect(close).toHaveBeenCalledOnce();
  expect(h.relayLock.held).toBe(true);
  expect(await runtime.resumeSelfHostedRelayHost((handed as { handoverId: string }).handoverId)).toBe('resumed');
  expect(h.startServer).toHaveBeenCalledOnce();
  expect(runtime.getState().host.running).toBe(false);
  expect(h.relayLock.held).toBe(true);
});

it('keeps a handover to its own account and lets another account start its local relay', async () => {
  h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
  for (const owner of ['account-a', 'account-b']) h.config.get(owner)!.host = { ...emptyConfig().host, enabled: true, relayId: `${owner}-relay` };
  expect(await resumeSelfHostedRelayHost('no-handover')).toBe('resumed');
  expect(getState().host.running).toBe(true);
  expect((await handOverSelfHostedRelayHost({ owner: 'account-a' })).status).toBe('released');
  const calls = h.startServer.mock.calls.length;
  await switchOwner('account-b');
  expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
  expect(getState().host.running).toBe(true);
  expect(handoverPhase('account-b')).toBe('none');
  await switchOwner('account-a');
  expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
  expect(getState().host.running).toBe(false);
  expect(handoverPhase('account-a')).toBe('released');
});

it('refuses a handover asked for by another account’s window or while another handover is open, and keeps running', async () => {
  h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
  h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'account-a-relay' };
  await resumeSelfHostedRelayHost('no-handover');
  expect(getState().host.running).toBe(true);
  expect(await handOverSelfHostedRelayHost({ owner: 'account-b' })).toEqual({ status: 'refused' });
  expect(getState().host.running).toBe(true);
  expect(handoverPhase()).toBe('none');
  await command({ type: 'disable-host' });
  const open: RelayHandoverRecord = { version: 1, handoverId: 'still-open', owner: 'account-a', phase: 'host-running',
    desktopInstance: 'an-earlier-desktop', hostInstance: 'synthetic-host', updatedAt: 1 };
  writeRelayHandover(handoverFile(), open);
  expect(await handOverSelfHostedRelayHost({ owner: 'account-a' })).toEqual({ status: 'refused' });
  expect(readRelayHandover(handoverFile())).toEqual({ status: 'record', record: open });
  expect(h.relayLock.held).toBe(false);
});

it('keeps serving and reports it when the first handover write fails, and a later handover still goes through', async () => {
  const close = vi.fn(async () => {});
  h.startServer.mockResolvedValue({ port: 47820, close });
  h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'account-a-relay' };
  await resumeSelfHostedRelayHost('no-handover');
  expect(getState().host.running).toBe(true);
  const set = h.files.set.bind(h.files);
  let failed = 0;
  const write = vi.spyOn(h.files, 'set').mockImplementation((file, body) => {
    if (failed === 0 && file.includes('host-handover') && body.includes('stopping')) {
      failed += 1;
      throw Object.assign(new Error('synthetic full disk'), { code: 'ENOSPC' });
    }
    return set(file, body);
  });
  try {
    expect(await handOverSelfHostedRelayHost({ owner: 'account-a' })).toEqual({ status: 'refused' });
    await vi.runAllTimersAsync();
    expect(failed).toBe(1);
    expect(handoverPhase()).toBe('none');
    expect(close).toHaveBeenCalledOnce();
    expect(h.startServer).toHaveBeenCalledTimes(2);
    expect(getState().host.running).toBe(true);
    expect(h.relayLock.held).toBe(true);

    const proof = await handOverSelfHostedRelayHost({ owner: 'account-a' });
    expect(proof.status).toBe('released');
    expect(close).toHaveBeenCalledTimes(2);
    expect(h.startServer).toHaveBeenCalledTimes(2);
    expect(handoverPhase()).toBe('released');
    expect(getState().host.running).toBe(false);
    expect(h.relayLock.held).toBe(false);
  } finally {
    write.mockRestore();
  }
});

it('a restarted Desktop keeps a released handover stopped, and only drops a stopping record an earlier process left behind', async () => {
  h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
  h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'account-a-relay' };
  await resumeSelfHostedRelayHost('no-handover');
  const proof = await handOverSelfHostedRelayHost({ owner: 'account-a' });
  if (proof.status !== 'released' || !('handoverId' in proof)) throw new Error('expected a released handover');
  const calls = h.startServer.mock.calls.length;

  // reset-modules: a Desktop restart reloads the relay runtime with only the handover record left on disk
  vi.resetModules();
  const rebooted = await isolatedRuntime();
  await command({ type: 'state' });
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(calls);
  expect(rebooted.runtime.getState().host.running).toBe(false);
  expect(rebooted.runtime.selfHostedRelayHandoverStatus()).toEqual({ status: 'record', handoverId: proof.handoverId, phase: 'released' });
  expect(await rebooted.runtime.resumeSelfHostedRelayHost(proof.handoverId)).toBe('not-returned');
  expect(h.startServer).toHaveBeenCalledTimes(calls);

  const stale = readRelayHandover(handoverFile());
  if (stale.status !== 'record') throw new Error('expected a record');
  writeRelayHandover(handoverFile(), { ...stale.record, phase: 'stopping' });
  // reset-modules: a second restart shows a stopping record from an earlier Desktop process no longer blocks the relay
  vi.resetModules();
  const again = await isolatedRuntime();
  await command({ type: 'state' });
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
  expect(again.runtime.getState().host.running).toBe(true);
  expect(handoverPhase()).toBe('none');
  await command({ type: 'disable-host' });
});

async function restartDuringHandover(phase: RelayHandoverRecord['phase']) {
  h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
  h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'account-a-relay' };
  await resumeSelfHostedRelayHost('no-handover');
  const proof = await handOverSelfHostedRelayHost({ owner: 'account-a' });
  if (proof.status !== 'released' || !('handoverId' in proof)) throw new Error('expected a released handover');
  hostRecord('account-a', { phase, desktopInstance: 'earlier-desktop' });
  h.relayLock.held = true;
  const calls = h.startServer.mock.calls.length;
  // reset-modules: a Desktop restart reloads the relay runtime while another process still holds the relay lock
  vi.resetModules();
  h.watchers = new Set();
  h.stable = new Set();
  const rebooted = await isolatedRuntime();
  await command({ type: 'state' });
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(calls);
  expect(rebooted.runtime.getState().host.running).toBe(false);
  return { proof, calls, runtime: rebooted.runtime, dispose: rebooted.dispose };
}

it('a Desktop restarted while Host holds the relay waits for its own handover to return and the lock to free, resumes once, and stops waiting for another account', async () => {
  const { calls, runtime } = await restartDuringHandover('host-running');
  expect(h.watchers.size).toBe(1);
  await switchOwner('account-b');
  expect(h.watchers.size).toBe(0);
  await switchOwner('account-a');
  expect(h.watchers.size).toBe(1);
  expect(h.startServer).toHaveBeenCalledTimes(calls);

  hostRecord('account-a', { phase: 'returned' });
  handoverChanged();
  await vi.advanceTimersByTimeAsync(100);
  expect(h.startServer).toHaveBeenCalledTimes(calls);
  h.relayLock.held = false;
  await vi.runAllTimersAsync();
  handoverChanged();
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
  expect(runtime.getState().host.running).toBe(true);
  expect(handoverPhase()).toBe('none');
  expect(h.watchers.size).toBe(0);
  await command({ type: 'disable-host' });
});

it('a Desktop restarted while an earlier instance still holds the relay under a stopping record never starts a second relay or waits on it', async () => {
  const { calls, runtime } = await restartDuringHandover('stopping');
  expect(h.watchers.size).toBe(0);
  expect(runtime.getState().host.running).toBe(false);
  handoverChanged();
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(calls);
});

it('a Desktop restarted beside an unreadable handover record stays stopped and waits on nothing', async () => {
  h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
  h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'account-a-relay' };
  h.files.set(handoverFile(), 'not a handover');
  // reset-modules: a Desktop restart reloads the relay runtime with only the damaged record left on disk
  vi.resetModules();
  const rebooted = await isolatedRuntime();
  await command({ type: 'state' });
  await vi.runAllTimersAsync();
  expect(h.startServer).not.toHaveBeenCalled();
  expect(rebooted.runtime.getState().host.running).toBe(false);
  expect(h.watchers.size).toBe(0);
});

it.each(['handover', 'stop'])('rechecks relay ownership when %s follows startup before the result is consumed', async action => {
  const close = vi.fn(async () => {});
  const gate = deferred<{ port: number; close: typeof close }>();
  h.startServer.mockReturnValueOnce(gate.promise);
  h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
  h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'existing-relay' };
  const opening = resumeSelfHostedRelayHost('no-handover');
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(1);
  gate.resolve({ port: 47820, close });
  await Promise.resolve();
  await Promise.resolve();
  let resumeId = 'no-handover';
  if (action === 'handover') {
    const [proof] = await Promise.all([handOverSelfHostedRelayHost({ owner: 'account-a' }), opening]);
    if (proof.status !== 'released' || !('handoverId' in proof)) throw new Error('expected a released handover');
    hostReturns();
    resumeId = proof.handoverId;
  } else {
    await Promise.all([disposeRelay(), opening]);
  }
  expect(close).toHaveBeenCalledTimes(1);
  expect(h.relayLock.held).toBe(false);
  const stale = getState().host.running;
  expect(await resumeSelfHostedRelayHost(resumeId)).toBe('resumed');
  await vi.runAllTimersAsync();
  const afterResume = { running: getState().host.running, held: h.relayLock.held, calls: h.startServer.mock.calls.length };
  await disposeRelay();
  expect({ stale, ...afterResume }).toEqual(action === 'handover'
    ? { stale: false, running: true, held: true, calls: 2 }
    : { stale: false, running: false, held: false, calls: 1 });
});

it('resumes once when Host returns and unlocks as the restarted Desktop installs its watcher', async () => {
  h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
  h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'account-a-relay' };
  await resumeSelfHostedRelayHost('no-handover');
  const proof = await handOverSelfHostedRelayHost({ owner: 'account-a' });
  expect(proof.status).toBe('released');
  hostRecord('account-a', { phase: 'host-running', desktopInstance: 'earlier-desktop' });
  h.relayLock.held = true;
  const calls = h.startServer.mock.calls.length;
  // reset-modules: restart while the Host still holds the relay
  vi.resetModules();
  h.watchers = new Set();
  const added = h.watchers.add.bind(h.watchers);
  const installing = vi.spyOn(h.watchers, 'add').mockImplementationOnce(entry => {
    hostReturns();
    h.relayLock.held = false;
    return added(entry);
  });
  try {
    const { runtime } = await isolatedRuntime();
    expect(installing).toHaveBeenCalledTimes(1);
    expect(h.watchers.size).toBe(0);
    expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
    expect(runtime.getState().host.running).toBe(true);
    expect(handoverPhase()).toBe('none');
    handoverChanged();
    await vi.runAllTimersAsync();
    expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
    await command({ type: 'disable-host' });
  } finally {
    installing.mockRestore();
  }
});

it('does not restart the relay if Desktop disposes after seeing the return but before resuming', async () => {
  h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
  h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'account-a-relay' };
  await resumeSelfHostedRelayHost('no-handover');
  expect((await handOverSelfHostedRelayHost({ owner: 'account-a' })).status).toBe('released');
  const calls = h.startServer.mock.calls.length;
  hostReturns();
  handoverChanged();
  await disposeRelay();
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(calls);
  expect(h.watchers.size).toBe(0);
  expect(h.relayLock.held).toBe(false);
  expect(handoverPhase()).toBe('returned');
});

for (const restarted of [false, true]) {
  for (const transition of ['rolled back', 'same owner renewed', 'new owner'] as const) {
    it(`relay return during session boundary recovers once: ${transition}, restarted=${restarted}`, async () => {
      if (restarted) {
        await restartDuringHandover('host-running');
      } else {
        h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
        h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'account-a-relay' };
        await resumeSelfHostedRelayHost('no-handover');
        expect((await handOverSelfHostedRelayHost({ owner: 'account-a' })).status).toBe('released');
        hostRecord('account-a', { phase: 'host-running' });
        h.relayLock.held = true;
      }
      const calls = h.startServer.mock.calls.length;
      expect(h.watchers.size).toBe(1);
      h.boundaryPending = true;
      h.invalidated();
      await vi.advanceTimersByTimeAsync(0);
      hostReturns();
      h.relayLock.held = false;
      handoverChanged();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.startServer).toHaveBeenCalledTimes(calls);
      expect(handoverPhase()).toBe('returned');
      if (transition !== 'rolled back') {
        h.generation += 1;
        if (transition === 'new owner') h.owner = 'account-b';
        h.authChanged();
        await vi.advanceTimersByTimeAsync(0);
        expect(h.startServer).toHaveBeenCalledTimes(calls);
      }
      sessionStable();
      await vi.runAllTimersAsync();
      if (transition === 'new owner') {
        expect(h.startServer).toHaveBeenCalledTimes(calls);
        await switchOwner('account-a');
      }
      expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
      expect(handoverPhase()).toBe('none');
      expect(h.watchers.size).toBe(0);
      await command({ type: 'disable-host' });
    });
  }
}

async function releasedToHost() {
  h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
  h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'account-a-relay' };
  await resumeSelfHostedRelayHost('no-handover');
  const proof = await handOverSelfHostedRelayHost({ owner: 'account-a' });
  if (proof.status !== 'released' || !('handoverId' in proof)) throw new Error('expected a released handover');
  hostRecord('account-a', { phase: 'host-running' });
  h.relayLock.held = true;
  return { proof, calls: h.startServer.mock.calls.length };
}

async function returnDuringBoundary() {
  h.boundaryPending = true;
  h.invalidated();
  await vi.advanceTimersByTimeAsync(0);
  hostReturns();
  h.relayLock.held = false;
  handoverChanged();
  await vi.advanceTimersByTimeAsync(0);
}

it('resumes once when the session settles before Host returns, and repeated stable notices after a late return start it only once', async () => {
  const early = await releasedToHost();
  h.boundaryPending = true;
  h.invalidated();
  await vi.advanceTimersByTimeAsync(0);
  sessionStable();
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(early.calls);
  hostReturns();
  h.relayLock.held = false;
  handoverChanged();
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(early.calls + 1);
  expect(handoverPhase()).toBe('none');

  const late = await releasedToHost();
  await returnDuringBoundary();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.startServer).toHaveBeenCalledTimes(late.calls);
  sessionStable();
  sessionStable();
  await vi.runAllTimersAsync();
  sessionStable();
  handoverChanged();
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(late.calls + 1);
  expect(h.relayLock.held).toBe(true);
  expect(handoverPhase()).toBe('none');
  expect(h.watchers.size).toBe(0);
  await command({ type: 'disable-host' });
});

it.each(['old handover', 'unreadable record', 'lock still held', 'not returned'] as const)(
  'after a return seen during a session boundary, a settled session with %s does not start the relay', async evidence => {
    const { proof, calls } = await releasedToHost();
    await returnDuringBoundary();
    if (evidence === 'old handover') hostRecord('account-a', { handoverId: 'an-older-handover' });
    if (evidence === 'unreadable record') h.files.set(handoverFile(), 'not a handover');
    if (evidence === 'lock still held') h.relayLock.held = true;
    if (evidence === 'not returned') hostRecord('account-a', { phase: 'host-running' });
    sessionStable();
    await vi.advanceTimersByTimeAsync(5_000);
    handoverChanged();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.startServer).toHaveBeenCalledTimes(calls);
    expect(getState().host.running).toBe(false);
    if (evidence === 'lock still held') {
      h.relayLock.held = false;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
      expect(handoverPhase()).toBe('none');
      await command({ type: 'disable-host' });
    } else {
      expect(await resumeSelfHostedRelayHost(proof.handoverId)).not.toBe('resumed');
    }
  });

it('a Desktop that exits while a return waits for the session to settle drops its stable listener and never starts the relay', async () => {
  const { calls } = await releasedToHost();
  await returnDuringBoundary();
  expect(h.stable.size).toBe(1);
  await disposeRelay();
  expect(h.stable.size).toBe(0);
  for (const listener of [...h.stable]) listener();
  h.boundaryPending = false;
  handoverChanged();
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(calls);
  expect(h.watchers.size).toBe(0);
  expect(h.relayLock.held).toBe(false);
  expect(handoverPhase()).toBe('returned');
});

it('a same-account generation renewal outside any session boundary that lands as the return is seen still resumes once', async () => {
  const { calls } = await releasedToHost();
  hostReturns();
  h.relayLock.held = false;
  handoverChanged();
  h.generation += 1;
  h.authChanged();
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
  expect(handoverPhase()).toBe('none');
  expect(h.watchers.size).toBe(0);
  sessionStable();
  await vi.runAllTimersAsync();
  expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
  await command({ type: 'disable-host' });
});

const supersededStartOrders = ['session settles after the old start fails', 'session settles before the old start fails'] as const;
const supersededStartOutcomes = ['same account resumes once', 'Desktop exits', 'another account signs in', 'handover replaced', 'Host still holds the lock'] as const;

it.each(supersededStartOrders.flatMap(order => supersededStartOutcomes.map(outcome => [order, outcome] as const)))(
  'a return seen while a renewed same-account start is cut off by a session boundary, %s: %s', async (order, outcome) => {
    const { calls } = await releasedToHost();
    let exiting: Promise<void> | null = null;
    const settle = () => {
      if (outcome === 'Desktop exits') exiting = disposeRelay();
      if (outcome === 'another account signs in') {
        h.owner = 'account-b';
        h.generation += 1;
        h.authChanged();
      }
      if (outcome === 'handover replaced') hostRecord('account-a', { handoverId: 'a-newer-handover' });
      if (outcome === 'Host still holds the lock') h.relayLock.held = true;
      sessionStable();
    };
    let startCutOff = false;
    h.beforeHostStart = () => {
      startCutOff = true;
      hostReturns();
      h.relayLock.held = false;
      handoverChanged();
      h.boundaryPending = true;
      h.invalidated();
      if (order === 'session settles before the old start fails') settle();
    };
    h.generation += 1;
    h.authChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(startCutOff).toBe(true);
    if (order === 'session settles after the old start fails') {
      expect(h.startServer).toHaveBeenCalledTimes(calls);
      expect(handoverPhase()).toBe('returned');
      settle();
    }
    await vi.advanceTimersByTimeAsync(5_000);
    if (exiting) await exiting;

    if (outcome === 'same account resumes once') {
      sessionStable();
      handoverChanged();
      await vi.advanceTimersByTimeAsync(5_000);
      expect({ starts: h.startServer.mock.calls.length - calls, running: getState().host.running, locked: h.relayLock.held,
        phase: handoverPhase(), watching: h.watchers.size }).toEqual({ starts: 1, running: true, locked: true, phase: 'none', watching: 0 });
      await command({ type: 'disable-host' });
      return;
    }
    expect(h.startServer).toHaveBeenCalledTimes(calls);
    expect(getState().host.running).toBe(false);
    if (outcome === 'Desktop exits') {
      expect({ stable: h.stable.size, watching: h.watchers.size, phase: handoverPhase(), locked: h.relayLock.held })
        .toEqual({ stable: 0, watching: 0, phase: 'returned', locked: false });
      return;
    }
    if (outcome === 'handover replaced') {
      expect(await resumeSelfHostedRelayHost('a-newer-handover')).toBe('resumed');
      expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
      await command({ type: 'disable-host' });
      return;
    }
    if (outcome === 'another account signs in') {
      expect(h.watchers.size).toBe(0);
      await switchOwner('account-a');
    } else {
      h.relayLock.held = false;
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
    expect(handoverPhase()).toBe('none');
    await command({ type: 'disable-host' });
  });

it('a return watch started by a relay settings command still resumes the relay once Host gives it back after the command ends', async () => {
  const { calls } = await restartDuringHandover('host-running');
  const event = { senderFrame: {} };
  const result = await h.handlers.get('self-hosted-relay:command')!(event, { type: 'set-agent-net', enabled: true });
  expect(result.error).toBe('START_FAILED');
  expect(h.watchers.size).toBe(1);
  event.senderFrame = {};
  hostReturns();
  h.relayLock.held = false;
  handoverChanged();
  await vi.runAllTimersAsync();
  expect({ starts: h.startServer.mock.calls.length - calls, phase: handoverPhase(), watching: h.watchers.size, locked: h.relayLock.held })
    .toEqual({ starts: 1, phase: 'none', watching: 0, locked: true });
  await command({ type: 'disable-host' });
});

const takenReturnOrders = ['session settles after the old start returns', 'session settles before the old start returns'] as const;
const takenReturnOutcomes = ['same account resumes once', 'Desktop exits', 'another account signs in', 'new handover', 'Host holds the lock again'] as const;

it.each(takenReturnOrders.flatMap(order => takenReturnOutcomes
  .filter(outcome => outcome !== 'Host holds the lock again' || order === 'session settles after the old start returns')
  .map(outcome => [order, outcome] as const)))(
  'a restarted Desktop whose same-account start took the returned relay is cut off before its server starts, %s: %s', async (order, outcome) => {
    const { calls, runtime, dispose } = await restartDuringHandover('host-running');
    const late = deferred<{ port: number; close: () => Promise<void> }>();
    const lateClose = vi.fn(async () => {});
    h.startServer.mockReturnValueOnce(late.promise);
    h.beforeHostStart = () => {
      hostReturns();
      h.relayLock.held = false;
      handoverChanged();
    };
    h.generation += 1;
    h.authChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect({ attempts: h.startServer.mock.calls.length - calls, locked: h.relayLock.held }).toEqual({ attempts: 1, locked: true });
    h.boundaryPending = true;
    h.invalidated();
    let exiting: Promise<void> | null = null;
    const settle = () => {
      if (outcome === 'Desktop exits') exiting = dispose();
      if (outcome === 'another account signs in') {
        h.owner = 'account-b';
        h.generation += 1;
        h.authChanged();
      }
      if (outcome === 'new handover') hostRecord('account-a', { handoverId: 'a-newer-handover', phase: 'host-running' });
      if (outcome === 'Host holds the lock again') h.relayLock.held = true;
      sessionStable();
    };
    if (order === 'session settles before the old start returns') settle();
    late.resolve({ port: 47820, close: lateClose });
    await vi.advanceTimersByTimeAsync(0);
    expect(lateClose).toHaveBeenCalledTimes(1);
    if (order === 'session settles after the old start returns') settle();
    await vi.advanceTimersByTimeAsync(5_000);
    if (exiting) await exiting;

    if (outcome === 'same account resumes once') {
      sessionStable();
      handoverChanged();
      await vi.advanceTimersByTimeAsync(5_000);
      expect({ attempts: h.startServer.mock.calls.length - calls, running: runtime.getState().host.running, locked: h.relayLock.held,
        phase: handoverPhase(), watching: h.watchers.size }).toEqual({ attempts: 2, running: true, locked: true, phase: 'none', watching: 0 });
      await command({ type: 'disable-host' });
      return;
    }
    expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
    expect(runtime.getState().host.running).toBe(false);
    if (outcome === 'Desktop exits') {
      expect({ stable: h.stable.size, watching: h.watchers.size, phase: handoverPhase(), locked: h.relayLock.held })
        .toEqual({ stable: 0, watching: 0, phase: 'returned', locked: false });
      return;
    }
    if (outcome === 'new handover') {
      expect({ phase: handoverPhase(), locked: h.relayLock.held }).toEqual({ phase: 'host-running', locked: false });
      return;
    }
    if (outcome === 'another account signs in') {
      expect(h.watchers.size).toBe(0);
      await switchOwner('account-a');
    } else {
      expect(handoverPhase()).toBe('returned');
      h.relayLock.held = false;
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(h.startServer).toHaveBeenCalledTimes(calls + 2);
    expect({ phase: handoverPhase(), locked: h.relayLock.held }).toEqual({ phase: 'none', locked: true });
    await command({ type: 'disable-host' });
  });

it('a Desktop that exits while a resume sits between its own stop and the relay start never starts the relay or consumes the return', async () => {
  const { calls } = await releasedToHost();
  let exiting: Promise<void> | null = null;
  h.beforeHostStart = () => { exiting = disposeRelay(); };
  hostReturns();
  h.relayLock.held = false;
  handoverChanged();
  await vi.advanceTimersByTimeAsync(5_000);
  await exiting;
  expect({ starts: h.startServer.mock.calls.length - calls, running: getState().host.running, locked: h.relayLock.held,
    watching: h.watchers.size, phase: handoverPhase() }).toEqual({ starts: 0, running: false, locked: false, watching: 0, phase: 'returned' });
});

it.each(['account change', 'session reset', 'pending start retry'] as const)(
  'after the Desktop exits, a later %s never starts the local relay', async trigger => {
    h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
    h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'account-a-relay' };
    const authChanged = h.authChanged;
    const invalidated = h.invalidated;
    if (trigger === 'pending start retry') {
      h.boundaryPending = true;
      invalidated();
      await vi.advanceTimersByTimeAsync(0);
      h.generation += 1;
      authChanged();
      h.boundaryPending = false;
    }
    await disposeRelay();
    const calls = h.startServer.mock.calls.length;
    h.generation += 1;
    if (trigger === 'account change') authChanged();
    if (trigger === 'session reset') invalidated();
    await vi.advanceTimersByTimeAsync(5_000);
    expect({ starts: h.startServer.mock.calls.length - calls, locked: h.relayLock.held }).toEqual({ starts: 0, locked: false });
  });

const genericFailureOutcomes = ['same account resumes once', 'Desktop exits', 'another account signs in', 'handover replaced'] as const;

it.each((['before settlement', 'after settlement'] as const).flatMap(order => genericFailureOutcomes.map(outcome => [order, outcome] as const)))(
  'an ordinary start failure while Host returns the relay %s: %s', async (order, outcome) => {
    const { calls } = await releasedToHost();
    let failures = 0;
    let exiting: Promise<void> | null = null;
    h.beforeHostStart = () => {
      hostReturns();
      h.relayLock.held = false;
      handoverChanged();
      if (order === 'before settlement') h.boundaryPending = true;
      if (outcome === 'Desktop exits') exiting = disposeRelay();
      if (outcome === 'another account signs in') {
        h.owner = 'account-b';
        h.generation += 1;
        h.authChanged();
      }
      if (outcome === 'handover replaced') hostRecord('account-a', { handoverId: 'a-newer-handover' });
      failures++;
      throw new Error('simulated relay data directory temporarily unavailable');
    };
    h.generation += 1;
    h.authChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(failures).toBe(1);
    sessionStable();
    await vi.advanceTimersByTimeAsync(5_000);
    sessionStable();
    handoverChanged();
    await vi.advanceTimersByTimeAsync(5_000);
    if (exiting) await exiting;
    const starts = () => h.startServer.mock.calls.length - calls;
    if (outcome === 'same account resumes once') {
      expect({ starts: starts(), running: getState().host.running, phase: handoverPhase(), watching: h.watchers.size, locked: h.relayLock.held })
        .toEqual({ starts: 1, running: true, phase: 'none', watching: 0, locked: true });
      sessionStable();
      handoverChanged();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(starts()).toBe(1);
      await command({ type: 'disable-host' });
      return;
    }
    expect({ starts: starts(), running: getState().host.running }).toEqual({ starts: 0, running: false });
    expect(handoverPhase('account-a')).toBe('returned');
    if (outcome === 'Desktop exits') {
      expect({ stable: h.stable.size, watching: h.watchers.size, locked: h.relayLock.held }).toEqual({ stable: 0, watching: 0, locked: false });
    }
    if (outcome === 'another account signs in') expect(h.watchers.size).toBe(0);
    if (outcome === 'handover replaced') {
      expect(readRelayHandover(handoverFile('account-a'))).toMatchObject({ record: { handoverId: 'a-newer-handover' } });
      expect(await resumeSelfHostedRelayHost('a-newer-handover')).toBe('resumed');
      await vi.advanceTimersByTimeAsync(5_000);
      expect({ starts: starts(), phase: handoverPhase() }).toEqual({ starts: 1, phase: 'none' });
      await command({ type: 'disable-host' });
    }
  });

it('a repeated ordinary start failure after Host returns the relay does not retry on its own, and a later start resumes once', async () => {
  const { calls } = await releasedToHost();
  let failures = 0;
  const fail = () => {
    failures++;
    throw new Error('simulated relay data directory temporarily unavailable');
  };
  h.beforeHostStart = () => {
    hostReturns();
    h.relayLock.held = false;
    handoverChanged();
    h.beforeHostStart = fail;
    fail();
  };
  h.generation += 1;
  h.authChanged();
  await vi.advanceTimersByTimeAsync(10_000);
  sessionStable();
  await vi.advanceTimersByTimeAsync(10_000);
  expect({ failures, starts: h.startServer.mock.calls.length - calls, phase: handoverPhase(), locked: h.relayLock.held })
    .toEqual({ failures: 2, starts: 0, phase: 'returned', locked: false });
  h.generation += 1;
  h.authChanged();
  await vi.advanceTimersByTimeAsync(5_000);
  expect({ failures, starts: h.startServer.mock.calls.length - calls, phase: handoverPhase(), locked: h.relayLock.held })
    .toEqual({ failures: 2, starts: 1, phase: 'none', locked: true });
  await command({ type: 'disable-host' });
});

it('resumes once when a rolled back session boundary interrupts the start of the relay Host returned', async () => {
  const { calls } = await releasedToHost();
  h.beforeHostStart = () => {
    h.boundaryPending = true;
    h.invalidated();
    h.boundaryPending = false;
    for (const listener of [...h.stable]) listener();
  };
  hostReturns();
  h.relayLock.held = false;
  handoverChanged();
  await vi.advanceTimersByTimeAsync(5_000);
  expect({ starts: h.startServer.mock.calls.length - calls, running: getState().host.running, phase: handoverPhase(), watching: h.watchers.size })
    .toEqual({ starts: 1, running: true, phase: 'none', watching: 0 });
  sessionStable();
  handoverChanged();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.startServer.mock.calls.length - calls).toBe(1);
  await command({ type: 'disable-host' });
});

it('resumes once when a concurrent reclaim reaches a returned relay while the session boundary is still pending', async () => {
  const { calls, proof } = await releasedToHost();
  const gate = deferred<{ port: number; close: () => Promise<void> }>();
  h.startServer.mockReturnValueOnce(gate.promise);
  hostReturns();
  h.relayLock.held = false;
  handoverChanged();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
  const reclaiming = reclaimSelfHostedRelayHost(proof.handoverId);
  h.boundaryPending = true;
  h.invalidated();
  gate.resolve({ port: 47820, close: vi.fn(async () => {}) });
  expect(await reclaiming).toBe('resumed');
  await vi.advanceTimersByTimeAsync(0);
  expect({ starts: h.startServer.mock.calls.length - calls, running: getState().host.running, phase: handoverPhase(), watching: h.watchers.size })
    .toEqual({ starts: 1, running: false, phase: 'returned', watching: 0 });
  sessionStable();
  await vi.advanceTimersByTimeAsync(5_000);
  expect({ starts: h.startServer.mock.calls.length - calls, running: getState().host.running, phase: handoverPhase(), watching: h.watchers.size })
    .toEqual({ starts: 2, running: true, phase: 'none', watching: 0 });
  handoverChanged();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.startServer.mock.calls.length - calls).toBe(2);
  await command({ type: 'disable-host' });
});

it('resumes once when a concurrent reclaim reaches a returned relay after the session stabilizes before the interrupted start settles', async () => {
  const { calls, proof } = await releasedToHost();
  const gate = deferred<{ port: number; close: () => Promise<void> }>();
  h.startServer.mockReturnValueOnce(gate.promise);
  hostReturns();
  h.relayLock.held = false;
  handoverChanged();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
  const reclaiming = reclaimSelfHostedRelayHost(proof.handoverId);
  h.boundaryPending = true;
  h.invalidated();
  sessionStable();
  gate.resolve({ port: 47820, close: vi.fn(async () => {}) });
  expect(await reclaiming).toBe('resumed');
  await vi.advanceTimersByTimeAsync(5_000);
  expect({ starts: h.startServer.mock.calls.length - calls, running: getState().host.running, phase: handoverPhase(), watching: h.watchers.size })
    .toEqual({ starts: 2, running: true, phase: 'none', watching: 0 });
  handoverChanged();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.startServer.mock.calls.length - calls).toBe(2);
  await command({ type: 'disable-host' });
});

it.each(['timer', 'auth'] as const)(
  'recovers a relay returned during a boundary after deferred startup fails once (%s)', async (trigger) => {
    const { calls } = await releasedToHost();
    h.boundaryPending = true;
    h.generation += 1;
    h.authChanged();
    await vi.advanceTimersByTimeAsync(0);
    hostReturns();
    h.relayLock.held = false;
    handoverChanged();
    await vi.advanceTimersByTimeAsync(0);
    let failures = 0;
    h.beforeHostStart = () => {
      failures++;
      throw new Error('simulated relay data directory temporarily unavailable');
    };
    h.boundaryPending = false;
    for (const listener of [...h.stable]) listener();
    if (trigger === 'auth') h.authChanged();
    await vi.advanceTimersByTimeAsync(5_000);
    expect({ failures, starts: h.startServer.mock.calls.length - calls, running: getState().host.running,
      phase: handoverPhase(), watching: h.watchers.size }).toEqual({ failures: 1, starts: 1, running: true, phase: 'none', watching: 0 });
    await command({ type: 'disable-host' });
  });

it.each(['stable before auth', 'auth before stable'] as const)(
  'serializes a restored return watch with deferred same-account startup when notifications fire in the same turn (%s)', async (order) => {
    const { calls } = await releasedToHost();
    const gate = deferred<{ port: number; close: () => Promise<void> }>();
    h.startServer.mockReturnValueOnce(gate.promise);
    hostReturns();
    h.relayLock.held = false;
    handoverChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.startServer).toHaveBeenCalledTimes(calls + 1);
    h.boundaryPending = true;
    h.generation += 1;
    h.authChanged();
    gate.reject(new Error('interrupted start rejected during pending boundary'));
    await vi.advanceTimersByTimeAsync(0);
    h.boundaryPending = false;
    if (order === 'stable before auth') {
      for (const listener of [...h.stable]) listener();
      h.authChanged();
    } else {
      h.authChanged();
      for (const listener of [...h.stable]) listener();
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect({ starts: h.startServer.mock.calls.length - calls, running: getState().host.running, locked: h.relayLock.held,
      phase: handoverPhase(), watching: h.watchers.size }).toEqual({ starts: 2, running: true, locked: true, phase: 'none', watching: 0 });
    sessionStable();
    h.authChanged();
    handoverChanged();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.startServer.mock.calls.length - calls).toBe(2);
    await command({ type: 'disable-host' });
  });

it('a re-registered Desktop never revives listeners, retries or a return watch from the registration that exited', async () => {
  const { calls, proof } = await releasedToHost();
  const old = {
    auth: h.authChanged, invalidated: h.invalidated, stable: [...h.stable], removed: h.removedListener,
    refused: h.identityRefusedListener, vault: h.sharingVaultUnreadableListener, watchers: [...h.watchers],
  };
  expect(old.watchers).toHaveLength(1);
  expect(old.stable).toHaveLength(1);
  await disposeRelay();
  expect({ stable: h.stable.size, watching: h.watchers.size, removed: h.removedListener, refused: h.identityRefusedListener,
    vault: h.sharingVaultUnreadableListener, authReset: h.authChanged !== old.auth, invalidatedReset: h.invalidated !== old.invalidated })
    .toEqual({ stable: 0, watching: 0, removed: null, refused: null, vault: null, authReset: true, invalidatedReset: true });
  disposeRelay = registerSelfHostedRelayIpc();
  await vi.advanceTimersByTimeAsync(0);
  hostReturns();
  const replay = async () => {
    h.generation += 1;
    old.auth();
    old.invalidated();
    for (const listener of old.stable) listener();
    old.removed?.();
    old.refused?.();
    old.vault?.();
    for (const watcher of old.watchers) watcher.listener('rename', 'host-handover.json');
    await vi.advanceTimersByTimeAsync(5_000);
  };
  await replay();
  expect({ starts: h.startServer.mock.calls.length - calls, phase: handoverPhase(), locked: h.relayLock.held })
    .toEqual({ starts: 0, phase: 'returned', locked: true });
  h.relayLock.held = false;
  handoverChanged();
  await replay();
  expect({ starts: h.startServer.mock.calls.length - calls, phase: handoverPhase(), locked: h.relayLock.held })
    .toEqual({ starts: 0, phase: 'returned', locked: false });
  expect(await resumeSelfHostedRelayHost(proof.handoverId)).toBe('resumed');
  await vi.advanceTimersByTimeAsync(5_000);
  expect({ starts: h.startServer.mock.calls.length - calls, phase: handoverPhase(), locked: h.relayLock.held, watching: h.watchers.size })
    .toEqual({ starts: 1, phase: 'none', locked: true, watching: 0 });
  await replay();
  expect(h.startServer.mock.calls.length - calls).toBe(1);
  await command({ type: 'disable-host' });
});

const RELAY_ID = '6f1c2a4e-8b3d-4c5e-9f60-718293a4b5c6';
const exportRequest = { type: 'export-agent-net-bootstrap', relayId: RELAY_ID } as const;

function exportFixture() {
  const ownerPublicKey = relayPublicKeyOf(nodeRelayAuthCrypto, 'A'.repeat(43))!;
  h.config.get(h.owner)!.deployments.push({
    relayId: RELAY_ID, ownerPublicKey, name: 'Selected', complete: true, sshHostId: 'test-server',
    baseUrl: 'https://relay.example.org', address: 'relay.example.org', deployedAt: new Date().toISOString(), relayVersion: '1',
  });
  h.save.mockResolvedValue({ canceled: false, filePath: 'selected.json' });
  const networkId = 'private:' + RELAY_ID;
  const ownerCertificate = { v: 2, role: 'owner', networkId, subject: h.owner, deviceId: 'test-device',
    signingKey: 'sign', transportKey: 'transport', issuedAt: 1, expiresAt: 2, serial: 'serial', signature: 'sig' } as const;
  const bootstrap = { networkId, name: 'Selected', rootPublicKey: ownerPublicKey, ownerCertificate };
  const extra = { ...bootstrap, seed: 'secret', ownerCertificate: { ...ownerCertificate, signingPrivateKey: 'secret' } };
  vi.mocked(ensureOwnerAgentNetBootstrap).mockReturnValue(extra);
  return bootstrap;
}

it('exports only public bootstrap fields for the selected deployment without deploying or switching', async () => {
  const expected = exportFixture();
  for (let i = 0; i < 2; i++) {
    expect((await command(exportRequest)).error).toBeUndefined();
    expect(JSON.parse(h.files.get('selected.json')!)).toEqual(expected);
  }
  expect(ensureOwnerAgentNetBootstrap).toHaveBeenCalledWith(RELAY_ID, 'Selected');
  expect(h.save).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: 'agent-net-bootstrap.json' }));
  expect(h.deploy).not.toHaveBeenCalled();
  expect(h.restart).not.toHaveBeenCalled();
  expect(h.write).not.toHaveBeenCalled();
});

it('cancels bootstrap export before initializing any identity', async () => {
  exportFixture();
  h.save.mockResolvedValueOnce({ canceled: true });
  expect((await command(exportRequest)).error).toBeUndefined();
  expect(ensureOwnerAgentNetBootstrap).not.toHaveBeenCalled();
  expect(h.files.has('selected.json')).toBe(false);
});

it('rejects missing owner credentials and a replaced deployment key after choosing the file', async () => {
  exportFixture();
  h.secrets.set(RELAY_ID, { credential: '', seed: 'A'.repeat(43) });
  expect((await command(exportRequest)).error).toBe('NOT_OWNER');
  expect(h.save).not.toHaveBeenCalled();
  h.secrets.delete(RELAY_ID);
  h.save.mockImplementationOnce(async () => {
    h.secrets.set(RELAY_ID, { credential: 'other', seed: 'Q'.repeat(43) });
    return { canceled: false, filePath: 'selected.json' };
  });
  expect((await command(exportRequest)).error).toBe('NOT_OWNER');
  expect(ensureOwnerAgentNetBootstrap).not.toHaveBeenCalled();
  expect(h.files.has('selected.json')).toBe(false);
});

it('does not save when the original bootstrap identity fails validation', async () => {
  exportFixture();
  vi.mocked(ensureOwnerAgentNetBootstrap).mockImplementationOnce(() => { throw new Error('AGENT_NET_IDENTITY_MISMATCH'); });
  expect((await command(exportRequest)).error).toBe('NOT_OWNER');
  expect(h.files.has('selected.json')).toBe(false);
});

const EVERY_RELAY_COMMAND: SelfHostedRelayCommand[] = [
  exportRequest,
  { type: 'state' },
  { type: 'refresh-account-relays' },
  { type: 'deployment-status', relayId: RELAY_ID },
  { type: 'check-server', sshHostId: 'test-server' },
  { type: 'dismiss-deploy-job' },
  { type: 'set-agent-net-encryption', enabled: false },
  { type: 'reset-unreadable-agent-net-credentials' },
  { type: 'peer-agent-net', deviceId: 'peer-1', request: { action: 'status' } },
  { type: 'peer-app-update', deviceId: 'peer-1', request: { action: 'status' } },
  { type: 'self-app-update', request: { action: 'status' } },
  { type: 'revoke-tenant', tenantId: RELAY_ID },
  { type: 'decide', requestId: RELAY_ID, approve: false },
  { type: 'join-account-relay', ownerDeviceId: 'other-device', relayId: RELAY_ID },
  { type: 'rename-deployment', relayId: RELAY_ID, name: 'Renamed relay' },
  { type: 'forget-deployment', relayId: RELAY_ID },
  { type: 'use-deployment', relayId: RELAY_ID },
  { type: 'upgrade-deployment', relayId: RELAY_ID },
  { type: 'uninstall-deployment', relayId: RELAY_ID, removeData: false },
  { type: 'enable-host', port: 47820, listenAll: false, externalUrl: null },
  { type: 'set-agent-net', enabled: false },
  { type: 'join', link: 'not-a-relay-link' },
  { type: 'cancel-join' },
  deployCommand,
  { type: 'create-join-link', fresh: true },
  { type: 'use-official' },
  { type: 'disable-host' },
] as SelfHostedRelayCommand[];
const DESKTOP_READS = new Set(['state', 'refresh-account-relays', 'deployment-status', 'export-agent-net-bootstrap']);

async function everyRelayCommand(clientMode: boolean) {
  // reset-modules: each pass starts a fresh Desktop process, standalone or attached to a Host, so neither inherits the other's relay
  vi.resetModules();
  h.handlers.clear();
  h.files = new Map();
  h.watchers = new Set();
  h.relayLock = { held: false, acquired: 0 };
  h.secrets = new Map();
  h.agentNetEnabled = false;
  h.switchSettings = {};
  h.config = new Map([['account-a', { ...emptyConfig(), host: { ...emptyConfig().host, relayId: 'existing-relay' } }], ['account-b', emptyConfig()]]);
  h.startServer.mockReset();
  h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ name: 'Home relay' }))));
  const host: string[] = [];
  const dispatched: Array<{ type: string; phase: string }> = [];
  h.onDispatch = type => { dispatched.push({ type, phase: handoverPhase() }); };
  let supervise: { kick(): void; stop(): Promise<void> } | null = null;
  let routed: string[] = [];
  const electron = await import('electron') as unknown as { ipcMain: Record<string, unknown> };
  const handle = electron.ipcMain.handle;
  try {
    if (clientMode) {
      const { HOST_IPC_ENTRIES } = await import('@cindy/maker-shared/host-ipc-registry');
      const { registerHostIpcProxies } = await import('../../host-ipc-proxy');
      const { claimProxiedChannels } = await import('../../host-delegation');
      const { selfHostedRelayHostControls, superviseSelfHostedRelayHost } = await import('../selfHostedRelayHostRoute');
      const proxy = {
        supports: async () => true,
        captureEvent: () => async () => {},
        invalidate() {},
        async invoke(entry: { channel: string }, [arg]: readonly unknown[], document?: { id: string }) {
          const request = arg as { type?: string; action?: string; handoverId?: string; proof?: { handoverId: string } };
          host.push(`${entry.channel}:${request.type ?? request.action}:${document?.id}`);
          if (entry.channel === 'self-hosted-relay:command') return { state: { host: { running: true, error: null } } };
          if (entry.channel !== 'self-hosted-relay:handover') throw new Error('UNSUPPORTED_CAPABILITY');
          if (request.action === 'take-over') {
            if (h.relayLock.held || handoverPhase() !== 'released') return { status: 'not-released' };
            h.relayLock.held = true;
            hostRecord('account-a', { phase: 'host-running' });
            return { status: 'running', handoverId: request.proof!.handoverId };
          }
          hostReturns();
          h.relayLock.held = false;
          handoverChanged();
          return { status: 'returned', handoverId: request.handoverId };
        },
      };
      const admit = () => {};
      const senders = { 'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit };
      const unguarded = registerHostIpcProxies({ ipcMain: { handle() {}, removeHandler() {}, on() {}, removeAllListeners() {} },
        entries: HOST_IPC_ENTRIES, proxy: proxy as never, admit: senders });
      expect(unguarded).toContain('self-hosted-relay:command');
      const controls = selfHostedRelayHostControls(HOST_IPC_ENTRIES);
      expect(controls.map(entry => entry.channel)).toEqual(['self-hosted-relay:command', 'self-hosted-relay:handover']);
      routed = registerHostIpcProxies({ ipcMain: electron.ipcMain as never, entries: HOST_IPC_ENTRIES, nativeControls: controls,
        proxy: proxy as never, admit: senders });
      claimProxiedChannels(electron.ipcMain, () => {}, routed);
      const document = { id: 'main-window', signal: new AbortController().signal };
      const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false } };
      supervise = superviseSelfHostedRelayHost({ main: () => window as never, proxy: proxy as never, controls,
        document: () => document, ownerMatches: () => true, warn: () => {} });
    }
    const { runtime, dispose } = await isolatedRuntime();
    const outcomes: Array<{ type: string; outcome: string; heldBefore: boolean }> = [];
    let remote: Record<string, unknown> = {};
    try {
      await command({ type: 'enable-host', port: 47820, listenAll: false, externalUrl: null });
      await vi.runAllTimersAsync();
      for (const sample of EVERY_RELAY_COMMAND) {
        supervise?.kick();
        await vi.runAllTimersAsync();
        const heldBefore = handoverPhase() === 'host-running';
        dispatched.length = 0;
        let outcome: string;
        try {
          const result = await command(sample);
          outcome = `ok:${result.error ?? ''}`;
        } catch (error) {
          outcome = `threw:${(error as Error).message}`;
        }
        await vi.runAllTimersAsync();
        expect(dispatched.map(entry => entry.type), sample.type).toEqual([sample.type]);
        if (!DESKTOP_READS.has(sample.type)) expect(dispatched[0]!.phase, sample.type).toBe('none');
        outcomes.push({ type: sample.type, outcome, heldBefore });
      }
      await command({ type: 'enable-host', port: 47820, listenAll: false, externalUrl: null });
      h.agentNetEnabled = false;
      supervise?.kick();
      await vi.runAllTimersAsync();
      const heldBefore = handoverPhase() === 'host-running';
      const startPhases: string[] = [];
      h.startServer.mockImplementation(async () => {
        startPhases.push(handoverPhase());
        return { port: 47820, close: vi.fn(async () => {}) };
      });
      const reply = await runtime.agentNetSwitchRemoteHandler()!.handle({ action: 'set', enabled: true, switchId: 'switch-every-command' },
        'controller', 'Other computer');
      await vi.advanceTimersByTimeAsync(400);
      const state = runtime.getState();
      remote = { heldBefore, reply, enabled: h.agentNetEnabled, phase: handoverPhase(), hostRunning: state.host.running,
        agentNetEnabled: state.agentNetEnabled, startedOnDesktop: startPhases.length > 0 && startPhases.every(phase => phase !== 'host-running') };
    } finally {
      await supervise?.stop();
      await dispose();
    }
    return { outcomes, host, routed, remote };
  } finally {
    electron.ipcMain.handle = handle;
    delete electron.ipcMain.__originalHandle;
    h.onDispatch = null;
  }
}

it('in client mode all 27 relay commands still reach Desktop through the real proxy registration with the same results, Host answers only state while it holds the relay, and every other command takes it back first', async () => {
  const standalone = await everyRelayCommand(false);
  const client = await everyRelayCommand(true);
  expect(EVERY_RELAY_COMMAND.map(sample => sample.type).sort()).toEqual([...new Set(EVERY_RELAY_COMMAND.map(sample => sample.type))].sort());
  expect(EVERY_RELAY_COMMAND).toHaveLength(27);
  expect(client.routed).not.toContain('self-hosted-relay:command');
  expect(client.routed).not.toContain('self-hosted-relay:handover');
  expect(client.outcomes.map(({ type, outcome }) => ({ type, outcome })))
    .toEqual(standalone.outcomes.map(({ type, outcome }) => ({ type, outcome })));
  expect(standalone.outcomes.some(({ heldBefore }) => heldBefore)).toBe(false);
  const held = client.outcomes.filter(({ heldBefore }) => heldBefore).map(({ type }) => type);
  expect(held.length).toBeGreaterThanOrEqual(20);
  expect(client.host.every(call => /^self-hosted-relay:(command:state|handover:(take-over|hand-back)):main-window$/.test(call))).toBe(true);
  const handBacks = client.host.filter(call => call.endsWith('hand-back:main-window')).length;
  expect(handBacks).toBe(held.filter(type => !DESKTOP_READS.has(type)).length + 1);
  expect({ ...client.remote, heldBefore: undefined }).toEqual({ ...standalone.remote, heldBefore: undefined });
  expect(standalone.remote).toMatchObject({ heldBefore: false, phase: 'none', hostRunning: true, startedOnDesktop: true });
  expect(client.remote.heldBefore).toBe(true);
});

it('runs a command routed through Host only for the account that sent it, refusing it after a switch or a switch back', async () => {
  const dispatched: string[] = [];
  h.onDispatch = type => { dispatched.push(`${type}:${h.owner}`); };
  let gate = deferred<void>();
  const stop = setSelfHostedRelayHostRoute({
    async command(_raw, _event, local) {
      await gate.promise;
      return local();
    },
    view: () => null,
    async reclaim() {},
  });
  try {
    const switched = command({ type: 'disable-host' });
    await switchOwner('account-b');
    gate.resolve();
    await expect(switched).rejects.toThrow('OWNER_CHANGED');

    gate = deferred<void>();
    const switchedBack = command({ type: 'disable-host' });
    await switchOwner('account-a');
    await switchOwner('account-b');
    gate.resolve();
    await expect(switchedBack).rejects.toThrow('OWNER_CHANGED');
    expect(dispatched).toEqual([]);

    gate = deferred<void>();
    const kept = command({ type: 'disable-host' });
    gate.resolve();
    await kept;
    expect(dispatched).toEqual(['disable-host:account-b']);
  } finally {
    stop();
    h.onDispatch = null;
  }
});

it('after a Desktop restart, taking back a handover Host left behind clears it and starts the relay again', async () => {
  // reset-modules: the leftover handover is found by a freshly started Desktop process that has not armed its own return watch
  vi.resetModules();
  h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'existing-relay' };
  writeRelayHandover(handoverFile(), { version: 1, handoverId: 'left-by-host', owner: 'account-a', phase: 'host-running',
    desktopInstance: 'previous-desktop', hostInstance: 'previous-host', updatedAt: Date.now() });
  h.relayLock.held = true;
  h.secureStorage = false;
  h.startServer.mockResolvedValue({ port: 47820, close: vi.fn(async () => {}) });
  const { runtime, dispose } = await isolatedRuntime();
  try {
    expect(h.startServer).not.toHaveBeenCalled();
    h.secureStorage = true;
    hostReturns();
    h.relayLock.held = false;
    expect(await runtime.reclaimSelfHostedRelayHost('left-by-host')).toBe('resumed');
    expect(h.startServer).toHaveBeenCalledOnce();
    expect(runtime.getState().host.running).toBe(true);
    expect(handoverPhase()).toBe('none');
    expect(h.relayLock.held).toBe(true);
    expect(await runtime.reclaimSelfHostedRelayHost('left-by-host')).toBe('resumed');
    expect(h.startServer).toHaveBeenCalledOnce();
  } finally {
    await dispose();
  }
});

it('starts the original account relay again after an account switch during handover close', async () => {
  const closeGate = deferred<void>();
  const close = vi.fn(async () => { await closeGate.promise; });
  h.startServer.mockResolvedValue({ port: 47820, close });
  h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'existing-relay' };
  expect(await resumeSelfHostedRelayHost('no-handover')).toBe('resumed');
  expect(getState().host.running).toBe(true);
  const handing = handOverSelfHostedRelayHost({ owner: 'account-a' });
  await Promise.resolve();
  await Promise.resolve();
  expect(handoverPhase('account-a')).toBe('stopping');
  h.invalidated();
  h.owner = 'account-b';
  h.generation += 1;
  h.authChanged();
  closeGate.resolve();
  await expect(handing).rejects.toThrow();
  await vi.runAllTimersAsync();
  await switchOwner('account-a');
  expect(handoverPhase('account-a')).toBe('none');
  expect(getState().host.running).toBe(true);
  expect(h.relayLock.held).toBe(true);
});

it('marks state unsupported and refuses self-hosted relay mutations in host client mode while keeping agent-net toggles working', async () => {
  await disposeRelay();
  h.startServer.mockClear();
  h.config.get('account-a')!.host = { ...emptyConfig().host, enabled: true, relayId: 'residual-relay' };
  disposeRelay = registerSelfHostedRelayIpc({ hostClientMode: true });
  await Promise.resolve();
  expect(h.startServer).not.toHaveBeenCalled();

  const routeCommand = vi.fn(async (_raw: unknown, _event: unknown, local: () => Promise<SelfHostedRelayCommandResult>) => local());
  const detachRoute = setSelfHostedRelayHostRoute({
    command: routeCommand,
    view: () => null,
    reclaim: async () => undefined,
  });
  try {
    const stateResult = await command({ type: 'state' });
    expect(stateResult.state.unsupported).toBe(true);
    expect(routeCommand).toHaveBeenCalledOnce();
    routeCommand.mockClear();

    await expect(command({ type: 'enable-host', port: 47820, listenAll: false, externalUrl: null })).rejects.toThrow('UNSUPPORTED_CAPABILITY');
    await expect(command({ type: 'join', link: 'https://relay.example.com' })).rejects.toThrow('UNSUPPORTED_CAPABILITY');
    expect(routeCommand).not.toHaveBeenCalled();

    const agentNetResult = await command({ type: 'set-agent-net', enabled: true });
    expect(agentNetResult.state.unsupported).toBe(true);
    expect(h.agentNetEnabled).toBe(true);
    expect(h.startServer).not.toHaveBeenCalled();
  } finally {
    detachRoute();
  }
});
