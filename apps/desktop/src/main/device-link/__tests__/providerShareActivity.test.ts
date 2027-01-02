import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import type { ProviderShareOwned } from '@cindy/device-link';

const state = vi.hoisted(() => ({
  dir: '', scope: '', mode: 'cloud', changes: 0, signedIn: true, blocked: false,
  providers: ['anthropic', 'group-1'] as string[] | null,
  custom: [] as string[] | null, accounts: {} as Record<string, object> | null,
  list: null as (() => Promise<unknown>) | null,
}));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => `${state.scope}:${state.changes}`, getActiveAppSession: () => ({ mode: state.mode }),
  getDataOwnerLifetime: () => 0, isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: (...parts: string[]) => path.join(state.dir, state.scope, ...parts),
}));
vi.mock('../../authManager.js', () => ({ getAuthState: () => ({ isAuthenticated: state.signedIn }), getDeviceId: () => 'this-mac' }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn() }) }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({ async listProviders() {
    if (!state.providers) throw new Error('providers unavailable');
    return [...state.providers.map(id => ({ id })), { id: 'removed-builtin', removed: true }];
  } }),
}));
vi.mock('../../maker-host/active-catalog.js', () => ({ getBaseOfficialCatalog: () => ({ providers: [{ id: 'xd' }] }) }));
vi.mock('../../maker-host/custom-provider-store.js', () => ({ async listCustomProviders() {
  if (!state.custom) throw new Error('database unavailable');
  return state.custom.map(id => ({ id }));
} }));
vi.mock('../../subscription-accounts/placement.js', () => ({ readCreatedSubscriptionProvidersIfReadable: () => state.accounts }));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({
  isProviderShareInvocationAllowed: () => true, isProviderShareSourceBlocked: () => state.blocked,
}));
vi.mock('../agentNetSharing.js', () => ({ ownedProviderShareSource: () => 'source' }));
vi.mock('../settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => ({ remoteControlEnabled: true }) }));
vi.mock('../providerShareApi.js', () => ({
  providerShareOwnerKey: () => state.scope,
  providerShareApi: { listOwned: async () => {
    if (!state.list) throw new Error('offline');
    return state.list();
  } },
}));

import { setPreserveUnreadableSettingsFilesByDefault } from '../../maker-host/override-settings-file.js';
import { createRoutineHandoverGate } from '../../maker-ipc/v1RoutineHandoverCore.js';
import {
  openProviderShare, providerShareOpenedSinceCheck, readProviderShareActivity, recordOpenProviderShareLinks,
} from '../providerShareActivity.js';
import { providerShareActivity } from '../providerShareActivityCore.js';
import { startProviderShareHost, stopProviderShareHost } from '../providerShareHost.js';
import { installProviderShareUsageStore } from '../providerShareUsageStore.js';

const HOUR = 3_600_000;
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const link = (hours: number) => ({ linkId: 'a'.repeat(64), createdAt: inHours(hours - 24), expiresAt: inHours(hours) });
const request = (hours: number) => ({ requestId: 'request', displayName: 'Guest', avatarUrl: null, region: 'global' as const,
  pairingCode: '0123', createdAt: inHours(hours - 24), expiresAt: inHours(hours) });
const guest = (status: 'active' | 'paused' = 'active') => ({ memberId: 'guest', displayName: 'Guest', avatarUrl: null, region: 'global' as const,
  status, joinedAt: '2026-12-01T00:00:00.000Z' });
const share = (change: Partial<ProviderShareOwned> = {}): ProviderShareOwned => ({ shareId: 'share', providerId: 'anthropic',
  providerLabel: 'Anthropic', hostDeviceId: 'this-mac', createdAt: '2026-12-01T00:00:00.000Z', members: [], requests: [], links: [], ...change });

const running = { startProviderShareHost, stopProviderShareHost, installProviderShareUsageStore, recordOpenProviderShareLinks, readProviderShareActivity };

function openCindy(list: (() => Promise<unknown>) | null, cindy = running) {
  cindy.stopProviderShareHost();
  state.list = list;
  cindy.startProviderShareHost({
    async prepareSnapshot(shares) {
      await cindy.installProviderShareUsageStore(state.dir).reconcileMemberGenerations(state.scope, 'this-mac', shares);
    },
    changed: cindy.recordOpenProviderShareLinks, requested: vi.fn(), watchedRequested: vi.fn(), revoked: vi.fn(), reconcile: vi.fn(),
  });
}
const online = (...shares: ProviderShareOwned[]) => async () => shares;
const read = (limitMs = 5_000) => readProviderShareActivity(limitMs);
const readOffline = () => read(20);
function savedOpenUntil(): number {
  const file = path.join(state.dir, state.scope, 'provider-share-open-links.json');
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { openUntil?: number }).openUntil ?? 0 : 0;
}

