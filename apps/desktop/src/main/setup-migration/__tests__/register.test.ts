import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { applySetupPlan } from '../apply.js';
import { ownerScopedPath } from '../../dataOwnerPath.js';
import { answerSetupWindow, installSetupHostApply } from '../setupWindowCore.js';
import { SETUP_HOST_EXECUTION_CHANNEL, SETUP_HOST_EXECUTION_SELECTION } from '../setupWindowHandoffCore.js';
import { buildSetupPlan } from '../plan.js';
import { createHostSetupSkillPorts } from '../setupHostSkillPortsCore.js';
import { planInputs, snapshot } from './fixtures.js';
import type { BrowserWindow } from 'electron';
import type { PersistedSetupMigrationState, SetupMigrationServiceDeps } from '../service.js';
import { SETUP_MIGRATION_IPC, type SetupMigrationApplyResponse, type SetupMigrationChecklistItem } from '../../../shared/setupMigration.js';
import {
  DeviceLinkError,
  SETUP_TRANSFER_CHANNEL,
  SETUP_TRANSFER_SKILLS_VERSION,
  type SetupTransferRequest,
} from '@cindy/device-link';
import { DeviceLinkReadinessError } from '../../device-link/backgroundLink.js';

const h = vi.hoisted(() => {
  const blocked = vi.fn((): never => { throw new Error('unexpected host boundary in register test'); });
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  log.child.mockReturnValue(log);
  const remoteBackgroundInvoke = vi.fn<
    (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>
  >(async () => blocked());
  return {
    applyWindowRequest: vi.fn(),
    reserveHostPlan: vi.fn(),
    seal: vi.fn(async () => ({ offer: 'offer', token: 'token' })),
    blocked, log, ipcHandle: vi.fn(), snapshotHandler: vi.fn(), transferHandler: vi.fn(),
    remoteBackgroundInvoke,
    scanAllSkills: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => {
      throw new Error('unexpected Skill scan in register test');
    }),
    oldBearer: vi.fn(() => 'fake-orphaned-old-bearer'),
    botImConnections: vi.fn<() => Array<{ channel: string }>>(() => []),
    officialImChannels: vi.fn<() => string[]>(() => []),
    imSecretsReadResult: vi.fn<(key: string) => { kind: string }>(() => ({ kind: 'missing' })),
    genericOAuth: vi.fn<(id: string) => boolean>(() => false),
    grokOAuth: vi.fn<(id: string) => boolean>(() => false),
    deviceLinkSettings: vi.fn(() => ({ remoteControlEnabled: false, remoteDesktopEnabled: false, keepAwake: false })),
    ghosts: vi.fn<() => Array<{ manifest: { id: string; name: string; version: string }; namespace: string | null; enabled: boolean }>>(() => []),
    sshHost: vi.fn<(id: string) => { getStatus(): string } | undefined>(() => undefined),
    marketListSources: vi.fn<() => Promise<Array<{ name: string }>>>(async () => []),
    builtinToolsList: vi.fn<() => Promise<Array<{ id: string; effectiveEnabled: boolean }>>>(async () => []),
    customProviders: vi.fn<() => Promise<Array<Record<string, unknown>>>>(async () => []),
    customMcpServers: vi.fn<() => Promise<Array<{ id: string; name: string; transport: 'http' | 'sse'; url: string; headers: Record<string, string>; headersUnreadable?: boolean }>>>(async () => []),
    desktopProviders: vi.fn<() => Promise<Array<{ id: string; name: string; source: 'builtin' | 'custom'; auth?: { method: string }; connected: boolean }>>>(async () => []),
    marketSnapshot: vi.fn<() => Promise<{ items: Array<{ ghostId: string; defaultInstall?: boolean }>; unavailableReason: string | null }>>(async () => ({ items: [], unavailableReason: null })),
    activeCatalog: vi.fn(() => ({ providers: [] })),
    transferSourceDeps: undefined as Record<string, unknown> | undefined,
    deps: undefined as SetupMigrationServiceDeps | undefined,
    normalize: undefined as ((raw: unknown) => PersistedSetupMigrationState) | undefined,
    disk: '',
    cache: null as { disk: string; value: PersistedSetupMigrationState } | null,
    instance: null as object | null,
    firstRunGuide: vi.fn(async () => ({ show: true, migration: true, legacyMigrated: false })),
    mainContents: {},
    appSession: { dataOwnerId: 'owner-a' as string | null, generation: 12 },
    boundaryPending: false,
    accountState: { generation: 7, boundaryPending: false },
    assertTrustedRenderer: vi.fn(),
  };
});

vi.mock('electron', () => ({ app: { getPath: () => '/profile' }, BrowserWindow: { getAllWindows: h.blocked }, ipcMain: { handle: h.ipcHandle } }));
vi.mock('../../maker-host/override-settings-file.js', () => ({
  createOverrideSettingsFile: (options: { label: string; defaults: PersistedSetupMigrationState; normalize(raw: unknown): PersistedSetupMigrationState }) => {
    if (options.label !== 'setup-migration') throw new Error('unexpected settings store');
    h.normalize = options.normalize;
    const load = () => options.normalize(JSON.parse(h.disk || JSON.stringify(options.defaults)));
    const read = () => (h.cache ??= { disk: h.disk, value: load() }).value;
    return {
      read,
      invalidateIfChanged: () => {
        if (h.cache && h.cache.disk !== h.disk) h.cache = null;
      },
      writePatchAtomic: async (patch: Partial<PersistedSetupMigrationState>) => {
        h.disk = JSON.stringify(options.normalize({ ...read(), ...patch }));
        h.cache = { disk: h.disk, value: load() };
      },
    };
  },
}));
vi.mock('../service.js', () => ({
  createSetupMigrationService: (deps: SetupMigrationServiceDeps) => {
    h.deps = deps;
    return { firstRunGuide: h.firstRunGuide, applyWindowRequest: h.applyWindowRequest, reserveHostPlan: h.reserveHostPlan };
  },
}));
vi.mock('../../secrets/providerSecretStore.js', () => ({
  readCustomMcpToken: () => 'guarded-uncommitted-token',
  readCustomMcpTokenCommitted: h.oldBearer,
  getProviderSecretStore: () => ({ has: () => false, get: () => null, set: () => true }),
  providerSecretSavedForSetup: () => false,
  readCustomProviderKey: () => null,
}));
vi.mock('../../logger.js', () => ({ createLogger: () => h.log }));
vi.mock('../../maker-host/logger-adapter.js', () => ({ desktopMakerLogger: h.log }));
vi.mock('../settingsGroups.js', () => ({ SETUP_SETTINGS_GROUPS: [] }));
vi.mock('../rendererPrefsHost.js', () => ({ registerSetupMigrationRendererHost: () => ({ read: h.blocked }) }));
vi.mock('../../device-link/dispatch.desktop.js', () => ({
  setSetupSnapshotRemoteHandler: h.snapshotHandler, setSetupTransferRemoteHandler: h.transferHandler,
}));
vi.mock('../transfer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../transfer.js')>();
  return {
    createSetupTransferSource: (deps: Record<string, unknown>) => {
      h.transferSourceDeps = deps;
      return h.blocked;
    },
    requestSetupTransfer: actual.requestSetupTransfer,
  };
});

