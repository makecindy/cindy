import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  DESKTOP_ACCESS_FAILURE_SCENARIOS, PARITY_ENDPOINT, PARITY_SCENARIOS, PARITY_START_MS, createParityServer, runAccessFailureScenario, runParityScenario,
  type ParityServer,
} from './providerShareReceivedParity';
import { ACCESS_FAILURE_GOLDEN } from './providerShareAccessFailureGolden';
import { PARITY_GOLDEN } from './providerShareReceivedParityGolden';
import * as guest from '../providerShareGuest';
import { providerShareApi as api } from '../providerShareApi';
import { sharingVaultFiles } from '../agentNetSharingVaultCore.js';

const state = vi.hoisted(() => ({ server: null as null | { fetch: typeof fetch }, files: new Map<string, string>(), owner: 'parity-owner-0',
  events: [] as string[] }));

vi.mock('../../logger.js', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));
vi.mock('node:fs', () => ({ default: {
  existsSync: (file: string) => state.files.has(file),
  statSync: (file: string) => {
    if (!state.files.has(file)) throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
    return { size: state.files.get(file)!.length };
  },
  readFileSync: (file: string) => state.files.get(file), mkdirSync() {},
  writeFileSync(file: string, data: string) { state.files.set(file, data); },
  renameSync(from: string, to: string) { state.files.set(to, state.files.get(from)!); state.files.delete(from); },
  rmSync: (file: string) => state.files.delete(file),
} }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: () => ({}) }, dialog: { showSaveDialog: vi.fn() }, safeStorage: {
  encryptString: (value: string) => Buffer.from('unit-vault:' + value),
  decryptString: (value: Buffer) => value.toString().slice('unit-vault:'.length),
} }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'cloud:' + state.owner + ':1',
  getDataOwnerLifetime: () => 1, isAppSessionBoundaryPending: () => false,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: state.owner, ownerGeneration: 1 }),
  ownerScopedUserDataPath: (file: string) => '/unit-only-vault/' + state.owner + '/' + file,
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: state.owner }) }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent() {} }));
vi.mock('../../provider-group/managementScope.js', () => ({ captureProviderManagementScope: () => () => {} }));
vi.mock('../providerShareMemberNotes.js', () => ({ providerShareMemberNotes: { readStrict: async () => ({}) } }));
vi.mock('../../authManager.js', () => ({ getCurrentUserId: () => 'account-' + state.owner, getDeviceId: () => 'self-device',
  getActiveAuthRealm: () => 'global', getAuthState: () => ({ isAuthenticated: true }) }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => PARITY_ENDPOINT }));
vi.mock('../../serverApiClient.desktop.js', async () => {
  const actual = await vi.importActual<typeof import('../../serverApiClient.js')>('../../serverApiClient.js');
  return { ServerApiError: actual.ServerApiError, serverApiFetch: actual.createServerApiClient({
    fetch: (url, init) => state.server!.fetch(url, init), locale: () => 'en',
    auth: { getAccessToken: () => 'synthetic-parity-token', refresh: async () => false, invalidateSession: async () => {} },
    log: { debug() {}, warn() {}, error() {} },
  }) };
});
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: () => { throw new Error('PARITY_NO_AGENT_NET'); } }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => null }));
vi.mock('../../localDb/sharedTasks.js', () => ({ createSharedTaskJournal: () => ({ latest: async () => [] }) }));
vi.mock('../selfHostedRelayConfig.js', () => ({ secureStorageAvailable: () => true, readRelayConfig: () => null,
  relayDataPath: (area: string, file: string) => '/unit-only-vault/' + state.owner + '/' + area + '/' + file }));
vi.mock('../selfHostedRelayRouting.js', () => ({ activeSelfHostedRelay: () => null }));
vi.mock('../settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => ({ agentNetEnabled: false, remoteControlEnabled: true }) }));
vi.mock('../providerShareAvailability.js', () => ({ prepareShareAvailability: async () => null }));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({ isRemoteProviderInvocationAllowed: () => true,
  isProviderShareInvocationAllowed: () => true }));
vi.mock('../../maker-host/pluginEngineRemoteUse.js', () => ({ isPluginEngineOfferedToGuests: () => true }));
vi.mock('../agentNetRuntime.js', () => ({ supportsPrivateAgentNetSharing: () => false, currentAgentNetClient: () => null,
  isAgentNetActive: () => false, agentNetRelayConnected: () => false, currentAgentNetScopedTarget: vi.fn(),
  outgoingAgentNetClient: () => null, outgoingAgentNetClientForRelay: () => { throw new Error('PARITY_NO_AGENT_NET'); },
  agentNetAllowsLegacy: () => true, agentNetOnlyEncryptedByUser: () => false, agentNetSelectionKey: () => 'parity-selection',
  agentNetClientForRelay: () => null, openScopedAgentNetAppSocket: vi.fn(), setAgentNetScopedSessionRoute: () => {} }));