let count = 0;
const root = state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-share-activity-'));
beforeEach(() => { Object.assign(state, { dir: root, scope: `owner-${++count}`, mode: 'cloud', signedIn: true, blocked: false, providers: ['anthropic', 'group-1'], custom: [], accounts: {}, list: null }); });
afterEach(() => { stopProviderShareHost(); });
afterAll(async () => {
  await installProviderShareUsageStore(root).flush();
  fs.rmSync(root, { recursive: true, force: true });
});

it.each([
  ['a link that still works', { links: [link(1)] }, 'sharing'],
  ['a guest waiting for approval', { requests: [request(1)] }, 'sharing'],
  ['a guest who joined', { members: [guest()] }, 'sharing'],
  ['a paused guest', { members: [guest('paused')] }, 'sharing'],
  ['a guest of a group that passes on a received share', { providerId: 'group-1', members: [guest()] }, 'sharing'],
  ['only an expired link and request', { links: [link(-1)], requests: [request(-1)] }, 'none'],
  ['everything revoked', {}, 'none'],
  ['a guest of another computer', { hostDeviceId: 'other-mac', members: [guest()] }, 'none'],
  ['a guest of a built-in provider that was removed', { providerId: 'removed-builtin', members: [guest()] }, 'none'],
  ['a guest of a provider that was deleted', { providerId: 'deleted-provider', members: [guest()] }, 'none'],
] satisfies Array<[string, Partial<ProviderShareOwned>, string]>)('%s', async (_, change, expected) => {
  openCindy(online(share(change)));
  expect(await read()).toBe(expected);
});

it('does not count shares that are being withdrawn after their provider was deleted and added again', async () => {
  state.blocked = true;
  openCindy(online(share({ members: [guest()] })));
  expect(await read()).toBe('none');
});

it.each([
  ['the list cannot be read', { providers: null }],
  ['the stored providers cannot be read', { custom: null }],
  ['the stored accounts cannot be read', { accounts: null }],
  ['a stored provider is not listed yet', { custom: ['mine'] }],
  ['a stored account is not listed yet', { accounts: { mine: {} } }],
])('still counts guests when %s', async (_, change) => {
  Object.assign(state, change);
  openCindy(online(share({ providerId: 'mine', members: [guest()] })));
  expect(await read()).toBe('sharing');
});

it.each(['byok-team', 'xd', 'acp-plugin:acme:harness'])('still counts guests of %s, which is only listed once it has loaded', async providerId => {
  openCindy(online(share({ providerId, members: [guest()] })));
  expect(await read()).toBe('sharing');
});

it.each([
  ['a guest', { members: [guest()] }],
  ['a link', { links: [link(1)] }],
] satisfies Array<[string, Partial<ProviderShareOwned>]>)('offline, a computer that shared through %s stays undecided until the shares were seen revoked', async (_, change) => {
  openCindy(online(share(change)));
  expect(await read()).toBe('sharing');
  openCindy(null);
  expect(await readOffline()).toBe('unknown');
  openCindy(online(share()));
  expect(await read()).toBe('none');
  openCindy(null);
  expect(await readOffline()).toBe('none');
});