vi.mock('../../appSessionState.js', () => ({
  onAppSessionInvalidated: vi.fn(),
  activeOwnerScopeKey: () => 'owner-a',
  getActiveAppSession: () => h.appSession,
  isAppSessionBoundaryPending: () => h.boundaryPending,
  ownerScopedUserDataPath: () => ownerScopedPath('/profile', 'owner-a'),
}));
vi.mock('../../cindy-brain/index.js', () => ({
  createWindowGhostInstallConsentPrompt: () => h.blocked,
  getGhostManager: () => ({ list: h.ghosts }),
  getGhostSetupAssessment: h.blocked,
  hasAllGhostUserSecretsForSetup: h.blocked,
  readGhostUserSecretsForSetup: h.blocked,
  hasGhostUserSecretsForSetup: h.blocked,
  setGhostEnabledForUser: h.blocked,
  storeGhostUserSecretsForSetup: h.blocked,
}));
vi.mock('../../device-link/index.js', () => ({ remoteBackgroundInvoke: h.remoteBackgroundInvoke }));
vi.mock('../../instance-runtime/config.js', () => ({ getInstanceConfig: () => h.instance }));
vi.mock('../../device-link/ipc.js', () => ({ defaultDeps: h.blocked, handleListDevices: h.blocked }));
vi.mock('../../device-link/settings-store.desktop.js', () => ({ readDeviceLinkSettings: h.deviceLinkSettings }));
vi.mock('../../hook-control/ipc.js', () => ({ readConfiguredOfficialImChannelsForSetup: h.officialImChannels }));
vi.mock('../../im/ownerScopedStorage.js', () => ({ ownerScopedImSecrets: { readResult: h.imSecretsReadResult } }));
vi.mock('../../im/shared/botImConnectionStore.js', () => ({ listBotImConnections: h.botImConnections }));
vi.mock('../../maker-host/active-catalog.js', () => ({ getActiveCatalog: h.activeCatalog }));
vi.mock('../../maker-host/custom-mcp-store.desktop.js', () => ({ listCustomMcpNamesForSetup: h.blocked, listCustomMcpServers: () => h.customMcpServers() }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({ listProviders: h.desktopProviders }),
}));
vi.mock('../../maker-host/custom-provider-header-secrets.js', () => ({ hydrateCustomProviderHeaders: (config: unknown) => config }));
vi.mock('../../maker-host/custom-provider-store.js', () => ({ listCustomProviders: h.customProviders }));
vi.mock('../../maker-host/generic-oauth.desktop.js', () => ({ hasGenericOAuthLogin: h.genericOAuth }));
vi.mock('../../maker-host/grok-oauth-login.desktop.js', () => ({ hasGrokOAuthLogin: h.grokOAuth }));
vi.mock('../../maker-ipc/mcpHandlers.js', () => ({ createCustomMcpServerForSetup: h.blocked }));
vi.mock('../../maker-ipc/providerHandlers.js', () => ({ createCustomProviderFromMain: h.blocked }));
vi.mock('../../maker-host/index.js', () => ({ getPluginRegistry: () => ({ listPlugins: h.builtinToolsList }) }));
vi.mock('../../plugin-market/service.js', () => ({
  getPluginMarketService: () => ({ listSources: h.marketListSources, snapshot: h.marketSnapshot }),
}));
vi.mock('../../remote-ssh/index.js', () => ({ getRemoteSshPool: () => ({ get: h.sshHost }), getRemoteSshPoolHydrated: async () => ({ list: () => [] }) }));
vi.mock('../../remote-ssh/ssh-keys.js', () => ({ generateNewKey: h.blocked }));
vi.mock('../../remote-ssh/setupMigrationSsh.js', () => ({ addAndCheckSetupSshHost: h.blocked, authorizeSetupSshKey: h.blocked, listSetupSshHosts: h.blocked, localSshHostIds: h.blocked }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: h.assertTrustedRenderer }));
vi.mock('../../skillhub/activationPreferences.js', () => ({ setCindySkillEnabled: h.blocked }));
vi.mock('../../skillhub/importLocalSkill.desktop.js', () => ({
  currentLocalSkillImportIdentity: () => ({ userId: 'user-a', dataOwnerId: 'owner-a' }),
  importLocalSkill: h.blocked,
  inspectLocalSkill: h.blocked,
}));
vi.mock('../../skillhub/installService.desktop.js', () => ({ install: h.blocked }));
vi.mock('../../skillhub/installLock.js', () => ({ tryAcquireSkillInstallLock: h.blocked, getSkillInstallLockOwner: () => null }));
vi.mock('../../skillhub/scanner.js', () => ({ scanAllSkills: h.scanAllSkills }));
vi.mock('../../skillhub/zipPacker.js', () => ({ pack: h.blocked }));
vi.mock('../../utils/ipcValidate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/ipcValidate.js')>();
  return { throwIpcError: actual.throwIpcError };
});
vi.mock('../setupApplyWriterCore.js', () => ({
  createSetupApplyFence: () => ({
    admit: (work: () => Promise<unknown>) => work(),
    seal: h.seal,
    settled: vi.fn(),
  }),
}));
vi.mock('../../product-token-usage/revocationCore.js', () => ({
  captureProfileDirectory: () => ({ identity: 'profile-identity' }),
}));
vi.mock('../transferPrompt.js', () => ({ confirmSetupTransfer: h.blocked }));


function deps(): SetupMigrationServiceDeps {
  if (!h.deps) throw new Error('real register did not construct the service dependencies');
  return h.deps;
}
function normalize(raw: unknown): PersistedSetupMigrationState {
  if (!h.normalize) throw new Error('real register did not supply its normalizer');
  return h.normalize(raw);
}
const item = (overrides: Partial<SetupMigrationChecklistItem> = {}): SetupMigrationChecklistItem => ({
  id: 'mcp-token:docs', kind: 'mcp-token', label: 'Docs', ref: 'docs', ...overrides,
});
const stateWith = (checklist: unknown[]) => ({
  suggestionDismissed: false,
  lastRun: { sourceName: 'Old computer', finishedAt: 1, checklist },
});

beforeAll(async () => {
  const { registerSetupMigration } = await import('../register.js');
  registerSetupMigration({
    getMaker: h.blocked,
    getManagedSkillRoots: h.blocked,
    getBuiltInSkills: h.blocked,
    getMainWindow: () => ({ webContents: h.mainContents } as BrowserWindow),
    getLegacyMigrated: h.blocked, getAccountState: () => h.accountState,
  });
  expect(h.normalize).toBeTypeOf('function');
  expect(h.deps).toBeDefined();
  expect(h.snapshotHandler).toHaveBeenCalledTimes(1);
  expect(h.transferHandler).toHaveBeenCalledTimes(1);
  expect(h.ipcHandle).toHaveBeenCalledTimes(7);
  expect(h.blocked).not.toHaveBeenCalled();
});
beforeEach(() => {
  h.disk = '';
  h.cache = null;
  h.oldBearer.mockClear();
  h.blocked.mockClear();
  h.remoteBackgroundInvoke.mockReset();
  h.remoteBackgroundInvoke.mockImplementation(async () => h.blocked());
});

