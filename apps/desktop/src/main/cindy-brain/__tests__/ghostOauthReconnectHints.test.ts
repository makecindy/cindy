import { describe, expect, it, vi } from 'vitest';

import type { GhostManifest } from '../../../shared/ghost.js';
import {
  GhostOauthAccountManager,
  type GhostOauthAccountManagerDeps,
  type GhostOauthDecl,
} from '../ghostOauthAccounts.js';
import { createGhostOauthBrokerClient } from '../ghostOauthBroker.js';
import { ghostOauthReconnectHintsFor, type GhostOauthReconnectHints } from '../ghostOauthReconnectHints.js';

const SOURCE = 'jira-source';
const CONSUMER = 'jira-consumer';
const KEY = 'account';
const SUGGESTED = { code: 'JIRA_REAUTHORIZATION_SUGGESTED', statusCode: 502, message: 'synthetic' };
const UNAVAILABLE = { code: 'JIRA_OAUTH_FAILED', statusCode: 502, message: 'synthetic' };
const REVOKED = { code: 'JIRA_OAUTH_FAILED', statusCode: 401, message: 'synthetic' };
const OFFLINE = { code: 'NETWORK_ERROR', statusCode: 0, message: 'synthetic' };

const DECL: GhostOauthDecl = {
  authorizeUrl: 'https://accounts.example.com/authorize',
  tokenUrl: 'https://accounts.example.com/token',
  scopes: ['read'],
  clientId: 'fixture-client',
  pkce: false,
  tokenBroker: 'jira',
  identity: { url: 'https://api.example.com/me', labelPath: 'email' },
};