it('offline, a link that has expired since does not hold the switch', async () => {
  openCindy(online(share({ links: [link(1)] })));
  expect(await read()).toBe('sharing');
  openCindy(null);
  const later = Date.now() + 2 * HOUR;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
  try { expect(await readOffline()).toBe('none'); } finally { clock.mockRestore(); }
});

it('offline, a computer that never shared is free to switch', async () => {
  openCindy(null);
  expect(await readOffline()).toBe('none');
});

it('stays undecided when the record on this computer is damaged and the list cannot be read', async () => {
  fs.mkdirSync(path.join(state.dir, state.scope), { recursive: true });
  fs.writeFileSync(path.join(state.dir, state.scope, 'provider-share-open-links.json'), '{');
  openCindy(null);
  expect(await readOffline()).toBe('unknown');
  openCindy(online(share()));
  expect(await read()).toBe('none');
  openCindy(null);
  expect(await readOffline()).toBe('none');
});

it('waits for sharing to start and for a slow first answer', async () => {
  const reading = read();
  const answer = Promise.withResolvers<ProviderShareOwned[]>();
  openCindy(() => answer.promise);
  answer.resolve([share({ members: [guest()] })]);
  expect(await reading).toBe('sharing');
});

it('asks again instead of trusting what was read earlier', async () => {
  openCindy(online(share()));
  expect(await read()).toBe('none');
  state.list = online(share({ links: [link(1)] }));
  expect(await read()).toBe('sharing');
});

const linkSent = (hours = 1) => openProviderShare(async () => ({ link: 'https://cindy.app/s#link', expiresAt: inHours(hours) }));

it('an empty list that was requested before a link was sent neither frees the switch nor clears the link', async () => {
  const early = Promise.withResolvers<ProviderShareOwned[]>();
  openCindy(() => early.promise);
  await linkSent();
  state.list = online(share({ links: [link(1)] }));
  const reading = read();
  early.resolve([]);
  expect(await reading).toBe('sharing');
  expect(savedOpenUntil()).toBeGreaterThan(Date.now());
});

it('an earlier empty list that is all this computer has does not free the switch either', async () => {
  const early = Promise.withResolvers<ProviderShareOwned[]>();
  openCindy(() => early.promise);
  await linkSent();
  state.list = null;
  const reading = readOffline();
  early.resolve([]);
  expect(await reading).toBe('sharing');
  expect(savedOpenUntil()).toBeGreaterThan(Date.now());
  state.list = online(share());
  expect(await read()).toBe('none');
});

it('a list requested after the link was sent decides again', async () => {
  openCindy(online(share()));
  await linkSent();
  expect(await read()).toBe('none');
  expect(savedOpenUntil()).toBe(0);
});

it('a later link never shortens the record of an earlier one', async () => {
  openCindy(null);
  await linkSent(5);
  const until = savedOpenUntil();
  expect(until).toBeGreaterThan(Date.now() + 4 * HOUR);
  await linkSent(1);
  expect(savedOpenUntil()).toBe(until);
  openCindy(online(share()));
  expect(await read()).toBe('none');
});

it.each([['was sent', true], ['is still being made', false]])('does not switch when a link %s while the windows are answering', async (_, sent) => {
  openCindy(online(share()));
  const answer = Promise.withResolvers<object>();
  const retire = vi.fn(), postpone = vi.fn();
  await createRoutineHandoverGate({
    handingOver: () => true, working: async () => [], notInApplications: () => false, sharing: read, selfHostedRelay: () => 'none', ownerRoot: () => state.dir, waiting: async () => [], check: async () => ({ ok: true }),
    unsent: async () => {
      const making = openProviderShare(() => answer.promise);
      if (sent) { answer.resolve({ expiresAt: inHours(1) }); await making; }
      return [];
    },
    stayNow: () => providerShareOpenedSinceCheck() ? 'sharing' : null,
    retire, postpone, hint: () => true, show: () => true, notify: () => true, onShowable: () => () => {},
  }).signedIn();
  expect(retire).not.toHaveBeenCalled();
  expect(postpone).toHaveBeenCalledExactlyOnceWith('sharing');
  answer.resolve({});
  expect(await read()).toBe('none');
});