describe('real setup-migration registration callbacks', () => {
  it.each([false, true])('declines a guide requested by an earlier window generation (pendingOnly %s)', async (pendingOnly) => {
    const handle = h.ipcHandle.mock.calls.find(([channel]) => channel === SETUP_MIGRATION_IPC.FIRST_RUN_GUIDE)?.[1];
    const before = h.disk;
    const sender = { id: 1, mainFrame: {}, isDestroyed: () => false, on: vi.fn() };
    h.firstRunGuide.mockClear();
    for (const dataOwnerGeneration of [6, h.appSession.generation]) {
      expect(await handle({ sender }, { dataOwnerGeneration, pendingOnly })).toMatchObject({ show: false });
    }
    h.accountState.boundaryPending = true;
    expect(await handle({ sender }, { dataOwnerGeneration: 7, pendingOnly })).toMatchObject({ show: false });
    h.accountState.boundaryPending = false;
    expect(h.firstRunGuide).not.toHaveBeenCalled();
    expect(h.disk).toBe(before);
    expect(await handle({ sender }, { dataOwnerGeneration: 7, pendingOnly })).toMatchObject({ show: true });
    expect(h.firstRunGuide).toHaveBeenCalledTimes(1);
  });

  it('gives the Host window entry the same account generation', async () => {
    const { registerSetupMigration } = await import('../register.js');
    const { invokeSetupWindow } = await import('../setupWindowCore.js');
    registerSetupMigration({
      hostClient: true, getMaker: h.blocked, getManagedSkillRoots: h.blocked, getBuiltInSkills: h.blocked,
      getMainWindow: h.blocked, getLegacyMigrated: h.blocked, getAccountState: () => h.accountState,
    });
    const frame = { isDestroyed: () => false, detached: false, parent: null };
    const sender = { id: 1, mainFrame: frame, isDestroyed: () => false, on: vi.fn() };
    const send = vi.fn(async () => ({}));
    const ask = (dataOwnerGeneration: number) => invokeSetupWindow(
      { sender, senderFrame: frame } as never, { id: 'document', signal: new AbortController().signal },
      SETUP_MIGRATION_IPC.FIRST_RUN_GUIDE, [{ dataOwnerGeneration }], send);

    await expect(ask(6)).resolves.toMatchObject({ show: false });
    expect(send).not.toHaveBeenCalled();
    await expect(ask(7)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('returns reload navigation once, only to the same trusted window and auth generation', () => {
    const handle = h.ipcHandle.mock.calls.find(([channel]) => channel === SETUP_MIGRATION_IPC.RELOAD_RESUME)?.[1];
    const event = { sender: h.mainContents };
    const intent = { action: 'open-item', itemId: 'mcp-token:docs' };
    expect(handle(event, 12, { ...intent, ownerId: 'must-not-be-forwarded', url: 'discard-me' })).toBeNull();
    expect(h.assertTrustedRenderer).toHaveBeenCalledWith(event);
    expect(handle({ sender: {} }, 12)).toBeNull();
    expect(handle(event, 12)).toEqual(intent);
    expect(handle(event, 12)).toBeNull();
    for (const dataOwnerId of ['owner-a', 'owner-b']) {
      handle(event, 12, intent);
      h.appSession = { dataOwnerId, generation: 13 };
      try {
        expect(handle(event, 12, intent)).toBeNull();
        expect(handle(event, 13)).toBeNull();
      } finally {
        h.appSession = { dataOwnerId: 'owner-a', generation: 12 };
      }
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      handle(event, 12, intent);
      clock.mockReturnValue(30_999);
      expect(handle(event, 12)).toEqual(intent);
      clock.mockReturnValue(1000);
      handle(event, 12, intent);
      clock.mockReturnValue(31_000);
      expect(handle(event, 12)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });
  it('rejects ineligible reload intent writes and preserves saved navigation through rejected reads', () => {
    const handle = h.ipcHandle.mock.calls.find(([channel]) => channel === SETUP_MIGRATION_IPC.RELOAD_RESUME)?.[1];
    const reloadResume = (sender: object, generation: number, resume?: unknown) => handle({ sender }, generation, resume);
    const main = h.mainContents;
    const other = {};
    const intent = { action: 'walkthrough', itemIds: ['mcp-token:docs'] };
    const withSessionState = (session: typeof h.appSession, pending: boolean, run: () => void) => {
      const saved = [h.appSession, h.boundaryPending] as const;
      [h.appSession, h.boundaryPending] = [session, pending];
      try { run(); } finally { [h.appSession, h.boundaryPending] = saved; }
    };
    expect(reloadResume(other, 12, intent)).toBeNull();
    expect(reloadResume(main, 12)).toBeNull();
    const signedOut = { dataOwnerId: null, generation: 12 };
    withSessionState(signedOut, false, () => expect(reloadResume(main, 12, intent)).toBeNull());
    expect(reloadResume(main, 12)).toBeNull();
    withSessionState(h.appSession, true, () => expect(reloadResume(main, 12, intent)).toBeNull());
    expect(reloadResume(main, 12)).toBeNull();
    reloadResume(main, 12, intent);
    withSessionState(signedOut, false, () => expect(reloadResume(main, 12)).toBeNull());
    withSessionState(h.appSession, true, () => expect(reloadResume(main, 12)).toBeNull());
    expect(reloadResume(main, 12)).toEqual(intent);
  });
  it('retains the copied flag through actual normalization and fake disk round trips', async () => {
    const normalized = normalize(stateWith([item({ mcpCredentialsCopied: true })]));
    await deps().writeState(normalized);
    const first = deps().readState();
    expect(first.lastRun?.checklist[0]).toEqual(item({ mcpCredentialsCopied: true }));
    h.disk = JSON.stringify(JSON.parse(h.disk));
    const second = deps().readState();
    expect(second).toEqual(first);
    expect(deps().checklistItemDone(second.lastRun!.checklist[0])).toBe(true);
    expect(h.oldBearer).not.toHaveBeenCalled();
    expect(h.blocked).not.toHaveBeenCalled();
  });

  it('reads checklist completion and dismissal written to the state file by the Host process', async () => {
    const computer = item({ id: 'computer-use:computer', kind: 'computer-use', label: 'Computer', ref: 'computer' });
    const remote = item({ id: 'remote-desktop', kind: 'remote-desktop', label: 'Remote desktop', ref: undefined });
    await deps().writeState(normalize(stateWith([computer, remote])));
    expect(deps().readState().lastRun!.checklist.map((entry) => entry.done === true)).toEqual([false, false]);

    h.disk = JSON.stringify(stateWith([{ ...computer, done: true }, remote]));
    expect(deps().readState().lastRun!.checklist.map((entry) => entry.done === true)).toEqual([true, false]);

    h.disk = JSON.stringify({ lastRun: null, suggestionDismissed: true, pendingMigrationOffer: false });
    expect(deps().readState()).toEqual({ lastRun: null, suggestionDismissed: true });
  });

  it.each([undefined, false, 'true', 1, null])('drops malformed copy flags without inventing completion: %j', (flag) => {
    const normalized = normalize(stateWith([{ ...item(), mcpCredentialsCopied: flag }]));
    const pending = normalized.lastRun!.checklist[0];
    expect(Object.hasOwn(pending, 'mcpCredentialsCopied')).toBe(false);
    expect(deps().checklistItemDone(pending)).toBe(false);
    expect(h.oldBearer).not.toHaveBeenCalled();
  });

  it.each(['plugin-setup', 'provider-key', 'ssh-host'] as const)('does not retain an MCP-only flag on %s', (kind) => {
    const normalized = normalize(stateWith([item({ kind, mcpCredentialsCopied: true })]));
    expect(Object.hasOwn(normalized.lastRun!.checklist[0], 'mcpCredentialsCopied')).toBe(false);
  });

  it('never reads an orphan old bearer to complete a failed current copy with no flag', async () => {
    const pending = normalize(stateWith([item()]));
    await deps().writeState(pending);
    const restored = deps().readState().lastRun!.checklist[0];
    expect(deps().checklistItemDone(restored)).toBe(false);
    expect(restored.done).not.toBe(true);
    expect(h.oldBearer).not.toHaveBeenCalled();
    expect(h.blocked).not.toHaveBeenCalled();
  });

  it('does not suggest a migration on a managed cloud instance', async () => {
    h.instance = {};
    try {
      await expect(deps().looksNew()).resolves.toBe(false);
      expect(h.blocked).not.toHaveBeenCalled();
    } finally {
      h.instance = null;
    }
  });

  it('keeps old/manual done on disk even when no new-copy flag is available', async () => {
    await deps().writeState(normalize(stateWith([item({ done: true })])));
    const restored = deps().readState().lastRun!.checklist[0];
    expect(restored.done).toBe(true);
    expect(restored.mcpCredentialsCopied).toBeUndefined();
    expect(h.oldBearer).not.toHaveBeenCalled();
    expect(h.blocked).not.toHaveBeenCalled();
  });

  it('retains providerConnectionCopied and sshAddedUnverified only on their respective kinds and checks live status', async () => {
    const conn = normalize(stateWith([{ id: 'provider-connection:gw', kind: 'provider-connection', label: 'GW', ref: 'gw', providerConnectionCopied: true }])).lastRun!.checklist[0];
    expect(conn.providerConnectionCopied).toBe(true);
    expect(deps().checklistItemDone(conn)).toBe(true);
    expect(deps().checklistItemDone({ id: 'provider-connection:gw', kind: 'provider-connection', label: 'GW', ref: 'gw' })).toBeNull();
    const wrong = normalize(stateWith([{ ...item(), providerConnectionCopied: true, sshAddedUnverified: true }])).lastRun!.checklist[0];
    expect(wrong.providerConnectionCopied).toBeUndefined();
    expect(wrong.sshAddedUnverified).toBeUndefined();

    const sshUnverified = normalize(stateWith([{ id: 'ssh-host:box', kind: 'ssh-host', label: 'Box', ref: 'box', sshAddedUnverified: true }])).lastRun!.checklist[0];
    expect(sshUnverified.sshAddedUnverified).toBe(true);
    h.sshHost.mockReturnValue({ getStatus: () => 'disconnected' });
    expect(deps().checklistItemDone(sshUnverified)).toBe(false);
    h.sshHost.mockReturnValue({ getStatus: () => 'ready' });
    expect(deps().checklistItemDone(sshUnverified)).toBe(true);
    h.sshHost.mockReturnValue(undefined);
  });

  it('auto-detects provider-sign-in, remote-desktop, unified IM channels, plugin-manual, market-source, skill-manual, and computer-use', async () => {
    h.genericOAuth.mockImplementation((id) => id === 'acme');
    expect(deps().checklistItemDone({ id: 'provider-sign-in:acme', kind: 'provider-sign-in', label: 'Acme', ref: 'acme' })).toBe(true);
    await expect(deps().checklistItemDone({ id: 'provider-sign-in:other', kind: 'provider-sign-in', label: 'Other', ref: 'other' })).resolves.toBeNull();

    h.deviceLinkSettings.mockReturnValue({ remoteControlEnabled: true, remoteDesktopEnabled: true, keepAwake: false });
    expect(deps().checklistItemDone({ id: 'remote-desktop', kind: 'remote-desktop', label: '' })).toBe(true);

    h.botImConnections.mockReturnValue([{ channel: 'feishu' }, { channel: 'imessage' }]);
    h.officialImChannels.mockReturnValue(['slack']);
    expect(await deps().source.readHints()).toMatchObject({ imChannels: ['feishu', 'imessage', 'slack'] });
    expect(deps().checklistItemDone({ id: 'im-channel:slack', kind: 'im-channel', label: 'slack', ref: 'slack' })).toBe(true);
    expect(deps().checklistItemDone({ id: 'im-channel:feishu', kind: 'im-channel', label: 'feishu', ref: 'feishu' })).toBe(true);
    expect(deps().checklistItemDone({ id: 'im-channel:discord', kind: 'im-channel', label: 'discord', ref: 'discord' })).toBe(false);

    h.ghosts.mockReturnValue([{ manifest: { id: 'local-tool', name: 'Local', version: '1.0.0' }, namespace: null, enabled: true }]);
    expect(deps().checklistItemDone({ id: 'plugin-manual:x', kind: 'plugin-manual', label: 'Local', ref: 'local-tool' })).toBe(true);

    h.marketListSources.mockResolvedValue([{ name: 'Team Market' }]);
    await expect(deps().checklistItemDone({ id: 'market-source:Team Market', kind: 'market-source', label: 'Team Market' })).resolves.toBe(true);

    h.builtinToolsList.mockResolvedValue([
      { id: 'computer', effectiveEnabled: true },
      { id: 'android', effectiveEnabled: true },
    ]);
    await expect(deps().checklistItemDone({ id: 'computer-use', kind: 'computer-use', label: 'computer', ref: 'computer' })).resolves.toBe(true);
    await expect(deps().checklistItemDone({ id: 'android-automation', kind: 'android-automation', label: 'android', ref: 'android' })).resolves.toBe(true);

    h.desktopProviders.mockResolvedValue([
      { id: 'xd', name: 'Cindy AI', source: 'builtin', auth: { method: 'managed' }, connected: true },
      { id: 'anthropic', name: 'Claude', source: 'builtin', auth: { method: 'oauth' }, connected: true },
      { id: 'openai', name: 'OpenAI', source: 'builtin', auth: { method: 'oauth' }, connected: false },
    ]);
    expect(await deps().source.readHints()).toMatchObject({
      builtinOAuthProviders: [{ id: 'anthropic', name: 'Claude' }],
    });
    expect(await deps().connectedBuiltinOAuthIds!()).toEqual(new Set(['anthropic']));
    await expect(
      deps().checklistItemDone({ id: 'provider-sign-in:anthropic', kind: 'provider-sign-in', label: 'Claude', ref: 'anthropic' }),
    ).resolves.toBe(true);
    await expect(
      deps().checklistItemDone({ id: 'provider-sign-in:openai', kind: 'provider-sign-in', label: 'OpenAI', ref: 'openai' }),
    ).resolves.toBeNull();
    h.desktopProviders.mockResolvedValue([]);

    const withPending = normalize({ suggestionDismissed: true, pendingMigrationOffer: true, lastRun: null });
    expect(withPending.pendingMigrationOffer).toBe(true);
    const withoutPending = normalize({ suggestionDismissed: true, pendingMigrationOffer: 'yes', lastRun: null });
    expect(withoutPending.pendingMigrationOffer).toBeUndefined();
    const priorRun = { sourceName: 'Old computer', finishedAt: 1, checklist: [] };
    expect(normalize({ lastRun: { ...priorRun, sourceDeviceId: 'old-id' } }).lastRun).toEqual({
      ...priorRun, sourceDeviceId: 'old-id',
    });
    expect(normalize({ lastRun: { ...priorRun, sourceDeviceId: '' } }).lastRun).toEqual(priorRun);

    h.ghosts.mockReturnValue([{ manifest: { id: 'cindy-web-search', name: 'Web Search', version: '1.0.0' }, namespace: null, enabled: true }]);
    h.customProviders.mockResolvedValue([]);
    h.marketSnapshot.mockResolvedValueOnce({ items: [], unavailableReason: 'offline' });
    await expect(deps().looksNew()).resolves.toBe(true);
    h.marketSnapshot.mockResolvedValueOnce({ items: [{ ghostId: 'cindy-web-search', defaultInstall: false }], unavailableReason: null });
    await expect(deps().looksNew()).resolves.toBe(false);
    h.ghosts.mockReturnValue([]);
  });

  it('includes auth.method === none providers in transfer secret/URL collection while excluding oauth', async () => {
    h.customProviders.mockResolvedValue([
      { id: 'gw', name: 'Gateway', auth: { method: 'none' }, runtimes: { codex: { baseUrl: 'https://gw.example.com?key=k' } } },
      { id: 'oauth-one', name: 'OAuth Provider', auth: { method: 'oauth' }, runtimes: {} },
    ]);
    const describeSecrets = h.transferSourceDeps!.describeSecrets as (req: unknown) => Promise<string[]>;
    const collectSecrets = h.transferSourceDeps!.collectSecrets as (req: unknown) => Promise<{ providers: Array<{ id: string }> }>;
    const req = { providers: ['gw', 'oauth-one'], mcpServers: [], builtinKeys: [], plugins: [] };
    expect(await describeSecrets(req)).toEqual(['Gateway']);
    const bundle = await collectSecrets(req);
    expect(bundle.providers.map((p) => p.id)).toEqual(['gw']);
  });

  it('collects MCP tokens from the committed reader', async () => {
    h.customMcpServers.mockResolvedValueOnce([
      { id: 'mcp-1', name: 'MCP', transport: 'http', url: 'https://new.example.com/mcp', headers: {} },
    ]);
    const collectSecrets = h.transferSourceDeps!.collectSecrets as (req: unknown) => Promise<{
      mcpServers: Array<{ id: string; url: string; headers: Record<string, string>; token: string | null }>;
    }>;
    const bundle = await collectSecrets({ providers: [], mcpServers: ['mcp-1'], builtinKeys: [], plugins: [] });
    expect(bundle.mcpServers).toEqual([
      { id: 'mcp-1', url: 'https://new.example.com/mcp', headers: {}, token: 'fake-orphaned-old-bearer' },
    ]);
  });
});

describe('setup migration transfer boundary', () => {
  const secrets = { providers: ['or'], mcpServers: [], builtinKeys: [], plugins: [] };
  const successReply = (request: SetupTransferRequest) => {
    if (request.action === 'caps') return { ok: true, result: { setupTransfer: SETUP_TRANSFER_SKILLS_VERSION } };
    if (request.action === 'transfer') {
      return {
        ok: true,
        result: { publicKey: null, sealed: null, ssh: null, skills: [{ name: 'notes', outcome: 'approved' }] },
      };
    }
    throw new Error(`unexpected transfer action ${request.action}`);
  };
  const localReadiness = () =>
    new DeviceLinkReadinessError(new DeviceLinkError('NOT_CONNECTED', 'device-link client not initialized'));
  const peerClosed = () => new DeviceLinkError('NOT_CONNECTED', 'control link closed by peer');

  it.each(['caps', 'transfer', 'skill-chunk'] as const)(
    'reports a local readiness failure during %s as a local connection error',
    async (action) => {
      h.remoteBackgroundInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        expect(channel).toBe(SETUP_TRANSFER_CHANNEL);
        const request = args[0] as SetupTransferRequest;
        if (request.action === action) throw localReadiness();
        return successReply(request);
      });
      const transfer = deps().transfer('dev-old').transfer;
      if (action === 'skill-chunk') {
        const outcome = await transfer({ secrets: null, ssh: null, skills: ['notes'], onCode: () => {} });
        await expect(outcome.fetchSkillArchive!('notes')).rejects.toThrow('SETUP_LOCAL_CONNECTION_UNAVAILABLE');
      } else {
        await expect(transfer({ secrets, ssh: null, onCode: () => {} })).rejects.toThrow(
          'SETUP_LOCAL_CONNECTION_UNAVAILABLE',
        );
      }
    },
  );

  it.each(['caps', 'transfer', 'skill-chunk'] as const)(
    'does not report a peer link close during %s as a local connection error',
    async (action) => {
      h.remoteBackgroundInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        expect(channel).toBe(SETUP_TRANSFER_CHANNEL);
        const request = args[0] as SetupTransferRequest;
        if (request.action === action) throw peerClosed();
        return successReply(request);
      });
      const transfer = deps().transfer('dev-old').transfer;
      if (action === 'skill-chunk') {
        const outcome = await transfer({ secrets: null, ssh: null, skills: ['notes'], onCode: () => {} });
        await expect(outcome.fetchSkillArchive!('notes')).rejects.toThrow('SKILL_TRANSFER_FAILED');
      } else {
        await expect(transfer({ secrets, ssh: null, onCode: () => {} })).rejects.toThrow('SETUP_SOURCE_UNAVAILABLE');
      }
    },
  );
});

function hostSetupSkillHarness() {
  const state = {
    owner: { dataOwnerId: 'owner-a' as string | null, ownerGeneration: 12 },
    boundary: false,
    ownerBoundary: false,
    trusted: true,
    destroyed: false,
  };
  const controller = new AbortController();
  const document = { id: 'migration-document', signal: controller.signal };
  const window = { isDestroyed: () => state.destroyed } as unknown as BrowserWindow;
  const invoke = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ success: true }));
  const ports = createHostSetupSkillPorts({
    findEntry: channel => ({ channel } as never),
    readWindow: () => window,
    isTrustedWindow: () => state.trusted && !state.destroyed,
    readDocument: () => document,
    readOwner: () => state.owner,
    boundaryPending: () => state.boundary,
    ownerBoundaryPending: () => state.ownerBoundary,
    matchesOwner: (expected, actual) => expected.dataOwnerId === actual.dataOwnerId &&
      expected.ownerGeneration === actual.ownerGeneration,
    invoke: (entry, args, doc) => invoke(entry.channel, args, doc),
  });
  return { state, controller, document, window, invoke, ports };
}

