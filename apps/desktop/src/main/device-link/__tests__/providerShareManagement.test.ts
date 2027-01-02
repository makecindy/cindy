const standby = vi.hoisted(() => ({ publish: vi.fn(), refresh: vi.fn(), flush: vi.fn(), usage: vi.fn() }));
vi.mock('../providerShareAvailability.js', () => ({ publishShareAvailability: standby.publish, refreshStandbyGuests: standby.refresh }));
vi.mock('../providerShareAvailabilityUsage.js', () => ({ flushStandbyUsage: standby.flush, importStandbyUsage: standby.usage }));
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain, type BrowserWindow } from 'electron';
import { PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, REMOTE_AGENT_CHANNEL, type InvokeResultPayload,
  type ProviderShareOwned, type ProviderShareReceived } from '@cindy/device-link';

import type { ProviderShareManagementCommand } from '../../../shared/providerManagement';
import type { ProviderUsageHistoryView } from '../../../shared/providerShare';
import type { ModelPriceQuote } from '../../../shared/regionalMoney';

const fileRename = vi.hoisted(() => vi.fn<typeof import('node:fs/promises').rename>());
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  rename: fileRename,
}));
const nativeReplace = vi.hoisted(() => vi.fn<(source: string, destination: string) => Promise<void>>());
vi.mock('../../windowsAtomicRename.js', () => ({ atomicReplaceWindowsDirectoryEntry: nativeReplace }));
const state = vi.hoisted(() => ({ owner: 'owner-a', boundaryPending: false, noteRoot: '' }));
const saveDialog = vi.hoisted(() => vi.fn());
const windowRouting = vi.hoisted(() => ({
  windows: [] as BrowserWindow[], focusMain: vi.fn(), notifications: [] as EventEmitter[],
}));
vi.mock('../../deepLink.js', () => ({
  focusMainWindow: windowRouting.focusMain,
  openMainWindowVoiceSettings: vi.fn(),
}));
const received = vi.hoisted(() => ({ shares: [] as ProviderShareReceived[], ready: true }));
vi.mock('electron', () => ({
  app: { getPath: () => 'test-provider-share-user-data' },
  ipcMain: { handle: vi.fn() },
  dialog: { showSaveDialog: saveDialog },
  BrowserWindow: { getAllWindows: () => windowRouting.windows, fromWebContents: () => ({}) },
  Notification: class extends EventEmitter {
    static isSupported() { return true; }
    constructor() { super(); windowRouting.notifications.push(this); }
    show() { this.emit('show'); }
  },
}));
const fixtureCommit = { isCurrent: () => true, allowsResume: () => true };
const api = vi.hoisted(() => ({ createLink: vi.fn(), revokeLink: vi.fn(), approve: vi.fn(), reject: vi.fn(), setMember: vi.fn(), listOwned: vi.fn() }));
const host = vi.hoisted(() => ({
  refresh: vi.fn(), snapshot: vi.fn(), quiet: vi.fn(), active: vi.fn(), decision: vi.fn(), member: vi.fn(), linkRevoked: vi.fn(),
  complete: vi.fn(), changed: vi.fn(),
}));
const listProviders = vi.hoisted(() => vi.fn());
const activeCatalogOverride = vi.hoisted(() => ({ value: null as { providers: unknown[] } | null }));
const identityCard = vi.hoisted(() => vi.fn());
const remember = vi.hoisted(() => vi.fn());
const usageStores = vi.hoisted(() => ({ ownHistory: vi.fn(), memberQuery: vi.fn(), memberTokenSnapshot: vi.fn(), memberHistory: vi.fn(), pricing: vi.fn(), referencePricing: vi.fn(), priceOverrides: vi.fn(),
  enqueueDirectCleanup: vi.fn(), listPendingDirectCleanup: vi.fn(), acknowledgeDirectCleanup: vi.fn(),
  actual: null as ReturnType<typeof import('../providerShareUsageStore').createProviderShareUsageStore> | null }));
const memberNotes = vi.hoisted(() => ({ read: vi.fn(), readStrict: vi.fn(), set: vi.fn() }));
const reshareList = vi.hoisted(() => vi.fn());
const reshareDecision = vi.hoisted(() => vi.fn());
vi.mock('../providerShareQuota.js', () => ({ createDesktopShareQuotaReader: () => vi.fn(), readProviderShareQuotaAccount: vi.fn(), invalidateProviderShareQuotaCache: vi.fn() }));
const visibility = vi.hoisted(() => ({ read: vi.fn(), set: vi.fn() }));
const modelAccess = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  subscribe: (fn: () => void) => { modelAccess.listeners.add(fn); return () => { modelAccess.listeners.delete(fn); }; },
  read: vi.fn(), set: vi.fn(), allows: vi.fn(),
}));
const agentNetRoutes = vi.hoisted(() => ({ routes: new Map<string, { v: number; resourceId: string }>() }));
const fastPolicy = vi.hoisted(() => ({ allows: vi.fn(), set: vi.fn(), changed: vi.fn(), publish: vi.fn() }));
const localBroadcast = vi.hoisted(() => vi.fn());
vi.mock('../index.js', () => ({ broadcast: localBroadcast }));
vi.mock('../../maker-host/provider-fast-policy-store.js', () => ({ providerFastPolicy: fastPolicy }));
vi.mock('../../maker-host/subscription-fast-policy.js', () => ({ notifySubscriptionFastPolicyChanged: fastPolicy.changed }));
vi.mock('../remoteModelAccess.js', () => ({ remoteModelAccess: modelAccess }));
vi.mock('../providerShareVisibility.js', () => ({ providerShareVisibility: visibility }));
vi.mock('../providerShareMemberNotes.js', async importOriginal => ({
  ...await importOriginal<typeof import('../providerShareMemberNotes')>(),
  providerShareMemberNotes: memberNotes,
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => state.owner,
  getActiveAppSession: () => ({ mode: 'cloud' }),
  ownerScopedUserDataPath: (file: string) => path.join(state.noteRoot, state.owner, file),
  isAppSessionBoundaryPending: () => state.boundaryPending,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: state.owner, ownerGeneration: 1 }),
  getDataOwnerLifetime: () => 1,
}));
vi.mock('../../authManager.js', () => ({
  getDeviceId: () => 'host-device',
  getAuthState: () => ({ isAuthenticated: true }),
  getActiveAuthRealm: () => 'global',
}));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn() }) }));
vi.mock('../../maker-host/active-catalog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../maker-host/active-catalog.js')>();
  return {
    ...actual,
    getActiveCatalog: () => activeCatalogOverride.value ?? actual.getActiveCatalog(),
  };
});
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({ listProviders }),
}));
const remoteAccessListeners = vi.hoisted(() => new Set<(providerId: string) => void>());
const pluginEngineAccounts = vi.hoisted(() => ({
  listeners: new Set<(providerId: string, change?: 'usage' | 'load') => void>(),
  identities: new Map<string, string[]>(),
}));
const pluginEngineViews = vi.hoisted(() => ({ views: [] as Array<Record<string, unknown>>, offered: new Set<string>() }));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({
  isPluginEngineQuotaCacheKeyCompatible: (before: string, after: string) => before === after,
  listPluginEngineAccountIdentities: (providerId: string) => pluginEngineAccounts.identities.get(providerId) ?? [],
  onPluginEngineAccountsChanged: (fn: (providerId: string, change?: 'usage' | 'load') => void) => {
    pluginEngineAccounts.listeners.add(fn);
    return () => { pluginEngineAccounts.listeners.delete(fn); };
  },
  readPluginEngineQuotaCacheKey: () => '',
}));
vi.mock('../../maker-host/pluginEngineRemoteUse.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../maker-host/pluginEngineRemoteUse.js')>(),
  isPluginEngineOfferedToGuests: (providerId: string) => pluginEngineViews.offered.has(providerId),
}));
vi.mock('../../maker-ipc/pluginEnginesIpc.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../maker-ipc/pluginEnginesIpc.js')>(),
  listPluginEngineViews: () => pluginEngineViews.views,
}));
const pendingRevocations = vi.hoisted(() => new Set<string>());
vi.mock('../providerShareAvailabilityPolicy.js', () => ({
  withAvailabilityPolicyLock: (work: () => unknown) => work(),
  withAvailabilityPolicyMutation: (_providerId: string | undefined, work: () => unknown) => work(),
}));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({
  isRemoteProviderInvocationAllowed: () => true,
  isProviderShareInvocationAllowed: (id: string) => !pendingRevocations.has(id),
  isProviderShareSourceBlocked: (id: string) => pendingRevocations.has(id),
  blockedProviderShareSources: (sources: () => string[]) => [...pendingRevocations]
    .flatMap(providerId => sources().map(source => ({ providerId, source }))),
  confirmProviderShareSourcesWithdrawn: async (id: string) => { pendingRevocations.delete(id); },
  onRemoteProviderAccessChanged: (fn: (providerId: string) => void) => {
    remoteAccessListeners.add(fn);
    return () => { remoteAccessListeners.delete(fn); };
  },
}));
vi.mock('../../textClipboard.js', () => ({ rememberIssuedClipboardText: remember }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../usage/ledgerCurrency.js', () => ({ currentLedgerCurrency: () => 'USD' }));
vi.mock('../../usage/modelPricing.js', async () => ({
  getGatewayModelPricing: usageStores.pricing,
  getModelPriceQuote: (await import('../../../shared/modelPriceQuote.js')).getModelPriceQuote,
}));
vi.mock('../../usage/referenceModelPricing.js', () => ({
  getReferenceModelPricing: usageStores.referencePricing,
  readModelPriceOverridesSnapshot: usageStores.priceOverrides,
}));
vi.mock('../../usage/providerPartyUsageStore.js', () => ({
  currentProviderPartyUsageStore: () => ({ history: usageStores.ownHistory }),
}));
vi.mock('../providerShareUsageStore.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../providerShareUsageStore.js')>(),
  getProviderShareUsageStore: () => usageStores.actual ?? ({ query: usageStores.memberQuery, history: usageStores.memberHistory, memberTokenSnapshot: usageStores.memberTokenSnapshot,
    enqueueDirectCleanup: usageStores.enqueueDirectCleanup,
    listPendingDirectCleanup: usageStores.listPendingDirectCleanup,
    acknowledgeDirectCleanup: usageStores.acknowledgeDirectCleanup }),
  providerUsageLocalDay: () => '2026-10-17',
}));
const settingListeners = vi.hoisted(() => new Set<(key: string) => void>());
vi.mock('../settings-store.desktop.js', () => ({ onDeviceLinkSettingChanged: (listener: (key: string) => void) => {
  settingListeners.add(listener);
  return () => { settingListeners.delete(listener); };
}, readDeviceLinkSettings: () => ({ remoteControlEnabled: true }), readLastKnownDeviceNames: () => ({}) }));
const legacyAvailability = vi.hoisted(() => ({ allowed: true }));
vi.mock('../agentNetRuntime.js', () => ({
  agentNetSelectionKey: () => 'test-legacy', isAgentNetActive: () => false, agentNetAllowsLegacy: () => legacyAvailability.allowed,
}));
vi.mock('../agentNetSharing.js', () => ({
  selectedAgentNetSharingRoute: () => null,
  agentNetSharingRoute: (_kind: string, resourceId: string) => agentNetRoutes.routes.get(resourceId) ?? null,
  hasAgentNetProviderShareInLists: () => false,
  agentNetProviderExecutorProof: () => null,
  ownedProviderShareSource: () => 'legacy',
  newProviderShareSource: () => 'legacy',
  legacyProviderShareSource: () => 'legacy',
  reachableProviderShareSources: () => legacyAvailability.allowed ? ['legacy'] : [],
  providerShareSourceConfirmed: () => true,
  onAgentNetProviderShareRecovered: () => () => {},
}));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://share.example.test' }));
vi.mock('../../serverApiClient.desktop.js', () => ({
  serverApiFetch(resource: string, options: { baseUrl(): string; body: unknown }) {
    options.baseUrl();
    if (resource === '/api/me/identity-card') return identityCard();
    if (resource === '/api/device-link/provider-shares/links') return api.createLink(options.body);
    throw new Error('Unexpected provider share request: ' + resource);
  },
}));
vi.mock('../providerShareApi.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../providerShareApi.js')>();
  return {
    ...actual,
    providerShareApi: { ...api, createLink: actual.providerShareApi.createLink },
    providerShareLinkFor: () => 'https://cindy.app/s#test-link',
    providerShareOwnerKey: () => state.owner,
  };
});
vi.mock('../dispatch.desktop.js', () => ({
  invalidateSharedProviderCatalogCache: vi.fn(),
  notifyProviderShareCatalogChanged: fastPolicy.publish,
  getControllerDisplayName: vi.fn(), providerShareActiveControllers: vi.fn(),
  revalidateRemoteModelAccess: vi.fn(async () => undefined), revokeProviderShareControllers: vi.fn(async () => undefined), setProviderShareAccess: vi.fn(),
}));
vi.mock('../providerShareReshare.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../providerShareReshare.js')>(),
  listProviderShareReshares: reshareList,
  decideProviderShareReshare: reshareDecision,
  pruneProviderShareReshares: vi.fn(async () => undefined),
}));
vi.mock('../providerShareHost.js', () => ({
  startProviderShareHost: vi.fn(), stopProviderShareHost: vi.fn(),
  getProviderShareHostLoadedSnapshot: () => null, getProviderShareHostCompleteSnapshot: host.complete,
  getProviderShareHostUnpreparedShares: () => null,
  onProviderShareHostChanged: host.changed,
  refreshProviderShareHost: host.refresh, getProviderShareHostSnapshot: host.snapshot,
  clearProviderShareRequestQuiet: vi.fn(),
  providerShareAccessRevision: vi.fn(), providerShareGuestAccess: vi.fn(), ownedProviderShareGuestAccess: vi.fn(),
  providerShareGuestDenial: vi.fn(), ensureProviderSharePeerKnown: vi.fn(),
  quietProviderShareRequests: host.quiet, markProviderShareHostActive: host.active,
  getProviderShareQuietRequestIds: () => [], getProviderShareWatchedRequests: () => [],
  applyLocalRequestDecision: host.decision, applyLocalMemberChange: host.member, applyLocalLinkRevocation: host.linkRevoked,
  providerShareMemberMatcher: (member: { shareId: string; memberId: string }) => (controller: string) => {
    try {
      const parts = JSON.parse(controller.replace(/~+$/, '')) as unknown;
      return Array.isArray(parts) && parts[0] === 'provider-share' && parts[1] === member.shareId
        && parts[2] === 'guest' && parts[3] === member.memberId;
    } catch { return false; }
  },
}));
const guest = vi.hoisted(() => ({ revision: 0, share: null as Partial<ProviderShareReceived> | null }));
vi.mock('../providerShareGuest.js', () => ({ startProviderShareGuest: vi.fn(), stopProviderShareGuest: vi.fn(),
  findReceivedShare: (id: string) => received.shares.find(share => share.shareId === id) ?? (guest.share?.shareId === id ? guest.share : null),
  providerShareAccessEpoch: () => guest.revision, providerShareReceivedChangeSequence: () => 7,
  parseProviderShareAgentDeviceId: (id: string) => (id.startsWith('share:') ? id.slice(6) : null),
  getReceivedShares: () => received.shares, isReceivedSharesReady: () => received.ready, notifyReceivedShareCatalogChanged: vi.fn() }));
vi.mock('../providerShareGuestPrefs.js', () => ({ configureProviderShareGuestPrefs: vi.fn(), invalidateProviderShareGuestPrefsCache: vi.fn() }));
vi.mock('../providerShareGuestPrefsIpc.js', () => ({ setProviderShareCredentialConsentFromIpc: vi.fn() }));

