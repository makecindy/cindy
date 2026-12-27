import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RelayConfig } from '../selfHostedRelayConfig';
import type { SelfHostedRelayCommand } from '../../../shared/selfHostedRelay';
import { RELAY_VERSION } from '../../../../../../packages/device-link-relay/src/version';
import { resetClientEndpointsForTest } from '../../clientEndpointsService.js';
import { TEST_CLIENT_ENDPOINTS } from '../../../test/vitest/clientEndpointsFixture.js';

interface ServerRow {
  value: unknown;
  revision: number;
}

interface PendingFetch {
  token: string;
  method: string;
  path: string;
  release: () => void;
}

const h = vi.hoisted(() => ({
  owner: 'account-a',
  token: 'token-a' as string | null,
  generation: 0,
  boundaryPending: false,
  config: new Map<string, RelayConfig>(),
  handlers: new Map<string, (event: unknown, raw: unknown) => Promise<unknown>>(),
  invalidated: () => {},
  stable: new Set<() => void>(),
  authChanged: () => {},
  refresh: vi.fn(async () => false),
  secrets: new Map<string, { credential: string; seed: string }>(),
  serverByToken: new Map<string, Map<string, ServerRow>>(),
  requests: [] as Array<{ token: string; method: string; path: string }>,
  writes: [] as Array<{ token: string; key: string; expectedRevision: number; status: number }>,
  pauseFetch: null as ((info: { token: string; method: string; path: string }) => boolean) | null,
  failFetch: null as ((info: { token: string; method: string; path: string }) => Response | null) | null,
  pausedFetches: [] as PendingFetch[],
  relayHttpFetch: vi.fn(async (url: string) => {
    if (new URL(url).pathname === '/api/device-link/relay/info') {
      return new Response(JSON.stringify({
        relayId: '22222222-2222-4222-8222-222222222222',
        name: 'Account A Other Relay',
        protocolVersion: 1,
        features: ['pairing-v1', 'device-signatures-v1'],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 'stub-code' }), { status: 200 });
  }),
}));

vi.mock('electron', () => ({
  app: { on: vi.fn(), getVersion: () => 'test' },
  dialog: { showSaveDialog: vi.fn() },
  ipcMain: {
    handle: (key: string, fn: never) => h.handlers.set(key, fn),
    removeHandler: (key: string) => h.handlers.delete(key),
    on: () => undefined,
    removeAllListeners: () => undefined,
  },
}));
vi.mock('../ownership.js', () => ({
  createSqliteExclusiveFileLock: () => ({
    tryAcquire: () => true,
    release: () => {},
    isHeld: () => true,
  }),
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
  getAccessToken: () => h.token,
  refresh: h.refresh,
  getCurrentUserId: () => h.owner,
  getCurrentMembershipDisplayName: () => (h.owner === 'account-a' ? 'Account A' : 'Account B'),
  getDeviceId: () => 'desktop-device-1',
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
vi.mock('../deviceName.js', () => ({ deviceName: () => 'Test Computer' }));
vi.mock('../providerShareApi.js', () => ({ providerShareLinkApp: () => 'cindy' }));
vi.mock('../agentNetSharing.js', () => ({
  forgetAgentNetSharingRelay: vi.fn(),
  agentNetSharingVaultUnreadable: () => false,
  backupUnreadableAgentNetSharingVaults: vi.fn(() => 0),
  onAgentNetSharingVaultUnreadableChange: () => () => {},
}));
vi.mock('../agentNetOfficial.js', () => ({
  backupUnreadableOfficialAgentNetIdentity: vi.fn(async () => true),
}));
vi.mock('../settings-store.desktop.js', () => ({
  readDeviceLinkSettings: () => ({ keepAwake: true, agentNetEnabled: false, agentNetOnlyEncrypted: false }),
  writeDeviceLinkSetting: vi.fn(async () => undefined),
  updateDeviceLinkSetting: vi.fn(async () => undefined),
}));
vi.mock('../selfHostedRelayFrameAuth.js', () => ({ refreshRelayCertificatesSoon: vi.fn() }));
vi.mock('../index.js', () => ({
  broadcast: vi.fn(),
  getDeviceLinkConnectionIssue: () => null,
  remoteBackgroundInvoke: vi.fn(async () => ({ ok: true })),
  getDeviceLinkPeerLinks: () => ({ links: [] }),
  restartDeviceLinkForRelayChange: vi.fn(),
  setKeepAwakeEnabled: vi.fn(),
  setRemoteTerminalEnabled: vi.fn(),
  rejoinThisDevice: vi.fn(async () => ({ agentNet: 'skipped' })),
}));
vi.mock('@cindy/device-link-relay', () => ({
  createDeviceCredential: () => ({ credential: 'stub-credential' }),
  hashSecret: () => 'stub-hash',
  initializeRelay: vi.fn(),
  startRelayServer: vi.fn(),
}));
vi.mock('../selfHostedRelayDeploy.js', () => ({
  bundledRelayVersion: () => RELAY_VERSION,
  deployRelayToServer: vi.fn(),
  uninstallRelayFromServer: vi.fn(),
  checkRelayServer: vi.fn(),
  RelayDeployError: class extends Error {},
}));
vi.mock('../selfHostedRelayConfig.js', () => ({
  readRelayConfig: () => structuredClone(h.config.get(h.owner)!),
  writeRelayConfig: (value: RelayConfig) => { h.config.set(h.owner, structuredClone(value)); },
  readRelaySecrets: (relayId: string) => h.secrets.get(relayId) ?? { credential: 'stub-credential', seed: 'A'.repeat(43) },
  writeRelaySecrets: vi.fn(),
  deleteRelaySecrets: vi.fn(),
  activeSelfHostedRelay: () => {
    const active = h.config.get(h.owner)?.active;
    const credential = active ? h.secrets.get(active.relayId)?.credential ?? 'stub-credential' : '';
    return active ? { ...active, credential, signingSeed: 'A'.repeat(43) } : null;
  },
  activeRelayOrigin: () => h.config.get(h.owner)?.active?.origin ?? null,
  secureStorageAvailable: () => true,
  installSelfHostedRelayRouting: vi.fn(),
  relayDataPath: (...parts: string[]) => ['relay-data', h.owner, ...parts].join('/'),
  readHostNotificationBridgeConfig: () => undefined,
}));
vi.mock('../agentNetRuntime.js', () => ({
  agentNetClientForRelay: () => ({ base: '', request: vi.fn(async () => ({})), directory: vi.fn(async () => ({})) }),
  approveAgentNetMember: () => ({ certificate: 'member' }),
  createAgentNetTenantRequest: vi.fn(),
  isAgentNetActive: () => false,
  ensureOwnerAgentNetBootstrap: vi.fn(),
  memberAgentNetIdentity: vi.fn(),
  memberAgentNetSecrets: vi.fn(),
  officialAgentNetRemoved: vi.fn(async () => false),
  onAgentNetRemoved: () => () => {},
  agentNetIdentityRefused: () => false,
  agentNetIdentityRefusalReason: () => null,
  agentNetIdentityUnreadable: () => false,
  agentNetReenrollmentApprovalRequired: () => false,
  clearAgentNetLocalIdentityRefusal: vi.fn(),
  noteAgentNetIdentityRefused: vi.fn(),
  noteAgentNetReenrollmentApprovalRequired: vi.fn(),
  rejoinOfficialAgentNet: vi.fn(async () => 'skipped'),
  onAgentNetIdentityRefusedChange: () => () => {},
}));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({
  outboundFetch: async (url: string, init: RequestInit, beforeDispatch?: () => void) => {
    beforeDispatch?.();
    const parsed = new URL(url);
    const authHeader = (init.headers as Record<string, string>)?.authorization ?? '';
    const token = authHeader.replace(/^Bearer\s+/i, '');
    const method = (init.method ?? 'GET').toUpperCase();
    const path = `${parsed.pathname}${parsed.search}`;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    h.requests.push({ token, method, path });

    if (h.pauseFetch?.({ token, method, path })) {
      await new Promise<void>((resolve) => {
        h.pausedFetches.push({ token, method, path, release: resolve });
      });
    }

    const customResponse = h.failFetch?.({ token, method, path });
    if (customResponse) return customResponse;

    const accountRows = h.serverByToken.get(token);
    if (!accountRows) return new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED' } }), { status: 401 });

    if (method === 'GET') {
      const key = parsed.searchParams.get('key') ?? '';
      const row = accountRows.get(key);
      return new Response(JSON.stringify(row ? [{ key, value: structuredClone(row.value), revision: row.revision }] : []), { status: 200 });
    }

    const writeBody = body as { key: string; expectedRevision: number; value: unknown };
    const existing = accountRows.get(writeBody.key);
    const currentRevision = existing?.revision ?? 0;
    if (writeBody.expectedRevision !== currentRevision) {
      h.writes.push({ token, key: writeBody.key, expectedRevision: writeBody.expectedRevision, status: 409 });
      return new Response(JSON.stringify({ error: { code: 'REVISION_CONFLICT' } }), { status: 409 });
    }
    const nextRevision = currentRevision + 1;
    accountRows.set(writeBody.key, { value: structuredClone(writeBody.value), revision: nextRevision });
    h.writes.push({ token, key: writeBody.key, expectedRevision: writeBody.expectedRevision, status: 200 });
    return new Response(JSON.stringify({ key: writeBody.key, revision: nextRevision }), { status: 200 });
  },
  createOutboundHttpAgent: async () => undefined,
}));

import {
  buildRelayJoinLink,
  parseRelayAccountJoinBoard,
  parseRelayAccountOffers,
  RELAY_JOIN_PREFERENCE,
  RELAY_OFFERS_PREFERENCE,
  serializeRelayAccountJoinBoard,
  withRelayAccountOffer,
} from '@cindy/device-link';
import {
  notifyRelayAccountPreferenceChanged,
  registerSelfHostedRelayIpc,
} from '../selfHostedRelayRuntime';

const RELAY_A = '11111111-1111-4111-8111-111111111111';
const RELAY_A_OTHER = '22222222-2222-4222-8222-222222222222';
const RELAY_B = '33333333-3333-4333-8333-333333333333';
const RELAY_B_OTHER = '44444444-4444-4444-8444-444444444444';
const REQ_A_1 = '55555555-5555-4555-8555-555555555555';
const REQ_B_1 = '66666666-6666-4666-8666-666666666666';
const PK_A = Buffer.alloc(32, 1).toString('base64url');
const PK_A_OTHER = Buffer.alloc(32, 2).toString('base64url');
const PK_B = Buffer.alloc(32, 3).toString('base64url');
const PK_B_OTHER = Buffer.alloc(32, 4).toString('base64url');
const PK_DEVICE_A = Buffer.alloc(32, 5).toString('base64url');

function emptyConfig(): RelayConfig {
  return { version: 2, active: null, host: { enabled: false, port: 47820, listenAll: false, externalUrl: null, relayId: null }, deployments: [] };
}

function serverOwnerConfig(relayId: string, name: string, baseUrl: string, ownerPublicKey: string): RelayConfig {
  return {
    version: 2,
    active: { relayId, name, baseUrl, role: 'owner', origin: 'server', deviceId: 'desktop-device-1', ownerPublicKey },
    host: { enabled: false, port: 47820, listenAll: false, externalUrl: null, relayId: null },
    deployments: [],
  };
}

const command = (value: SelfHostedRelayCommand) => h.handlers.get('self-hosted-relay:command')!({}, value);

async function flushAsync() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

async function switchOwner(owner: 'account-a' | 'account-b') {
  h.invalidated();
  h.owner = owner;
  h.token = owner === 'account-a' ? 'token-a' : 'token-b';
  h.generation += 1;
  h.authChanged();
  await flushAsync();
}

let disposeRelay: (() => Promise<void>) | null = null;

beforeEach(() => {
  resetClientEndpointsForTest(TEST_CLIENT_ENDPOINTS);
  vi.clearAllMocks();
  h.owner = 'account-a';
  h.token = 'token-a';
  h.generation += 1;
  h.boundaryPending = false;
  h.refresh.mockReset().mockResolvedValue(false);
  h.config = new Map([
    ['account-a', serverOwnerConfig(RELAY_A, 'Relay A', 'https://relay-a.example.invalid', PK_A)],
    ['account-b', emptyConfig()],
  ]);
  h.secrets = new Map([
    [RELAY_A, { credential: 'stub-cred-a', seed: 'A'.repeat(43) }],
    [RELAY_B, { credential: 'stub-cred-b', seed: 'B'.repeat(43) }],
  ]);
  h.serverByToken = new Map([
    ['token-a', new Map()],
    ['token-b', new Map()],
  ]);
  h.requests = [];
  h.writes = [];
  h.pauseFetch = null;
  h.failFetch = null;
  h.pausedFetches = [];
  vi.stubGlobal('fetch', h.relayHttpFetch);
});

afterEach(async () => {
  while (h.pausedFetches.length > 0) h.pausedFetches.shift()!.release();
  await flushAsync();
  if (disposeRelay) {
    await disposeRelay();
    disposeRelay = null;
  }
  vi.unstubAllGlobals();
});

describe('self-hosted relay account preference scoping on account switch', () => {
  it.each([
    { route: 'A -> B', current: 'token-b', expected: RELAY_B },
    { route: 'A -> B -> A', current: 'token-a', expected: RELAY_A_OTHER },
    { route: 'A unchanged', current: 'token-a', expected: RELAY_A },
  ])(
    'publishes only the current offer when a join-triggered sync has a queued sync ($route)',
    async ({ route, current, expected }) => {
      h.config.set('account-a', emptyConfig());
      h.config.set('account-b', serverOwnerConfig(RELAY_B, 'Relay B', 'https://relay-b.example.invalid', PK_B));
      disposeRelay = registerSelfHostedRelayIpc();
      await flushAsync();

      let finishJoin!: () => void;
      const waiting = new Promise<void>(resolve => { finishJoin = resolve; });
      h.relayHttpFetch.mockImplementationOnce(async () => {
        await waiting;
        throw new Error('relay unavailable');
      });
      const link = buildRelayJoinLink({
        baseUrl: 'https://relay.example.invalid', code: 'J'.repeat(43), ownerPublicKey: PK_A_OTHER,
        pairSecret: 'S'.repeat(43), app: 'cindy',
      });
      await command({ type: 'join', link });
      expect(h.relayHttpFetch).toHaveBeenCalledOnce();
      h.config.set('account-a', serverOwnerConfig(RELAY_A, 'Relay A', 'https://relay-a.example.invalid', PK_A));
      h.pauseFetch = ({ method, path }) => method === 'GET' && path.includes(RELAY_OFFERS_PREFERENCE);
      finishJoin();
      await flushAsync();
      expect(h.pausedFetches).toHaveLength(1);
      expect(h.pausedFetches[0].token).toBe('token-a');
      h.pauseFetch = null;

      if (route === 'A unchanged') {
        for (const listener of h.stable) listener();
        await flushAsync();
      } else {
        await switchOwner('account-b');
        if (route === 'A -> B -> A') {
          h.config.set('account-a', serverOwnerConfig(RELAY_A_OTHER, 'New A', 'https://new-a.example.invalid', PK_A_OTHER));
          await switchOwner('account-a');
        }
      }
      expect(h.writes).toHaveLength(0);
      h.pausedFetches.shift()!.release();
      await flushAsync();

      expect(h.writes.filter(write => write.key === RELAY_OFFERS_PREFERENCE).map(write => write.token)).toEqual([current]);
      const offers = parseRelayAccountOffers(h.serverByToken.get(current)!.get(RELAY_OFFERS_PREFERENCE)?.value);
      expect(offers.map(item => item.relayId)).toEqual([expected]);
    },
  );

  it('stops an in-flight offer sync from writing to account B across A -> B -> A with different revisions', async () => {
    const accountBInitial = withRelayAccountOffer(null, 'device-b-other', {
      ownerDeviceName: 'B Other',
      relayId: RELAY_B_OTHER,
      name: 'Relay B Other',
      baseUrl: 'https://relay-b-other.example.invalid',
      ownerPublicKey: PK_B_OTHER,
      kind: 'server',
    }, Date.now());
    h.serverByToken.get('token-b')!.set(RELAY_OFFERS_PREFERENCE, { value: accountBInitial, revision: 2 });

    let pausedOnce = false;
    h.pauseFetch = ({ token, method, path }) => {
      if (!pausedOnce && token === 'token-a' && method === 'GET' && path.includes(RELAY_OFFERS_PREFERENCE)) {
        pausedOnce = true;
        return true;
      }
      return false;
    };

    disposeRelay = registerSelfHostedRelayIpc();
    await flushAsync();
    expect(h.pausedFetches).toHaveLength(1);

    await switchOwner('account-b');
    h.pausedFetches.shift()!.release();
    await flushAsync();

    expect(h.writes.filter((w) => w.token === 'token-b')).toHaveLength(0);
    const accountBOffers = parseRelayAccountOffers(h.serverByToken.get('token-b')!.get(RELAY_OFFERS_PREFERENCE)?.value);
    expect(accountBOffers.map((item) => item.relayId)).toEqual([RELAY_B_OTHER]);

    await switchOwner('account-a');
    await flushAsync();

    const accountAOffers = parseRelayAccountOffers(h.serverByToken.get('token-a')!.get(RELAY_OFFERS_PREFERENCE)?.value);
    expect(accountAOffers.map((item) => item.relayId)).toEqual([RELAY_A]);
    const accountBOffersAfterReturn = parseRelayAccountOffers(h.serverByToken.get('token-b')!.get(RELAY_OFFERS_PREFERENCE)?.value);
    expect(accountBOffersAfterReturn.map((item) => item.relayId)).toEqual([RELAY_B_OTHER]);
  });

  it('does not overwrite account B offers with account A offers when both accounts share the same revision', async () => {
    const accountAInitial = withRelayAccountOffer(null, 'device-a-other', {
      ownerDeviceName: 'A Other',
      relayId: RELAY_A_OTHER,
      name: 'Relay A Other',
      baseUrl: 'https://relay-a-other.example.invalid',
      ownerPublicKey: PK_A_OTHER,
      kind: 'server',
    }, Date.now());
    const accountBInitial = withRelayAccountOffer(null, 'device-b-other', {
      ownerDeviceName: 'B Other',
      relayId: RELAY_B_OTHER,
      name: 'Relay B Other',
      baseUrl: 'https://relay-b-other.example.invalid',
      ownerPublicKey: PK_B_OTHER,
      kind: 'server',
    }, Date.now());
    h.serverByToken.get('token-a')!.set(RELAY_OFFERS_PREFERENCE, { value: accountAInitial, revision: 1 });
    h.serverByToken.get('token-b')!.set(RELAY_OFFERS_PREFERENCE, { value: accountBInitial, revision: 1 });

    let pausedOnce = false;
    h.pauseFetch = ({ token, method, path }) => {
      if (!pausedOnce && token === 'token-a' && method === 'GET' && path.includes(RELAY_OFFERS_PREFERENCE)) {
        pausedOnce = true;
        return true;
      }
      return false;
    };

    disposeRelay = registerSelfHostedRelayIpc();
    await flushAsync();
    expect(h.pausedFetches).toHaveLength(1);

    await switchOwner('account-b');
    h.pausedFetches.shift()!.release();
    await flushAsync();

    expect(h.writes.filter((w) => w.token === 'token-b')).toHaveLength(0);
    const accountBOffers = parseRelayAccountOffers(h.serverByToken.get('token-b')!.get(RELAY_OFFERS_PREFERENCE)?.value);
    expect(accountBOffers.map((item) => item.relayId)).toEqual([RELAY_B_OTHER]);
  });

  it('stops an in-flight join-board response from writing to account B after switching accounts', async () => {
    disposeRelay = registerSelfHostedRelayIpc();
    await flushAsync();

    const now = Date.now();
    const accountAJoinBoard = serializeRelayAccountJoinBoard({
      requests: {
        'device-a-peer': {
          requestId: REQ_A_1,
          deviceId: 'device-a-peer',
          deviceName: 'Peer A',
          platform: 'ios',
          relayId: RELAY_A,
          ownerDeviceId: 'desktop-device-1',
          publicKey: PK_DEVICE_A,
          createdAt: now,
        },
      },
      invites: {},
    });
    const accountBJoinBoard = serializeRelayAccountJoinBoard({ requests: {}, invites: {} });
    h.serverByToken.get('token-a')!.set(RELAY_JOIN_PREFERENCE, { value: accountAJoinBoard, revision: 1 });
    h.serverByToken.get('token-b')!.set(RELAY_JOIN_PREFERENCE, { value: accountBJoinBoard, revision: 2 });

    let joinGets = 0;
    h.pauseFetch = ({ token, method, path }) => {
      if (token === 'token-a' && method === 'GET' && path.includes(RELAY_JOIN_PREFERENCE)) {
        joinGets += 1;
        return joinGets === 3;
      }
      return false;
    };

    notifyRelayAccountPreferenceChanged(RELAY_JOIN_PREFERENCE);
    await flushAsync();
    expect(h.pausedFetches).toHaveLength(1);

    await switchOwner('account-b');
    h.pausedFetches.shift()!.release();
    await flushAsync();

    expect(h.writes.filter((w) => w.token === 'token-b' && w.key === RELAY_JOIN_PREFERENCE)).toHaveLength(0);
    const accountBBoard = parseRelayAccountJoinBoard(
      h.serverByToken.get('token-b')!.get(RELAY_JOIN_PREFERENCE)?.value,
      Date.now(),
    );
    expect(accountBBoard.invites['device-a-peer']).toBeUndefined();
  });

  it('keeps offer sync working when the same account refreshes its token after 401', async () => {
    const accountARows = h.serverByToken.get('token-a')!;
    h.serverByToken.set('token-a-refreshed', accountARows);

    let expiredOnce = false;
    h.failFetch = ({ token, method, path }) => {
      if (!expiredOnce && token === 'token-a' && method === 'GET' && path.includes(RELAY_OFFERS_PREFERENCE)) {
        expiredOnce = true;
        return new Response(JSON.stringify({ error: { code: 'TOKEN_EXPIRED' } }), { status: 401 });
      }
      return null;
    };
    h.refresh.mockImplementationOnce(async () => {
      h.token = 'token-a-refreshed';
      return true;
    });

    disposeRelay = registerSelfHostedRelayIpc();
    await flushAsync();

    expect(h.refresh).toHaveBeenCalledTimes(1);
    const offers = parseRelayAccountOffers(accountARows.get(RELAY_OFFERS_PREFERENCE)?.value);
    expect(offers.map((item) => item.relayId)).toEqual([RELAY_A]);
  });

  it('does not touch account B join preference during requestAccountInvite cleanup after switching accounts', async () => {
    const now = Date.now();
    h.config.set('account-a', emptyConfig());
    const accountAOffers = withRelayAccountOffer(null, 'other-pc', {
      ownerDeviceName: 'Other PC',
      relayId: RELAY_A_OTHER,
      name: 'Account A Other Relay',
      baseUrl: 'https://relay-a-other.example.invalid',
      ownerPublicKey: PK_A_OTHER,
      kind: 'server',
    }, now);
    h.serverByToken.get('token-a')!.set(RELAY_OFFERS_PREFERENCE, { value: accountAOffers, revision: 1 });
    const accountBJoinBoard = serializeRelayAccountJoinBoard({
      requests: {
        'desktop-device-1': {
          requestId: REQ_B_1,
          deviceId: 'desktop-device-1',
          deviceName: 'Test Computer',
          platform: process.platform,
          relayId: RELAY_B,
          ownerDeviceId: 'other-pc-b',
          publicKey: PK_B,
          createdAt: now,
        },
      },
      invites: {},
    });
    h.serverByToken.get('token-b')!.set(RELAY_JOIN_PREFERENCE, { value: accountBJoinBoard, revision: 1 });

    disposeRelay = registerSelfHostedRelayIpc();
    await flushAsync();
    await command({ type: 'refresh-account-relays' });
    await flushAsync();

    await command({ type: 'join-account-relay', ownerDeviceId: 'other-pc', relayId: RELAY_A_OTHER });
    await flushAsync();

    h.requests = [];
    h.writes = [];

    await switchOwner('account-b');
    await flushAsync();

    expect(h.requests.filter((r) => r.token === 'token-b' && r.path.includes(RELAY_JOIN_PREFERENCE))).toHaveLength(0);
    expect(h.writes.filter((w) => w.token === 'token-b')).toHaveLength(0);
    const boardB = parseRelayAccountJoinBoard(
      h.serverByToken.get('token-b')!.get(RELAY_JOIN_PREFERENCE)?.value,
      Date.now(),
    );
    expect(boardB.requests['desktop-device-1']?.requestId).toBe(REQ_B_1);
  });

  it('does not let an expired offer sync failure block account B sync or clear account B refresh handle', async () => {
    h.config.set('account-b', serverOwnerConfig(RELAY_B, 'Relay B', 'https://relay-b.example.invalid', PK_B));

    let pausedOfferGet = false;
    let pausedRefreshA = false;
    let pausedRefreshB = false;
    h.pauseFetch = ({ token, method, path }) => {
      if (!pausedOfferGet && token === 'token-a' && method === 'GET' && path.includes(RELAY_OFFERS_PREFERENCE)) {
        pausedOfferGet = true;
        return true;
      }
      if (!pausedRefreshA && token === 'token-a' && method === 'GET' && path.includes(RELAY_OFFERS_PREFERENCE)) {
        pausedRefreshA = true;
        return true;
      }
      if (!pausedRefreshB && token === 'token-b' && method === 'GET' && path.includes(RELAY_OFFERS_PREFERENCE)) {
        pausedRefreshB = true;
        return true;
      }
      return false;
    };

    disposeRelay = registerSelfHostedRelayIpc();
    await flushAsync();
    const firstRefreshA = command({ type: 'refresh-account-relays' });
    await flushAsync();
    expect(h.pausedFetches).toHaveLength(2);

    h.failFetch = ({ token, method, path }) => (
      token === 'token-a' && method === 'GET' && path.includes(RELAY_OFFERS_PREFERENCE)
        ? new Response(JSON.stringify({ error: { code: 'SERVER_ERROR' } }), { status: 500 })
        : null
    );

    await switchOwner('account-b');
    const refreshB1 = command({ type: 'refresh-account-relays' });
    await flushAsync();
    expect(h.pausedFetches).toHaveLength(3);

    h.pausedFetches.shift()!.release();
    h.pausedFetches.shift()!.release();
    await expect(firstRefreshA).rejects.toThrow('OWNER_CHANGED');
    await flushAsync();

    const accountBOffers = parseRelayAccountOffers(h.serverByToken.get('token-b')!.get(RELAY_OFFERS_PREFERENCE)?.value);
    expect(accountBOffers.map((item) => item.relayId)).toEqual([RELAY_B]);

    const getsBeforeSecondRefreshB = h.requests.filter((r) => r.token === 'token-b' && r.method === 'GET' && r.path.includes(RELAY_OFFERS_PREFERENCE)).length;
    const refreshB2 = command({ type: 'refresh-account-relays' });
    await flushAsync();
    const getsAfterSecondRefreshB = h.requests.filter((r) => r.token === 'token-b' && r.method === 'GET' && r.path.includes(RELAY_OFFERS_PREFERENCE)).length;
    expect(getsAfterSecondRefreshB).toBe(getsBeforeSecondRefreshB);

    h.pausedFetches.shift()!.release();
    await Promise.all([refreshB1, refreshB2]);
    await flushAsync();
  });

  it('publishes the offer again when an account switch fails and the same account stays signed in', async () => {
    let paused = false;
    h.pauseFetch = ({ method, path }) => {
      if (paused || method !== 'GET' || !path.includes(RELAY_OFFERS_PREFERENCE)) return false;
      paused = true;
      return true;
    };

    disposeRelay = registerSelfHostedRelayIpc();
    await flushAsync();
    expect(h.pausedFetches).toHaveLength(1);

    h.boundaryPending = true;
    h.invalidated();
    await flushAsync();
    h.pausedFetches.shift()!.release();
    await flushAsync();
    expect(h.writes).toHaveLength(0);

    h.boundaryPending = false;
    for (const listener of [...h.stable]) listener();
    await flushAsync();

    const offers = parseRelayAccountOffers(h.serverByToken.get('token-a')!.get(RELAY_OFFERS_PREFERENCE)?.value);
    expect(offers.map((item) => item.relayId)).toEqual([RELAY_A]);
    expect(h.writes.every((write) => write.token === 'token-a')).toBe(true);
  });
});
