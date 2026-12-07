/**
 * Real migration registration, with explicit file-local host boundaries.
 * No real settings file, database, device, credential store or host service is loaded.
 * The normalize callback and checklist predicate are supplied by register.ts itself.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { PersistedSetupMigrationState, SetupMigrationServiceDeps } from '../service.js';
import { SETUP_MIGRATION_IPC, type SetupMigrationChecklistItem } from '../../../shared/setupMigration.js';

const h = vi.hoisted(() => {
  const blocked = vi.fn((): never => { throw new Error('unexpected host boundary in register test'); });
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  log.child.mockReturnValue(log);
  return {
    blocked, log, ipcHandle: vi.fn(), snapshotHandler: vi.fn(), transferHandler: vi.fn(),
    // Blocked like every other host boundary unless a case supplies one scan result.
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
    desktopProviders: vi.fn<() => Promise<Array<{ id: string; name: string; source: 'builtin' | 'custom'; auth?: { method: string }; connected: boolean }>>>(async () => []),
    marketSnapshot: vi.fn<() => Promise<{ items: Array<{ ghostId: string; defaultInstall?: boolean }>; unavailableReason: string | null }>>(async () => ({ items: [], unavailableReason: null })),
    activeCatalog: vi.fn(() => ({ providers: [] })),
    transferSourceDeps: undefined as Record<string, unknown> | undefined,
    deps: undefined as SetupMigrationServiceDeps | undefined,
    normalize: undefined as ((raw: unknown) => PersistedSetupMigrationState) | undefined,
    disk: '',
    instance: null as object | null,
    mainContents: {},
    appSession: { dataOwnerId: 'owner-a', generation: 12 },
    assertTrustedRenderer: vi.fn(),
  };
});

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: h.blocked }, ipcMain: { handle: h.ipcHandle } }));
vi.mock('../../maker-host/override-settings-file.js', () => ({
  createOverrideSettingsFile: (options: { label: string; defaults: PersistedSetupMigrationState; normalize(raw: unknown): PersistedSetupMigrationState }) => {
    if (options.label !== 'setup-migration') throw new Error('unexpected settings store');
    h.normalize = options.normalize;
    const read = () => options.normalize(JSON.parse(h.disk || JSON.stringify(options.defaults)));
    return {
      read,
      writePatchAtomic: async (patch: Partial<PersistedSetupMigrationState>) => {
        // Only the disk boundary is fake. Both directions invoke the actual normalizer.
        h.disk = JSON.stringify(options.normalize({ ...read(), ...patch }));
      },
    };
  },
}));
vi.mock('../service.js', () => ({
  createSetupMigrationService: (deps: SetupMigrationServiceDeps) => { h.deps = deps; return {}; },
}));
vi.mock('../../secrets/providerSecretStore.js', () => ({
  readCustomMcpToken: h.oldBearer,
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
vi.mock('../transfer.js', () => ({
  createSetupTransferSource: (deps: Record<string, unknown>) => {
    h.transferSourceDeps = deps;
    return h.blocked;
  },
  requestSetupTransfer: h.blocked,
}));

// Named host imports are cut at this file's boundary, not recursively auto-mocked.
// None of these operations is part of the predicate/normalizer contract under test.
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: h.blocked,
  getActiveAppSession: () => h.appSession,
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: h.blocked,
}));
vi.mock('../../cindy-brain/index.js', () => ({
  createWindowGhostInstallConsentPrompt: h.blocked,
  getGhostManager: () => ({ list: h.ghosts }),
  getGhostSetupAssessment: h.blocked,
  hasAllGhostUserSecretsForSetup: h.blocked,
  readGhostUserSecretsForSetup: h.blocked,
  hasGhostUserSecretsForSetup: h.blocked,
  setGhostEnabledForUser: h.blocked,
  storeGhostUserSecretsForSetup: h.blocked,
}));
vi.mock('../../device-link/index.js', () => ({ remoteBackgroundInvoke: h.blocked }));
vi.mock('../../instance-runtime/config.js', () => ({ getInstanceConfig: () => h.instance }));
vi.mock('../../device-link/ipc.js', () => ({ defaultDeps: h.blocked, handleListDevices: h.blocked }));
vi.mock('../../device-link/settings-store.desktop.js', () => ({ readDeviceLinkSettings: h.deviceLinkSettings }));
vi.mock('../../hook-control/ipc.js', () => ({ readConfiguredOfficialImChannelsForSetup: h.officialImChannels }));
vi.mock('../../im/ownerScopedStorage.js', () => ({ ownerScopedImSecrets: { readResult: h.imSecretsReadResult } }));
vi.mock('../../im/shared/botImConnectionStore.js', () => ({ listBotImConnections: h.botImConnections }));
vi.mock('../../maker-host/active-catalog.js', () => ({ getActiveCatalog: h.activeCatalog }));
vi.mock('../../maker-host/custom-mcp-store.desktop.js', () => ({ listCustomMcpNamesForSetup: h.blocked, listCustomMcpServers: async () => [] }));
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
vi.mock('../../skillhub/importLocalSkill.desktop.js', () => ({ importLocalSkill: h.blocked, inspectLocalSkill: h.blocked }));
vi.mock('../../skillhub/installService.desktop.js', () => ({ install: h.blocked }));
vi.mock('../../skillhub/installLock.js', () => ({ tryAcquireSkillInstallLock: h.blocked }));
vi.mock('../../skillhub/scanner.js', () => ({ scanAllSkills: h.scanAllSkills }));
vi.mock('../../skillhub/zipPacker.js', () => ({ pack: h.blocked }));
vi.mock('../../utils/ipcValidate.js', () => ({ throwIpcError: h.blocked }));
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
    getLegacyMigrated: h.blocked,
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
  h.oldBearer.mockClear();
  h.blocked.mockClear();
});

describe('real setup-migration registration callbacks', () => {
  it('returns reload navigation once, only to the same trusted window and auth generation', () => {
    const handle = h.ipcHandle.mock.calls.find(([channel]) => channel === SETUP_MIGRATION_IPC.RELOAD_RESUME)?.[1];
    const event = { sender: h.mainContents };
    const intent = { action: 'open-item', itemId: 'mcp-token:docs' };
    expect(handle(event, 12, { ...intent, ownerId: 'must-not-be-forwarded', url: 'discard-me' })).toBeNull();
    expect(h.assertTrustedRenderer).toHaveBeenCalledWith(event);
    expect(handle({ sender: {} }, 12)).toBeNull();
    expect(handle(event, 12)).toEqual(intent);
    expect(handle(event, 12)).toBeNull();
    handle(event, 12, intent);
    h.appSession = { dataOwnerId: 'owner-b', generation: 13 };
    try {
      expect(handle(event, 12, intent)).toBeNull();
      expect(handle(event, 13)).toBeNull();
    } finally {
      h.appSession = { dataOwnerId: 'owner-a', generation: 12 };
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      handle(event, 12, intent);
      clock.mockReturnValue(31_000);
      expect(handle(event, 12)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });
  it('retains the copied flag through actual normalization and fake disk round trips', async () => {
    const normalized = normalize(stateWith([item({ mcpCredentialsCopied: true })]));
    await deps().writeState(normalized);
    const first = deps().readState();
    expect(first.lastRun?.checklist[0]).toEqual(item({ mcpCredentialsCopied: true }));
    // Rehydrate JSON, then go through the same production callback again.
    h.disk = JSON.stringify(JSON.parse(h.disk));
    const second = deps().readState();
    expect(second).toEqual(first);
    expect(deps().checklistItemDone(second.lastRun!.checklist[0])).toBe(true);
    expect(h.oldBearer).not.toHaveBeenCalled();
    expect(h.blocked).not.toHaveBeenCalled();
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
    // The writer outcome is represented by the pending checklist produced by apply.
    // This test targets the real registered live predicate, not the writer implementation.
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
      // Decided before reading plugins, providers or MCP servers.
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
    // service.ts preserves done before consulting this live predicate (covered there).
    expect(h.oldBearer).not.toHaveBeenCalled();
    expect(h.blocked).not.toHaveBeenCalled();
  });

  it('retains providerConnectionCopied and sshAddedUnverified only on their respective kinds and checks live status', async () => {
    const conn = normalize(stateWith([{ id: 'provider-connection:gw', kind: 'provider-connection', label: 'GW', ref: 'gw', providerConnectionCopied: true }])).lastRun!.checklist[0];
    expect(conn.providerConnectionCopied).toBe(true);
    expect(deps().checklistItemDone(conn)).toBe(true);
    expect(deps().checklistItemDone({ id: 'provider-connection:gw', kind: 'provider-connection', label: 'GW', ref: 'gw' })).toBeNull();
    // Wrong kind drops the flag cleanly.
    const wrong = normalize(stateWith([{ ...item(), providerConnectionCopied: true, sshAddedUnverified: true }])).lastRun!.checklist[0];
    expect(wrong.providerConnectionCopied).toBeUndefined();
    expect(wrong.sshAddedUnverified).toBeUndefined();

    // Unverified SSH entry must stay false while disconnected and only complete once ready.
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

    // Built-in OAuth providers reported in hints and auto-detected on target.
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

    // pendingMigrationOffer normalizes cleanly and survives round trips.
    const withPending = normalize({ suggestionDismissed: true, pendingMigrationOffer: true, lastRun: null });
    expect(withPending.pendingMigrationOffer).toBe(true);
    const withoutPending = normalize({ suggestionDismissed: true, pendingMigrationOffer: 'yes', lastRun: null });
    expect(withoutPending.pendingMigrationOffer).toBeUndefined();
    const priorRun = { sourceName: 'Old computer', finishedAt: 1, checklist: [] };
    expect(normalize({ lastRun: { ...priorRun, sourceDeviceId: 'old-id' } }).lastRun).toEqual({
      ...priorRun, sourceDeviceId: 'old-id',
    });
    expect(normalize({ lastRun: { ...priorRun, sourceDeviceId: '' } }).lastRun).toEqual(priorRun);

    // looksNew tolerates a temporarily unavailable market catalog instead of misclassifying default plugins.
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
});

// PR #12070 review: startup only warms the shared Skill preparation, and that pass is rejected
// while a saved owner is restored. Setup migration scans installed Skills for the snapshot this
// computer sends and the plan it builds, so it must join the same preparation first. Runs last:
// it registers again, replacing the dependencies the cases above captured.
describe('setup migration Skill scans', () => {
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
      getLegacyMigrated: h.blocked,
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

    // Next refresh pass re-reads fresh state so newly copied skills complete immediately.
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