import {
  isLegacyProviderShareActive,
  openProviderShareJoin,
  executeProviderShareManagementCommand,
  executeProviderShareGuestCommand,
  parseProviderShareCommand,
  registerProviderShareIpc,
  startProviderShareRuntime,
  stopProviderShareRuntime,
  trimProviderUsageHistory,
} from '../providerShareRuntime';
import { configureProviderShareGuestPrefs } from '../providerShareGuestPrefs';
import { providerShareReceivedNotes } from '../providerShareMemberNotes';
import { markAppContentWindow } from '../../windowFocusClassifier';
import { runDeviceLinkInvokeContext } from '../invoke-context';
import { providerShareOpenedSinceCheck, readProviderShareActivity, recordOpenProviderShareLinks } from '../providerShareActivity';
import { startProviderShareHost, stopProviderShareHost } from '../providerShareHost';
import { notifyReceivedShareCatalogChanged, startProviderShareGuest, stopProviderShareGuest } from '../providerShareGuest';
import { setBroadcastTapListener } from '../broadcast-tap';
import { broadcast } from '../windowBroadcast';
import { CONTROLLED_MODEL_CATALOG_CHANGED } from '../../../shared/controlledModelCatalog';
import { DEVICE_LINK_PUSH } from '../../../shared/deviceLinkIpc';
import { PROVIDER_SHARE_IPC } from '../../../shared/providerShare';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer';
import { throwIpcError } from '../../utils/ipcValidate';
import { createProviderShareUsageStore } from '../providerShareUsageStore';
import { providerShareActiveControllers, revalidateRemoteModelAccess, revokeProviderShareControllers, setProviderShareAccess } from '../dispatch.desktop';
import {
  standbyCatalogBackoff,
  standbyPublishBackoff,
  standbyUsageImportBackoff,
} from '../providerShareAvailabilityBackoff';
import {
  clearAllProviderShareCatalogs,
  getCachedProviderShareCatalogs,
  refreshProviderShareCatalogs,
} from '../../../../../mobile/src/device-link/providerShareCatalogCache';

const createLink: ProviderShareManagementCommand = { action: 'create-link', providerId: 'anthropic' };
const LINK_ID = 'a'.repeat(64);
const issuedLink = { invitation: 'Q'.repeat(43), shareId: 'share-id', expiresAt: '2026-11-18T10:00:00Z' };
const mutations: ProviderShareManagementCommand[] = [
  { action: 'approve', requestId: 'r1' },
  { action: 'reject', requestId: 'r1' },
  { action: 'set-member', memberId: 'm1', status: 'remove' },
];

function executeMemberCommand(entry: 'local' | 'same-account', command: ProviderShareManagementCommand): Promise<unknown> {
  if (entry === 'same-account') return executeProviderShareManagementCommand(command);
  const handle = vi.spyOn(ipcMain, 'handle');
  try {
    registerProviderShareIpc();
    const handler = handle.mock.calls.find(([channel]) => channel === 'provider-share:command')![1];
    return handler({} as Electron.IpcMainInvokeEvent, command);
  } finally {
    handle.mockRestore();
  }
}

it('leaves only received catalogs to the attached Host and retains the desktop management writer', () => {
  const handle = vi.mocked(ipcMain.handle);
  handle.mockClear();
  registerProviderShareIpc({ hostClientMode: true });
  const attached = handle.mock.calls.map(([channel]) => channel);
  expect(attached).not.toContain(PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL);
  expect(attached).toContain('provider-share:command');
  handle.mockClear();
  registerProviderShareIpc();
  const local = handle.mock.calls.map(([channel]) => channel);
  expect(local.filter(channel => channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL)).toHaveLength(1);
  expect(local.filter(channel => channel !== PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL)).toEqual(attached);
});

it.each([[true, true], [false, undefined]])('says whether sharing out is missing because the Host runs tasks (attached: %s)', async (hostClientMode, unsupported) => {
  stopProviderShareRuntime();
  const handle = vi.mocked(ipcMain.handle);
  handle.mockClear();
  registerProviderShareIpc({ hostClientMode });
  const command = handle.mock.calls.find(([channel]) => channel === 'provider-share:command')![1];
  const state = await command({} as Electron.IpcMainInvokeEvent, { action: 'owned', range: 'all' }) as { unsupported?: true };
  expect(state).toMatchObject({ ready: false, shares: [] });
  expect(state.unsupported).toBe(unsupported);
});

it('persists private received notes in the requesting account and rejects stale IPC owners', async () => {
  state.noteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-received-note-'));
  try {
    registerProviderShareIpc();
    const handler = (channel: string) => vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel)![1];
    const write = handler(PROVIDER_SHARE_IPC.SET_NOTE);
    const read = handler(PROVIDER_SHARE_IPC.READ_NOTES);
    const owner = { dataOwnerId: state.owner, ownerGeneration: 1 };
    const event = {} as Electron.IpcMainInvokeEvent;
    const seen: Record<string, string>[] = [];
    const unsubscribe = providerShareReceivedNotes.onChanged(() => seen.push(providerShareReceivedNotes.read()));
    await write(event, owner, 'share-2', 'Office');
    unsubscribe();
    expect(seen).toEqual([{ 'share-2': 'Office' }]);
    expect(JSON.parse(fs.readFileSync(path.join(state.noteRoot, state.owner, 'provider-share-received-notes.json'), 'utf8')))
      .toEqual({ notes: { 'share-2': 'Office' } });
    expect(localBroadcast).toHaveBeenCalledWith(PROVIDER_SHARE_IPC.NOTES_CHANGED, owner);
    localBroadcast.mockClear();
    const pending = write(event, owner, 'share-2', 'Late');
    state.owner = 'owner-b';
    await expect(pending).rejects.toThrow('PRECONDITION_FAILED');
    await expect(read(event, { ...owner, dataOwnerId: state.owner })).resolves.toEqual({});
    await expect(write(event, owner, 'share-2', 'Wrong')).rejects.toThrow('PRECONDITION_FAILED');
    expect(fs.existsSync(path.join(state.noteRoot, state.owner, 'provider-share-received-notes.json'))).toBe(false);
    expect(localBroadcast).not.toHaveBeenCalled();
    state.owner = owner.dataOwnerId;
    await expect(read(event, owner)).resolves.toEqual({ 'share-2': 'Office' });
    await write(event, owner, 'share-2', '');
    await expect(read(event, owner)).resolves.toEqual({});
  } finally {
    fs.rmSync(state.noteRoot, { recursive: true, force: true });
    state.noteRoot = '';
  }
});

function saveMemberNote(entry: 'local' | 'same-account'): Promise<unknown> {
  return executeMemberCommand(entry, { action: 'set-member-note', memberId: 'm1', note: 'Alice' });
}

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-share-management-'));
afterAll(() => { fs.rmSync(userData, { recursive: true, force: true }); });

beforeEach(() => {
  vi.resetAllMocks();
  state.noteRoot = userData;
  pendingRevocations.clear();
  fileRename.mockImplementation(fsp.rename);
  pluginEngineAccounts.identities.clear();
  pluginEngineViews.views = [];
  pluginEngineViews.offered.clear();
  windowRouting.windows = [];
  windowRouting.notifications = [];
  windowRouting.focusMain.mockReturnValue(true);
  state.owner = 'owner-a';
  state.boundaryPending = false;
  agentNetRoutes.routes.clear();
  usageStores.actual = null;
  activeCatalogOverride.value = null;
  listProviders.mockResolvedValue([{ id: 'anthropic', name: 'Anthropic', connected: true, agents: ['claude-code'] }]);
  received.shares = [];
  received.ready = true;
  clearAllProviderShareCatalogs();
  identityCard.mockResolvedValue({ card: 'test-identity-card' });
  api.createLink.mockResolvedValue({ ...issuedLink, linkId: LINK_ID });
  api.approve.mockResolvedValue({ ok: true });
  api.reject.mockResolvedValue({ ok: true });
  api.setMember.mockResolvedValue({ status: 'removed', authorityCommit: fixtureCommit });
  host.refresh.mockResolvedValue(undefined);
  host.complete.mockReturnValue(null);
  host.changed.mockReturnValue(() => undefined);
  memberNotes.read.mockReturnValue({});
  reshareList.mockReturnValue([]);
  usageStores.memberQuery.mockReturnValue([]);
  vi.mocked(providerShareActiveControllers).mockReturnValue([]);
  memberNotes.set.mockResolvedValue(undefined);
  modelAccess.read.mockReturnValue({ models: null, providerModels: null });
  modelAccess.set.mockImplementation(async (_provider, _models, _member, assertCurrent) => { assertCurrent(); });
  fastPolicy.allows.mockReturnValue(true);
  fastPolicy.set.mockImplementation(async (_provider, allowed, assertCurrent) => { assertCurrent(); fastPolicy.allows.mockReturnValue(allowed); });
  fastPolicy.changed.mockResolvedValue(undefined);
  host.snapshot.mockReturnValue([{ requests: [{ requestId: 'r1' }], members: [{ memberId: 'm1' }] }]);
  usageStores.ownHistory.mockReturnValue({ self: { lastUsedAt: null, days: [] }, relays: [] });
  usageStores.memberHistory.mockReturnValue([]);
  usageStores.memberTokenSnapshot.mockReturnValue({ available: true, models: [],
    windowStart: '2026-10-11', windowEnd: '2026-10-17', nextWindowAt: new Date(2026, 9, 18).getTime() });
  usageStores.enqueueDirectCleanup.mockResolvedValue(undefined);
  usageStores.listPendingDirectCleanup.mockReturnValue([]);
  usageStores.acknowledgeDirectCleanup.mockResolvedValue(undefined);
  usageStores.pricing.mockResolvedValue(null);
  usageStores.referencePricing.mockReturnValue({});
  usageStores.priceOverrides.mockReturnValue({});
  startProviderShareRuntime(vi.fn());
});

afterEach(() => { setBroadcastTapListener(null); stopProviderShareRuntime(); });

