import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const nodeFs = process.getBuiltinModule('node:fs');
  const nodeOs = process.getBuiltinModule('node:os');
  const nodePath = process.getBuiltinModule('node:path');
  const root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'cindy-codex-usage-outage-')));
  process.env.HOME = nodePath.join(root, 'home');
  delete process.env.CODEX_HOME;
  nodeFs.mkdirSync(process.env.HOME);
  return { root, network: null as unknown as (url: string, init?: RequestInit) => Promise<Response> };
});

vi.mock('electron', async importOriginal => {
  const original = await importOriginal<typeof import('electron')>();
  return {
    ...original,
    app: { ...original.app, isPackaged: true, getPath: () => h.root },
    net: { ...original.net, fetch: (url: string, init?: RequestInit) => h.network(url, init) },
  };
});
vi.mock('../../scheduler-host/billingHolds.js', () => ({ captureScheduledBillingRecovery: () => undefined }));
vi.mock('../../scheduler-host/index.desktop.js', () => ({}));
vi.mock('../../provider-group/writeBarrierCore.js', async importOriginal => ({ ...await importOriginal<object>(), runDesktopProviderWork: (work: () => unknown) => work() }));
vi.mock('../register.js', () => ({}));
vi.mock('../../goal-host/index.js', () => ({}));
vi.mock('../../model-groups/desktopResolver.js', () => ({}));
vi.mock('../../maker-host/outbound-fetch.desktop.js', async importOriginal => ({
  ...await importOriginal<object>(),
  outboundFetch: (url: string, init?: RequestInit) => h.network(url, init),
}));
vi.mock('../../maker-host/active-catalog.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../maker-host/active-catalog.js')>();
  return { ...original, getActiveCatalog: () => ({ ...original.getActiveCatalog(), providers: [
    ...original.getActiveCatalog().providers,
    { id: 'second', name: 'OpenAI', source: 'user', auth: { method: 'oauth', native: 'codex' }, models: {}, routing: {} },
  ] }) };
});

import { commitVolatileAppSession } from '../../appSessionState.js';
import { clearChatgptBridgeCredentialCache, getChatgptBridgeAuth } from '../../maker-host/anthropic-responses-bridge-host.js';
import { codexAccountHome } from '../../maker-host/codex-account-auth.desktop.js';
import { parseCodexAccountIdentity } from '../../maker-host/codex-account-auth.js';
import { bindNativeProviderAuth } from '../../maker-host/nativeProviderAuthBinding.js';
import { updatePool } from '../../subscription-accounts/store.js';
import { detachedDefaultCodexHome } from '../../usage/codexDefaultAccountHome.js';
import { codexCapacityAccountKey, getSubscriptionCapacityStore } from '../../usage/subscriptionCapacityQuota.js';
import { readCodexAccountUsageSnapshot } from '../../usageBroadcaster.js';
import { readCodexAccountUsageSnapshotWithWebRefresh } from '../usage.js';

const START = Date.UTC(2027, 0, 1);
const HOUR = 3600_000;
const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const expiry = (token: string) => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).exp * 1000;

const authFile = (providerId: string) => path.join(
  providerId === 'openai' ? path.join(h.root, 'codex-home') : codexAccountHome(providerId), 'auth.json');

const identity = (person: string) => ({
  sub: person, email: `${person}@example.test`, 'https://api.openai.com/auth': { chatgpt_account_id: 'shared-workspace' },
});
const token = (person: string, expiresAt: number) => jwt({ ...identity(person), exp: Math.floor(expiresAt / 1000) });

let signIns = 0;
function signIn(providerId: string, person: string, expiresAt: number, login: { refreshToken?: string } = { refreshToken: `rt-${signIns++}` }) {
  const raw = JSON.stringify({ auth_mode: 'chatgpt', tokens: {
    access_token: token(person, expiresAt), id_token: jwt(identity(person)),
    refresh_token: login.refreshToken, account_id: 'shared-workspace',
  } });
  const file = authFile(providerId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, raw, { mode: 0o600 });
  if (providerId === 'openai') bindNativeProviderAuth('openai');
  else fs.writeFileSync(path.join(path.dirname(file), 'account.json'), JSON.stringify(parseCodexAccountIdentity(raw)));
}

const MINUTE = 60_000;
const service = { renewal: 503, renewalError: '', quota: 200, used: 40, renewals: 0, quotaReads: 0 };
let owner = 0;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  clearChatgptBridgeCredentialCache();
  commitVolatileAppSession('cloud', `owner-${owner++}`, true);
  fs.rmSync(path.join(h.root, 'codex-home'), { recursive: true, force: true });
  fs.rmSync(path.join(process.env.HOME!, '.codex'), { recursive: true, force: true });
  Object.assign(service, { renewal: 503, renewalError: '', quota: 200, used: 40, renewals: 0, quotaReads: 0 });
  h.network = async (url, init) => {
    if (url.startsWith('https://auth.openai.com/')) {
      service.renewals++;
      if (service.renewal !== 200) return Response.json({ error: { code: service.renewalError } }, { status: service.renewal });
      return Response.json({ access_token: token('first', Date.now() + HOUR), refresh_token: 'rt-renewed' });
    }
    if (!url.endsWith('/wham/usage')) throw new Error(`unexpected request: ${url}`);
    service.quotaReads++;
    const bearer = new Headers(init?.headers).get('authorization')!.slice('Bearer '.length);
    if (service.quota !== 200 || expiry(bearer) <= Date.now()) return new Response('{}', { status: service.quota === 503 ? 503 : 401 });
    return Response.json({ plan_type: 'pro', rate_limit: { limit_reached: false, secondary_window: {
      used_percent: service.used, limit_window_seconds: 604_800, reset_at: Math.floor((START + 72 * HOUR) / 1000),
    } } });
  };
});
afterEach(() => vi.useRealTimers());
afterAll(() => fs.rmSync(h.root, { recursive: true, force: true }));

