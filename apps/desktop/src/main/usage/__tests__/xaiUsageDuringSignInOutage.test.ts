import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HOUR = 60 * 60_000;
const ACTIVE_THROTTLE = 3 * 60_000;

const state = vi.hoisted(() => ({
  scope: 0,
  store: new Map<string, string>(),
  renewal: (() => new Response('busy', { status: 503 })) as () => Response,
  quotaStatus: 200,
  usedPercent: 40,
  acceptedToken: '',
  quotaTokens: [] as string[],
  whenRefused: async () => {},
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => String(state.scope),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../maker-host/provider-presentation-store.js', () => ({ retainInvalidatedProviderPresentation: vi.fn() }));
vi.mock('../../maker-host/subscription-account-auth.js', () => ({ subscriptionAccountKind: () => 'xai' }));
vi.mock('../../maker-host/provider-route.js', () => ({ isProviderRouteMutationInProgress: () => false }));
vi.mock('../../secrets/providerSecretStore.js', () => ({ addProviderSecretsClearedListener: vi.fn() }));
vi.mock('../../scheduler-host/billingHolds.js', () => ({ captureScheduledBillingRecovery: () => undefined }));
vi.mock('../subscriptionCapacityQuota.js', () => ({ observeXaiCapacityQuota: vi.fn(), clearXaiAccountCapacity: vi.fn() }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({
  outboundFetch: async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/oauth2/token')) return state.renewal();
    const token = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? '';
    if (url.endsWith('/settings')) {
      state.quotaTokens.push(token);
      if (token !== state.acceptedToken) await state.whenRefused();
      return token === state.acceptedToken
        ? Response.json({ subscription_tier_display: 'SuperGrok' })
        : new Response('rejected', { status: state.quotaStatus });
    }
    if (url.includes('/billing')) {
      if (token !== state.acceptedToken) await state.whenRefused();
      return token === state.acceptedToken
        ? Response.json({ config: { creditUsagePercent: state.usedPercent } })
        : new Response('rejected', { status: state.quotaStatus });
    }
    return Response.json({});
  },
}));
vi.mock('../../maker-host/grok-oauth-login.desktop.js', async () => {
  const { createGrokOAuthService } = await vi.importActual<typeof import('../../maker-host/grok-oauth-login.js')>(
    '../../maker-host/grok-oauth-login.js',
  );
  const { outboundFetch } = await import('../../maker-host/outbound-fetch.desktop.js');
  const storage = {
    read: (id: string) => state.store.get(id) ?? null,
    readStrict: (id: string) => state.store.get(id) ?? null,
    write: (id: string, value: string) => { state.store.set(id, value); return true; },
    remove: (id: string) => { state.store.delete(id); return true; },
  };
  return createGrokOAuthService({
    outboundFetch: outboundFetch as typeof fetch,
    openExternal: async () => { throw new Error('unexpected browser'); },
    genericOAuthSecretIo: storage,
    getProviderSecretStore: () => { throw new Error('unexpected built-in account'); },
    readStoredLogin: storage.read,
  });
});

import {
  getGrokAccessToken,
  logoutGrok,
  resetGrokOAuthMemoryCache,
  setGrokLoginReplacedHandler,
} from '../../maker-host/grok-oauth-login.desktop.js';
import { clearXaiAccountCapacity } from '../subscriptionCapacityQuota.js';
import {
  readSubscriptionAccountUsage,
  setSubscriptionAccountUsageBroadcaster,
  syncSubscriptionAccountUsage,
  triggerSubscriptionAccountUsage,
} from '../subscriptionAccountUsage.js';

const ID = 'xai-second';
const shown = vi.fn();

function signIn(accessToken: string, refreshToken?: string): void {
  state.store.set(ID, JSON.stringify({
    access_token: accessToken, refresh_token: refreshToken, expires_at: Date.now() + HOUR, identity: 'user@example.test',
  }));
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await vi.advanceTimersByTimeAsync(0);
}

async function readQuota(): Promise<number | null> {
  await readSubscriptionAccountUsage(ID);
  await settle();
  const snapshot = await readSubscriptionAccountUsage(ID, { cacheOnly: true });
  return (snapshot as { creditUsagePercent?: number } | null)?.creditUsagePercent ?? null;
}

async function showQuotaThenExpire(refreshToken?: string): Promise<void> {
  signIn('access-1', refreshToken);
  state.acceptedToken = 'access-1';
  expect(await readQuota()).toBe(40);
  state.acceptedToken = '';
  shown.mockClear();
  await vi.advanceTimersByTimeAsync(HOUR);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
  state.scope += 1;
  state.store.clear();
  state.quotaTokens = [];
  state.quotaStatus = 401;
  state.usedPercent = 40;
  state.whenRefused = async () => {};
  state.renewal = () => new Response('busy', { status: 503 });
  shown.mockReset();
  setSubscriptionAccountUsageBroadcaster(shown);
});
afterEach(() => {
  setGrokLoginReplacedHandler(() => {});
  vi.useRealTimers();
});

describe('xAI quota while the sign-in service is temporarily down', () => {
  it.each([401, 403])('keeps the last quota when the expired token is refused with %s', async (status) => {
    state.quotaStatus = status;
    await showQuotaThenExpire('refresh-1');
    expect(await readQuota()).toBe(40);
    expect(state.quotaTokens).toEqual(['access-1', 'access-1']);
    expect(shown).not.toHaveBeenCalledWith(ID, null);
  });

  it('keeps it through a network failure and a later attempt, then shows the new quota after recovery', async () => {
    await showQuotaThenExpire('refresh-1');
    state.renewal = () => { throw new Error('offline'); };
    expect(await readQuota()).toBe(40);
    await vi.advanceTimersByTimeAsync(ACTIVE_THROTTLE);
    triggerSubscriptionAccountUsage(ID);
    await settle();
    expect(state.quotaTokens).toHaveLength(3);
    expect(await readQuota()).toBe(40);

    state.renewal = () => Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 });
    state.acceptedToken = 'access-2';
    state.usedPercent = 55;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    triggerSubscriptionAccountUsage(ID);
    await settle();
    expect(await readQuota()).toBe(55);
    expect(shown).not.toHaveBeenCalledWith(ID, null);
  });

  it('clears the quota when a token that is still valid here is refused', async () => {
    signIn('access-1', 'refresh-1');
    state.acceptedToken = 'access-1';
    expect(await readQuota()).toBe(40);
    state.acceptedToken = '';
    triggerSubscriptionAccountUsage(ID);
    await vi.advanceTimersByTimeAsync(ACTIVE_THROTTLE);
    expect(await readQuota()).toBeNull();
    expect(shown).toHaveBeenLastCalledWith(ID, null);
  });

  it('clears the quota when the renewed token is refused too', async () => {
    await showQuotaThenExpire('refresh-1');
    state.renewal = () => Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 });
    expect(await readQuota()).toBeNull();
    expect(shown).toHaveBeenLastCalledWith(ID, null);
  });

  it('clears the quota when the sign-in can no longer be renewed', async () => {
    await showQuotaThenExpire();
    expect(await readQuota()).toBeNull();
    expect(shown).toHaveBeenLastCalledWith(ID, null);
  });

  it('clears the quota when the sign-in service revokes the login', async () => {
    await showQuotaThenExpire('refresh-1');
    state.renewal = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    expect(await readQuota()).toBeNull();
    expect(state.store.has(ID)).toBe(false);
    expect(shown).toHaveBeenLastCalledWith(ID, null);
  });

  it('clears at once on sign-out, even during the outage', async () => {
    await showQuotaThenExpire('refresh-1');
    expect(await readQuota()).toBe(40);
    logoutGrok(ID);
    await syncSubscriptionAccountUsage(ID);
    expect(shown).toHaveBeenLastCalledWith(ID, null);
    expect(await readQuota()).toBeNull();
  });

  it('does not leave the previous quota to a login that replaced it during the outage', async () => {
    await showQuotaThenExpire('refresh-1');
    expect(await readQuota()).toBe(40);
    state.store.set(ID, JSON.stringify({
      access_token: 'other-access', refresh_token: 'other-refresh', expires_at: Date.now() - 1, identity: 'user@example.test',
    }));
    resetGrokOAuthMemoryCache(ID);
    triggerSubscriptionAccountUsage(ID);
    await vi.advanceTimersByTimeAsync(ACTIVE_THROTTLE);
    expect(await readQuota()).toBeNull();
    expect(state.quotaTokens.at(-1)).toBe('other-access');
    expect(shown).toHaveBeenLastCalledWith(ID, null);
  });

  it.each(['read', 'cached read', 'refresh'] as const)('drops the kept quota at once when a %s finds a replaced login', async (kind) => {
    await showQuotaThenExpire('refresh-1');
    expect(await readQuota()).toBe(40);
    signIn('other-access', 'other-refresh');
    state.quotaStatus = 503;
    resetGrokOAuthMemoryCache(ID);
    if (kind === 'refresh') triggerSubscriptionAccountUsage(ID);
    else expect(await readSubscriptionAccountUsage(ID, { cacheOnly: kind === 'cached read' })).toBeNull();
    await settle();
    expect(shown).toHaveBeenLastCalledWith(ID, null);
    expect(await readQuota()).toBeNull();
  });

  it('sends nothing for a cached read while the quota is kept', async () => {
    await showQuotaThenExpire('refresh-1');
    expect(await readQuota()).toBe(40);
    const renewal = vi.fn(() => new Response('busy', { status: 503 }));
    state.renewal = renewal;
    state.quotaTokens = [];
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(await readSubscriptionAccountUsage(ID, { cacheOnly: true })).toMatchObject({ creditUsagePercent: 40 });
    await settle();
    expect(renewal).not.toHaveBeenCalled();
    expect(state.quotaTokens).toEqual([]);
  });

  it('drops the kept quota for account picking as soon as a model turn finds a replaced login', async () => {
    setGrokLoginReplacedHandler((id) => triggerSubscriptionAccountUsage(id, { source: 'poll' }));
    await showQuotaThenExpire('refresh-1');
    expect(await readQuota()).toBe(40);
    vi.mocked(clearXaiAccountCapacity).mockClear();
    await vi.advanceTimersByTimeAsync(HOUR);
    signIn('other-access', 'other-refresh');
    state.quotaStatus = 503;
    state.renewal = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    expect(await getGrokAccessToken(ID)).toBe('other-access');
    expect(shown).toHaveBeenLastCalledWith(ID, null);
    expect(clearXaiAccountCapacity).toHaveBeenCalledWith(ID);
  });

  it('does not keep the quota when the login is replaced while the refused request is still open', async () => {
    setGrokLoginReplacedHandler((id) => triggerSubscriptionAccountUsage(id, { source: 'poll' }));
    await showQuotaThenExpire('refresh-1');
    const refusal = Promise.withResolvers<void>();
    state.whenRefused = () => refusal.promise;
    vi.mocked(clearXaiAccountCapacity).mockClear();
    await readSubscriptionAccountUsage(ID);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    signIn('other-access', 'other-refresh');
    state.renewal = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    expect(await getGrokAccessToken(ID)).toBe('other-access');
    refusal.resolve();
    await settle();
    expect(state.quotaTokens).toEqual(['access-1', 'access-1']);
    expect(shown).toHaveBeenCalledWith(ID, null);
    expect(clearXaiAccountCapacity).toHaveBeenCalledWith(ID);
  });
});