describe('local roster export', () => {
  const stamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const event = { sender: {} } as Electron.IpcMainInvokeEvent;
  const capturedAt = '2026-10-16T08:00:00.000Z';
  const member = { memberId: 'fixture-member-full-id', displayName: '=guest', status: 'active', joinedAt: '2026-10-01T00:00:00Z' };
  const share = { providerId: 'anthropic', hostDeviceId: 'host-device', shareId: 'share-1', members: [member] };
  let dir: string;
  let destination: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-roster-test-'));
    destination = path.join(dir, 'members.csv');
    api.listOwned.mockResolvedValue([share, { ...share, providerId: 'other' }, { ...share, hostDeviceId: 'other' }]);
    memberNotes.readStrict.mockResolvedValue({ [member.memberId]: 'A,"B"\nC' });
    nativeReplace.mockRejectedValue(new Error('synthetic native replacement failure'));
    registerProviderShareIpc();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function save(expectedOwner = stamp, providerId = 'anthropic') {
    const calls = vi.mocked(ipcMain.handle).mock.calls;
    const handler = calls.find(([channel]) => channel === PROVIDER_SHARE_IPC.EXPORT_ROSTER)![1];
    return handler(event, providerId, expectedOwner);
  }

  it.each(['entry', 'notes', 'dialog', 'publish'] as const)('preserves the destination when sender trust fails at %s', async phase => {
    fs.writeFileSync(destination, 'original');
    let trusted = phase !== 'entry';
    vi.mocked(assertTrustedAppRendererEvent).mockImplementation(() => {
      if (!trusted) throwIpcError('PERMISSION_DENIED', 'Synthetic untrusted renderer');
    });
    if (phase === 'notes') {
      memberNotes.readStrict.mockImplementationOnce(async () => {
        trusted = false;
        return {};
      });
    }
    saveDialog.mockImplementationOnce(async () => {
      if (phase === 'dialog') trusted = false;
      if (phase === 'publish') {
        memberNotes.readStrict.mockImplementationOnce(async () => {
          trusted = false;
          return {};
        });
      }
      return { canceled: false, filePath: destination };
    });

    await expect(save()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(assertTrustedAppRendererEvent).toHaveBeenCalledWith(event);
    expect(fs.readFileSync(destination, 'utf8')).toBe('original');
    expect(fs.readdirSync(dir)).toEqual(['members.csv']);
    expect(fileRename).not.toHaveBeenCalled();
    expect(nativeReplace).not.toHaveBeenCalled();
    if (phase === 'entry' || phase === 'notes') expect(saveDialog).not.toHaveBeenCalled();
    if (phase === 'entry') {
      expect(memberNotes.readStrict).not.toHaveBeenCalled();
      expect(api.listOwned).not.toHaveBeenCalled();
    }
  });

  it('uses the authoritative roster while the host cache still contains a departed member', async () => {
    host.complete.mockReturnValue([share]);
    const freshMember = { ...member, memberId: 'fresh-member-id' };
    api.listOwned.mockResolvedValue([{ ...share, members: [freshMember] }]);
    saveDialog.mockResolvedValueOnce({ canceled: false, filePath: destination });
    await save();
    const csv = fs.readFileSync(destination, 'utf8');
    expect(csv).toContain('"fresh-member-id"');
    expect(csv).not.toContain('"fixture-member-full-id"');
    expect(api.listOwned).toHaveBeenCalledTimes(2);
  });

  it('preserves the destination when an authoritative member departure occurs in the dialog', async () => {
    fs.writeFileSync(destination, 'original');
    saveDialog.mockImplementationOnce(async () => {
      api.listOwned.mockResolvedValue([]);
      return { canceled: false, filePath: destination };
    });
    await expect(save()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(fs.readFileSync(destination, 'utf8')).toBe('original');
    expect(fs.readdirSync(dir)).toEqual(['members.csv']);
    expect(fileRename).not.toHaveBeenCalled();
    expect(api.listOwned).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['prepare', 'rejected'], ['prepare', 'partial'], ['prepare', 'unavailable'],
    ['publish', 'rejected'], ['publish', 'partial'], ['publish', 'unavailable'],
  ] as const)('preserves the destination when the authoritative read is %s/%s', async (phase, failure) => {
    fs.writeFileSync(destination, 'original');
    const failRead = () => {
      if (failure === 'rejected') api.listOwned.mockRejectedValueOnce(new Error('synthetic private service error'));
      else api.listOwned.mockResolvedValueOnce(Object.assign([share], failure === 'partial'
        ? { authorityIncomplete: true } : { unavailableShareIds: [share.shareId] }));
    };
    if (phase === 'prepare') failRead();
    saveDialog.mockImplementationOnce(async () => {
      if (phase === 'publish') failRead();
      return { canceled: false, filePath: destination };
    });
    await expect(save()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] The current member roster is unavailable',
    });
    expect(fs.readFileSync(destination, 'utf8')).toBe('original');
    expect(fs.readdirSync(dir)).toEqual(['members.csv']);
    expect(fileRename).not.toHaveBeenCalled();
    if (phase === 'prepare') expect(saveDialog).not.toHaveBeenCalled();
  });

  it.each([
    ['prepare', 'owner'], ['prepare', 'sender'], ['publish', 'owner'], ['publish', 'sender'],
  ] as const)('rejects the authoritative read after %s/%s changes', async (phase, boundary) => {
    fs.writeFileSync(destination, 'original');
    const lateRead = () => api.listOwned.mockImplementationOnce(async () => {
      if (boundary === 'owner') state.owner = 'owner-b';
      else vi.mocked(assertTrustedAppRendererEvent).mockImplementation(() => {
        throwIpcError('PERMISSION_DENIED', 'Synthetic untrusted renderer');
      });
      return [share];
    });
    if (phase === 'prepare') lateRead();
    saveDialog.mockImplementationOnce(async () => {
      if (phase === 'publish') lateRead();
      return { canceled: false, filePath: destination };
    });
    await expect(save()).rejects.toMatchObject({ code: boundary === 'owner' ? 'PRECONDITION_FAILED' : 'PERMISSION_DENIED' });
    expect(fs.readFileSync(destination, 'utf8')).toBe('original');
    expect(fs.readdirSync(dir)).toEqual(['members.csv']);
    expect(fileRename).not.toHaveBeenCalled();
    if (phase === 'prepare') expect(saveDialog).not.toHaveBeenCalled();
  });

  it.each(['new', 'existing', 'EPERM', 'EEXIST'])('saves the authorized snapshot at the chosen location (%s)', async mode => {
    if (mode !== 'new') fs.writeFileSync(destination, 'original');
    if (mode === 'EPERM' || mode === 'EEXIST') {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      fileRename.mockImplementation(async (source, target) => {
        if (target === destination) throw Object.assign(new Error('cannot overwrite'), { code: mode });
        return fsp.rename(source, target);
      });
      nativeReplace.mockImplementationOnce(async (source, target) => {
        await fsp.copyFile(source, target);
        await fsp.unlink(source);
      });
    }
    vi.setSystemTime(new Date(capturedAt));
    saveDialog.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date('2026-10-16T08:01:00Z'));
      return { canceled: false, filePath: destination };
    });
    await save();
    const expected = '\uFEFFshare_id,member_id,display_name,note,status,captured_at\r\n'
      + `"share-1","fixture-member-full-id","'=guest","A,""B""\nC","active","${capturedAt}"\r\n`;
    expect(fs.readFileSync(destination)).toEqual(Buffer.from(expected));
    if (mode === 'EPERM' || mode === 'EEXIST') expect(nativeReplace).toHaveBeenCalledOnce();
    expect(fs.readdirSync(dir)).toEqual(['members.csv']);
  });

  it('exports the legacy custom:xai provider through the same save boundary', async () => {
    api.listOwned.mockResolvedValue([{ ...share, providerId: 'custom:xai' }]);
    saveDialog.mockResolvedValueOnce({ canceled: false, filePath: destination });
    await save(stamp, 'custom:xai');
    expect(fs.readFileSync(destination, 'utf8')).toContain('"fixture-member-full-id"');
  });

  it.each(['prepare', 'confirm'] as const)('preserves an existing export when notes cannot be read at %s', async phase => {
    fs.writeFileSync(destination, 'original');
    if (phase === 'prepare') {
      memberNotes.readStrict.mockImplementationOnce(() => { throw new Error('synthetic unreadable notes'); });
    }
    saveDialog.mockImplementationOnce(async () => {
      memberNotes.readStrict.mockImplementationOnce(() => { throw new Error('synthetic unreadable notes'); });
      return { canceled: false, filePath: destination };
    });
    await expect(save()).rejects.toThrow();
    expect(fs.readFileSync(destination, 'utf8')).toBe('original');
    expect(fs.readdirSync(dir)).toEqual(['members.csv']);
    if (phase === 'prepare') expect(saveDialog).not.toHaveBeenCalled();
  });

  it('leaves the destination alone when the owner cancels', async () => {
    saveDialog.mockResolvedValueOnce({ canceled: true, filePath: destination });
    await save();
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(api.listOwned).toHaveBeenCalledOnce();
  });

  it('preserves an existing file when the owner changes in the dialog', async () => {
    fs.writeFileSync(destination, 'original');
    saveDialog.mockImplementationOnce(async () => {
      state.owner = 'owner-b';
      return { canceled: false, filePath: destination };
    });
    await expect(save()).rejects.toThrow();
    expect(fs.readFileSync(destination, 'utf8')).toBe('original');
    expect(fs.readdirSync(dir)).toEqual(['members.csv']);
  });

  it('rejects a late note read after the owner changes', async () => {
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    let finish!: (notes: Record<string, string>) => void;
    memberNotes.readStrict.mockImplementationOnce(() => {
      started();
      return new Promise(resolve => { finish = resolve; });
    });
    const pending = save();
    await reading;
    state.owner = 'owner-b';
    finish({ [member.memberId]: 'Team A' });
    await expect(pending).rejects.toThrow();
    expect(saveDialog).not.toHaveBeenCalled();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('preserves the destination when a note changes during the final roster request', async () => {
    fs.writeFileSync(destination, 'original');
    saveDialog.mockImplementationOnce(async () => {
      api.listOwned.mockImplementationOnce(async () => {
        memberNotes.readStrict.mockResolvedValue({ [member.memberId]: 'Updated note' });
        return [share];
      });
      return { canceled: false, filePath: destination };
    });
    await expect(save()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(fs.readFileSync(destination, 'utf8')).toBe('original');
    expect(fs.readdirSync(dir)).toEqual(['members.csv']);
    expect(fileRename).not.toHaveBeenCalled();
  });

  it('preserves the destination when a member is reapproved with a new membership generation', async () => {
    fs.writeFileSync(destination, 'original');
    saveDialog.mockImplementationOnce(async () => {
      api.listOwned.mockResolvedValue([{ ...share, members: [{ ...member, joinedAt: '2026-10-16T08:01:00Z' }] }]);
      return { canceled: false, filePath: destination };
    });
    await expect(save()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(fs.readFileSync(destination, 'utf8')).toBe('original');
    expect(fs.readdirSync(dir)).toEqual(['members.csv']);
    expect(fileRename).not.toHaveBeenCalled();
  });

  it('rejects device-link callers before opening a local dialog', async () => {
    await expect(runDeviceLinkInvokeContext(
      { controllerDeviceId: 'other', channel: PROVIDER_SHARE_IPC.EXPORT_ROSTER }, () => save(),
    )).rejects.toThrow('local only');
    expect(saveDialog).not.toHaveBeenCalled();
  });

  it('rejects a stale page before opening the dialog', async () => {
    await expect(save({ ...stamp, ownerGeneration: 0 })).rejects.toThrow();
    expect(saveDialog).not.toHaveBeenCalled();
  });

  it('reports a failed replacement without exposing the selected path or leaving a partial file', async () => {
    fs.mkdirSync(destination);
    saveDialog.mockResolvedValueOnce({ canceled: false, filePath: destination });
    await expect(save()).rejects.toThrow('Could not save the member roster');
    expect(fs.readdirSync(dir)).toEqual(['members.csv']);
    expect(fs.statSync(destination).isDirectory()).toBe(true);
  });
});

function backgroundWindow(focused = false): BrowserWindow {
  return {
    isDestroyed: () => false, isMinimized: () => false, isVisible: () => true,
    isFocused: () => focused, restore: vi.fn(), show: vi.fn(), focus: vi.fn(), setAlwaysOnTop: vi.fn(),
  } as unknown as BrowserWindow;
}

it.each([true, false])('routes invitation activation to main without touching a helper (main available: %s)', (available) => {
  const helper = backgroundWindow();
  windowRouting.windows = [helper];
  windowRouting.focusMain.mockReturnValue(available);
  openProviderShareJoin('cindy://provider-share/join?test=synthetic');
  expect(helper.show).not.toHaveBeenCalled();
  expect(helper.focus).not.toHaveBeenCalled();
  expect(windowRouting.focusMain).toHaveBeenCalledOnce();
});

it.each(['background', 'helper-focused', 'app-focused'] as const)(
  'keeps receipt passive and only notification activation focuses main (%s)', async (foreground) => {
    const helper = backgroundWindow(foreground === 'helper-focused');
    const main = backgroundWindow(foreground === 'app-focused');
    markAppContentWindow(main);
    windowRouting.windows = [helper, main];
    const callbacks = vi.mocked(startProviderShareHost).mock.calls.at(-1)![0];
    callbacks.requested({
      requestId: 'synthetic', displayName: 'Test', avatarUrl: null, region: 'global', pairingCode: '4827',
      createdAt: '2026-11-09T00:00:00Z', expiresAt: '2026-11-10T00:00:00Z',
    }, { shareId: 'synthetic', hostDeviceId: 'host-device', providerId: 'test', providerLabel: 'Test', createdAt: '', members: [], requests: [] }, false);
    expect(windowRouting.focusMain).not.toHaveBeenCalled();
    if (foreground === 'app-focused') {
      expect(windowRouting.notifications).toHaveLength(0);
    } else {
      await vi.waitFor(() => expect(windowRouting.notifications).toHaveLength(1));
      windowRouting.notifications[0].emit('click');
      expect(windowRouting.focusMain).toHaveBeenCalledOnce();
    }
    expect(helper.show).not.toHaveBeenCalled();
    expect(helper.focus).not.toHaveBeenCalled();
  },
);

it('delivers teardown invalidation only to live local frames', () => {
  const target = (destroyed: boolean, detached: boolean) => {
    const send = vi.fn();
    return { isDestroyed: () => false, webContents: {
      isDestroyed: () => false, isCrashed: () => false, send,
      mainFrame: { isDestroyed: () => destroyed, detached, send },
    } };
  };
  const disposed = target(true, false);
  const detached = target(false, true);
  const live = target(false, false);
  startProviderShareRuntime(broadcast);
  windowRouting.windows = [disposed, detached, live] as unknown as BrowserWindow[];
  stopProviderShareRuntime();
  expect(disposed.webContents.send).not.toHaveBeenCalled();
  expect(detached.webContents.send).not.toHaveBeenCalled();
  expect(live.webContents.send).toHaveBeenCalledWith(CONTROLLED_MODEL_CATALOG_CHANGED, {},
    { dataOwnerId: 'owner-a', ownerGeneration: 1 });
});

it.each(['catalog', 'received', 'stop'] as const)('forwards %s invalidation to remote catalog viewers', trigger => {
  const local = vi.fn();
  const remote = vi.fn();
  startProviderShareRuntime(local);
  setBroadcastTapListener(remote);
  const events = vi.mocked(startProviderShareGuest).mock.lastCall![0];
  if (trigger === 'catalog') events.catalogChanged!('share:b-only');
  else if (trigger === 'received') events.changed([], true);
  else stopProviderShareRuntime();
  const payload = trigger === 'received' ? { receivedChangeSequence: 7 } : {};
  expect(local).toHaveBeenCalledWith(CONTROLLED_MODEL_CATALOG_CHANGED, payload);
  expect(remote).toHaveBeenCalledWith(CONTROLLED_MODEL_CATALOG_CHANGED, payload,
    { dataOwnerId: 'owner-a', ownerGeneration: 1 });
});

it('refreshes local windows but does not push a catalog change for an unchanged received poll', () => {
  const local = vi.fn();
  const remote = vi.fn();
  startProviderShareRuntime(local);
  setBroadcastTapListener(remote);
  const events = vi.mocked(startProviderShareGuest).mock.lastCall![0];
  events.changed([], false);
  expect(local).toHaveBeenCalledWith(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, []);
  expect(local).not.toHaveBeenCalledWith(CONTROLLED_MODEL_CATALOG_CHANGED, expect.anything());
  expect(remote).not.toHaveBeenCalledWith(CONTROLLED_MODEL_CATALOG_CHANGED, expect.anything(), expect.anything());
});

it('propagates a per-share provider denial as an empty zero-budget catalog and keeps transient neighbors', async () => {
  const provider = (id = 'anthropic') => ({
    id, name: 'Anthropic', source: 'builtin', agents: ['claude-code'], auth: { method: 'none' },
    routing: { 'claude-code': { upstream: 'https://example.invalid', authStrategy: 'none' } },
    models: { 'claude-code': [] }, connected: true,
  });
  const receivedShare = (id: string): ProviderShareReceived => ({
    shareId: id, memberId: 'm-' + id, providerId: 'anthropic', providerLabel: 'Anthropic',
    hostDeviceId: 'host-' + id, deviceName: 'Device ' + id,
    owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: true, hostCapable: true,
  });
  const mobileShare = (id: string, catalog: unknown) => ({
    agentDeviceId: 'share:' + id, shareId: id, providerId: 'anthropic', providerLabel: 'Anthropic',
    deviceName: 'Device ' + id, owner: { displayName: 'Owner', avatarUrl: null },
    status: 'active', hostOnline: true, catalog,
  });
  received.shares = [receivedShare('a'), receivedShare('b'), receivedShare('c'), receivedShare('d'), receivedShare('e')];
  const invoke = vi.fn(async (agentDeviceId: string): Promise<InvokeResultPayload> => {
    if (agentDeviceId === 'share:a') {
      return { ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } };
    }
    if (agentDeviceId === 'share:b') return { ok: true, result: { providers: [provider()] } };
    if (agentDeviceId === 'share:d') throw Object.assign(new Error('revoked'), { code: 'ACCESS_REVOKED' });
    if (agentDeviceId === 'share:e') {
      throw Object.assign(new Error('disabled'), { code: 'PROVIDER_SHARE_CROSS_REGION_DISABLED' });
    }
    return { ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'timeout' } };
  });
  stopProviderShareRuntime();
  startProviderShareRuntime(vi.fn(), { invoke });
  registerProviderShareIpc();
  const handler = vi.mocked(ipcMain.handle).mock.calls
    .find(([channel]) => channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL)![1];
  const producerResult = await handler({} as Electron.IpcMainInvokeEvent,
    [{ capabilities: ['provider-logo-kinds-v2'] }]) as { ready: boolean; shares: Array<{
      agentDeviceId: string; shareId: string; catalog: unknown }> };
  const producerById = new Map(producerResult.shares.map(share => [share.shareId, share]));
  expect(producerById.get('a')?.catalog).toEqual({ providers: [],
    providerContinuity: { stale: true, remainingMs: 0 } });
  expect((producerById.get('b')?.catalog as { providers?: unknown[] } | null)?.providers).toHaveLength(1);
  expect(producerById.get('b')).toMatchObject({
    favoriteSource: { shareId: 'b', memberId: 'm-b', providerId: 'anthropic', owner: { region: 'global' } },
  });
  expect(producerById.get('c')?.catalog).toBeNull();
  expect(producerById.get('d')?.catalog).toEqual({ providers: [],
    providerContinuity: { stale: true, remainingMs: 0 } });
  expect(producerById.get('e')?.catalog).toBeNull();

  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  try {
    const seededCatalog = { providers: [provider()],
      providerContinuity: { stale: false, remainingMs: 10_000 } };
    await refreshProviderShareCatalogs('host', async () => ({ ready: true, shares: [
      mobileShare('a', seededCatalog), mobileShare('b', seededCatalog), mobileShare('c', seededCatalog),
      mobileShare('d', seededCatalog), mobileShare('e', seededCatalog),
    ] }));
    expect(getCachedProviderShareCatalogs('host')?.filter(entry => entry.payload))
      .toHaveLength(5);

    await vi.advanceTimersByTimeAsync(500);
    await refreshProviderShareCatalogs('host', async () => producerResult);
    const after = new Map((getCachedProviderShareCatalogs('host') ?? []).map(entry => [entry.shareId, entry]));
    expect(after.get('a')?.payload).toBeNull();
    expect(after.get('b')?.payload?.providers).toHaveLength(1);
    expect(after.get('c')?.payload?.providers).toHaveLength(1);
    expect(after.get('d')?.payload).toBeNull();
    expect(after.get('e')?.payload?.providers).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(9_501);
    const expired = new Map((getCachedProviderShareCatalogs('host') ?? []).map(entry => [entry.shareId, entry]));
    expect(expired.get('c')?.payload).toBeNull();
    expect(expired.get('e')?.payload).toBeNull();

    const freshA = { ...producerById.get('a')!, catalog: { providers: [provider()] } };
    await refreshProviderShareCatalogs('host', async () => ({ ...producerResult,
      shares: [freshA, producerById.get('b')!, producerById.get('c')!, producerById.get('d')!, producerById.get('e')!] }));
    const recovered = new Map((getCachedProviderShareCatalogs('host') ?? []).map(entry => [entry.shareId, entry]));
    expect(recovered.get('a')?.payload?.providers).toHaveLength(1);
    expect(recovered.get('b')?.payload?.providers).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    clearAllProviderShareCatalogs();
  }
});