it('repairs a damaged record where damaged files are kept by default, as the service does', async () => {
  fs.mkdirSync(path.join(state.dir, state.scope), { recursive: true });
  fs.writeFileSync(path.join(state.dir, state.scope, 'provider-share-open-links.json'), '{');
  setPreserveUnreadableSettingsFilesByDefault(true);
  try {
    openCindy(online(share({ links: [link(1)] })));
    expect(await read()).toBe('sharing');
    expect(savedOpenUntil()).toBeGreaterThan(Date.now());
  } finally {
    setPreserveUnreadableSettingsFilesByDefault(false);
  }
});

function signInAs(scope: string, mode = 'cloud') {
  stopProviderShareHost();
  Object.assign(state, { scope, mode, signedIn: mode === 'cloud', changes: state.changes + 1 });
}

it.each([
  ['could not be made', async () => { await expect(openProviderShare(() => Promise.reject(new Error('offline')))).rejects.toThrow('offline'); }],
  ['was not seen in the list yet', async () => { await linkSent(); }],
  ['is still being made', async () => { void openProviderShare(() => new Promise<object>(() => {})); }],
])('a link that %s only counts for the account that made it', async (_, make) => {
  const maker = state.scope;
  openCindy(null);
  await make();
  for (const [scope, mode] of [[`${maker}-other`, 'cloud'], ['local', 'local']] as const) {
    signInAs(scope, mode);
    openCindy(null);
    expect(providerShareOpenedSinceCheck()).toBe(false);
    expect(await readOffline()).toBe('none');
  }
  signInAs(maker);
  openCindy(null);
  expect(providerShareOpenedSinceCheck()).toBe(true);
  expect(await readOffline()).toBe('sharing');
});

it('a link that arrives after another account signed in is not recorded for that account', async () => {
  const maker = state.scope, answer = Promise.withResolvers<object>();
  const making = openProviderShare(() => answer.promise);
  signInAs(`${maker}-other`);
  answer.resolve({ expiresAt: inHours(1) });
  await making;
  expect(savedOpenUntil()).toBe(0);
  openCindy(online());
  expect(await read()).toBe('none');
  signInAs(maker);
  openCindy(null);
  expect(await readOffline()).toBe('sharing');
  openCindy(online());
  expect(await read()).toBe('none');
});

const usage = (change: object = {}) => JSON.stringify({ version: 1, rows: [], snapshotId: '11111111-1111-4111-8111-111111111111', ...change });
const usageDamage = [
  ['is cut off', { '': usage().slice(0, -9) }],
  ['is from an unknown version', { '': usage({ version: 99 }) }],
  ['has damaged recent changes', { '': usage(), '.delta.json': '{' }],
] satisfies Array<[string, Record<string, string>]>;

async function reopenWithDamagedUsage(files: Record<string, string>) {
  state.dir = path.join(root, state.scope, 'damaged');
  const saved = Object.entries(files).map(([part, text]) => [path.join(state.dir, 'remote-agent', `provider-share-usage.json${part}`), text] as const);
  fs.mkdirSync(path.join(state.dir, 'remote-agent'), { recursive: true });
  for (const [file, text] of saved) fs.writeFileSync(file, text);
  // reset-modules: a running Cindy keeps the usage record it has read, so only a reopened one meets the damaged file
  vi.resetModules();
  const [activity, host, store] = await Promise.all([
    import('../providerShareActivity.js'), import('../providerShareHost.js'), import('../providerShareUsageStore.js'),
  ]);
  const cindy = { ...activity, ...host, ...store };
  onTestFinished(() => {
    cindy.stopProviderShareHost();
    expect(saved.map(([file]) => [file, fs.readFileSync(file, 'utf8')])).toEqual(saved);
    expect(fs.readdirSync(path.join(state.dir, 'remote-agent'))).toHaveLength(saved.length);
  });
  return cindy;
}