function manifestOf(id: string, name: string): GhostManifest {
  return {
    schemaVersion: 2, kind: 'chip', id, name, description: 'x', whenToUse: 'x', version: '1.0.0', author: 'x',
    entry: 'main.js', slots: ['network'],
    network: { hosts: ['api.example.com'], secrets: [{ key: KEY, label: 'Account', source: 'oauth', oauth: DECL,
      inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.com'] } }] },
  };
}

const row = (id: string) => ({ id, label: `${id}@example.com`, status: 'connected', createdAt: 1 });

function seed(defaultAccountId = 'one') {
  return new Map([
    [`${SOURCE}/${KEY}-accounts`, JSON.stringify({ defaultAccountId, accounts: [row('one'), row('two')] })],
    [`${SOURCE}/${KEY}-rt-one`, 'fixture-refresh-one'],
    [`${SOURCE}/${KEY}-rt-two`, 'fixture-refresh-two'],
  ]);
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { open, opened };
}

let owners = 0;
const nextOwner = () => `/fixture/owner-${++owners}`;

function setup(options: {
  data?: Map<string, string>;
  hints?: () => GhostOauthReconnectHints | null;
  deps?: Partial<GhostOauthAccountManagerDeps>;
  identity?: () => Record<string, string>;
} = {}) {
  const data = options.data ?? seed();
  const owner = nextOwner();
  const manifests: Record<string, GhostManifest> = { [SOURCE]: manifestOf(SOURCE, 'Source Plugin'), [CONSUMER]: manifestOf(CONSUMER, 'Consumer') };
  const onAccountStatusChanged = vi.fn();
  const onAccountConnected = vi.fn();
  const warn = vi.fn();
  const refresh = vi.fn<(body: Record<string, unknown>) => Promise<unknown>>(async () => { throw SUGGESTED; });
  const manager = new GhostOauthAccountManager({
    vault: {
      read: (id, key) => data.get(`${id}/${key}`) ?? null,
      store: (id, key, value) => { data.set(`${id}/${key}`, value); return true; },
      remove: (id, key) => { data.delete(`${id}/${key}`); },
    },
    connectionSource: id => manifests[id]
      ? { instanceKey: id, name: manifests[id]!.name, manifest: manifests[id]! } : null,
    fetchImpl: (async () => Response.json(options.identity?.() ?? { email: 'one@example.com' })) as typeof fetch,
    openExternal: url => {
      const target = new URL(url);
      const callback = new URL(target.searchParams.get('redirect_uri')!);
      callback.searchParams.set('code', 'fixture-code');
      callback.searchParams.set('state', target.searchParams.get('state')!);
      setImmediate(() => { void fetch(callback).catch(() => undefined); });
    },
    broker: createGhostOauthBrokerClient({
      hasLoginToken: () => true,
      apiPost: async (path, body) => path.endsWith('/refresh') ? refresh(body) : { accessToken: 'reconnected', expiresIn: 3600 },
    }),
    isTokenBrokerAuthorized: () => true,
    sleep: async () => {},
    logger: { info: vi.fn(), warn },
    onAccountStatusChanged, onAccountConnected,
    reconnectHints: options.hints ?? (() => ghostOauthReconnectHintsFor(owner)),
    ...options.deps,
  });
  return {
    manager, data, refresh, warn, onAccountStatusChanged, onAccountConnected,
    token: (accountId?: string, id = SOURCE) => manager.getFreshAccessToken(id, KEY, DECL, accountId),
    connect: () => manager.connectAccount(SOURCE, KEY, DECL),
    suggestion: (id = SOURCE) => manager.reconnectSuggestion(id, manifests[id]!),
    reuse: (accountId: string) => manager.reuseAccount(CONSUMER, KEY, DECL, { instanceKey: SOURCE, secretKey: KEY, accountId }),
    status: () => manager.listAccounts(SOURCE, KEY).map(account => account.status),
    defaultId: () => manager.listAccounts(SOURCE, KEY).find(account => account.isDefault)?.id,
  };
}

const succeed = async () => ({ accessToken: 'fresh', expiresIn: 3600 });

describe('a server suggestion to reconnect a Jira account', () => {
  it('keeps the account and its credentials, and refreshes the roster once', async () => {
    const h = setup();
    const before = new Map(h.data);
    await expect(h.token()).resolves.toEqual({ ok: false, error: 'REFRESH_FAILED', detail: undefined, reauthorizationSuggested: true });
    await h.token();
    expect(h.data).toEqual(before);
    expect(h.status()).toEqual(['connected', 'connected']);
    expect(h.suggestion()).toEqual({});
    expect(h.manager.projectSecretStates(SOURCE, manifestOf(SOURCE, 'x'))).toMatchObject({ reauthorizationSuggested: {} });
    expect(h.onAccountStatusChanged.mock.calls).toEqual([[{ ghostId: SOURCE, secretKey: KEY, status: 'connected' }]]);
  });

  it('survives later temporary failures but ends when the sign-in is revoked', async () => {
    const h = setup();
    await h.token();
    h.refresh.mockImplementation(async () => { throw UNAVAILABLE; });
    await expect(h.token()).resolves.toEqual({ ok: false, error: 'REFRESH_FAILED', detail: undefined });
    expect(h.suggestion()).toEqual({});
    h.refresh.mockImplementation(async () => { throw { ...UNAVAILABLE, code: 'SERVICE_UNAVAILABLE', statusCode: 503 }; });
    await expect(h.token()).resolves.toEqual({ ok: false, error: 'REFRESH_FAILED', detail: undefined });
    expect(h.suggestion()).toEqual({});
    h.refresh.mockImplementation(async () => { throw OFFLINE; });
    await expect(h.token()).resolves.toMatchObject({ error: 'NETWORK' });
    expect(h.suggestion()).toEqual({});

    h.refresh.mockImplementation(async () => { throw REVOKED; });
    await expect(h.token()).resolves.toMatchObject({ error: 'AUTH_EXPIRED' });
    expect(h.suggestion()).toBeUndefined();
    expect(h.status()).toEqual(['expired', 'connected']);
    expect(h.data.has(`${SOURCE}/${KEY}-rt-one`)).toBe(false);
  });

  it('stays hidden for the older server response', async () => {
    const h = setup();
    h.refresh.mockImplementation(async () => { throw UNAVAILABLE; });
    await expect(h.token()).resolves.toEqual({ ok: false, error: 'REFRESH_FAILED', detail: undefined });
    expect(h.suggestion()).toBeUndefined();
    expect(h.onAccountStatusChanged).not.toHaveBeenCalled();
  });

  it('ends when a refresh succeeds with the same credential', async () => {
    const h = setup();
    await h.token();
    h.refresh.mockImplementation(succeed);
    await expect(h.token()).resolves.toMatchObject({ ok: true });
    expect(h.suggestion()).toBeUndefined();
    expect(h.data.get(`${SOURCE}/${KEY}-rt-one`)).toBe('fixture-refresh-one');
    expect(h.onAccountStatusChanged).toHaveBeenCalledTimes(2);
  });

  it('ends when the account reconnects without a new credential', async () => {
    const h = setup();
    await h.token();
    const seen: unknown[] = [];
    h.onAccountConnected.mockImplementation(() => { seen.push(h.suggestion()); });
    await expect(h.connect()).resolves.toMatchObject({ ok: true, account: { id: 'one' } });
    expect(seen).toEqual([undefined]);
    expect(h.data.get(`${SOURCE}/${KEY}-rt-one`)).toBe('fixture-refresh-one');
    expect(h.suggestion()).toBeUndefined();
  });

  it('ends when the account is disconnected or its credential was replaced elsewhere', async () => {
    const replaced = setup();
    await replaced.token();
    replaced.data.set(`${SOURCE}/${KEY}-rt-one`, 'fixture-refresh-rotated');
    expect(replaced.suggestion()).toBeUndefined();

    const hints = ghostOauthReconnectHintsFor(nextOwner());
    const disconnected = setup({ hints: () => hints });
    await disconnected.token();
    expect(hints.isEmpty()).toBe(false);
    expect(disconnected.manager.disconnectAccount(SOURCE, KEY, 'one')).toBe(true);
    expect(hints.isEmpty()).toBe(true);
  });

  it.each([
    ['another identity', () => ({ email: 'three@example.com' })],
    ['an unnamed identity', () => ({ other: 'x' })],
  ] as const)('keeps the default account when %s connects', async (_name, identity) => {
    const h = setup({ identity });
    await h.token();
    await expect(h.connect()).resolves.toMatchObject({ ok: true });
    expect(h.manager.listAccounts(SOURCE, KEY)).toHaveLength(3);
    expect(h.defaultId()).toBe('one');
    expect(h.suggestion()).toEqual({});
    h.manager.setDefaultAccount(SOURCE, KEY, 'two');
    expect(h.suggestion()).toBeUndefined();
  });

  it('follows the credential when plugin data moves', async () => {
    const h = setup();
    await h.token();
    for (const [key, value] of [...h.data]) {
      if (!key.startsWith(`${SOURCE}/`)) continue;
      h.data.delete(key);
      h.data.set(key.replace(SOURCE, CONSUMER), value);
    }
    h.manager.relocateReconnectHints(SOURCE, CONSUMER);
    expect(h.suggestion(CONSUMER)).toEqual({});
    expect(h.suggestion()).toBeUndefined();
  });
});

describe('a reconnect suggestion that arrives late', () => {
  function lateFailure(deps: Partial<GhostOauthAccountManagerDeps> = {}, hints?: () => GhostOauthReconnectHints | null, data?: Map<string, string>) {
    const h = setup({ deps, hints, data });
    const answer = gate();
    h.refresh.mockImplementationOnce(async () => { await answer.opened; throw SUGGESTED; });
    return { ...h, answer };
  }

  it('is ignored after a reconnect', async () => {
    const h = lateFailure();
    const pending = h.token();
    await h.connect();
    h.answer.open();
    await expect(pending).resolves.toEqual({ ok: false, error: 'REFRESH_FAILED', detail: undefined });
    expect(h.suggestion()).toBeUndefined();
    expect(h.onAccountStatusChanged).not.toHaveBeenCalled();
  });

  it.each([
    ['the reconnect finishes', async (h: ReturnType<typeof setup>) => { await h.connect(); }],
    ['a newer refresh succeeds with the same credential', async (h: ReturnType<typeof setup>) => {
      h.manager.invalidateGhost(SOURCE);
      h.refresh.mockImplementation(succeed);
      await expect(h.token()).resolves.toMatchObject({ ok: true });
    }],
  ] as const)('is ignored when %s while it waits for the lock', async (_name, supersede) => {
    const waiting = gate();
    const release = gate();
    let locks = 0;
    const h = lateFailure({ withMutationLock: async (_id, task) => {
      if (++locks === 1) { waiting.open(); await release.opened; }
      return task();
    } });
    h.answer.open();
    const pending = h.token();
    await waiting.opened;
    await supersede(h);
    release.open();
    await expect(pending).resolves.not.toHaveProperty('reauthorizationSuggested');
    expect(h.suggestion()).toBeUndefined();
  });

  it.each(['the plugin declaration changes', 'the account expires', 'the account is removed'])('is ignored when %s while it waits for the lock', async change => {
    const waiting = gate();
    const release = gate();
    const hints = ghostOauthReconnectHintsFor(nextOwner());
    let current = true;
    const h = lateFailure({
      isConnectTargetCurrent: () => current,
      withMutationLock: async (_id, task) => { waiting.open(); await release.opened; return task(); },
    }, () => hints);
    h.answer.open();
    const pending = h.token();
    await waiting.opened;
    if (change === 'the plugin declaration changes') current = false;
    else {
      const accounts = change === 'the account is removed' ? [row('two')] : [{ ...row('one'), status: 'expired' }, row('two')];
      h.data.set(`${SOURCE}/${KEY}-accounts`, JSON.stringify({ defaultAccountId: 'one', accounts }));
    }
    release.open();
    await pending;
    expect(hints.isEmpty()).toBe(true);
    expect(h.onAccountStatusChanged).not.toHaveBeenCalled();
  });

  it('is ignored after a newer refresh already succeeded with the same credential', async () => {
    const h = lateFailure();
    const pending = h.token();
    h.manager.invalidateGhost(SOURCE);
    h.refresh.mockImplementation(succeed);
    await expect(h.token()).resolves.toMatchObject({ ok: true });
    h.answer.open();
    await pending;
    expect(h.suggestion()).toBeUndefined();
  });

  it('is ignored when another process already replaced the credential', async () => {
    const h = lateFailure();
    const pending = h.token();
    h.data.set(`${SOURCE}/${KEY}-rt-one`, 'fixture-refresh-rotated');
    h.answer.open();
    await pending;
    expect(h.suggestion()).toBeUndefined();
    expect(h.onAccountStatusChanged).not.toHaveBeenCalled();
  });

  it('is not recorded for a different owner that holds identical account data', async () => {
    const [first, second] = [nextOwner(), nextOwner()];
    let active: string | null = first;
    const h = lateFailure({}, () => active === null ? null : ghostOauthReconnectHintsFor(active));
    const pending = h.token();
    active = second;
    h.answer.open();
    await expect(pending).resolves.not.toHaveProperty('reauthorizationSuggested');
    expect(h.suggestion()).toBeUndefined();
    active = first;
    expect(h.suggestion()).toBeUndefined();
  });

  it('keeps the original failure when the credential lock is unavailable', async () => {
    const h = setup({ deps: { withMutationLock: async () => { throw new Error('lock busy'); } } });
    await expect(h.token()).resolves.toEqual({ ok: false, error: 'REFRESH_FAILED', detail: undefined });
    expect(h.suggestion()).toBeUndefined();
    expect(JSON.stringify(h.warn.mock.calls)).toContain('RECONNECT_HINT_SKIPPED');
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain('fixture-refresh');
  });
});

describe('reconnect suggestions across owners', () => {
  it('belong to one owner and outlive the account manager', async () => {
    const [first, second] = [nextOwner(), nextOwner()];
    const data = seed();
    const open = (owner: string) => setup({ data, hints: () => ghostOauthReconnectHintsFor(owner) });
    await open(first).token();
    expect(open(second).suggestion()).toBeUndefined();
    const reopened = open(first);
    expect(reopened.suggestion()).toEqual({});
    reopened.refresh.mockImplementation(succeed);
    await reopened.token();
    expect(open(first).suggestion()).toBeUndefined();
  });

  it('are neither read nor written while no owner is active', async () => {
    const h = setup({ hints: () => null });
    await expect(h.token()).resolves.not.toHaveProperty('reauthorizationSuggested');
    expect(h.suggestion()).toBeUndefined();
  });
});

describe('a reconnect suggestion on a reused account', () => {
  it('reaches the consumer even when the source defaults to another account', async () => {
    const h = setup();
    await expect(h.reuse('two')).resolves.toMatchObject({ ok: true });
    const result = await h.token(undefined, CONSUMER);
    expect(result).toEqual({ ok: false, error: 'REFRESH_FAILED', detail: undefined, reauthorizationSuggested: true, reused: true });
    expect(h.suggestion(CONSUMER)).toEqual({ sourcePluginName: 'Source Plugin' });
    expect(h.suggestion()).toBeUndefined();

    h.refresh.mockImplementation(succeed);
    await h.token('two');
    expect(h.suggestion(CONSUMER)).toBeUndefined();
  });

  it('ignores the source default account and ends when reuse is cancelled', async () => {
    const h = setup();
    await h.reuse('two');
    await h.token('one');
    expect(h.suggestion()).toEqual({});
    expect(h.suggestion(CONSUMER)).toBeUndefined();

    await h.token('two');
    expect(h.suggestion(CONSUMER)).toEqual({ sourcePluginName: 'Source Plugin' });
    const [reused] = h.manager.listAccounts(CONSUMER, KEY, DECL);
    h.manager.disconnectAccount(CONSUMER, KEY, reused!.id);
    expect(h.suggestion(CONSUMER)).toBeUndefined();
  });
});