describe('direct guest deletion delivery', () => {
  it('blocks a reapproved member until local purge and the old M forget complete after restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-share-rejoin-'));
    try {
      stopProviderShareRuntime();
      const file = path.join(dir, 'usage.json');
      let store = usageStores.actual = createProviderShareUsageStore(file);
      const route = { ownerScope: 'owner-a', ownerDeviceId: 'host-device', shareId: 'share-1', memberId: 'm1',
        memberJoinedAt: 'g1', guestDeviceId: 'G', sessionId: 'old-task', executorDeviceId: 'M',
        executorProviderId: 'local', agentKind: 'codex', providerId: 'p', memberKey: 'M', model: 'gpt',
        generation: '11111111-1111-4111-8111-111111111111', expiresAt: Date.now() + 30 * 60_000 };
      const snapshot = (joinedAt: string, status: 'active' | 'paused' = 'active'): ProviderShareOwned[] => [{
        shareId: route.shareId, providerId: 'p', providerLabel: 'P', hostDeviceId: 'host-device', createdAt: 'x', requests: [],
        members: [{ memberId: 'm1', joinedAt, status, displayName: 'Guest', avatarUrl: null, region: 'global' }],
      }];
      startProviderShareRuntime(vi.fn());
      let callbacks = vi.mocked(startProviderShareHost).mock.lastCall![0];
      await callbacks.prepareSnapshot!(snapshot('g1'));
      await store.registerDirectReceiptRoute(route);
      await store.commitDirectReceiptRoute(route);
      await callbacks.prepareSnapshot!(snapshot('g1', 'paused'));
      await callbacks.prepareSnapshot!(snapshot('g1'));
      expect(revokeProviderShareControllers).not.toHaveBeenCalled();
      expect(store.findDirectTaskLocation(route)?.executorDeviceId).toBe('M');
      stopProviderShareRuntime();
      store = usageStores.actual = createProviderShareUsageStore(file);
      let acknowledge!: (result: { ok: true; result: object }) => void;
      const invoke = vi.fn(() => new Promise<{ ok: true; result: object }>((resolve) => { acknowledge = resolve; }));
      startProviderShareRuntime(vi.fn(), { invoke });
      callbacks = vi.mocked(startProviderShareHost).mock.lastCall![0];
      await callbacks.prepareSnapshot!(snapshot('g2'));
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
      expect(store.findDirectTaskLocation(route)).toBeNull();
      expect(callbacks.memberReady!({ shareId: route.shareId, memberId: 'm1', joinedAt: 'g2' })).toBe(false);
      const renewed = { ...route, memberJoinedAt: 'g2', generation: '22222222-2222-4222-8222-222222222222' };
      await expect(store.registerDirectReceiptRoute(renewed)).rejects.toThrow('cleanup is pending');
      expect(store.listPendingMemberCleanup('owner-a', 'host-device')).toHaveLength(1);
      await store.acknowledgeMemberCleanup(store.listPendingMemberCleanup('owner-a', 'host-device')[0]!);
      expect(callbacks.memberReady!({ shareId: route.shareId, memberId: 'm1', joinedAt: 'g2' })).toBe(false);
      expect(invoke).toHaveBeenCalledWith('M', REMOTE_AGENT_CHANNEL, [expect.objectContaining({
        op: 'forget', directGuest: expect.objectContaining({ shareId: 'share-1', memberId: 'm1', guestDeviceId: 'G' }),
      })], expect.any(Object));
      acknowledge({ ok: true, result: {} });
      await vi.waitFor(() => expect(callbacks.memberReady!({ shareId: route.shareId, memberId: 'm1', joinedAt: 'g2' })).toBe(true));
      expect(store.findDirectTaskLocation(route)).toBeNull();
      await store.registerDirectReceiptRoute(renewed);
    } finally {
      stopProviderShareRuntime();
      usageStores.actual = null;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends a scoped, retryable forget to the recorded executor', async () => {
    const target = { ownerScope: 'owner-a', shareId: 'share-1', memberId: 'm1',
      guestDeviceId: 'guest-pc', executorDeviceId: 'executor-pc',
      pendingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', cleanupEpoch: 1 };
    usageStores.listPendingDirectCleanup.mockReturnValue([target]);
    const invoke = vi.fn().mockResolvedValueOnce({ ok: false, error: { code: 'DEVICE_OFFLINE' } })
      .mockResolvedValue({ ok: true, result: {} });
    stopProviderShareRuntime();
    startProviderShareRuntime(vi.fn(), { invoke });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    expect(usageStores.acknowledgeDirectCleanup).not.toHaveBeenCalled();

    const callbacks = vi.mocked(startProviderShareHost).mock.lastCall![0];
    callbacks.revoked({ shareId: target.shareId, memberId: target.memberId }, true);
    await vi.waitFor(() => expect(usageStores.enqueueDirectCleanup).toHaveBeenCalledWith(
      'owner-a', expect.any(Function)));
    const matcher = usageStores.enqueueDirectCleanup.mock.lastCall![1];
    expect(matcher(target)).toBe(true);
    expect(matcher({ ...target, memberId: 'another' })).toBe(false);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    expect(invoke).toHaveBeenLastCalledWith('executor-pc', REMOTE_AGENT_CHANNEL, [{
      op: 'forget', directGuest: { shareId: 'share-1', memberId: 'm1', guestDeviceId: 'guest-pc',
        forgetId: target.pendingId, cleanupEpoch: 1 },
    }], expect.objectContaining({ preSend: expect.any(Function) }));
    await vi.waitFor(() => expect(usageStores.acknowledgeDirectCleanup).toHaveBeenCalledWith(target));
  });
});

const historyRow = (index: number, model = 'model-' + index): ProviderUsageHistoryView['self']['days'][number] => ({
  day: '2026-10-17',
  kind: 'claude-code',
  providerId: 'anthropic',
  memberKey: 'local',
  model,
  turns: 1,
  inputTokens: 1,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheCreateTokens: 0,
  amount: null,
});

const historyWithRows = (rows: ProviderUsageHistoryView['self']['days']): ProviderUsageHistoryView => ({
  providerId: 'anthropic',
  todayKey: '2026-10-17',
  coverageStart: null,
  self: { lastUsedAt: null, days: rows },
  relays: [],
  members: [],
});