it.each(usageDamage)('when the usage record %s, only the list can tell that nothing is shared', async (_, files) => {
  const cindy = await reopenWithDamagedUsage(files);
  openCindy(null, cindy);
  expect(await cindy.readProviderShareActivity(20)).toBe('unknown');
  openCindy(online(share({ members: [guest()] })), cindy);
  expect(await cindy.readProviderShareActivity()).toBe('sharing');
  openCindy(online(share()), cindy);
  expect(await cindy.readProviderShareActivity()).toBe('none');
  state.list = null;
  expect(await cindy.readProviderShareActivity(20)).toBe('unknown');
  await expect(cindy.flushProviderShareUsageStore()).rejects.toThrow('Provider share usage ledger is unavailable');
});

it('a list that is not complete does not free the switch when the usage record is damaged', async () => {
  const cindy = await reopenWithDamagedUsage(usageDamage[0][1]);
  openCindy(async () => Object.assign([], { authorityIncomplete: true }), cindy);
  expect(await cindy.readProviderShareActivity(20)).toBe('unknown');
  openCindy(async () => Object.assign([], { unavailableShareIds: ['share'] }), cindy);
  expect(await cindy.readProviderShareActivity(20)).toBe('unknown');
});

it('with a damaged usage record, the list of one account does not free the switch for the next', async () => {
  const cindy = await reopenWithDamagedUsage(usageDamage[0][1]);
  openCindy(online(), cindy);
  expect(await cindy.readProviderShareActivity()).toBe('none');
  state.scope += '-other';
  expect(await cindy.readProviderShareActivity(20)).toBe('unknown');
});

it('with a damaged usage record, a list requested before a link was sent does not free the switch, a later one does', async () => {
  const cindy = await reopenWithDamagedUsage(usageDamage[0][1]);
  const early = Promise.withResolvers<ProviderShareOwned[]>();
  openCindy(() => early.promise, cindy);
  await cindy.openProviderShare(async () => ({ expiresAt: inHours(1) }));
  state.list = null;
  const reading = cindy.readProviderShareActivity(20);
  early.resolve([]);
  expect(await reading).toBe('sharing');
  state.list = online(share());
  expect(await cindy.readProviderShareActivity()).toBe('none');
  expect(savedOpenUntil()).toBe(0);
});

it('with a damaged usage record, sharing that starts later still answers at once', async () => {
  const cindy = await reopenWithDamagedUsage(usageDamage[0][1]);
  const reading = cindy.readProviderShareActivity(60_000);
  openCindy(online(share()), cindy);
  expect(await reading).toBe('none');
});

it('a damaged usage record does not hold someone who uses Cindy without an account', async () => {
  const cindy = await reopenWithDamagedUsage(usageDamage[0][1]);
  Object.assign(state, { scope: 'local', mode: 'local', signedIn: false });
  expect(await cindy.readProviderShareActivity(60_000)).toBe('none');
});

it('does not wait when nobody is signed in', async () => {
  state.signedIn = false;
  expect(await read(60_000)).toBe('none');
});

it('can be asked on its own with a list, without the running app', () => {
  const base = { complete: true, withdrawn: () => false, recorded: false };
  expect(providerShareActivity({ ...base, shares: [share({ members: [guest()] })] })).toBe('sharing');
  expect(providerShareActivity({ ...base, shares: [], complete: false, recorded: true })).toBe('unknown');
  expect(providerShareActivity({ ...base, shares: [share({ links: undefined })] })).toBe('none');
});