function scannedHostSkill({
  name, absolutePath, enabled = true, catalogScope = 'market', version = '1.0.0',
}: {
  name: string;
  absolutePath: string;
  enabled?: boolean;
  catalogScope?: 'market' | 'team' | null;
  version?: string | null;
}) {
  return {
    scope: 'global', kind: 'skill', name, absolutePath, cindyEnabled: enabled,
    builtIn: false, managedByPlugin: false, registrySkillName: name,
    registryEntry: { version, catalogScope, origin: 'installed' },
  };
}

async function invokeSkillMigration({
  reply, maxVersion, scanHostSkills: providedScan, installHostSkill, setHostSkillEnabled,
  enabledOnSource = true, expectedScans = 1,
}: {
  reply?: unknown;
  maxVersion: number;
  scanHostSkills?: ReturnType<typeof vi.fn>;
  installHostSkill?: (name: string, catalogScope: 'market' | 'team' | null) => Promise<{ absolutePath: string }>;
  setHostSkillEnabled?: (absolutePath: string, enabled: boolean) => Promise<void>;
  enabledOnSource?: boolean;
  expectedScans?: number;
}) {
  const scanHostSkills = providedScan ?? vi.fn(async () => reply);
  const { registerSetupMigration } = await import('../register.js');
  registerSetupMigration({
    hostClient: true, scanHostSkills, installHostSkill, setHostSkillEnabled, getMaker: h.blocked,
    getManagedSkillRoots: h.blocked, getBuiltInSkills: h.blocked, prepareSharedSkills: h.blocked,
    getMainWindow: h.blocked, getLegacyMigrated: h.blocked, getAccountState: () => h.accountState,
  });
  const values = { workerSoftLimit: 7 };
  const source = snapshot({
    skills: [{ name: 'notes', version: '1.0.0', catalogScope: 'market', origin: 'installed', enabled: enabledOnSource }],
    settings: [{ id: 'collaboration', values }],
  });
  let softLimit = 5;
  const applyPatch = vi.fn(async (edit: (customized: Record<string, unknown>) => Record<string, unknown>) => {
    const patch = edit({});
    if (typeof patch.workerSoftLimit !== 'number') return false;
    softLimit = patch.workerSoftLimit;
    return true;
  });
  const plan = buildSetupPlan(planInputs({
    snapshot: source, settings: [{ id: 'collaboration', customized: {} }],
  }));
  const keys = ['skill:notes', 'settings:collaboration'];
  const request = { planId: plan.planId, keys, approvedPluginKeys: [] };
  const hosted = { ...request, deviceId: plan.source.deviceId, name: plan.source.name, snapshot: source,
    transferKeys: [], continues: false };
  const settle = vi.fn();
  h.reserveHostPlan.mockReturnValueOnce({
    request: hosted, settle, check: vi.fn(), deferToDesktop: vi.fn(),
  });
  h.applyWindowRequest.mockClear();
  h.applyWindowRequest.mockImplementationOnce((_raw, _senderId, _consent, emit) => applySetupPlan(
    { plan, snapshot: source, keys: new Set(keys), approvedPluginKeys: new Set(), emit },
    { ...deps().apply, settingsGroup: () => ({ applyPatch, readCustomized: () => ({}) }), assertCurrent: vi.fn(), windowPrompt: h.blocked },
  ));
  h.seal.mockClear();
  const document = { id: 'migration-document', signal: new AbortController().signal };
  const outcomes = keys.map(key => ({ key, outcome: 'done' as const }));
  installSetupHostApply({
    instance: 'host-instance', document: () => document,
    async call(_document, { ticket }) {
      const ask = (action: string, fields: Record<string, unknown>) => answerSetupWindow({
        action, channel: SETUP_HOST_EXECUTION_CHANNEL, ticket, document: document.id, deviceId: hosted.deviceId, ...fields,
      }, document.signal);
      const capability = await ask('capabilities', { maxVersion }) as { setupHostExecution: number };
      if (capability.setupHostExecution > maxVersion) throw new Error('Unsupported migration execution protocol');
      const handoff = await ask('handoff', {
        planId: plan.planId, version: capability.setupHostExecution, selection: SETUP_HOST_EXECUTION_SELECTION,
        root: ownerScopedPath('/profile', 'owner-a'), profile: 'profile-identity',
      });
      expect(handoff).toMatchObject({ keys, offer: 'offer' });
      await ask('finished', { offer: 'offer', planId: plan.planId, results: outcomes });
      return { results: outcomes, handledKeys: keys };
    },
  });
  const frame = { parent: null, detached: false, isDestroyed: () => false };
  const caller = { id: 1, mainFrame: frame, isDestroyed: () => false, send: vi.fn() };
  const handle = h.ipcHandle.mock.calls.filter(([channel]) => channel === SETUP_MIGRATION_IPC.APPLY).at(-1)![1];
  try {
    const result: SetupMigrationApplyResponse = await handle({ sender: caller, senderFrame: frame }, request);
    const fallback = maxVersion === 2;
    expect(settle).toHaveBeenCalledWith(...(fallback ? [false] : [true, true]));
    expect(h.seal).toHaveBeenCalledTimes(fallback ? 0 : 1);
    expect(h.applyWindowRequest).toHaveBeenCalledTimes(fallback ? 1 : 0);
    expect(scanHostSkills).toHaveBeenCalledTimes(fallback ? expectedScans : 0);
    expect(applyPatch).toHaveBeenCalledTimes(fallback ? 1 : 0);
    expect(softLimit).toBe(fallback ? 7 : 5);
    expect(h.blocked).not.toHaveBeenCalled();
    return result;
  } finally {
    installSetupHostApply(undefined);
    h.applyWindowRequest.mockReset();
  }
}