const id = (providerId: string) => providerId === 'openai' ? 'default' : providerId;
const capacityRecords = (providerId: string) =>
  getSubscriptionCapacityStore().readPoolRecords(codexCapacityAccountKey(id(providerId))).length;
const used = async (providerId: string) => (await readCodexAccountUsageSnapshot(providerId))?.webSnapshot?.secondary?.usedPercent ?? null;

async function readQuotaAt(providerId: string, minute: number) {
  vi.setSystemTime(START + minute * MINUTE);
  await readCodexAccountUsageSnapshotWithWebRefresh(providerId, { fresh: true });
  return used(providerId);
}

describe.each(['openai', 'second'])('ChatGPT quota of %s after its access token expires', providerId => {
  beforeEach(async () => {
    signIn(providerId, 'first', START + 10 * MINUTE);
    expect(await readQuotaAt(providerId, 0)).toBe(40);
  });

  it('stays while the sign-in service is down, then updates once the login renews', async () => {
    const records = capacityRecords(providerId);
    vi.setSystemTime(START + 11 * MINUTE);
    await getChatgptBridgeAuth(providerId);
    expect(service.renewals).toBe(1);
    expect(await readQuotaAt(providerId, 11)).toBe(40);
    expect(service.quotaReads).toBe(2);
    expect(capacityRecords(providerId)).toBe(records);

    Object.assign(service, { renewal: 200, used: 55 });
    await getChatgptBridgeAuth(providerId);
    expect(await readQuotaAt(providerId, 12)).toBe(55);
  });

  it('stays when nothing has renewed the login yet', async () => {
    expect(await readQuotaAt(providerId, 11)).toBe(40);
    expect(service).toMatchObject({ renewals: 0, quotaReads: 2 });
  });

  it('goes away 30 minutes after it was read', async () => {
    expect(await readQuotaAt(providerId, 29)).toBe(40);
    vi.setSystemTime(START + 30 * MINUTE);
    expect(await readCodexAccountUsageSnapshotWithWebRefresh(providerId)).toBeNull();
    expect(await used(providerId)).toBeNull();
  });

  it('goes away when a token that has not expired is refused', async () => {
    service.quota = 401;
    expect(await readQuotaAt(providerId, 9)).toBeNull();
  });

  it('goes away when the renewed token is refused too', async () => {
    Object.assign(service, { renewal: 200, quota: 401 });
    vi.setSystemTime(START + 11 * MINUTE);
    await getChatgptBridgeAuth(providerId);
    expect(service.renewals).toBe(1);
    expect(await readQuotaAt(providerId, 11)).toBeNull();
  });

  it('goes away when the sign-in service has ended the login', async () => {
    Object.assign(service, { renewal: 400, renewalError: 'refresh_token_reused' });
    vi.setSystemTime(START + 11 * MINUTE);
    await getChatgptBridgeAuth(providerId);
    expect(service.renewals).toBe(1);
    expect(await readQuotaAt(providerId, 11)).toBeNull();
  });

  it('goes away when the login cannot renew', async () => {
    signIn(providerId, 'first', START + 10 * MINUTE, { refreshToken: undefined });
    expect(await readQuotaAt(providerId, 11)).toBeNull();
  });

  it('is not left to another person of the same workspace', async () => {
    signIn(providerId, 'second', START + 10 * MINUTE);
    expect(await readQuotaAt(providerId, 11)).toBeNull();
  });

  it('goes away once a later renewal ends the login', async () => {
    expect(await readQuotaAt(providerId, 11)).toBe(40);
    Object.assign(service, { renewal: 400, renewalError: 'refresh_token_reused' });
    await getChatgptBridgeAuth(providerId);
    expect(await readCodexAccountUsageSnapshotWithWebRefresh(providerId)).toBeNull();
    expect(await used(providerId)).toBeNull();
  });

  it('is not shown to another person who signs in to the same workspace while it is kept', async () => {
    expect(await readQuotaAt(providerId, 11)).toBe(40);
    signIn(providerId, 'second', START + HOUR);
    service.quota = 503;
    expect(await readCodexAccountUsageSnapshotWithWebRefresh(providerId)).toBeNull();
    expect(await used(providerId)).toBeNull();
    expect(capacityRecords(providerId)).toBe(0);
  });

  it('goes away on sign-out', async () => {
    expect(await readQuotaAt(providerId, 11)).toBe(40);
    fs.rmSync(authFile(providerId));
    expect(await readQuotaAt(providerId, 12)).toBeNull();
  });
});

it('keeps the quota of the system Codex login while its token waits for renewal', async () => {
  signIn('openai', 'first', START + 10 * MINUTE);
  const systemAuth = path.join(process.env.HOME!, '.codex', 'auth.json');
  fs.mkdirSync(path.dirname(systemAuth));
  fs.renameSync(authFile('openai'), systemAuth);
  bindNativeProviderAuth('openai', { sharedSystem: true });
  vi.useRealTimers();
  await updatePool('openai', pool => pool);
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  expect(await detachedDefaultCodexHome()).toBe(path.dirname(systemAuth));
  expect(await readQuotaAt('openai', 0)).toBe(40);
  expect(await readQuotaAt('openai', 11)).toBe(40);
  expect(service.quotaReads).toBe(2);
});