describe('provider share usage estimates', () => {
  const quote: ModelPriceQuote = {
    providerId: 'openai', modelId: 'gpt-6.1-sol', currency: 'USD',
    source: 'provider-reference', approximate: true,
    inputPerMtok: 2, outputPerMtok: 10, cacheReadPerMtok: 0.2,
  };
  const row = () => ({
    ...historyRow(0, 'gpt-6.1-sol [high]'), providerId: 'openai', kind: 'codex',
    inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 2_000, sdkCostUsd: 0,
  });

  async function readEstimate(providerId = 'openai', sdkCostUsd = 0) {
    usageStores.ownHistory.mockReturnValue({
      self: { lastUsedAt: null, days: [{ ...row(), providerId, sdkCostUsd }] }, relays: [],
    });
    const result = await executeProviderShareManagementCommand({ action: 'usage-history', providerId }) as ProviderUsageHistoryView;
    return result.self.days[0]?.amount;
  }

  it('prices OpenAI self, relay and member usage from engine-specific reference quotes', async () => {
    usageStores.pricing.mockResolvedValue({ xd: { 'gpt-6.1-sol': { ...quote, providerId: 'xd', inputPerMtok: 999 } } });
    usageStores.referencePricing.mockReturnValue({ openai: {
      'gpt-6.1-sol': { ...quote, inputPerMtok: 999 },
      'gpt-6.1-sol\u0000codex': quote,
    } });
    usageStores.ownHistory.mockReturnValue({
      self: { lastUsedAt: null, days: [row()] },
      relays: [{ deviceId: 'relay', lastUsedAt: null, days: [row()] }],
    });
    host.snapshot.mockReturnValue([{ providerId: 'openai', shareId: 's', members: [{ memberId: 'm1' }] }]);
    usageStores.memberHistory.mockReturnValue([{ shareId: 's', memberId: 'm1', lastUsedAt: null, days: [row()] }]);
    const result = await executeProviderShareManagementCommand({ action: 'usage-history', providerId: 'openai' }) as ProviderUsageHistoryView;
    for (const usage of [result.self, result.relays[0]!, result.members[0]!]) {
      expect(usage.days[0]?.amount?.amount).toBeCloseTo(0.0034, 8);
      expect(usage.days[0]?.amount?.currency).toBe('USD');
    }
  });

  it('keeps Cindy AI on Gateway prices and applies its discount once', async () => {
    usageStores.pricing.mockResolvedValue({ xd: { 'gpt-6.1-sol': {
      ...quote, providerId: 'xd', source: 'gateway', costDiscount: 0.5,
    } } });
    usageStores.referencePricing.mockReturnValue({ xd: { 'gpt-6.1-sol': { ...quote, inputPerMtok: 999 } } });
    expect(await readEstimate('xd')).toEqual({ amount: 0.0017, currency: 'USD' });
  });

  it('refreshes the reference snapshot on the next query after a price change', async () => {
    usageStores.referencePricing.mockReturnValue({ openai: { 'gpt-6.1-sol': quote } });
    expect((await readEstimate())?.amount).toBeCloseTo(0.0034, 8);
    usageStores.referencePricing.mockReturnValue({ openai: { 'gpt-6.1-sol': { ...quote, inputPerMtok: 4 } } });
    expect((await readEstimate())?.amount).toBeCloseTo(0.0054, 8);
  });

  it.each([
    { sdkCostUsd: 0, expected: null },
    { sdkCostUsd: 0.25, expected: { amount: 0.25, currency: 'USD' } },
  ])('retains SDK fallback or unknown when no quote exists ($sdkCostUsd)', async ({ sdkCostUsd, expected }) => {
    expect(await readEstimate('openai', sdkCostUsd)).toEqual(expected);
  });

  it('falls back to SDK cost when reference pricing cannot be read', async () => {
    usageStores.referencePricing.mockImplementation(() => { throw new Error('pricing unavailable'); });
    expect(await readEstimate('deepseek', 0.25)).toEqual({ amount: 0.25, currency: 'USD' });
  });

  it('selects input price bands per average turn instead of the aggregate total', async () => {
    usageStores.referencePricing.mockReturnValue({ openai: { 'gpt-6.1-sol': {
      ...quote,
      inputTokenPriceBands: [
        { minInputTokens: 0, maxInputTokens: 272_001, inputPerMtok: 2, outputPerMtok: 10, cacheReadPerMtok: 0.2 },
        { minInputTokens: 272_001, inputPerMtok: 4, outputPerMtok: 15, cacheReadPerMtok: 0.4 },
      ],
    } } });
    const read = async (turns: number) => {
      usageStores.ownHistory.mockReturnValue({ self: { lastUsedAt: null, days: [{
        ...row(), turns, inputTokens: 300_000, outputTokens: 1_000, cacheReadTokens: 0,
      }] }, relays: [] });
      const result = await executeProviderShareManagementCommand({ action: 'usage-history', providerId: 'openai' }) as ProviderUsageHistoryView;
      return result.self.days[0]?.amount?.amount;
    };
    expect(await read(10)).toBeCloseTo(0.61, 8);
    expect(await read(1)).toBeCloseTo(1.215, 8);
  });

  it('prices history rows from the reference catalog effective on that day', async () => {
    const overrides = { snapshot: true };
    usageStores.priceOverrides.mockReturnValue(overrides);
    usageStores.referencePricing.mockImplementation((options?: { at?: string }) =>
      options?.at === '2026-10-17' ? { openai: { 'gpt-6.1-sol': { ...quote, inputPerMtok: 4 } } } : { openai: { 'gpt-6.1-sol': quote } });
    expect((await readEstimate())?.amount).toBeCloseTo(0.0054, 8);
    expect(usageStores.referencePricing).toHaveBeenCalledWith({ at: '2026-10-17', overrides });
  });

  it('resolves a tariff that is no longer effective today', async () => {
    usageStores.referencePricing.mockImplementation((options?: { at?: string }) =>
      options?.at === '2026-10-17' ? { openai: { 'gpt-6.1-sol': quote } } : {});
    expect((await readEstimate())?.amount).toBeCloseTo(0.0034, 8);
  });

  it('does not borrow today\'s price for a day without an effective tariff', async () => {
    usageStores.referencePricing.mockImplementation((options?: { at?: string }) =>
      options?.at === undefined ? { openai: { 'gpt-6.1-sol': quote } } : {});
    expect(await readEstimate()).toBeNull();
  });

  it('builds one reference catalog per day and reads overrides once per query', async () => {
    usageStores.referencePricing.mockReturnValue({ openai: { 'gpt-6.1-sol': quote } });
    usageStores.ownHistory.mockReturnValue({ self: { lastUsedAt: null, days: [
      row(), row(), { ...row(), day: '2026-10-16' },
    ] }, relays: [] });
    await executeProviderShareManagementCommand({ action: 'usage-history', providerId: 'openai' });
    expect(usageStores.referencePricing.mock.calls.map(([options]) => options?.at)).toEqual(['2026-10-17', '2026-10-16']);
    expect(usageStores.priceOverrides).toHaveBeenCalledTimes(1);
  });

  it.each([
    { providerId: 'anthropic', source: 'provider-reference' as const, hasOverride: false, expected: 0.25 },
    { providerId: 'anthropic', source: 'user-override' as const, hasOverride: true, expected: 0.0034 },
    { providerId: 'custom-magpie', source: 'provider-reference' as const, hasOverride: false, expected: 0.0034 },
    { providerId: 'deepseek', source: 'provider-reference' as const, hasOverride: false, expected: 0.0034 },
  ])('applies quote precedence over SDK cost for $providerId ($source)', async ({ providerId, source, hasOverride, expected }) => {
    if (hasOverride) {
      usageStores.priceOverrides.mockReturnValue({
        anthropic_override: {
          providerId: 'anthropic',
          agent: 'codex',
          modelId: 'gpt-6.1-sol',
          values: { inputPerMtok: 2 },
          baseReference: null,
          updatedAt: '2026-10-17T00:00:00Z',
        },
      });
    }
    usageStores.referencePricing.mockReturnValue({
      [providerId]: { 'gpt-6.1-sol': { ...quote, providerId, source } },
    });
    const amount = await readEstimate(providerId, 0.25);
    expect(amount?.amount).toBeCloseTo(expected, 8);
    expect(amount?.currency).toBe('USD');
  });

  it.each([
    { providerId: 'anthropic-work', upstream: 'https://api.anthropic.com', source: 'provider-reference' as const, hasOverride: false, expected: 0.25 },
    { providerId: 'anthropic-work', upstream: 'https://api.anthropic.com', source: 'user-override' as const, hasOverride: true, expected: 0.0034 },
    { providerId: 'anthropic-api', upstream: 'https://relay.example', source: 'provider-reference' as const, hasOverride: false, expected: 0.0034 },
  ])('matches official vs relayed Anthropic precedence in share estimates ($providerId / $source)', async ({
    providerId,
    upstream,
    source,
    hasOverride,
    expected,
  }) => {
    activeCatalogOverride.value = {
      providers: [
        {
          id: providerId,
          name: 'Anthropic API',
          agents: ['codex'],
          routing: { codex: { upstream, wireProtocol: 'anthropic-messages' } },
          models: { codex: [{ id: 'gpt-6.1-sol', name: 'Model', catalogPresetId: 'anthropic-api' }] },
        },
      ],
    };
    if (hasOverride) {
      usageStores.priceOverrides.mockReturnValue({
        custom_override: {
          providerId,
          agent: 'codex',
          modelId: 'gpt-6.1-sol',
          values: { inputPerMtok: 2 },
          baseReference: null,
          updatedAt: '2026-10-17T00:00:00Z',
        },
      });
    }
    usageStores.referencePricing.mockReturnValue({
      [providerId]: { 'gpt-6.1-sol': { ...quote, providerId, source } },
    });
    const amount = await readEstimate(providerId, 0.25);
    expect(amount?.amount).toBeCloseTo(expected, 8);
    expect(amount?.currency).toBe('USD');
  });

  it.each([
    { hasTokens: true, hasQuote: false, expected: null },
    { hasTokens: false, hasQuote: false, expected: null },
    { hasTokens: true, hasQuote: true, expected: { amount: 0.0034, currency: 'USD' } },
  ])('withholds SDK cost for unpriced opaque models while using quotes when present (%j)', async ({
    hasTokens,
    hasQuote,
    expected,
  }) => {
    activeCatalogOverride.value = {
      providers: [
        {
          id: 'custom-magpie',
          name: 'Magpie',
          agents: ['codex'],
          models: { codex: [{ id: 'gpt-6.1-sol', name: 'Group', opaqueModelId: true }] },
        },
      ],
    };
    usageStores.referencePricing.mockReturnValue(
      hasQuote ? { 'custom-magpie': { 'gpt-6.1-sol': { ...quote, providerId: 'custom-magpie' } } } : {},
    );
    usageStores.ownHistory.mockReturnValue({
      self: {
        lastUsedAt: null,
        days: [{
          ...row(),
          providerId: 'custom-magpie',
          sdkCostUsd: 0.25,
          ...(hasTokens ? {} : { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
        }],
      },
      relays: [],
    });
    const result = await executeProviderShareManagementCommand({
      action: 'usage-history',
      providerId: 'custom-magpie',
    }) as ProviderUsageHistoryView;
    expect(listProviders).not.toHaveBeenCalled();
    if (expected === null) {
      expect(result.self.days[0]?.amount).toBeNull();
    } else {
      expect(result.self.days[0]?.amount?.amount).toBeCloseTo(expected.amount, 8);
      expect(result.self.days[0]?.amount?.currency).toBe(expected.currency);
    }
  });

  it('keeps the recorded SDK cost for rows without token counters', async () => {
    usageStores.referencePricing.mockReturnValue({ openai: { 'gpt-6.1-sol': quote } });
    usageStores.ownHistory.mockReturnValue({ self: { lastUsedAt: null, days: [{
      ...row(), inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0.25,
    }] }, relays: [] });
    const result = await executeProviderShareManagementCommand({ action: 'usage-history', providerId: 'openai' }) as ProviderUsageHistoryView;
    expect(result.self.days[0]?.amount).toEqual({ amount: 0.25, currency: 'USD' });
  });

  it('falls back to catalog base-model reference prices for native ACP plugin engines across history and effective dates', async () => {
    const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    usageStores.referencePricing.mockReturnValue({});
    const acpRow = (day: string, model: string, inputTokens: number, outputTokens: number, cacheReadTokens: number) => ({
      day,
      kind: 'acp',
      providerId: agyProviderId,
      memberKey: 'local',
      model,
      turns: 2,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreateTokens: 0,
      sdkCostUsd: 0,
    });
    usageStores.ownHistory.mockReturnValue({
      self: {
        lastUsedAt: null,
        days: [
          acpRow('2026-12-19', 'gemini-4-neon', 1_000_000, 100_000, 2_000_000),
          acpRow('2026-12-19', 'gemini-helium', 1_000_000, 100_000, 2_000_000),
          acpRow('2026-11-25', 'gemini-4-carbon', 1_000_000, 100_000, 2_000_000),
          acpRow('2026-12-03', 'gemini-4-carbon', 1_000_000, 100_000, 2_000_000),
          acpRow('2026-12-19', 'gemini-pro-orchestrator-neon', 1_000_000, 100_000, 2_000_000),
        ],
      },
      relays: [],
    });
    host.snapshot.mockReturnValue([{ providerId: agyProviderId, shareId: 'share-agy', members: [{ memberId: 'm1' }] }]);
    usageStores.memberHistory.mockReturnValue([{
      shareId: 'share-agy',
      memberId: 'm1',
      lastUsedAt: null,
      days: [acpRow('2026-12-19', 'gemini-4-hydrogen', 1_000_000, 100_000, 2_000_000)],
    }]);

    const result = await executeProviderShareManagementCommand({
      action: 'usage-history',
      providerId: agyProviderId,
    }) as ProviderUsageHistoryView;

    const byModelAndDay = new Map(result.self.days.map((d) => [`${d.day}|${d.model}`, d.amount]));
    expect(byModelAndDay.get('2026-12-19|gemini-4-neon')).toEqual({ amount: 4.8, currency: 'USD' });
    expect(byModelAndDay.get('2026-12-19|gemini-helium')).toEqual({ amount: 2.4, currency: 'USD' });
    expect(byModelAndDay.get('2026-11-25|gemini-4-carbon')).toEqual({ amount: 3.2, currency: 'USD' });
    expect(byModelAndDay.get('2026-12-03|gemini-4-carbon')).toEqual({ amount: 6.4, currency: 'USD' });
    expect(byModelAndDay.get('2026-12-19|gemini-pro-orchestrator-neon')).toBeNull();
    expect(result.members[0]?.days[0]?.amount).toEqual({ amount: 2.4, currency: 'USD' });
  });

  it('does not apply catalog reference-price fallback to host-routed ACP rows', async () => {
    const hostRoutedProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy@custom-magpie';
    usageStores.referencePricing.mockReturnValue({});
    usageStores.ownHistory.mockReturnValue({
      self: {
        lastUsedAt: null,
        days: [{
          day: '2026-12-19',
          kind: 'acp',
          providerId: hostRoutedProviderId,
          memberKey: 'local',
          model: 'gemini-4-neon',
          turns: 1,
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cacheReadTokens: 2_000_000,
          cacheCreateTokens: 0,
          sdkCostUsd: 0,
        }],
      },
      relays: [],
    });

    const result = await executeProviderShareManagementCommand({
      action: 'usage-history',
      providerId: hostRoutedProviderId,
    }) as ProviderUsageHistoryView;

    expect(result.self.days[0]?.amount).toBeNull();
  });
});

describe('shared provider classification', () => {
  it.each(['local', 'same-account'] as const)('reads only established provider IDs without activating polling (%s)', async (entry) => {
    host.snapshot.mockReturnValue([
      { providerId: 'anthropic', members: [{ memberId: 'm1', status: 'active' }] },
      { providerId: 'openai', members: [{ memberId: 'm2', status: 'paused' }] },
      { providerId: 'anthropic', members: [{ memberId: 'm3', status: 'active' }] },
      { providerId: 'pending-only', members: [], requests: [{ requestId: 'r1' }] },
    ]);
    const raw = { action: 'shared-provider-ids' } as const;
    let result: unknown;
    if (entry === 'local') {
      const handle = vi.spyOn(ipcMain, 'handle');
      try {
        registerProviderShareIpc();
        const handler = handle.mock.calls.find(([channel]) => channel === 'provider-share:command')![1];
        result = await handler({} as Electron.IpcMainInvokeEvent, raw);
      } finally {
        handle.mockRestore();
      }
    } else {
      result = await executeProviderShareManagementCommand(parseProviderShareCommand(raw) as ProviderShareManagementCommand);
    }
    expect(result).toEqual({ ready: true, providerIds: ['anthropic', 'openai'] });
    expect(host.active).not.toHaveBeenCalled();
    expect(host.refresh).not.toHaveBeenCalled();
    expect(memberNotes.read).not.toHaveBeenCalled();
    expect(usageStores.memberTokenSnapshot).not.toHaveBeenCalled();
    expect(listProviders).not.toHaveBeenCalled();
  });
});

describe('owned without usage', () => {
  it.each(['local', 'same-account'] as const)('echoes the read scope without usage or polling (%s)', async entry => {
    const command = parseProviderShareCommand({ action: 'owned', range: 'all', includeUsage: false });
    expect(command).toEqual({ action: 'owned', range: 'all', includeUsage: false });
    const result = entry === 'local' ? await (async () => {
      const handle = vi.spyOn(ipcMain, 'handle');
      try {
        registerProviderShareIpc();
        return await handle.mock.calls.find(([channel]) => channel === PROVIDER_SHARE_IPC.COMMAND)![1]({} as Electron.IpcMainInvokeEvent, command);
      } finally { handle.mockRestore(); }
    })() : await executeProviderShareManagementCommand(command as ProviderShareManagementCommand);
    expect(result).toMatchObject({ ready: true, includeUsage: false, shares: [{ members: [{ memberId: 'm1' }] }] });
    expect(usageStores.memberQuery).not.toHaveBeenCalled();
    expect(usageStores.priceOverrides).not.toHaveBeenCalled();
    expect(usageStores.pricing).not.toHaveBeenCalled();
    expect(host.active).not.toHaveBeenCalled();
  });
  it('keeps the legacy owned read and polling when no scope is requested', async () => {
    expect(parseProviderShareCommand({ action: 'owned', range: 'all' })).toEqual({ action: 'owned', range: 'all' });
    await expect(executeProviderShareManagementCommand({ action: 'owned', range: 'all' })).resolves.toMatchObject({ ready: true });
    expect(usageStores.memberQuery).toHaveBeenCalledTimes(1);
    expect(host.active).toHaveBeenCalledExactlyOnceWith(60_000);
  });
  it.each(['false', null, 0])('rejects malformed includeUsage %j', includeUsage => {
    expect(() => parseProviderShareCommand({ action: 'owned', range: 'all', includeUsage })).toThrow('INVALID_PARAMS');
  });
});

describe('provider share usage history wire budget', () => {
  it('caps the global row count even when the newest day alone has more rows', () => {
    const trimmed = trimProviderUsageHistory(historyWithRows(Array.from({ length: 5_001 }, (_, index) => historyRow(index))));
    expect(trimmed.self.days).toHaveLength(5_000);
    expect(trimmed.coverageStart).toBe('2026-10-17');
  });

  it('also trims by UTF-8 JSON bytes and reports the retained date', () => {
    const rows = Array.from({ length: 4_000 }, (_, index) => '模型-' + index + '-' + '很'.repeat(600))
      .map((model, index) => historyRow(index, model));
    const trimmed = trimProviderUsageHistory(historyWithRows(rows));
    expect(trimmed.self.days.length).toBeLessThan(rows.length);
    expect(Buffer.byteLength(JSON.stringify(trimmed), 'utf8')).toBeLessThanOrEqual(2 * 1024 * 1024 - 1_024);
    expect(trimmed.coverageStart).toBe('2026-10-17');
  });

  it('bounds ledger expansion and prices only the globally retained rows, preserving SDK costs and truncation', async () => {
    const rawRows = Array.from({ length: 5_001 }, (_, index) => {
      return { ...historyRow(index), sdkCostUsd: 0.25 };
    });
    usageStores.ownHistory.mockReturnValue({ self: { lastUsedAt: null, days: rawRows }, relays: [] });
    host.snapshot.mockReturnValue([{ providerId: 'anthropic', shareId: 's', members: [{ memberId: 'm1' }] }]);
    const result = await executeProviderShareManagementCommand({ action: 'usage-history', providerId: 'anthropic' }) as ProviderUsageHistoryView;
    expect(usageStores.memberHistory).toHaveBeenCalledWith(new Set(['s']), {
      maxRows: 5_001, memberKeys: new Set([JSON.stringify(['s', 'm1'])]),
    });
    expect(usageStores.referencePricing).not.toHaveBeenCalled();
    expect(result.self.days).toHaveLength(5_000);
    expect(result.self.days[0]?.amount).toEqual({ amount: 0.25, currency: 'USD' });
    expect(result.self.days[0]).not.toHaveProperty('sdkCostUsd');
    expect(result.coverageStart).toBe('2026-10-17');
  });
});

describe('remote task limit management payloads', () => {
  it.each([{ perDevice: 24 }, { total: 80 }, { perDevice: 16, total: 64 }, { idleMinutes: 0 }, { idleMinutes: 1440 }])('preserves only supplied fields in %j', limits => {
    expect(parseProviderShareCommand({ action: 'set-run-limits', limits })).toEqual({ action: 'set-run-limits', limits });
  });
  it.each([
    {}, { unknown: 1 }, { perDevice: '16' }, { perDevice: 0 }, { total: 1001 }, { total: 1.5 },
    { idleMinutes: -1 }, { idleMinutes: 1441 }, { idleMinutes: '30' },
  ])('rejects malformed patches %j', limits => {
    expect(() => parseProviderShareCommand({ action: 'set-run-limits', limits })).toThrow('INVALID_PARAMS');
  });
});

describe('member note management', () => {
  beforeEach(() => host.complete.mockImplementation(() => host.snapshot()));
  it.each(['local', 'same-account'] as const)('does not save a retained member note from incomplete authority (%s)', async entry => {
    host.complete.mockReturnValue(null);
    await expect(saveMemberNote(entry)).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    expect(memberNotes.set).not.toHaveBeenCalled();
  });
  it('does not persist a note if authority becomes incomplete while its write is queued', async () => {
    const persisted = vi.fn();
    memberNotes.set.mockImplementationOnce(async (_id, _note, assertCurrent) => {
      host.complete.mockReturnValue(null);
      assertCurrent();
      persisted();
    });
    await expect(saveMemberNote('local')).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    expect(persisted).not.toHaveBeenCalled();
  });
  it('does not retarget a queued note to another share with the same member ID and joinedAt', async () => {
    const original = { shareId: 'share-a', hostDeviceId: 'host-a', providerId: 'anthropic', members: [{ memberId: 'm1', joinedAt: 'same' }] };
    host.snapshot.mockReturnValue([original]);
    const persisted = vi.fn();
    memberNotes.set.mockImplementationOnce(async (_id, _note, assertCurrent) => {
      host.snapshot.mockReturnValue([{ ...original, shareId: 'share-b', hostDeviceId: 'host-b' }]);
      assertCurrent(); persisted();
    });
    await expect(saveMemberNote('local')).rejects.toThrow('NOT_FOUND');
    expect(persisted).not.toHaveBeenCalled();
  });
  it('normalizes a single-line note and accepts clearing it', () => {
    expect(parseProviderShareCommand({ action: 'set-member-note', memberId: 'm1', note: ' Alice\nTeam ' }))
      .toEqual({ action: 'set-member-note', memberId: 'm1', note: 'Alice Team' });
    expect(parseProviderShareCommand({ action: 'set-member-note', memberId: 'm1', note: '' }))
      .toEqual({ action: 'set-member-note', memberId: 'm1', note: '' });
  });
  it.each([null, 123, 'x'.repeat(81)])('rejects an invalid note %j', (note) => {
    expect(() => parseProviderShareCommand({ action: 'set-member-note', memberId: 'm1', note })).toThrow('INVALID_PARAMS');
  });
  it.each(['local', 'same-account'] as const)('saves an existing member note without changing sharing authorization (%s)', async (entry) => {
    await expect(saveMemberNote(entry))
      .resolves.toEqual({ ok: true });
    expect(memberNotes.set).toHaveBeenCalledWith('m1', 'Alice', expect.any(Function));
    expect(host.refresh).toHaveBeenCalledExactlyOnceWith('management');
    expect(api.setMember).not.toHaveBeenCalled();
  });
  it.each(['local', 'same-account'] as const)('refuses a note when the cached member has left before saving (%s)', async (entry) => {
    host.refresh.mockImplementationOnce(async () => { host.snapshot.mockReturnValue([]); });
    await expect(saveMemberNote(entry)).rejects.toThrow('NOT_FOUND');
    expect(memberNotes.set).not.toHaveBeenCalled();
  });
  it.each(['pending', 'switched'] as const)('refuses a local note when the account changes during refresh (%s)', async (boundary) => {
    host.refresh.mockImplementationOnce(async () => {
      if (boundary === 'pending') state.boundaryPending = true;
      else state.owner = 'owner-b';
    });
    await expect(saveMemberNote('local')).rejects.toThrow('PRECONDITION_FAILED');
    expect(memberNotes.set).not.toHaveBeenCalled();
  });
  it('refuses notes for absent members and a pending account transition', async () => {
    await expect(executeProviderShareManagementCommand({ action: 'set-member-note', memberId: 'absent', note: 'Alice' }))
      .rejects.toThrow('NOT_FOUND');
    host.refresh.mockImplementationOnce(async () => { state.boundaryPending = true; });
    await expect(executeProviderShareManagementCommand({ action: 'set-member-note', memberId: 'm1', note: 'Alice' }))
      .rejects.toThrow('PRECONDITION_FAILED');
    expect(memberNotes.set).not.toHaveBeenCalled();
  });
});

describe('same-account share management during account transitions', () => {
  beforeEach(() => host.complete.mockImplementation(() => host.snapshot()));
  it.each(mutations)('refuses $action while the refreshed authority is incomplete', async (command) => {
    host.complete.mockReturnValue(null);
    await expect(executeProviderShareManagementCommand(command)).rejects.toThrow(/DEVICE_LINK_NOT_CONNECTED/);
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.reject).not.toHaveBeenCalled();
    expect(api.setMember).not.toHaveBeenCalled();
  });
  it('rechecks the calling installation after refresh and before changing a member', async () => {
    let installed = true;
    host.refresh.mockImplementationOnce(async () => { installed = false; });
    await expect(executeProviderShareManagementCommand({ action: 'set-member', memberId: 'm1', status: 'pause' }, () => {
      if (!installed) throw new Error('PERMISSION_DENIED');
    })).rejects.toThrow('PERMISSION_DENIED');
    expect(api.setMember).not.toHaveBeenCalled();
    expect(host.member).not.toHaveBeenCalled();
  });
  it('applies a committed pause before refusing a result to the stopped caller', async () => {
    let installed = true;
    api.setMember.mockImplementationOnce(async () => { installed = false; return { status: 'paused', authorityCommit: fixtureCommit }; });
    await expect(executeProviderShareManagementCommand({ action: 'set-member', memberId: 'm1', status: 'pause' }, () => {
      if (!installed) throw new Error('PERMISSION_DENIED');
    })).rejects.toThrow('PERMISSION_DENIED');
    expect(host.member).toHaveBeenCalledExactlyOnceWith('m1', 'paused', fixtureCommit);
    expect(host.refresh).toHaveBeenLastCalledWith('member');
  });
  it.each([
    createLink, ...mutations,
    { action: 'get-run-limits' },
    { action: 'set-run-limits', limits: { perDevice: 16, total: 64 } },
    { action: 'reset-run-limits' },
    { action: 'owned', range: '7d' },
    { action: 'shared-provider-ids' },
    { action: 'own-usage', providerId: 'anthropic', range: '7d' },
    { action: 'usage-history', providerId: 'anthropic' },
  ] satisfies ProviderShareManagementCommand[])('refuses $action at entry while teardown is pending', async (command) => {
    state.boundaryPending = true;
    await expect(executeProviderShareManagementCommand(command)).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(listProviders).not.toHaveBeenCalled();
    expect(host.refresh).not.toHaveBeenCalled();
    expect(api.createLink).not.toHaveBeenCalled();
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.reject).not.toHaveBeenCalled();
    expect(api.setMember).not.toHaveBeenCalled();
  });

  it.each(mutations)('does not submit $action when teardown begins during membership refresh', async (command) => {
    host.refresh.mockImplementationOnce(async () => { state.boundaryPending = true; });
    await expect(executeProviderShareManagementCommand(command)).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.reject).not.toHaveBeenCalled();
    expect(api.setMember).not.toHaveBeenCalled();
  });

  it.each(['provider lookup', 'identity card', 'link response'])('stops link creation when teardown begins during %s', async (stage) => {
    if (stage === 'provider lookup') listProviders.mockImplementationOnce(async () => { state.boundaryPending = true; return []; });
    if (stage === 'identity card') identityCard.mockImplementationOnce(async () => { state.boundaryPending = true; return { card: 'test-identity-card' }; });
    if (stage === 'link response') api.createLink.mockImplementationOnce(async () => {
      state.boundaryPending = true;
      return { ...issuedLink, linkId: LINK_ID };
    });
    await expect(executeProviderShareManagementCommand(createLink)).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(identityCard).toHaveBeenCalledTimes(stage === 'provider lookup' ? 0 : 1);
    expect(api.createLink).toHaveBeenCalledTimes(stage === 'link response' ? 1 : 0);
    expect(host.active).not.toHaveBeenCalled();
    expect(host.refresh).not.toHaveBeenCalled();
    expect(host.quiet).not.toHaveBeenCalled();
    expect(remember).not.toHaveBeenCalled();
  });

  it.each(mutations)('discards a late $action result before changing local approval or membership state', async (command) => {
    const changeBoundary = async () => { state.boundaryPending = true; return { status: 'removed' }; };
    api.approve.mockImplementationOnce(changeBoundary);
    api.reject.mockImplementationOnce(changeBoundary);
    api.setMember.mockImplementationOnce(changeBoundary);
    await expect(executeProviderShareManagementCommand(command)).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(host.decision).not.toHaveBeenCalled();
    expect(host.member).not.toHaveBeenCalled();
    expect(host.refresh).toHaveBeenCalledExactlyOnceWith('management');
  });

  it('also discards a link response after a committed account switch', async () => {
    api.createLink.mockImplementationOnce(async () => {
      state.owner = 'owner-b';
      return { ...issuedLink, linkId: LINK_ID };
    });
    await expect(executeProviderShareManagementCommand(createLink)).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(host.quiet).not.toHaveBeenCalled();
    expect(remember).not.toHaveBeenCalled();
  });

  it.each(mutations)('executes $action once and updates local state when the account is stable', async (command) => {
    await expect(executeProviderShareManagementCommand(command)).resolves.toEqual({ ok: true });
    if (command.action === 'set-member') {
      expect(api.setMember).toHaveBeenCalledExactlyOnceWith('m1', 'remove');
      expect(host.member).toHaveBeenCalledExactlyOnceWith('m1', 'removed', fixtureCommit);
    } else if (command.action === 'approve' || command.action === 'reject') {
      expect(api[command.action]).toHaveBeenCalledExactlyOnceWith('r1');
      expect(host.decision).toHaveBeenCalledExactlyOnceWith('r1');
    }
  });

  it('creates and registers a link when the account is stable and preserves the server expiresAt', async () => {
    const serverExpiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    api.createLink.mockResolvedValueOnce({ ...issuedLink, linkId: LINK_ID, expiresAt: serverExpiresAt });
    await expect(executeProviderShareManagementCommand(createLink)).resolves.toMatchObject({
      link: 'https://cindy.app/s#test-link',
      linkId: LINK_ID,
      expiresAt: serverExpiresAt,
    });
    expect(api.createLink).toHaveBeenCalledTimes(1);
    expect(host.quiet).toHaveBeenCalledExactlyOnceWith('anthropic', LINK_ID);
    expect(remember).toHaveBeenCalledExactlyOnceWith('https://cindy.app/s#test-link', expect.any(String));
  });

  it.each(['local', 'same-account'] as const)('remembers a link created through the %s entry before handing it out, so reopening offline still counts it', async entry => {
    const expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    state.owner = `owner-link-${entry}`;
    api.createLink.mockResolvedValueOnce({ ...issuedLink, linkId: LINK_ID, expiresAt });
    await executeMemberCommand(entry, createLink);
    stopProviderShareRuntime();
    // reset-modules: a reopened Cindy only knows what was saved on disk
    vi.resetModules();
    host.complete.mockReturnValue(null);
    usageStores.actual = { hasPresentMembers: async () => false } as unknown as typeof usageStores.actual;
    const reopened = await import('../providerShareActivity');
    await expect(reopened.readProviderShareActivity(20)).resolves.toBe('unknown');
    state.owner = 'owner-without-links';
    await expect(reopened.readProviderShareActivity(20)).resolves.toBe('none');
  });

  it.each([
    ['a link', createLink, api.createLink, { ...issuedLink, linkId: LINK_ID }],
    ['an approval', { action: 'approve', requestId: 'r1' }, api.approve, { ok: true }],
    ['a resumed guest', { action: 'set-member', memberId: 'm1', status: 'resume' }, api.setMember, { status: 'active', authorityCommit: fixtureCommit }],
  ] satisfies Array<[string, ProviderShareManagementCommand, typeof api.approve, object]>)('counts %s that is still on its way as sharing', async (_, command, request, answer) => {
    host.complete.mockReturnValue([]);
    recordOpenProviderShareLinks();
    host.complete.mockImplementation((since = 0) => since > 0 ? null : []);
    expect(await readProviderShareActivity(20)).toBe('none');
    const answered = Promise.withResolvers<object>();
    request.mockReturnValueOnce(answered.promise);
    const running = executeProviderShareManagementCommand(command);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    expect(providerShareOpenedSinceCheck()).toBe(true);
    expect(await readProviderShareActivity(20)).toBe('sharing');
    answered.resolve(answer);
    await running;
    host.complete.mockReturnValue([]);
    recordOpenProviderShareLinks();
    expect(await readProviderShareActivity(20)).toBe('none');
  });

  it('revokes an unused share link and updates the local host snapshot', async () => {
    api.revokeLink.mockResolvedValueOnce(undefined);
    const parsed = parseProviderShareCommand({ action: 'revoke-link', linkId: LINK_ID }) as ProviderShareManagementCommand;
    expect(parsed).toEqual({ action: 'revoke-link', linkId: LINK_ID });
    await expect(executeProviderShareManagementCommand(parsed)).resolves.toEqual({ ok: true });
    expect(api.revokeLink).toHaveBeenCalledExactlyOnceWith(LINK_ID);
    expect(host.linkRevoked).toHaveBeenCalledExactlyOnceWith(LINK_ID);
    expect(host.refresh).toHaveBeenCalled();
    expect(() => parseProviderShareCommand({ action: 'revoke-link', linkId: 'not-a-hex-id' })).toThrow('INVALID_PARAMS');
  });

  it('uploads only the generic Cindy AI brand when creating an enterprise share link', async () => {
    listProviders.mockResolvedValue([{ id: 'xd', name: 'Cindy AI · Example Studio', connected: true, agents: ['codex'] }]);
    await executeProviderShareManagementCommand({ action: 'create-link', providerId: 'xd' });
    expect(api.createLink).toHaveBeenCalledExactlyOnceWith({
      providerId: 'xd', providerLabel: 'Cindy AI', deviceName: 'Cindy', identityCard: 'test-identity-card',
    });
  });

  it('scrubs non-email display names for separate plugin engine share links and revalidates only on structural account changes', async () => {
    const providerId = 'acp-plugin:agy:agy~abcd1234';
    pluginEngineViews.offered.add(providerId);
    pluginEngineAccounts.identities.set(providerId, ['Alice Smith']);
    pluginEngineViews.views = [{
      key: 'agy:agy~abcd1234',
      providerId,
      accountProviderOf: 'agy:agy',
      name: 'Google Gemini · Alice Smith',
      availability: { state: 'available' },
      remoteUse: { supported: true, enabled: true, shareSupported: true },
      models: [],
    }];
    await executeProviderShareManagementCommand({ action: 'create-link', providerId });
    expect(api.createLink).toHaveBeenLastCalledWith({
      providerId, providerLabel: 'Google Gemini', deviceName: 'Cindy', identityCard: 'test-identity-card',
    });

    pluginEngineViews.views[0]!.name = 'Work Gemini';
    await executeProviderShareManagementCommand({ action: 'create-link', providerId });
    expect(api.createLink).toHaveBeenLastCalledWith({
      providerId, providerLabel: 'Work Gemini', deviceName: 'Cindy', identityCard: 'test-identity-card',
    });

    vi.mocked(revalidateRemoteModelAccess).mockClear();
    fastPolicy.publish.mockClear();
    host.snapshot.mockReturnValue([{ shareId: 'share-sep', providerId }]);
    for (const listener of pluginEngineAccounts.listeners) listener('acp-plugin:agy:agy', 'load');
    for (const listener of pluginEngineAccounts.listeners) listener('acp-plugin:agy:agy', 'usage');
    expect(revalidateRemoteModelAccess).not.toHaveBeenCalled();
    expect(fastPolicy.publish).not.toHaveBeenCalled();

    pluginEngineViews.views = [];
    for (const listener of pluginEngineAccounts.listeners) listener('acp-plugin:agy:agy');
    expect(revalidateRemoteModelAccess).toHaveBeenCalled();
    expect(fastPolicy.publish).toHaveBeenCalledWith(providerId);
  });

  it('rejects an old server before exposing or registering a remote link', async () => {
    api.createLink.mockResolvedValueOnce(issuedLink);
    await expect(executeProviderShareManagementCommand(createLink)).rejects.toThrow(/UNSUPPORTED_CAPABILITY/);
    expect(host.quiet).not.toHaveBeenCalled();
    expect(host.active).not.toHaveBeenCalled();
    expect(remember).not.toHaveBeenCalled();
  });

  it('still creates local share links with an old server', async () => {
    api.createLink.mockResolvedValueOnce(issuedLink);
    const handle = vi.spyOn(ipcMain, 'handle');
    try {
      registerProviderShareIpc();
      const handler = handle.mock.calls.find(([channel]) => channel === 'provider-share:command')![1];
      await expect(handler({} as Electron.IpcMainInvokeEvent, createLink)).resolves.toMatchObject({ link: 'https://cindy.app/s#test-link' });
      expect(host.quiet).not.toHaveBeenCalled();
      expect(remember).toHaveBeenCalledTimes(1);
    } finally {
      handle.mockRestore();
    }
  });

  it('does not register a link when saving its host ownership fails', async () => {
    host.quiet.mockRejectedValueOnce(new Error('ownership save failed'));
    await expect(executeProviderShareManagementCommand(createLink)).rejects.toThrow('ownership save failed');
    expect(remember).not.toHaveBeenCalled();
  });
});

