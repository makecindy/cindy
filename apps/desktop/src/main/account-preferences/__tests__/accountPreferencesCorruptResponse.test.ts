import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RELAY_OFFERS_PREFERENCE, relayPublicKeyOf, withRelayAccountOffer } from '@cindy/device-link';
import { nodeRelayAuthCrypto } from '@cindy/device-link/node-relay-crypto';
import { PROVIDER_LIST_INDEX_KEY, PROVIDER_USE_HEADER_KEY, providerUseColumnKey } from '@cindy/model-providers/provider-use';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  fetch: vi.fn<(url: string, init: RequestInit) => Promise<Response>>(),
  relayConfig: {
    version: 2, active: null, deployments: [],
    host: { enabled: false, port: 47820, listenAll: false, externalUrl: null, relayId: null },
  },
}));

vi.mock('../../authManager.js', () => ({
  getAccessToken: () => 'fixture-token',
  refresh: async () => false,
  getAuthState: () => ({ isAuthenticated: true }),
  getDeviceId: () => 'laptop-1',
}));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://chat.example' }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: h.fetch }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'alice',
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'alice' }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../device-link/index.js', () => ({ broadcast: vi.fn(), getDeviceLinkConnectionIssue: () => null }));
vi.mock('../../device-link/deviceName.js', () => ({ deviceName: () => 'Laptop' }));
vi.mock('../../device-link/providerShareApi.js', () => ({ providerShareLinkApp: () => 'cindy' }));
vi.mock('../../device-link/settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => ({}) }));
vi.mock('../../device-link/selfHostedRelayFrameAuth.js', () => ({ refreshRelayCertificatesSoon: vi.fn() }));
vi.mock('../../device-link/selfHostedRelayDeploy.js', () => ({ bundledRelayVersion: () => '0.0.0', RelayDeployError: class extends Error {} }));
vi.mock('../../device-link/agentNetOfficial.js', () => ({ backupUnreadableOfficialAgentNetIdentity: vi.fn() }));
vi.mock('../../device-link/agentNetSharing.js', () => ({ agentNetSharingVaultUnreadable: () => false }));
vi.mock('../../device-link/agentNetRuntime.js', () => ({
  agentNetIdentityRefused: () => false,
  agentNetIdentityRefusalReason: () => null,
  agentNetIdentityUnreadable: () => false,
  agentNetReenrollmentApprovalRequired: () => false,
  isAgentNetActive: () => false,
}));
vi.mock('../../device-link/selfHostedRelayConfig.js', () => ({
  activeRelayOrigin: () => null,
  activeSelfHostedRelay: () => null,
  readRelayConfig: () => h.relayConfig,
  secureStorageAvailable: () => true,
}));

import { updateAccountPreference } from '../../device-link/relayAccountPreferences.js';
import { getState, notifyRelayAccountPreferenceChanged } from '../../device-link/selfHostedRelayRuntime.js';
import { createProviderSync, type ProviderSyncStorage } from '../../provider-sync/providerSyncCore.js';
import { createProviderSyncFileStorage } from '../../provider-sync/providerSyncStorage.js';
import { createDesktopAccountPreferences } from '../accountPreferences.desktop.js';

const NOW = 1_800_000_000_000;
const COLUMN_KEY = providerUseColumnKey('studio-1');
const SAVED: Record<string, { value: unknown; revision: number }> = {
  [PROVIDER_LIST_INDEX_KEY]: {
    revision: 4,
    value: { v: 1, entries: { main: { kind: 'api', name: 'Main', origin: { deviceId: 'studio-1' }, updatedAt: NOW } }, order: ['main'] },
  },
  [PROVIDER_USE_HEADER_KEY]: {
    revision: 3,
    value: { v: 1, devices: { 'studio-1': { name: 'Studio', platform: 'darwin', addedAt: NOW } }, deviceDefaults: {} },
  },
  [COLUMN_KEY]: { revision: 2, value: { v: 1, cells: { main: { mode: 'direct', updatedAt: NOW, updatedBy: 'studio-1' } } } },
  [RELAY_OFFERS_PREFERENCE]: {
    revision: 5,
    value: { v: 1, offers: { 'studio-1': {
      ownerDeviceName: 'Studio', relayId: '55555555-5555-4555-8555-555555555555', name: 'Home relay', baseUrl: 'https://203.0.113.10',
      ownerPublicKey: relayPublicKeyOf(nodeRelayAuthCrypto, 'A'.repeat(43)), kind: 'server', updatedAt: NOW,
    } } },
  },
};

const DAMAGED: Array<[string, (key: string) => string]> = [
  ['truncated JSON', (key) => `[{"key":${JSON.stringify(key)},"value":{"v":1`],
  ['an object instead of the row list', () => '{"unexpected":true}'],
  ['a matching row without its value and revision', (key) => JSON.stringify([{ key }])],
];
const LOST_VALUE = (key: string) => JSON.stringify([{ key, revision: SAVED[key]?.revision ?? 0 }]);
const DAMAGED_RELAY_VALUES: Array<[string, unknown]> = [
  ['text', 'oops'],
  ['a list', []],
  ['a record without its offers', { v: 1 }],
  ['offers of the wrong type', { v: 1, offers: [] }],
  ['an unknown version', { v: 2, offers: {} }],
];
const EMPTY_RELAY_VALUES: Array<[string, unknown]> = [['null', null], ['an empty object', {}], ['an empty offer list', { v: 1, offers: {} }]];
const LAPTOP_OFFER = {
  ownerDeviceName: 'Laptop', relayId: '66666666-6666-4666-8666-666666666666', name: 'Laptop relay', baseUrl: 'https://203.0.113.11',
  ownerPublicKey: relayPublicKeyOf(nodeRelayAuthCrypto, 'A'.repeat(43))!, kind: 'server' as const,
};
const EXPLICITLY_EMPTY = () => '[]';

let dir: string;
let file: string;

function answerWith(body: (key: string) => string): void {
  h.fetch.mockImplementation(async (url) => new Response(body(new URL(url).searchParams.get('key')!), { status: 200 }));
}

const savedAnswer = (key: string) => JSON.stringify(SAVED[key] ? [{ key, ...SAVED[key] }] : []);
const providersOnDisk = () => (JSON.parse(fs.readFileSync(file, 'utf8')) as { rows: Record<string, unknown> }).rows;

async function syncProvidersAfterRestart(): Promise<void> {
  const files = createProviderSyncFileStorage({
    account: () => 'alice', filePath: () => file, log: { info: vi.fn(), warn: vi.fn() },
  });
  const writes: Array<Promise<void>> = [];
  const storage: ProviderSyncStorage = {
    load: (account) => files.load(account),
    update(account, change) {
      const write = files.update(account, change);
      writes.push(write);
      return write;
    },
  };
  const sync = createProviderSync({
    preferences: createDesktopAccountPreferences('providers'),
    storage,
    account: () => 'alice',
    deviceId: () => 'laptop-1',
    appVersion: () => '1.0.0',
    now: () => NOW,
    log: { info: vi.fn(), warn: vi.fn() },
  });
  sync.start();
  await sync.sync();
  await Promise.all(writes);
  sync.stop();
}

const relayRow = (value: unknown) => (key: string) => JSON.stringify([{ key, revision: 5, value }]);
const publishLaptopRelay = () => updateAccountPreference(
  RELAY_OFFERS_PREFERENCE, (value) => withRelayAccountOffer(value, 'laptop-1', LAPTOP_OFFER, NOW),
);
const relayWrites = () => h.fetch.mock.calls.filter(([, init]) => init.method === 'POST')
  .map(([, init]) => JSON.parse(String(init.body)) as { expectedRevision: number; value: { offers: Record<string, unknown> } });

function serveRelays(body: (key: string) => string): void {
  h.fetch.mockReset().mockImplementation(async (_url, init) => new Response(
    init.method === 'GET' ? body(RELAY_OFFERS_PREFERENCE) : JSON.stringify({ revision: 6 }), { status: 200 },
  ));
}

async function syncRelays(): Promise<void> {
  const calls = h.fetch.mock.calls.length;
  notifyRelayAccountPreferenceChanged(RELAY_OFFERS_PREFERENCE);
  expect(h.fetch).toHaveBeenCalledTimes(calls + 1);
  await h.fetch.mock.results.at(-1)!.value;
  await new Promise<void>((resolve) => { setImmediate(resolve); });
}

describe('damaged account preference responses', () => {
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-preferences-damaged-'));
    file = path.join(dir, 'provider-sync.json');
    answerWith(savedAnswer);
    await syncProvidersAfterRestart();
    await syncRelays();
    expect(providersOnDisk()).toMatchObject({
      [PROVIDER_LIST_INDEX_KEY]: SAVED[PROVIDER_LIST_INDEX_KEY],
      [PROVIDER_USE_HEADER_KEY]: SAVED[PROVIDER_USE_HEADER_KEY],
      [COLUMN_KEY]: SAVED[COLUMN_KEY],
    });
    expect(getState().accountRelays).toMatchObject([{ ownerDeviceId: 'studio-1', name: 'Home relay' }]);
  });

  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it.each(DAMAGED)('keeps the provider cache file after %s', async (_name, body) => {
    const before = providersOnDisk();
    answerWith(body);
    await syncProvidersAfterRestart();
    expect(providersOnDisk()).toEqual(before);
  });

  it.each(DAMAGED)('keeps the account relay list after %s', async (_name, body) => {
    const before = getState().accountRelays;
    answerWith(body);
    await syncRelays();
    expect(getState().accountRelays).toEqual(before);
  });

  it.each([...DAMAGED, ['a row that lost its value', LOST_VALUE] as const])('never writes a relay list over %s', async (_name, body) => {
    serveRelays(body);
    await expect(publishLaptopRelay()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    expect(relayWrites()).toEqual([]);
  });

  it.each(DAMAGED_RELAY_VALUES)('keeps and never overwrites the relay list when its value is %s', async (_name, value) => {
    const before = getState().accountRelays;
    serveRelays(relayRow(value));
    await syncRelays();
    expect(getState().accountRelays).toEqual(before);
    await expect(publishLaptopRelay()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    expect(relayWrites()).toEqual([]);
  });

  it('keeps the relays of other devices when it publishes over a healthy list', async () => {
    serveRelays(savedAnswer);
    await publishLaptopRelay();
    expect(relayWrites()).toMatchObject([{ expectedRevision: 5, value: { offers: { 'studio-1': { name: 'Home relay' }, 'laptop-1': { name: 'Laptop relay' } } } }]);
  });

  it.each(EMPTY_RELAY_VALUES)('publishes the first relay when the stored list is %s', async (_name, value) => {
    serveRelays(relayRow(value));
    await publishLaptopRelay();
    expect(relayWrites().map((write) => Object.keys(write.value.offers))).toEqual([['laptop-1']]);
  });

  it('still clears both when the server explicitly has no rows', async () => {
    answerWith(EXPLICITLY_EMPTY);
    await syncProvidersAfterRestart();
    await syncRelays();
    expect(providersOnDisk()).toMatchObject({ [PROVIDER_LIST_INDEX_KEY]: { value: null, revision: 0 } });
    expect(providersOnDisk()).not.toHaveProperty([COLUMN_KEY]);
    expect(getState().accountRelays).toEqual([]);
  });
});