describe('setup migration Skill scans', () => {
  it.each([
    { label: 'installed', reply: { success: true, skills: [
      { scope: 'global', kind: 'skill', name: 'notes', absolutePath: '/tmp/notes',
        registrySkillName: 'notes', registryEntry: { version: '1.0.0', catalogScope: 'market' } },
    ] }, expected: { outcome: 'skipped' } },
    { label: 'missing without a Host install callback', reply: { success: true, skills: [] },
      expected: { outcome: 'failed', code: 'UNSUPPORTED_CAPABILITY' } },
    { label: 'scan failed', reply: { success: false, skills: [] },
      expected: { outcome: 'failed', code: 'SKILL_SCAN_FAILED' } },
    { label: 'source scan failed', reply: { success: true, skills: [],
      sources: [{ scope: 'global', kind: 'skill', status: { state: 'error' } }] },
      expected: { outcome: 'failed', code: 'SKILL_SCAN_FAILED' } },
    { label: 'incomplete scan', reply: { success: true },
      expected: { outcome: 'failed', code: 'SKILL_SCAN_FAILED' } },
  ])('checks the Host during desktop fallback when the skill is $label', async ({ reply, expected }) => {
    const result = await invokeSkillMigration({ reply, maxVersion: 2 });
    expect(result.results).toEqual([{ key: 'skill:notes', ...expected }, { key: 'settings:collaboration', outcome: 'done' }]);
  });

  it('lets a newer Host complete the migration without invoking the desktop skill delegation', async () => {
    const installHostSkill = vi.fn(async () => ({ absolutePath: '/host/skills/unused' }));
    const setHostSkillEnabled = vi.fn(async () => {});
    const result = await invokeSkillMigration({ maxVersion: 8, installHostSkill, setHostSkillEnabled });
    expect(result.results).toEqual([
      { key: 'skill:notes', outcome: 'done' },
      { key: 'settings:collaboration', outcome: 'done' },
    ]);
    expect(installHostSkill).not.toHaveBeenCalled();
    expect(setHostSkillEnabled).not.toHaveBeenCalled();
  });

  it('installs a missing catalog skill through the Host during fallback and reads it back from the next scan', async () => {
    const host = hostSetupSkillHarness();
    const skills: Array<ReturnType<typeof scannedHostSkill>> = [];
    host.invoke.mockImplementation(async (channel, args, document) => {
      expect(channel).toBe('skillhub:install');
      expect(args).toEqual([{ name: 'notes', catalogScope: 'market' }]);
      expect(document).toMatchObject({ id: 'migration-document-setup' });
      skills.push(scannedHostSkill({ name: 'notes', absolutePath: '/host/skills/notes' }));
      return { success: true, name: 'notes', version: '1.0.0', absolutePath: '/host/skills/notes' };
    });
    const scanHostSkills = vi.fn(async () => ({ success: true, skills }));
    const installHostSkill = vi.fn((name: string, catalogScope: 'market' | 'team' | null) =>
      host.ports.installHostSkill(name, catalogScope));
    const result = await invokeSkillMigration({
      maxVersion: 2, scanHostSkills, installHostSkill, setHostSkillEnabled: host.ports.setHostSkillEnabled,
    });
    expect(result.results).toEqual([
      { key: 'skill:notes', outcome: 'done' },
      { key: 'settings:collaboration', outcome: 'done' },
    ]);
    expect(installHostSkill).toHaveBeenCalledExactlyOnceWith('notes', 'market');
    expect(host.invoke).toHaveBeenCalledTimes(1);
    await expect(installHostSkill.mock.results[0].value).resolves.toEqual({ absolutePath: '/host/skills/notes' });
    await expect(deps().apply.findSkill('notes')).resolves.toMatchObject({
      absolutePath: '/host/skills/notes', enabled: true, version: '1.0.0', catalogScope: 'market',
    });
    await expect(deps().localSkills([{ name: 'notes', catalogScope: 'market', enabled: true }]))
      .resolves.toEqual(new Map([['notes', { enabled: true }]]));
  });

  it('installs and disables a missing disabled catalog skill through the Host with a fresh scan before set-enabled', async () => {
    const host = hostSetupSkillHarness();
    const skills: Array<ReturnType<typeof scannedHostSkill>> = [];
    let grantedPaths = new Set<string>();
    const scanHostSkills = vi.fn(async () => {
      grantedPaths = new Set(skills.map((skill) => skill.absolutePath));
      return { success: true, skills: skills.map((skill) => ({ ...skill })) };
    });
    host.invoke.mockImplementation(async (channel, args, document) => {
      expect(document).toMatchObject({ id: 'migration-document-setup' });
      if (channel === 'skillhub:install') {
        expect(args).toEqual([{ name: 'notes', catalogScope: 'market' }]);
        skills.push(scannedHostSkill({ name: 'notes', absolutePath: '/host/skills/notes', enabled: true }));
        return { success: true, name: 'notes', version: '1.0.0', absolutePath: '/host/skills/notes' };
      }
      if (channel === 'skillhub:set-enabled') {
        const [payload] = args as [{ absolutePath: string; enabled: boolean }];
        if (!grantedPaths.has(payload.absolutePath)) {
          throw Object.assign(new Error('Refresh the Skill list and retry'), { code: 'PRECONDITION_FAILED' });
        }
        skills.find((skill) => skill.absolutePath === payload.absolutePath)!.cindyEnabled = payload.enabled;
        return { cindyEnabled: payload.enabled };
      }
      throw new Error(`unexpected Host channel: ${channel}`);
    });
    const result = await invokeSkillMigration({
      maxVersion: 2, enabledOnSource: false, scanHostSkills, expectedScans: 2,
      installHostSkill: host.ports.installHostSkill, setHostSkillEnabled: host.ports.setHostSkillEnabled,
    });
    expect(result.results).toEqual([
      { key: 'skill:notes', outcome: 'done' },
      { key: 'settings:collaboration', outcome: 'done' },
    ]);
    expect(host.invoke.mock.calls.map(([channel]) => channel)).toEqual(['skillhub:install', 'skillhub:set-enabled']);
    await expect(deps().apply.findSkill('notes')).resolves.toMatchObject({
      absolutePath: '/host/skills/notes', enabled: false, version: '1.0.0', catalogScope: 'market',
    });
  });

  it.each(['plan expiry', 'writer fence'] as const)(
    'rechecks the migration writer after refreshing Host skills before calling set-enabled on %s',
    async (change) => {
      const host = hostSetupSkillHarness();
      const skills = [scannedHostSkill({ name: 'notes', absolutePath: '/host/skills/notes', enabled: false })];
      let stale = false;
      const staleError = () => Object.assign(
        new Error(change === 'plan expiry' ? 'Migration plan expired' : 'Migration is in progress'),
        { code: change === 'plan expiry' ? 'SETUP_PLAN_EXPIRED' : 'PRECONDITION_FAILED' },
      );
      host.invoke.mockImplementation(async (channel, args) => {
        if (channel === 'skillhub:set-enabled') {
          const [payload] = args as [{ absolutePath: string; enabled: boolean }];
          skills.find((skill) => skill.absolutePath === payload.absolutePath)!.cindyEnabled = payload.enabled;
          return { cindyEnabled: payload.enabled };
        }
        throw new Error(`unexpected Host channel: ${channel}`);
      });
      const scanHostSkills = vi.fn(async () => {
        stale = true;
        return { success: true, skills };
      });
      const setHostSkillEnabled = vi.fn((absolutePath: string, enabled: boolean) =>
        host.ports.setHostSkillEnabled(absolutePath, enabled));
      const { registerSetupMigration } = await import('../register.js');
      registerSetupMigration({
        hostClient: true, scanHostSkills, setHostSkillEnabled,
        getMaker: h.blocked, getManagedSkillRoots: h.blocked, getBuiltInSkills: h.blocked,
        getMainWindow: h.blocked, getLegacyMigrated: h.blocked, getAccountState: () => h.accountState,
      });
      const writer = {
        assertCurrent: vi.fn(() => { if (stale && change === 'writer fence') throw staleError(); }),
        check: vi.fn(async () => { if (stale) throw staleError(); }),
        publishLocked: vi.fn(),
        recordWritten: vi.fn(),
      };
      await expect(deps().apply.setSkillEnabled('/host/skills/notes', true, writer)).rejects.toMatchObject({
        code: change === 'plan expiry' ? 'SETUP_PLAN_EXPIRED' : 'PRECONDITION_FAILED',
      });
      expect(scanHostSkills).toHaveBeenCalledTimes(1);
      expect(setHostSkillEnabled).not.toHaveBeenCalled();
      expect(host.invoke).not.toHaveBeenCalled();
      expect(skills[0].cindyEnabled).toBe(false);
    },
  );

  it('reserves the existing skill change before delegating to an older Host and preserves its failure', async () => {
    const order: string[] = [];
    const { registerSetupMigration } = await import('../register.js');
    registerSetupMigration({
      hostClient: true,
      scanHostSkills: async () => { order.push('scan'); return { success: true, skills: [] }; },
      setHostSkillEnabled: async () => {
        order.push('send');
        throw Object.assign(new Error('Host busy'), { code: 'SKILL_BUSY' });
      },
      getMaker: h.blocked, getManagedSkillRoots: h.blocked, getBuiltInSkills: h.blocked,
      getMainWindow: h.blocked, getLegacyMigrated: h.blocked, getAccountState: () => h.accountState,
    });
    await expect(deps().apply.setSkillEnabled('/host/skills/notes', true, async write => {
      order.push('reserve');
      await write({
        assertCurrent: () => { order.push('assert'); },
        check: async () => { order.push('check'); },
        publishLocked: h.blocked, recordWritten: h.blocked,
      });
    })).rejects.toMatchObject({ code: 'SKILL_BUSY' });
    expect(order).toEqual(['reserve', 'assert', 'scan', 'check', 'send']);
  });

  it('switches an existing disabled Host skill to the source state through set-enabled', async () => {
    const host = hostSetupSkillHarness();
    const skills = [scannedHostSkill({ name: 'notes', absolutePath: '/host/skills/notes', enabled: false })];
    host.invoke.mockImplementation(async (channel, args, document) => {
      expect(channel).toBe('skillhub:set-enabled');
      expect(args).toEqual([{ absolutePath: '/host/skills/notes', enabled: true }]);
      expect(document).toMatchObject({ id: 'migration-document-setup' });
      skills[0] = scannedHostSkill({ name: 'notes', absolutePath: '/host/skills/notes', enabled: true });
      return { cindyEnabled: true };
    });
    const scanHostSkills = vi.fn(async () => ({ success: true, skills }));
    const setHostSkillEnabled = vi.fn((absolutePath: string, enabled: boolean) =>
      host.ports.setHostSkillEnabled(absolutePath, enabled));
    const result = await invokeSkillMigration({
      maxVersion: 2, scanHostSkills, setHostSkillEnabled, installHostSkill: host.ports.installHostSkill,
      expectedScans: 2,
    });
    expect(result.results).toEqual([
      { key: 'skill:notes', outcome: 'done' },
      { key: 'settings:collaboration', outcome: 'done' },
    ]);
    expect(setHostSkillEnabled).toHaveBeenCalledExactlyOnceWith('/host/skills/notes', true);
    expect(host.invoke).toHaveBeenCalledTimes(1);
    await expect(deps().apply.findSkill('notes')).resolves.toMatchObject({
      absolutePath: '/host/skills/notes', enabled: true, version: '1.0.0', catalogScope: 'market',
    });
  });

  it('fails instead of reporting success when set-enabled does not confirm the requested state', async () => {
    const host = hostSetupSkillHarness();
    const skills = [scannedHostSkill({ name: 'notes', absolutePath: '/host/skills/notes', enabled: false })];
    host.invoke.mockResolvedValueOnce({ cindyEnabled: false });
    const result = await invokeSkillMigration({
      maxVersion: 2, scanHostSkills: vi.fn(async () => ({ success: true, skills })), expectedScans: 2,
      installHostSkill: host.ports.installHostSkill, setHostSkillEnabled: host.ports.setHostSkillEnabled,
    });
    expect(result.results).toEqual([
      { key: 'skill:notes', outcome: 'failed', code: 'SKILL_ENABLE_FAILED' },
      { key: 'settings:collaboration', outcome: 'done' },
    ]);
    expect(host.invoke).toHaveBeenCalledTimes(1);
  });

  it('preserves the Host install error code as a failed migration result', async () => {
    const host = hostSetupSkillHarness();
    host.invoke.mockResolvedValueOnce({ success: false, errorCode: 'DOWNLOAD_FAILED', error: 'network unavailable' });
    const result = await invokeSkillMigration({
      maxVersion: 2, reply: { success: true, skills: [] },
      installHostSkill: host.ports.installHostSkill, setHostSkillEnabled: host.ports.setHostSkillEnabled,
    });
    expect(result.results).toEqual([
      { key: 'skill:notes', outcome: 'failed', code: 'SKILL_DOWNLOAD_FAILED' },
      { key: 'settings:collaboration', outcome: 'done' },
    ]);
    expect(host.invoke).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['owner change', 'OWNER_CHANGED'],
    ['account boundary', 'OWNER_CHANGED'],
    ['window destruction', 'PRECONDITION_FAILED'],
    ['document abort', 'PRECONDITION_FAILED'],
  ] as const)('aborts a Host skill install after %s during delegation', async (change, code) => {
    const host = hostSetupSkillHarness();
    host.invoke.mockImplementationOnce(async () => {
      if (change === 'owner change') host.state.owner = { dataOwnerId: 'owner-b', ownerGeneration: 13 };
      if (change === 'account boundary') host.state.ownerBoundary = true;
      if (change === 'window destruction') host.state.destroyed = true;
      if (change === 'document abort') host.controller.abort();
      return { success: true, absolutePath: '/host/skills/notes' };
    });
    const result = await invokeSkillMigration({
      maxVersion: 2, reply: { success: true, skills: [] },
      installHostSkill: host.ports.installHostSkill, setHostSkillEnabled: host.ports.setHostSkillEnabled,
    });
    expect(result.results).toEqual([
      { key: 'skill:notes', outcome: 'failed', code },
      { key: 'settings:collaboration', outcome: 'done' },
    ]);
    expect(host.invoke).toHaveBeenCalledTimes(1);
  });

  it('checks the setup writer before and after Host skill delegation', async () => {
    const order: string[] = [];
    const host = hostSetupSkillHarness();
    host.invoke.mockResolvedValueOnce({ success: true, absolutePath: '/host/skills/notes' });
    const { registerSetupMigration } = await import('../register.js');
    registerSetupMigration({
      hostClient: true,
      installHostSkill: async (name, catalogScope) => {
        order.push('install');
        return host.ports.installHostSkill(name, catalogScope);
      },
      setHostSkillEnabled: host.ports.setHostSkillEnabled,
      getMaker: h.blocked, getManagedSkillRoots: h.blocked, getBuiltInSkills: h.blocked,
      getMainWindow: h.blocked, getLegacyMigrated: h.blocked, getAccountState: () => h.accountState,
    });
    const writer = {
      assertCurrent: vi.fn(() => { order.push('assert'); }),
      check: vi.fn(async () => { order.push('check'); }),
      publishLocked: vi.fn(),
      recordWritten: vi.fn(),
    };
    await expect(deps().apply.installSkill('notes', 'market', writer)).resolves.toEqual({
      absolutePath: '/host/skills/notes',
    });
    expect(order).toEqual(['assert', 'install', 'check']);
  });

  it('reports unsupported capability for both Host skill callbacks when delegation is unavailable', async () => {
    const { registerSetupMigration } = await import('../register.js');
    registerSetupMigration({
      hostClient: true, getMaker: h.blocked,
      getManagedSkillRoots: h.blocked, getBuiltInSkills: h.blocked,
      getMainWindow: h.blocked, getLegacyMigrated: h.blocked, getAccountState: () => h.accountState,
    });
    await expect(deps().apply.installSkill('notes', 'market')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(deps().apply.setSkillEnabled('/host/skills/notes', true)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
    expect(h.blocked).not.toHaveBeenCalled();
  });

  it('joins shared Skill preparation before scanning global Skills and auto-completes skill-manual items', async () => {
    const order: string[] = [];
    h.scanAllSkills.mockImplementationOnce(async () => {
      order.push('scan');
      return { skills: [], sources: [] };
    });
    const { registerSetupMigration } = await import('../register.js');
    registerSetupMigration({
      getMaker: () => ({}) as never,
      getManagedSkillRoots: () => [],
      getBuiltInSkills: () => [],
      prepareSharedSkills: async () => {
        order.push('prepare');
      },
      getMainWindow: h.blocked,
      getLegacyMigrated: h.blocked, getAccountState: () => h.accountState,
    });

    await expect(deps().localSkills()).resolves.toEqual(new Map());
    expect(order).toEqual(['prepare', 'scan']);

    h.scanAllSkills.mockResolvedValueOnce({
      skills: [{ scope: 'global', kind: 'skill', builtIn: false, managedByPlugin: false, name: 'my-skill', absolutePath: '/tmp/my-skill' }],
      sources: [],
    });
    await expect(
      deps().checklistItemDone({ id: 'skill-manual:my-skill', kind: 'skill-manual', label: 'my-skill', ref: 'my-skill' }),
    ).resolves.toBe(true);
  });

  it('rejects a Desktop Skill scan when discovery or projection fails', async () => {
    const { registerSetupMigration } = await import('../register.js');
    registerSetupMigration({
      getMaker: () => ({}) as never, getManagedSkillRoots: () => [], getBuiltInSkills: () => [],
      getMainWindow: h.blocked, getLegacyMigrated: h.blocked, getAccountState: () => h.accountState,
    });
    const wanted = [{ name: 'notes', catalogScope: 'market' as const, enabled: true, origin: 'installed' as const }];
    h.scanAllSkills.mockResolvedValueOnce({
      skills: [],
      sources: [{ kind: 'skill', scope: 'global', path: '', status: { state: 'error', message: 'Skill list projection failed' } }],
    });
    await expect(deps().localSkills(wanted)).rejects.toMatchObject({ code: 'SKILL_SCAN_FAILED' });
    h.scanAllSkills.mockImplementationOnce(async (params) => {
      expect(params).toMatchObject({ projects: [], requireComplete: true });
      throw new Error('Incomplete Skill scan');
    });
    await expect(deps().localSkills(wanted)).rejects.toThrow('Incomplete Skill scan');
  });

  it('reads the switch of the same catalog Skill when another same-name copy is listed first', async () => {
    const copy = (
      absolutePath: string,
      cindyEnabled: boolean,
      catalogScope?: 'market' | 'team',
      origin?: 'installed' | 'published' | 'learned' | 'imported',
    ) => ({
      scope: 'global', kind: 'skill', builtIn: false, managedByPlugin: false, name: 'notes', absolutePath, cindyEnabled,
      ...(catalogScope || origin
        ? { registrySkillName: 'notes', registryEntry: { version: '1.0.0', ...(catalogScope ? { catalogScope } : {}), ...(origin ? { origin } : {}) } }
        : { registryEntry: null }),
    });
    const mine = copy('/tmp/mine/notes', false);
    const mineOn = copy('/tmp/mine/notes', true);
    const market = copy('/tmp/market/notes', true, 'market', 'installed');
    const team = copy('C:/Users/User/AppData/Local/Temp/team/notes', true, 'team', 'installed');
    const imported = copy('C:/Users/User/AppData/Local/Temp/imported/notes', true, undefined, 'imported');
    const legacy = copy('C:/Users/User/AppData/Local/Temp/legacy/notes', false, undefined, 'installed');
    const read = async (
      skills: object[],
      catalogScope: 'market' | 'team' | null,
      enabled = true,
      origin?: 'installed' | 'published' | 'learned' | 'imported' | null,
    ) => {
      h.scanAllSkills.mockResolvedValueOnce({ skills, sources: [] });
      return (await deps().localSkills([{ name: 'notes', catalogScope, enabled, ...(origin !== undefined ? { origin } : {}) }])).get('notes');
    };
    expect(await read([mine, market], 'market')).toEqual({ enabled: true });
    expect(await read([mine, market], 'market', false)).toEqual({ enabled: true });
    expect(await read([mineOn, { ...market, cindyEnabled: false }], 'market', true)).toEqual({ enabled: false });
    expect(await read([mineOn, { ...market, cindyEnabled: false }], 'market', false)).toEqual({ enabled: false });
    expect(await read([team], 'market', true)).toEqual({ conflict: true });
    expect(await read([mineOn], 'market', true)).toEqual({ conflict: true });
    expect(await read([mine, market], 'team')).toEqual({ conflict: true });
    expect(await read([mine, market], null)).toEqual({ enabled: false });
    expect(await read([market], null, true, null)).toEqual({ conflict: true });
    expect(await read([imported], null, true, null)).toEqual({ enabled: true });
    expect(await read([legacy], null, true, 'installed')).toEqual({ enabled: false });
    expect(await read([legacy], 'market', true, 'installed')).toEqual({ conflict: true });
    expect(await read([mine, { ...market, cindyEnabled: false }], 'market')).toEqual({ enabled: false });
    expect(await read([mine, { ...market, scope: 'project' }], 'market')).toEqual({ conflict: true });
    expect(await read([mine, { ...market, managedByPlugin: true }], 'market')).toEqual({ conflict: true });
    expect(await read([{ ...market, scope: 'project' }], 'market')).toBeUndefined();
  });

  it.each(['market', 'team'] as const)('checks every registered copy from the %s catalog before comparing switches', async (catalogScope) => {
    const copy = (name: string, cindyEnabled: boolean) => ({
      name, scope: 'global', kind: 'skill', absolutePath: '/tmp/' + name, cindyEnabled,
      registrySkillName: 'notes', registryEntry: { version: '1.0.0', catalogScope },
    });
    const off = copy('notes', false);
    const on = copy('notes-b', true);
    const read = async (skills: object[], enabled: boolean) => {
      h.scanAllSkills.mockResolvedValueOnce({ skills, sources: [] });
      return (await deps().localSkills([{ name: 'notes', catalogScope, enabled }])).get('notes');
    };
    expect(await read([off, on], true)).toEqual({ enabled: true });
    expect(await read([on, off], true)).toEqual({ enabled: true });
    expect(await read([on, off], false)).toEqual({ enabled: true });
    expect(await read([off, on], false)).toEqual({ enabled: true });
    expect(await read([off, { ...on, cindyEnabled: false }], false)).toEqual({ enabled: false });
    expect(await read([off, { ...on, cindyEnabled: undefined }], true)).toEqual({ enabled: true });
    expect(await read([off, { ...on, builtIn: true }], true)).toEqual({ enabled: false });
    expect(await read([off, { ...on, kind: 'command' }], true)).toEqual({ enabled: false });
    const other = { ...on, registryEntry: { ...on.registryEntry, catalogScope: catalogScope === 'market' ? 'team' : 'market' } };
    expect(await read([other, off, { ...on, cindyEnabled: false }], true)).toEqual({ enabled: false });
  });

  it('shares host reads within one checklist pass without caching stale results across refreshes', async () => {
    h.scanAllSkills.mockClear();
    h.marketListSources.mockClear();
    h.builtinToolsList.mockClear();
    h.scanAllSkills.mockResolvedValueOnce({
      skills: [
        { scope: 'global', kind: 'skill', builtIn: false, managedByPlugin: false, name: 'skill-a', absolutePath: '/tmp/skill-a' },
      ],
      sources: [],
    });
    h.marketListSources.mockResolvedValueOnce([{ name: 'Team A' }]);
    h.builtinToolsList.mockResolvedValueOnce([{ id: 'computer', effectiveEnabled: true }]);

    const pass1 = deps().createChecklistDoneChecker!();
    const results1 = await Promise.all([
      pass1({ id: 'skill-manual:skill-a', kind: 'skill-manual', label: 'skill-a', ref: 'skill-a' }),
      pass1({ id: 'skill-manual:skill-b', kind: 'skill-manual', label: 'skill-b', ref: 'skill-b' }),
      pass1({ id: 'skill-manual:skill-c', kind: 'skill-manual', label: 'skill-c', ref: 'skill-c' }),
      pass1({ id: 'market-source:Team A', kind: 'market-source', label: 'Team A' }),
      pass1({ id: 'market-source:Team B', kind: 'market-source', label: 'Team B' }),
      pass1({ id: 'computer-use', kind: 'computer-use', label: 'computer', ref: 'computer' }),
      pass1({ id: 'computer-use:android', kind: 'computer-use', label: 'android', ref: 'android' }),
    ]);
    expect(results1).toEqual([true, false, false, true, false, true, false]);
    expect(h.scanAllSkills).toHaveBeenCalledTimes(1);
    expect(h.marketListSources).toHaveBeenCalledTimes(1);
    expect(h.builtinToolsList).toHaveBeenCalledTimes(1);

    h.scanAllSkills.mockResolvedValueOnce({
      skills: [
        { scope: 'global', kind: 'skill', builtIn: false, managedByPlugin: false, name: 'skill-a', absolutePath: '/tmp/skill-a' },
        { scope: 'global', kind: 'skill', builtIn: false, managedByPlugin: false, name: 'skill-b', absolutePath: '/tmp/skill-b' },
      ],
      sources: [],
    });
    const pass2 = deps().createChecklistDoneChecker!();
    await expect(
      pass2({ id: 'skill-manual:skill-b', kind: 'skill-manual', label: 'skill-b', ref: 'skill-b' }),
    ).resolves.toBe(true);
    expect(h.scanAllSkills).toHaveBeenCalledTimes(2);
  });
});

it('filters custom MCP servers with unreadable headers out of migration snapshots', async () => {
  h.customMcpServers.mockResolvedValueOnce([
    { id: 'healthy', name: 'Healthy', transport: 'http', url: 'https://mcp.example.com/ok', headers: {} },
    { id: 'broken', name: 'Broken', transport: 'http', url: 'https://mcp.example.com/broken', headers: {}, headersUnreadable: true },
  ]);
  await expect(deps().source.readMcpServers()).resolves.toEqual([
    { id: 'healthy', name: 'Healthy', transport: 'http', url: 'https://mcp.example.com/ok', headers: {}, hasToken: true },
  ]);
});

it('sends a client configuration import to the Host with the selected installation approval', async () => {
  const send = vi.fn(async () => {});
  const { registerSetupMigration } = await import('../register.js');
  registerSetupMigration({ hostClient: true, setHostPluginEnabled: send, getMaker: h.blocked,
    getManagedSkillRoots: h.blocked, getBuiltInSkills: h.blocked, getMainWindow: h.blocked, getLegacyMigrated: h.blocked,
    getAccountState: () => h.accountState });
  const ghost = { instanceKey: 'restored', enabled: false, approval: 'approved-revision' };
  await expect(deps().apply.setPluginEnabled(ghost, true)).resolves.toBeUndefined();
  expect(send).toHaveBeenCalledExactlyOnceWith(ghost, true);
  expect(h.blocked).not.toHaveBeenCalled();
});

it('projects pluginId from publishingSource or session installation key for custom-market and org plugins', async () => {
  const { projectSetupGhostRef } = await import('../register.js');
  const base = {
    manifest: { id: 'tool', name: 'Tool', version: '2.1.0' },
    namespace: 'team',
    enabled: true,
    approval: undefined,
  };
  expect(
    projectSetupGhostRef(
      { ...base, publishingSource: { kind: 'public-market', pluginId: 'plg_tool' } } as never,
      JSON.stringify(['market', 'src-1', 'custom:team/ignored']),
    ),
  ).toMatchObject({
    instanceKey: '_ns__team__tool',
    version: '2.1.0',
    pluginId: 'plg_tool',
  });
  expect(
    projectSetupGhostRef(
      { ...base, installationSource: { kind: 'third-party' } } as never,
      JSON.stringify(['market', 'src-1', 'custom:team/tool']),
    ),
  ).toMatchObject({
    pluginId: 'custom:team/tool',
  });
  expect(
    projectSetupGhostRef(
      { ...base, installationSource: { kind: 'organization' } } as never,
      JSON.stringify(['market-installation', 'org-1', 'org:team/tool']),
    ),
  ).toMatchObject({
    pluginId: 'org:team/tool',
  });
  expect(
    projectSetupGhostRef(
      { ...base, installationSource: { kind: 'market' } } as never,
      'not-json',
    ).pluginId,
  ).toBeUndefined();
  expect(
    projectSetupGhostRef(
      { ...base, installationSource: { kind: 'local' } } as never,
      JSON.stringify(['market', 'src-1', 'custom:team/tool']),
    ).pluginId,
  ).toBeUndefined();
});