describe('remote model access management', () => {
  beforeEach(() => {
    host.complete.mockImplementation(() => host.snapshot());
    listProviders.mockResolvedValue([{ id: 'anthropic', models: { 'claude-code': [
      { id: 'small', name: 'Small' }, { id: 'large', name: 'Large' }, { id: 'stopped', disabled: true },
    ] } }]);
    host.snapshot.mockReturnValue([{ providerId: 'anthropic', requests: [], members: [{ memberId: 'm1' }] }]);
  });
  it.each(['local', 'same-account'] as const)('does not change retained member model grants from incomplete authority (%s)', async entry => {
    host.complete.mockReturnValue(null);
    await expect(executeMemberCommand(entry, { action: 'set-model-access', providerId: 'anthropic', memberId: 'm1', models: [] }))
      .rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    expect(modelAccess.set).not.toHaveBeenCalled();
  });
  it('refuses a member model write if authority fails during provider lookup', async () => {
    listProviders.mockImplementationOnce(async () => {
      host.complete.mockReturnValue(null);
      return [{ id: 'anthropic', models: {} }];
    });
    await expect(executeProviderShareManagementCommand({ action: 'set-model-access', providerId: 'anthropic', memberId: 'm1', models: [] }))
      .rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    expect(modelAccess.set).not.toHaveBeenCalled();
  });
  it('refuses a member grant if a complete refresh replaces its incarnation during provider lookup', async () => {
    host.snapshot.mockReturnValue([{ providerId: 'anthropic', members: [{ memberId: 'm1', joinedAt: 'old' }] }]);
    listProviders.mockImplementationOnce(async () => {
      host.snapshot.mockReturnValue([{ providerId: 'anthropic', members: [{ memberId: 'm1', joinedAt: 'new' }] }]);
      return [{ id: 'anthropic', models: {} }];
    });
    await expect(executeProviderShareManagementCommand({ action: 'set-model-access', providerId: 'anthropic', memberId: 'm1', models: [] }))
      .rejects.toThrow('PRECONDITION_FAILED');
    expect(modelAccess.set).not.toHaveBeenCalled();
  });
  it('does not retarget a model grant to another share with the same member ID and joinedAt', async () => {
    const original = { shareId: 'share-a', hostDeviceId: 'host-a', providerId: 'anthropic', members: [{ memberId: 'm1', joinedAt: 'same' }] };
    host.snapshot.mockReturnValue([original]);
    listProviders.mockImplementationOnce(async () => {
      host.snapshot.mockReturnValue([{ ...original, shareId: 'share-b', hostDeviceId: 'host-b' }]);
      return [{ id: 'anthropic', models: {} }];
    });
    await expect(executeProviderShareManagementCommand({ action: 'set-model-access', providerId: 'anthropic', memberId: 'm1', models: [] }))
      .rejects.toThrow('NOT_FOUND');
    expect(modelAccess.set).not.toHaveBeenCalled();
  });
  it('finishes persisted model revocation before refusing the stopped caller result', async () => {
    let installed = true;
    modelAccess.set.mockImplementationOnce(async (_provider, _models, _member, before, _budget, after) => {
      before(); installed = false; after?.();
    });
    await expect(executeProviderShareManagementCommand({ action: 'set-model-access', providerId: 'anthropic', memberId: 'm1', models: [] }, () => {
      if (!installed) throw new Error('PERMISSION_DENIED');
    })).rejects.toThrow('PERMISSION_DENIED');
    expect(revalidateRemoteModelAccess).toHaveBeenCalledTimes(1);
  });
  it.each([undefined, 'm1'])('saves remote model permissions in the managed owner scope: member=%s', async (memberId) => {
    const command = parseProviderShareCommand({ action: 'set-model-access', providerId: 'anthropic', memberId, models: ['small'] }) as ProviderShareManagementCommand;
    const result = await executeProviderShareManagementCommand(command);
    expect(modelAccess.set).toHaveBeenCalledWith('anthropic', ['small'], memberId, expect.any(Function), undefined, expect.any(Function));
    expect(result).toMatchObject({ version: 1, availableModels: [{ id: 'small', name: 'Small' }, { id: 'large', name: 'Large' }] });
    expect(api.setMember).not.toHaveBeenCalled();
  });
  it.each([false, true])('offers media models alongside chat models or on their own: mediaOnly=%s', async (mediaOnly) => {
    listProviders.mockResolvedValue([{
      id: 'anthropic',
      models: mediaOnly ? {} : { codex: [{ id: 'chat', name: 'Chat' }], pi: [{ id: 'chat', name: 'Chat' }] },
      imageModels: [{ id: 'image', name: 'Image' }, { id: 'disabled-image', disabled: true }],
      videoModels: [{ id: 'video', name: 'Video' }],
      audioModels: [{ id: 'audio', name: 'Audio' }],
      embeddingModels: [{ id: 'embedding' }, { id: 'image', name: 'Image' }],
    }]);
    const result = await executeProviderShareManagementCommand({ action: 'get-model-access', providerId: 'anthropic', memberId: 'm1' });
    expect(result).toMatchObject({ availableModels: [
      ...(mediaOnly ? [] : [{ id: 'chat', name: 'Chat' }]),
      { id: 'image', name: 'Image' }, { id: 'video', name: 'Video' },
      { id: 'audio', name: 'Audio' }, { id: 'embedding', name: 'embedding' },
    ] });
  });
  it('refuses a provider-wide range on a merged connection but keeps member grants', async () => {
    listProviders.mockResolvedValue([{ id: 'anthropic', subscriptionPoolAlias: true, models: { 'claude-code': [{ id: 'small', name: 'Small' }] } }]);
    await expect(executeProviderShareManagementCommand({ action: 'set-model-access', providerId: 'anthropic', models: [] }))
      .rejects.toThrow('PRECONDITION_FAILED');
    expect(modelAccess.set).not.toHaveBeenCalled();
    await executeProviderShareManagementCommand({ action: 'set-model-access', providerId: 'anthropic', memberId: 'm1', models: ['small'] });
    expect(modelAccess.set).toHaveBeenCalledWith('anthropic', ['small'], 'm1', expect.any(Function), undefined, expect.any(Function));
  });
  it('refuses to modify a person who belongs to a different provider', async () => {
    host.snapshot.mockReturnValue([{ providerId: 'other', members: [{ memberId: 'm1' }] }]);
    await expect(executeProviderShareManagementCommand({ action: 'set-model-access', providerId: 'anthropic', memberId: 'm1', models: [] })).rejects.toThrow('NOT_FOUND');
    expect(modelAccess.set).not.toHaveBeenCalled();
  });
  it('does not save a delayed model selection into a newly signed-in account', async () => {
    listProviders.mockImplementationOnce(async () => { state.owner = 'owner-b'; return [{ id: 'anthropic', models: {} }]; });
    await expect(executeProviderShareManagementCommand({ action: 'set-model-access', providerId: 'anthropic', models: [] })).rejects.toThrow('PRECONDITION_FAILED');
    expect(modelAccess.set).not.toHaveBeenCalled();
  });
  it.each([['small', 'small'], [false], {}, undefined])('rejects invalid selection payload %#', (models) => {
    expect(() => parseProviderShareCommand({ action: 'set-model-access', providerId: 'anthropic', models })).toThrow('INVALID_PARAMS');
  });
});