vi.mock('../providerShareCrossRegion.js', () => ({
  crossRegionGetRequest: vi.fn(), crossRegionLeave: vi.fn(async () => false), crossRegionOfIntent: vi.fn(async () => null),
  crossRegionPreview: vi.fn(), crossRegionSendRequest: vi.fn(), crossRegionWithdraw: vi.fn(),
  getCrossRegionReceived: () => [], isCrossRegionShareListUnavailable: () => false,
  hasUnconfirmedCrossRegionReceivedList: () => true, getMembershipConfirmedCrossRegionReceivedRegions: () => [],
  getUnavailableCrossRegionShareIds: () => [], getConfirmedCrossRegionRegionBudgets: () => ({}),
  getConfirmedCrossRegionReceivedRegions: () => [], isCrossRegionReceivedComplete: () => false,
  isCrossRegionReceivedReady: () => false, ensureCrossRegionReceivedForFavorites: () => {},
  refreshProviderShareCrossRegion: () => {}, retryCrossRegionReceivedForShare: () => undefined,
  restoreCrossRegionReceivedForRemoteGroup: async () => {}, waitForCrossRegionReceived: async () => false,
  startProviderShareCrossRegion: () => {}, stopProviderShareCrossRegion: () => {},
}));
vi.mock('../providerShareGuestPrefs.js', () => ({ forgetProviderShareGuestPrefs: async () => {},
  withProviderShareGuestLeave: (_shareId: string, leave: () => Promise<void>) => leave(),
  isProviderShareCredentialConsentSkipped: () => false, retryProviderShareGuestPrefsRemovals: () => {} }));
vi.mock('../providerMetadataContinuity.js', () => ({ invalidateProviderMetadataContinuity: (target: string, options?: { keepDenialNotifications?: true }) => {
  state.events.push('invalidate ' + target + (options?.keepDenialNotifications ? ' keep' : ''));
} }));
vi.mock('../providerShareAvailabilityBackoff.js', () => ({ resetStandbyCatalogBackoff: () => {} }));

let server: ParityServer;
let owners = 0;

beforeEach(() => {
  vi.spyOn(sharingVaultFiles, 'read').mockImplementation((_root, file) => state.files.get(file) ?? null);
  vi.spyOn(sharingVaultFiles, 'publish').mockImplementation((_root, file, cipher, check) => {
    check();
    state.files.set(file, cipher);
  });
  state.files.clear();
  state.owner = 'parity-owner-' + ++owners;
  vi.useFakeTimers({ now: PARITY_START_MS, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  state.events.length = 0;
  server = createParityServer(state.events);
  state.server = server;
});

afterEach(() => {
  guest.stopProviderShareGuest();
  vi.useRealTimers();
});

const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

it.each(PARITY_SCENARIOS)('the desktop received-share stack with Agent-Net off matches the shared golden trace: %s', async name => {
  const trace = await runParityScenario(name, {
    start: async () => { guest.startProviderShareGuest({ changed: () => {}, settled: () => {} }); await settle(); },
    refresh: () => guest.refreshReceivedShares('parity'),
    listDirect: () => api.listReceived().catch(error => error),
    advance: ms => { vi.setSystemTime(Date.now() + ms); },
    settle,
    snapshot: () => guest.getReceivedSharesSnapshot(),
    list: options => guest.getReceivedShares(options),
    accessEpoch: guest.providerShareAccessEpoch,
  }, server);
  if (process.env.CINDY_PARITY_PRINT === '1') console.log('PARITY ' + JSON.stringify([name, trace]));
  expect(trace).toEqual(PARITY_GOLDEN[name]);
});

it.each(DESKTOP_ACCESS_FAILURE_SCENARIOS)('the desktop access-failure entry keeps its epoch, invalidation, notification and GET order: %s', async name => {
  vi.setSystemTime(PARITY_START_MS + 1_000_000 * (DESKTOP_ACCESS_FAILURE_SCENARIOS.indexOf(name) + 1));
  const off = guest.onProviderShareReceivedChanged(changed => { state.events.push('notify ' + changed); });
  let offStop = () => {};
  try {
    const trace = await runAccessFailureScenario(name, {
      start: async () => { guest.startProviderShareGuest({ changed: () => {}, settled: () => {} }); await settle(); },
      refresh: () => guest.refreshReceivedShares('parity'),
      listDirect: () => api.listReceived().catch(error => error),
      advance: ms => { vi.setSystemTime(Date.now() + ms); },
      settle,
      snapshot: () => guest.getReceivedSharesSnapshot(),
      list: options => guest.getReceivedShares(options),
      accessEpoch: guest.providerShareAccessEpoch,
      accessFailure: shareId => guest.noteProviderShareAccessFailure(shareId),
      stopOnDenial: () => { offStop = guest.onProviderShareReceivedChanged(changed => { if (changed) guest.stopProviderShareGuest(); }); },
    }, server, state.events);
    if (process.env.CINDY_PARITY_PRINT === '1') console.log('ACCESS ' + JSON.stringify([name, trace]));
    expect(trace).toEqual(ACCESS_FAILURE_GOLDEN[name]);
  } finally {
    off();
    offStop();
  }
});