describe('share visibility management and guest query', () => {
  it.each([
    ['BACKPRESSURE', 'DEVICE_LINK_BUSY'], ['PEER_RESET', 'DEVICE_LINK_NOT_CONNECTED'],
    ['INTERNAL', 'DEVICE_LINK_UNAVAILABLE'],
    ['ACCESS_REVOKED', 'PERMISSION_DENIED'], ['REMOTE_DISABLED', 'PERMISSION_DENIED'],
    ['INVOKE_TIMEOUT', 'DEVICE_LINK_TIMEOUT'], ['DEVICE_OFFLINE', 'DEVICE_LINK_DEVICE_OFFLINE'],
    ['CHANNEL_NOT_ALLOWED', 'UNSUPPORTED_CAPABILITY'],
  ] as const)('keeps guest insights failure %s distinct as %s', async (code, expected) => {
    guest.share = { shareId: 's', memberId: 'm', status: 'active' };
    const invoke = vi.fn(async () => ({ ok: false, error: { code, message: 'private upstream details' } }) as const);
    stopProviderShareRuntime(); startProviderShareRuntime(vi.fn(), { invoke });
    await expect(executeProviderShareGuestCommand({ action: 'insights', shareId: 's', includeUsage: false }))
      .rejects.toMatchObject({ code: expected, message: expect.not.stringContaining('private upstream details') });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('projects a local responsiveness failure without inventing a wire error code', async () => {
    guest.share = { shareId: 's', memberId: 'm', status: 'active' };
    const invoke = vi.fn(async () => { throw Object.assign(new Error('private upstream details'), { code: 'DEVICE_UNRESPONSIVE' }); });
    stopProviderShareRuntime(); startProviderShareRuntime(vi.fn(), { invoke });
    await expect(executeProviderShareGuestCommand({ action: 'insights', shareId: 's', includeUsage: false }))
      .rejects.toMatchObject({ code: 'DEVICE_LINK_DEVICE_UNRESPONSIVE', message: expect.not.stringContaining('private upstream details') });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('saves only the requested switch via the same-account management entry', async () => {
    visibility.set.mockImplementation(async (_id, patch, assertCurrent) => { assertCurrent(); return { quota: false, usage: true, ...patch }; });
    const result = await executeProviderShareManagementCommand(parseProviderShareCommand({ action: 'set-visibility', providerId: 'anthropic', visibility: { quota: true } }) as ProviderShareManagementCommand);
    expect(result).toMatchObject({ quota: true, usage: true });
    expect(visibility.set).toHaveBeenCalledWith('anthropic', { quota: true }, expect.any(Function));
    expect(() => parseProviderShareCommand({ action: 'set-visibility', providerId: 'anthropic', visibility: { quota: 'true' } })).toThrow('INVALID_PARAMS');
  });
  it.each(['revision', 'owner', 'removed', 'old-version', 'old-unscoped'])('rejects a stale or unsupported guest response: %s', async (change) => {
    guest.share = { shareId: 's', memberId: 'm', status: 'active', hostOnline: true };
    guest.revision = 0;
    const invoke = vi.fn(async () => {
      if (change === 'revision') guest.revision += 2;
      if (change === 'owner') state.owner = 'owner-b';
      if (change === 'removed') guest.share = null;
      return { ok: true, result: change === 'old-unscoped' ? { version: 1, capabilities: { quota: false, usage: true }, status: { quota: 'disabled', usage: 'ready' }, quota: null, usage: { todayKey: '2026-10-19', coverageStart: null, parties: [] } } : {} } as const;
    });
    stopProviderShareRuntime(); startProviderShareRuntime(vi.fn(), { invoke });
    const handle = vi.spyOn(ipcMain, 'handle');
    registerProviderShareIpc();
    const handler = handle.mock.calls.find(([channel]) => channel === 'provider-share:command')![1];
    handle.mockRestore();
    await expect(handler({} as Electron.IpcMainInvokeEvent, { action: 'insights', shareId: 's', includeUsage: false })).rejects.toThrow(
      change.startsWith('old-') ? 'UNSUPPORTED_CAPABILITY' : change === 'owner' ? 'PRECONDITION_FAILED' : 'PERMISSION_DENIED');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('share:s', 'provider-share:insights:v1', [{ version: 1, includeUsage: false }], expect.any(Object));
  });
});

describe('subscription Fast management through the owner command', () => {
  const command = { action: 'set-fast-policy', providerId: 'openai', allowFast: false } as const;
  const subscription = { id: 'openai', auth: { method: 'oauth', native: 'codex' } };

  it('refreshes local catalogs even when the user has not started device-link sharing', async () => {
    stopProviderShareRuntime();
    listProviders.mockResolvedValue([subscription]);
    await expect(executeProviderShareManagementCommand(command)).resolves.toEqual({ supported: true, allowFast: false });
    expect(localBroadcast).toHaveBeenCalledWith('maker:provider:changed', {});
  });

  it('persists a subscription restriction and publishes the catalog before awaiting the native update', async () => {
    listProviders.mockResolvedValue([subscription]);
    fastPolicy.changed.mockImplementation(async () => {
      expect(fastPolicy.allows('openai')).toBe(false);
      expect(fastPolicy.publish).toHaveBeenCalledWith('openai');
      throw Error('native still busy');
    });
    await expect(executeProviderShareManagementCommand(command)).rejects.toThrow('native still busy');
    expect(fastPolicy.set).toHaveBeenCalledWith('openai', false, expect.any(Function));
    fastPolicy.changed.mockResolvedValue(undefined);
    await expect(executeProviderShareManagementCommand(command)).resolves.toEqual({ supported: true, allowFast: false });
  });

  it('rejects a custom API named openai and requires a real boolean', async () => {
    listProviders.mockResolvedValue([{ ...subscription, auth: { method: 'apiKey' } }]);
    await expect(executeProviderShareManagementCommand(command)).rejects.toThrow('INVALID_PARAMS');
    expect(fastPolicy.set).not.toHaveBeenCalled();
    expect(() => parseProviderShareCommand({ ...command, allowFast: 'false' })).toThrow('INVALID_PARAMS');
  });

  it('does not persist after the owner changes during catalog lookup', async () => {
    listProviders.mockImplementation(async () => { state.owner = 'owner-b'; return [subscription]; });
    await expect(executeProviderShareManagementCommand(command)).rejects.toThrow('PRECONDITION_FAILED');
    expect(fastPolicy.set).not.toHaveBeenCalled();
    expect(fastPolicy.publish).not.toHaveBeenCalled();
  });
});

it('coalesces pending syncs, ignores unchanged polling and retains periodic refresh', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  standby.publish.mockImplementationOnce(() => blocked);
  const events = vi.mocked(startProviderShareHost).mock.lastCall![0];
  const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
  try {
    events.changed(host.snapshot());
    await flush();
    expect(standby.publish).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 20; i++) events.changed(host.snapshot());
    await flush();
    finish(); await flush();
    expect(standby.publish).toHaveBeenCalledTimes(1);
    let release!: () => void;
    standby.publish.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    startProviderShareRuntime(vi.fn());
    const current = vi.mocked(startProviderShareHost).mock.lastCall![0];
    current.changed(host.snapshot()); await flush();
    expect(standby.publish).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 20; i++) {
      host.snapshot.mockReturnValue([{ shareId: 'share', members: [{ memberId: 'm1', joinedAt: String(i), status: 'active' }] }]);
      current.changed(host.snapshot());
    }
    await vi.advanceTimersByTimeAsync(180_000);
    expect(standby.publish).toHaveBeenCalledTimes(2);
    release(); await flush();
    expect(standby.publish).toHaveBeenCalledTimes(3);
    expect(standby.publish.mock.lastCall![0][0].members[0].joinedAt).toBe('19');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(standby.publish).toHaveBeenCalledTimes(4);
  } finally { finish(); stopProviderShareRuntime(); vi.useRealTimers(); }
});

it('skips native Agent-Net and foreign-host shares in standby sync and resets backoff on policy change, snapshot change, and reconnect', async () => {
  const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
  agentNetRoutes.routes.set('native-v2', { v: 2, resourceId: 'native-v2' });
  const legacyShare = { shareId: 'legacy-v1', hostDeviceId: 'host-device', providerId: 'group-a', members: [{ memberId: 'm1', joinedAt: '1', status: 'active' }] };
  const nativeShare = { shareId: 'native-v2', hostDeviceId: 'host-device', providerId: 'group-b', members: [{ memberId: 'm2', joinedAt: '1', status: 'active' }] };
  const foreignShare = { shareId: 'foreign-v1', hostDeviceId: 'other-device', providerId: 'group-c', members: [{ memberId: 'm3', joinedAt: '1', status: 'active' }] };
  host.snapshot.mockReturnValue([legacyShare, nativeShare, foreignShare]);
  const events = vi.mocked(startProviderShareHost).mock.lastCall![0];
  events.changed(host.snapshot());
  await flush();
  expect(standby.publish).toHaveBeenCalledTimes(1);
  expect(standby.publish.mock.lastCall![0].map((s: { shareId: string }) => s.shareId)).toEqual(['legacy-v1']);
  expect(standby.usage).toHaveBeenCalledTimes(1);
  expect(standby.usage).toHaveBeenCalledWith('legacy-v1');

  const key400 = JSON.stringify(['owner-a', 'owner-a', 'https://share.example.test', 'legacy-v1']);
  const key404 = JSON.stringify(['owner-a', 'owner-a', 'https://share.example.test', 'missing-v1']);
  standbyPublishBackoff.fail(key400, 'bad_request');
  standbyPublishBackoff.fail(key404, 'not_found');
  standbyUsageImportBackoff.fail(key404, 'not_found');

  for (const listener of modelAccess.listeners) listener();
  await flush();
  expect(standbyPublishBackoff.remaining(key400)).toBe(0);
  expect(standbyPublishBackoff.remaining(key404)).toBeGreaterThan(0);

  standbyPublishBackoff.fail(key400, 'not_found');
  standbyUsageImportBackoff.fail(key400, 'not_found');
  host.snapshot.mockReturnValue([{ ...legacyShare, members: [{ memberId: 'm1', joinedAt: '2', status: 'active' }] }]);
  events.changed(host.snapshot());
  await flush();
  expect(standbyPublishBackoff.remaining(key400)).toBe(0);
  expect(standbyUsageImportBackoff.remaining(key400)).toBe(0);
  expect(standbyPublishBackoff.remaining(key404)).toBeGreaterThan(0);

  startProviderShareRuntime(vi.fn());
  expect(standbyPublishBackoff.remaining(key404)).toBe(0);
  expect(standbyUsageImportBackoff.remaining(key404)).toBe(0);
});

it('debounces policy edit bursts into publish-only sync and scopes provider backoff resets', async () => {
  vi.useFakeTimers();
  const shareA = { shareId: 'share-a', hostDeviceId: 'host-device', providerId: 'provider-a', members: [{ memberId: 'm1', joinedAt: '1', status: 'active' }] };
  const shareB = { shareId: 'share-b', hostDeviceId: 'host-device', providerId: 'provider-b', members: [{ memberId: 'm2', joinedAt: '1', status: 'active' }] };
  host.snapshot.mockReturnValue([shareA, shareB]);
  try {
    startProviderShareRuntime(vi.fn());
    standby.publish.mockClear();
    standby.refresh.mockClear();
    standby.flush.mockClear();
    standby.usage.mockClear();

    const keyA = JSON.stringify(['owner-a', 'owner-a', 'https://share.example.test', 'share-a']);
    const keyB = JSON.stringify(['owner-a', 'owner-a', 'https://share.example.test', 'share-b']);
    standbyPublishBackoff.fail(keyA, 'conflict');
    standbyPublishBackoff.fail(keyB, 'bad_request');

    for (let i = 0; i < 5; i++) {
      for (const listener of remoteAccessListeners) listener('provider-a');
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(standbyPublishBackoff.remaining(keyA)).toBe(0);
    expect(standbyPublishBackoff.remaining(keyB)).toBeGreaterThan(0);
    expect(standby.publish).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(standby.publish).toHaveBeenCalledTimes(1);
    expect(standby.refresh).not.toHaveBeenCalled();
    expect(standby.flush).not.toHaveBeenCalled();
    expect(standby.usage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(standby.refresh).toHaveBeenCalledTimes(1);
    expect(standby.publish).toHaveBeenCalledTimes(2);
    expect(standby.flush).toHaveBeenCalledTimes(1);
    expect(standby.usage).toHaveBeenCalledTimes(2);
  } finally {
    stopProviderShareRuntime();
    vi.useRealTimers();
  }
});

it('immediately republishes the approved share after a reshare decision', async () => {
  const share = { shareId: 'share-a', hostDeviceId: 'host-device', providerId: 'group-a', members: [] };
  host.snapshot.mockReturnValue([share]);
  const key = JSON.stringify(['owner-a', 'owner-a', 'https://share.example.test', 'share-a']);
  standbyPublishBackoff.fail(key, 'conflict');
  reshareDecision.mockResolvedValue({ previous: 'pending', record: { shareId: share.shareId, state: 'approved' } });
  await executeProviderShareManagementCommand({ action: 'reshare-decide', id: 'approval-1', decision: 'approve' });
  expect(standbyPublishBackoff.remaining(key)).toBe(0);
  expect(standby.publish).toHaveBeenCalledWith([share]);
});

it('preserves 404 backoff across reordered snapshots and transient omissions, and skips legacy sync when encrypted-only', async () => {
  const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  const shareA = {
    shareId: 'share-a', hostDeviceId: 'host-device', providerId: 'group-a',
    members: [{ memberId: 'm1', joinedAt: '1', status: 'active' }, { memberId: 'm2', joinedAt: '2', status: 'paused' }],
  };
  const shareB = {
    shareId: 'share-b', hostDeviceId: 'host-device', providerId: 'group-b',
    members: [{ memberId: 'm3', joinedAt: '3', status: 'active' }],
  };
  try {
    host.snapshot.mockReturnValue([shareA, shareB]);
    startProviderShareRuntime(vi.fn());
    const events = vi.mocked(startProviderShareHost).mock.lastCall![0];
    events.changed(host.snapshot());
    await flush();
    standby.publish.mockClear();
    standby.usage.mockClear();

    const keyA = JSON.stringify(['owner-a', 'owner-a', 'https://share.example.test', 'share-a']);
    standbyPublishBackoff.fail(keyA, 'not_found');
    standbyUsageImportBackoff.fail(keyA, 'not_found');

    host.snapshot.mockReturnValue([
      shareB,
      { ...shareA, members: [shareA.members[1], shareA.members[0]] },
    ]);
    events.changed(host.snapshot());
    await flush();
    expect(standbyPublishBackoff.remaining(keyA)).toBeGreaterThan(0);
    expect(standbyUsageImportBackoff.remaining(keyA)).toBeGreaterThan(0);
    expect(standby.publish).not.toHaveBeenCalled();
    expect(standby.usage).not.toHaveBeenCalled();

    host.snapshot.mockReturnValue([shareB]);
    events.changed(host.snapshot());
    await flush();
    host.snapshot.mockReturnValue([shareA, shareB]);
    events.changed(host.snapshot());
    await flush();
    expect(standbyPublishBackoff.remaining(keyA)).toBeGreaterThan(0);
    expect(standbyUsageImportBackoff.remaining(keyA)).toBeGreaterThan(0);

    legacyAvailability.allowed = false;
    standby.publish.mockClear();
    standby.refresh.mockClear();
    standby.flush.mockClear();
    standby.usage.mockClear();
    host.snapshot.mockReturnValue([{ ...shareA, members: [{ memberId: 'm1', joinedAt: '9', status: 'active' }] }]);
    events.changed(host.snapshot());
    await flush();
    expect(standby.publish).not.toHaveBeenCalled();
    expect(standby.refresh).not.toHaveBeenCalled();
    expect(standby.flush).not.toHaveBeenCalled();
    expect(standby.usage).not.toHaveBeenCalled();
  } finally {
    legacyAvailability.allowed = true;
    stopProviderShareRuntime();
  }
});

it('resets standby catalog backoff only when standbyOnline turns true or catalogChanged arrives, without resetting on steady polls', () => {
  const makeShare = (shareId: string, standbyOnline?: boolean): ProviderShareReceived => ({
    shareId, memberId: `m-${shareId}`, providerId: 'anthropic', providerLabel: 'Anthropic',
    hostDeviceId: `host-${shareId}`, deviceName: `Device ${shareId}`,
    owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: Boolean(standbyOnline), hostDeviceOnline: false,
    ...(standbyOnline !== undefined ? { standbyOnline } : {}), hostCapable: true,
  });
  const keyA = JSON.stringify(['owner-a', 'owner-a', 'https://share.example.test', 'share-a', 0]);
  const keyB = JSON.stringify(['owner-a', 'owner-a', 'https://share.example.test', 'share-b', 0]);
  let observedRemainingOnEmit: number | undefined;
  const broadcast = vi.fn((channel: string) => {
    if (channel === PROVIDER_SHARE_IPC.RECEIVED_CHANGED) {
      observedRemainingOnEmit = standbyCatalogBackoff.remaining(keyA);
    }
  });
  try {
    startProviderShareRuntime(broadcast);
    const guestEvents = vi.mocked(startProviderShareGuest).mock.lastCall![0];

    guestEvents.changed([makeShare('share-a', false), makeShare('share-b', true)], true);
    standbyCatalogBackoff.fail(keyA, 'not_found');
    standbyCatalogBackoff.fail(keyB, 'not_found');

    guestEvents.changed([makeShare('share-a', false), makeShare('share-b', true)], false);
    expect(standbyCatalogBackoff.remaining(keyA)).toBeGreaterThan(0);
    expect(standbyCatalogBackoff.remaining(keyB)).toBeGreaterThan(0);
    guestEvents.changed([makeShare('share-a', false)], true);
    guestEvents.changed([makeShare('share-a', false), makeShare('share-b', true)], true);
    expect(standbyCatalogBackoff.remaining(keyB)).toBeGreaterThan(0);

    observedRemainingOnEmit = undefined;
    guestEvents.changed([makeShare('share-a', true), makeShare('share-b', true)], true);
    expect(observedRemainingOnEmit).toBe(0);
    expect(standbyCatalogBackoff.remaining(keyA)).toBe(0);
    expect(standbyCatalogBackoff.remaining(keyB)).toBeGreaterThan(0);

    const order: string[] = [];
    vi.mocked(notifyReceivedShareCatalogChanged).mockImplementationOnce(() => { order.push('notify'); });
    broadcast.mockImplementation((channel: string) => {
      if (channel === DEVICE_LINK_PUSH.REMOTE_PUSH) order.push('remote-push');
    });
    guestEvents.catalogChanged!('share:share-b');
    expect(notifyReceivedShareCatalogChanged).toHaveBeenCalledWith('share:share-b');
    expect(order).toEqual(['notify', 'remote-push']);
  } finally {
    stopProviderShareRuntime();
  }
});

describe('startup legacy provider-share runtime retirement control', () => {
  it('stays active by default so standalone desktop and transitional client mode register and run identically', async () => {
    expect(isLegacyProviderShareActive()).toBe(true);
    const handle = vi.spyOn(ipcMain, 'handle');
    try {
      handle.mockClear();
      vi.mocked(configureProviderShareGuestPrefs).mockClear();
      vi.mocked(setProviderShareAccess).mockClear();

      registerProviderShareIpc();
      const standaloneChannels = handle.mock.calls.map(([channel]) => channel);
      expect(standaloneChannels).toContain(PROVIDER_SHARE_IPC.COMMAND);
      expect(standaloneChannels).toContain(PROVIDER_SHARE_IPC.EXPORT_ROSTER);
      expect(standaloneChannels).toContain(PROVIDER_SHARE_IPC.READ_NOTES);
      expect(standaloneChannels).toContain(PROVIDER_SHARE_IPC.SET_NOTE);
      expect(standaloneChannels).toContain('maker:provider-share:received-catalogs');
      expect(configureProviderShareGuestPrefs).toHaveBeenCalledTimes(1);
      expect(setProviderShareAccess).toHaveBeenLastCalledWith(expect.objectContaining({ hasShares: expect.any(Function) }));

      handle.mockClear();
      registerProviderShareIpc({ hostClientMode: true });
      const clientChannels = handle.mock.calls.map(([channel]) => channel);
      expect(clientChannels).toContain(PROVIDER_SHARE_IPC.COMMAND);
      expect(clientChannels).toContain(PROVIDER_SHARE_IPC.EXPORT_ROSTER);
      expect(clientChannels).not.toContain('maker:provider-share:received-catalogs');
    } finally {
      handle.mockRestore();
    }
  });

  it('retires legacy runtime one-way via fresh module isolation without same-process restore', async () => {
    stopProviderShareRuntime();
    // reset-modules: simulate fresh process startup for one-way legacy retirement
    vi.resetModules();
    const electron = await import('electron');
    const hostMod = await import('../providerShareHost');
    const guestMod = await import('../providerShareGuest');
    const prefsMod = await import('../providerShareGuestPrefs');
    const dispatchMod = await import('../dispatch.desktop');
    const runtime = await import('../providerShareRuntime');

    const handle = vi.spyOn(electron.ipcMain, 'handle');
    try {
      vi.mocked(hostMod.startProviderShareHost).mockClear();
      vi.mocked(guestMod.startProviderShareGuest).mockClear();
      vi.mocked(hostMod.stopProviderShareHost).mockClear();
      vi.mocked(guestMod.stopProviderShareGuest).mockClear();
      vi.mocked(dispatchMod.setProviderShareAccess).mockClear();
      runtime.startProviderShareRuntime(vi.fn());
      expect(hostMod.startProviderShareHost).toHaveBeenCalledTimes(1);
      expect(guestMod.startProviderShareGuest).toHaveBeenCalledTimes(1);
      expect(modelAccess.listeners.size).toBeGreaterThan(0);

      await runtime.retireLegacyProviderShareRuntime();
      expect(runtime.isLegacyProviderShareActive()).toBe(false);
      expect(hostMod.stopProviderShareHost).toHaveBeenCalled();
      expect(guestMod.stopProviderShareGuest).toHaveBeenCalled();
      expect(dispatchMod.setProviderShareAccess).toHaveBeenLastCalledWith(null);
      expect(modelAccess.listeners.size).toBe(0);

      vi.mocked(hostMod.startProviderShareHost).mockClear();
      vi.mocked(guestMod.startProviderShareGuest).mockClear();
      runtime.startProviderShareRuntime(vi.fn());
      expect(hostMod.startProviderShareHost).not.toHaveBeenCalled();
      expect(guestMod.startProviderShareGuest).not.toHaveBeenCalled();

      await expect(runtime.executeProviderShareManagementCommand({ action: 'owned', range: '7d' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await expect(runtime.executeProviderShareGuestCommand({ action: 'received' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

      handle.mockClear();
      vi.mocked(prefsMod.configureProviderShareGuestPrefs).mockClear();
      vi.mocked(dispatchMod.setProviderShareAccess).mockClear();
      runtime.registerProviderShareIpc({ hostClientMode: true });
      expect(handle).not.toHaveBeenCalled();
      expect(prefsMod.configureProviderShareGuestPrefs).not.toHaveBeenCalled();
      expect(dispatchMod.setProviderShareAccess).not.toHaveBeenCalled();
    } finally {
      handle.mockRestore();
      runtime.stopProviderShareRuntime();
    }
  });

  it('skips legacy IPC, guestPrefs and providerShareAccess when retired at startup', async () => {
    stopProviderShareRuntime();
    // reset-modules: simulate fresh process startup with legacyRetired enabled
    vi.resetModules();
    const electron = await import('electron');
    const hostMod = await import('../providerShareHost');
    const guestMod = await import('../providerShareGuest');
    const prefsMod = await import('../providerShareGuestPrefs');
    const dispatchMod = await import('../dispatch.desktop');
    const runtime = await import('../providerShareRuntime');

    const handle = vi.spyOn(electron.ipcMain, 'handle');
    try {
      handle.mockClear();
      vi.mocked(prefsMod.configureProviderShareGuestPrefs).mockClear();
      vi.mocked(dispatchMod.setProviderShareAccess).mockClear();
      vi.mocked(hostMod.startProviderShareHost).mockClear();
      vi.mocked(guestMod.startProviderShareGuest).mockClear();
      runtime.registerProviderShareIpc({ hostClientMode: true, legacyRetired: true });
      expect(runtime.isLegacyProviderShareActive()).toBe(false);
      expect(handle).not.toHaveBeenCalled();
      expect(prefsMod.configureProviderShareGuestPrefs).not.toHaveBeenCalled();
      expect(dispatchMod.setProviderShareAccess).toHaveBeenLastCalledWith(null);

      runtime.startProviderShareRuntime(vi.fn());
      expect(hostMod.startProviderShareHost).not.toHaveBeenCalled();
      expect(guestMod.startProviderShareGuest).not.toHaveBeenCalled();
      await expect(runtime.executeProviderShareManagementCommand({ action: 'owned', range: '7d' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    } finally {
      handle.mockRestore();
      runtime.stopProviderShareRuntime();
    }
  });

  it('fences and drains management create-link and pre-check branches under legacy retirement', async () => {
    stopProviderShareRuntime();
    // reset-modules: simulate fresh process startup for management create-link retirement drain
    vi.resetModules();
    const runtime = await import('../providerShareRuntime');

    try {
      runtime.startProviderShareRuntime(vi.fn());
      const enteredCreateLink = Promise.withResolvers<void>();
      const releaseCreateLink = Promise.withResolvers<{ invitation: string; shareId: string; expiresAt: string; linkId: string }>();
      api.createLink.mockImplementation(() => {
        enteredCreateLink.resolve();
        return releaseCreateLink.promise;
      });

      const pendingCreateLink = runtime.executeProviderShareManagementCommand(createLink);
      await enteredCreateLink.promise;

      let retiredSettled = false;
      const retirePromise = runtime.retireLegacyProviderShareRuntime().then(() => {
        retiredSettled = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(retiredSettled).toBe(false);

      releaseCreateLink.resolve({ ...issuedLink, linkId: LINK_ID });
      await expect(pendingCreateLink).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await retirePromise;
      expect(retiredSettled).toBe(true);
      expect(host.quiet).not.toHaveBeenCalled();
      expect(remember).not.toHaveBeenCalled();

      api.createLink.mockClear();
      host.refresh.mockClear();
      await expect(runtime.executeProviderShareManagementCommand(createLink)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await expect(runtime.executeProviderShareManagementCommand({ action: 'approve', requestId: 'r1' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(api.createLink).not.toHaveBeenCalled();
      expect(host.refresh).not.toHaveBeenCalled();
    } finally {
      runtime.stopProviderShareRuntime();
    }
  });

  it('fences and drains in-flight management approve pre-check refresh on legacy retirement', async () => {
    stopProviderShareRuntime();
    // reset-modules: simulate fresh process startup for management pre-check retirement drain
    vi.resetModules();
    const runtime = await import('../providerShareRuntime');

    try {
      runtime.startProviderShareRuntime(vi.fn());
      const enteredRefresh = Promise.withResolvers<void>();
      const releaseRefresh = Promise.withResolvers<void>();
      host.refresh.mockImplementation(() => {
        enteredRefresh.resolve();
        return releaseRefresh.promise;
      });

      const pendingApprove = runtime.executeProviderShareManagementCommand({ action: 'approve', requestId: 'r1' });
      await enteredRefresh.promise;

      let retiredSettled = false;
      const retirePromise = runtime.retireLegacyProviderShareRuntime().then(() => {
        retiredSettled = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(retiredSettled).toBe(false);

      releaseRefresh.resolve();
      await expect(pendingApprove).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await retirePromise;
      expect(retiredSettled).toBe(true);
      expect(api.approve).not.toHaveBeenCalled();
    } finally {
      runtime.stopProviderShareRuntime();
    }
  });
});

describe('sharing of a deleted connection', () => {
  const owned = () => {
    const share = { shareId: 'share-old', providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: 'host-device',
      createdAt: '2026-12-01T00:00:00Z', requests: [{ requestId: 'request-old' }], links: [{ linkId: LINK_ID }],
      members: [{ memberId: 'member-old', status: 'active', joinedAt: '2026-12-01T00:00:00Z' }] } as unknown as ProviderShareOwned;
    api.listOwned.mockImplementation(async () => [structuredClone(share)]);
    api.setMember.mockImplementation(async () => { share.members = []; return { status: 'removed', authorityCommit: fixtureCommit }; });
    api.reject.mockImplementation(async () => { share.requests = []; });
    api.revokeLink.mockImplementation(async () => { share.links = []; });
    return share;
  };
  const start = () => {
    host.snapshot.mockReturnValue([]);
    startProviderShareRuntime(vi.fn());
  };
  afterEach(() => {
    legacyAvailability.allowed = true;
    stopProviderShareRuntime();
  });

  it('withdraws members, requests and unused links as soon as the connection is deleted', async () => {
    start();
    owned();
    pendingRevocations.add('anthropic');
    for (const listener of remoteAccessListeners) listener('anthropic');
    await vi.waitFor(() => expect(pendingRevocations.size).toBe(0));
    expect(api.setMember).toHaveBeenCalledExactlyOnceWith('member-old', 'remove');
    expect(api.reject).toHaveBeenCalledExactlyOnceWith('request-old');
    expect(api.revokeLink).toHaveBeenCalledExactlyOnceWith(LINK_ID);
    expect(host.member).toHaveBeenCalledWith('member-old', 'removed', fixtureCommit);
  });

  it('asks nothing while only encrypted sharing hides the source, and withdraws as soon as it is allowed again', async () => {
    owned();
    pendingRevocations.add('anthropic');
    legacyAvailability.allowed = false;
    start();
    for (const listener of remoteAccessListeners) listener('anthropic');
    await Promise.resolve();
    expect(api.setMember).not.toHaveBeenCalled();
    legacyAvailability.allowed = true;
    for (const listener of settingListeners) listener('agentNetOnlyEncrypted');
    await vi.waitFor(() => expect(pendingRevocations.size).toBe(0));
    expect(api.setMember).toHaveBeenCalledExactlyOnceWith('member-old', 'remove');
  });

  it('finishes an earlier withdrawal when sharing starts', async () => {
    owned();
    pendingRevocations.add('anthropic');
    start();
    await vi.waitFor(() => expect(pendingRevocations.size).toBe(0));
    expect(api.setMember).toHaveBeenCalledExactlyOnceWith('member-old', 'remove');
  });

  it('leaves withdrawal to the Host once it has taken over sharing, whatever used to start it here', async () => {
    stopProviderShareRuntime();
    // reset-modules: simulate a process whose legacy sharing is retired by the Host
    vi.resetModules();
    const runtime = await import('../providerShareRuntime');
    vi.useFakeTimers();
    try {
      runtime.startProviderShareRuntime(vi.fn());
      owned();
      await runtime.retireLegacyProviderShareRuntime();
      pendingRevocations.add('anthropic');
      runtime.startProviderShareRuntime(vi.fn());
      for (const listener of remoteAccessListeners) listener('anthropic');
      for (const listener of settingListeners) listener('agentNetOnlyEncrypted');
      await vi.advanceTimersByTimeAsync(180_000);
      expect(api.setMember).not.toHaveBeenCalled();
      expect(api.reject).not.toHaveBeenCalled();
      expect(api.revokeLink).not.toHaveBeenCalled();
      expect(pendingRevocations.has('anthropic')).toBe(true);
    } finally {
      vi.useRealTimers();
      runtime.stopProviderShareRuntime();
    }
  });

  it('creates a new link only after earlier sharing is withdrawn', async () => {
    start();
    const share = owned();
    pendingRevocations.add('anthropic');
    const reachable = api.listOwned.getMockImplementation()!;
    api.listOwned.mockRejectedValue(new Error('offline'));
    await expect(executeProviderShareManagementCommand(createLink)).rejects.toMatchObject({ code: 'DEVICE_LINK_NOT_CONNECTED' });
    expect(api.createLink).not.toHaveBeenCalled();
    expect(pendingRevocations.has('anthropic')).toBe(true);
    api.listOwned.mockImplementation(reachable);
    await expect(executeProviderShareManagementCommand(createLink)).resolves.toMatchObject({ linkId: LINK_ID });
    expect(share.members).toEqual([]);
  });
});
