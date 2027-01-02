import { listReusableAccounts } from '../listReusableAccounts.js';
import * as http from 'node:http';
import { describe, expect, it, vi } from 'vitest';

import type { GhostManifest } from '../../../shared/ghost.js';

import {
  GHOST_OAUTH_INVALID_GRANT_RECHECK_DELAY_MS,
  GHOST_OAUTH_MAX_ACCOUNTS,
  GhostOauthAccountManager,
  missingAuthScopes,
  type GhostOauthDecl,
  type GhostOauthAccountManagerDeps,
  type GhostOauthVault,
} from '../ghostOauthAccounts.js';
import type { GhostOauthAvatarHop } from '../ghostOauthFlow.js';
import { createGhostSecretStore } from '../../secrets/ghostSecretStoreCore.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

const createAccountReuseIpc = createGhostProductionCallbacks<{
  list(event: { trusted: boolean }, id: string): unknown;
  change(event: { trusted: boolean }, id: string, request: unknown): Promise<{ ok: boolean }>;
}>({ callbacks: { list: ['ipcMain.handle', 'ghosts:reusable-accounts'], change: ['ipcMain.handle', 'ghosts:reuse-account'] } });

const instantSleep = async (): Promise<void> => {};

const GHOST = 'cindy-google';
const KEY = 'google_account';

const DECL: GhostOauthDecl = {
  authorizeUrl: 'https://accounts.example.com/authorize',
  tokenUrl: 'https://accounts.example.com/token',
  scopes: ['scope.a'],
  identity: { url: 'https://api.example.com/userinfo', labelPath: 'email' },
};

const FIRST_PARTY_HOST = {
  isTokenBrokerAuthorized: () => true,
} as const;

const avatarHopVia = (
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
): GhostOauthAvatarHop => async (url, init) => ({ response: await fetchImpl(url, init), release: async () => {} });

function memoryVault(
  seed?: Record<string, string>,
): GhostOauthVault & { data: Map<string, string> } {
  const data = new Map<string, string>(
    Object.entries(seed ?? {}).map(([k, v]) => [`${GHOST}\u0000${k}`, v]),
  );
  return {
    data,
    read: (ghostId, key) => data.get(`${ghostId}\u0000${key}`) ?? null,
    store: (ghostId, key, value) => {
      data.set(`${ghostId}\u0000${key}`, value);
      return true;
    },
    remove: (ghostId, key) => {
      data.delete(`${ghostId}\u0000${key}`);
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function autoBrowser(code = 'code-1'): (url: string) => void {
  return (url) => {
    const u = new URL(url);
    const cb = new URL(u.searchParams.get('redirect_uri') ?? '');
    cb.searchParams.set('code', code);
    cb.searchParams.set('state', u.searchParams.get('state') ?? '');
    setImmediate(() => {
      void fetch(cb.toString()).catch(() => undefined);
    });
  };
}

function seededVault(rt = 'rt-seed'): ReturnType<typeof memoryVault> {
  return memoryVault({
    [`${KEY}-client-id`]: 'cid',
    [`${KEY}-client-secret`]: 'csec',
    [`${KEY}-accounts`]: JSON.stringify({
      defaultAccountId: 'acc-1',
      accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 }],
    }),
    [`${KEY}-rt-acc-1`]: rt,
  });
}

function oauthManifest(clientId: string): GhostManifest {
  return {
    schemaVersion: 2,
    kind: 'chip',
    id: GHOST,
    name: 'Google',
    description: 'test',
    whenToUse: 'test',
    version: '1.0.0',
    author: 'test',
    entry: 'main.js',
    slots: ['network'],
    network: {
      hosts: ['api.example.com'],
      secrets: [
        {
          key: KEY,
          label: 'Google account',
          source: 'oauth',
          inject: {
            header: 'Authorization',
            format: 'Bearer {value}',
            hosts: ['api.example.com'],
          },
          oauth: { ...DECL, clientId },
        },
      ],
    },
  };
}

function oauthManifestWithoutBuiltinClient(): GhostManifest {
  const manifest = oauthManifest('placeholder');
  const secret = manifest.network?.secrets?.[0];
  if (secret?.source === 'oauth' && secret.oauth) delete secret.oauth.clientId;
  return manifest;
}

describe('reuse of owner-selected existing OAuth accounts', () => {
  function setup(withMutationLock?: GhostOauthAccountManagerDeps['withMutationLock']) {
    const vault = seededVault('source-refresh');
    const consumer = 'consumer-plugin';
    const sourceManifest = oauthManifest('source-client');
    const consumerManifest = { ...oauthManifest('different-client'), id: consumer, name: 'Consumer' };
    let available = true;
    const onAccountConnected = vi.fn();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const fetchImpl = vi.fn(async () => jsonResponse({ access_token: 'source-access', token_type: 'Bearer', expires_in: 3600 }));
    const connectionSource = vi.fn((id: string) => id === consumer ? { instanceKey: consumer, name: 'Consumer', manifest: consumerManifest }
      : id === GHOST && available ? { instanceKey: GHOST, name: 'Source', manifest: sourceManifest } : null);
    const connectionSources = vi.fn(() => [{ instanceKey: consumer, name: 'Consumer', manifest: consumerManifest },
      ...(available ? [{ instanceKey: GHOST, name: 'Source', manifest: sourceManifest }] : [])]);
    const mgr = new GhostOauthAccountManager({ vault, fetchImpl: fetchImpl as typeof fetch, openExternal: autoBrowser(), sleep: instantSleep, onAccountConnected, logger,
      connectionSource, connectionSources, withMutationLock,
    });
    const selection = { instanceKey: GHOST, secretKey: KEY, accountId: 'acc-1' };
    return { mgr, vault, onAccountConnected, logger, fetchImpl, connectionSource, connectionSources, consumer, sourceManifest, consumerManifest, selection,
      hideSource: () => { available = false; } };
  }

  it.each([
    ['accounts', false],
    ['client-id', true],
    ['missing', false],
  ] as const)('连接时区分复用默认账号来源读取失败和确实缺失 (%s, 重连 %s)', async (suffix, reconnect) => {
    const h = setup();
    const decl = h.consumerManifest.network!.secrets![0]!.oauth!;
    delete h.sourceManifest.network!.secrets![0]!.oauth!.clientId;
    h.fetchImpl.mockImplementation(async (...args: unknown[]) => jsonResponse(
      String(args[0]) === DECL.identity!.url
        ? { email: 'second@example.com' }
        : { access_token: 'second-access', refresh_token: 'second-refresh', expires_in: 3600 },
    ));
    if (reconnect) expect(await h.mgr.connectAccount(h.consumer, KEY, decl)).toMatchObject({ ok: true });
    const reused = await h.mgr.reuseAccount(h.consumer, KEY, decl, h.selection);
    if (!reused.ok) throw new Error(reused.error);
    const read = h.vault.read;
    const fails = (id: string, key: string) => id === GHOST && key === `${KEY}-${suffix}`;
    h.vault.read = (id, key) => fails(id, key) ? null : read(id, key);
    h.vault.readStrict = (id, key) => {
      if (fails(id, key)) throw new Error('READ_FAILED');
      return read(id, key);
    };
    if (suffix === 'missing') h.vault.remove(GHOST, `${KEY}-accounts`);
    const connected = await h.mgr.connectAccount(h.consumer, KEY, decl);
    if (!connected.ok) throw new Error(connected.error);
    h.vault.read = read;
    h.vault.readStrict = read;
    expect(h.mgr.listAccounts(h.consumer, KEY, decl)).toHaveLength(2);
    expect(await h.mgr.getFreshAccessToken(h.consumer, KEY, decl)).toMatchObject({
      ok: true, accountId: suffix === 'missing' ? connected.account.id : reused.account.id,
    });
  });

  it('resolves and rechecks tokens without enumerating the source catalogue', async () => {
    const h = setup();
    const decl = h.consumerManifest.network!.secrets![0]!.oauth!;
    expect(h.mgr.listReusableAccounts(h.consumer, KEY, decl)).toHaveLength(1);
    expect(await h.mgr.reuseAccount(h.consumer, KEY, decl, h.selection)).toMatchObject({ ok: true });
    h.connectionSources.mockClear(); h.connectionSource.mockClear();
    const token = await h.mgr.getFreshAccessToken(h.consumer, KEY, decl);
    expect(token).toMatchObject({ ok: true, reused: true });
    if (!token.ok) return;
    for (let i = 0; i < 3; i++) token.assertCurrent?.();
    expect(h.connectionSources).not.toHaveBeenCalled();
    expect(h.connectionSource).toHaveBeenCalledWith(h.consumer);
    expect(h.connectionSource).toHaveBeenCalledWith(GHOST);
    h.hideSource();
    expect(() => token.assertCurrent?.()).toThrow('OAUTH_REFERENCE_CHANGED');
    expect(await h.mgr.getFreshAccessToken(h.consumer, KEY, decl)).toMatchObject({ ok: false, error: 'AUTH_EXPIRED' });
    expect(h.connectionSources).not.toHaveBeenCalled();
    h.connectionSource.mockClear();
    expect(await h.mgr.getFreshAccessToken(GHOST, KEY, h.sourceManifest.network!.secrets![0]!.oauth!)).toMatchObject({ ok: true });
    expect(h.connectionSource).not.toHaveBeenCalled();
    expect(h.connectionSources).not.toHaveBeenCalled();
  });

  it('stores a reference without another confirmation, reuses the source refresh path, and forwards 401 invalidation', async () => {
    const h = setup();
    const decl = h.consumerManifest.network!.secrets![0]!.oauth!;
    expect(h.mgr.listReusableAccounts(h.consumer, KEY, decl)).toMatchObject([{ instanceKey: GHOST, secretKey: KEY, accountId: 'acc-1', label: 'a@b.com' }]);
    const connected = await h.mgr.reuseAccount(h.consumer, KEY, decl, h.selection);
    expect(connected).toMatchObject({ ok: true, account: { reused: true } });
    expect(h.mgr.clientConfigured(h.consumer, KEY, decl)).toBe(true);
    const first = await h.mgr.getFreshAccessToken(h.consumer, KEY, decl);
    expect(first).toMatchObject({ ok: true, accessToken: 'source-access', reused: true });
    expect(h.fetchImpl).toHaveBeenCalledOnce();
    if (!first.ok) return;
    h.mgr.invalidateAccessToken(h.consumer, KEY, first.accountId);
    expect(await h.mgr.getFreshAccessToken(h.consumer, KEY, decl)).toMatchObject({ ok: true });
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    expect(await h.mgr.getNodeAccessToken(h.consumer, KEY, decl)).toMatchObject({ ok: false, error: 'HOST_INJECTION_REQUIRED' });
    expect(await h.mgr.getNodeAccessToken(GHOST, KEY, h.sourceManifest.network!.secrets![0]!.oauth!)).toMatchObject({ ok: true, accessToken: 'source-access' });
    const consumerData = [...h.vault.data].filter(([key]) => key.startsWith(h.consumer + '\u0000'));
    expect(JSON.stringify(consumerData)).not.toMatch(/source-refresh|source-access|csec/);
    expect(h.vault.read(GHOST, KEY + '-rt-acc-1')).toBe('source-refresh');
    h.hideSource();
    expect(() => first.assertCurrent?.()).toThrow('OAUTH_REFERENCE_CHANGED');
    expect(await h.mgr.getFreshAccessToken(h.consumer, KEY, decl)).toMatchObject({ ok: false, error: 'AUTH_EXPIRED' });
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('keeps the reconnected source token for its consumer when an earlier source refresh is rejected late', async () => {
    const h = setup();
    const decl = h.consumerManifest.network!.secrets![0]!.oauth!;
    const sourceDecl = h.sourceManifest.network!.secrets![0]!.oauth!;
    await expect(h.mgr.reuseAccount(h.consumer, KEY, decl, h.selection)).resolves.toMatchObject({ ok: true });
    let rejectRefresh!: () => void;
    const rejection = new Promise<void>((resolve) => { rejectRefresh = resolve; });
    h.fetchImpl.mockImplementation((async (input: unknown, init?: RequestInit) => {
      if (String(input) === sourceDecl.identity?.url) return jsonResponse({ email: 'a@b.com' });
      if (new URLSearchParams(String(init?.body)).get('grant_type') === 'authorization_code') {
        return jsonResponse({ access_token: 'source-reconnected', expires_in: 3600 });
      }
      await rejection;
      return jsonResponse({ error: 'invalid_grant' }, 400);
    }) as never);
    const refreshing = h.mgr.getFreshAccessToken(h.consumer, KEY, decl);
    await expect(h.mgr.connectAccount(GHOST, KEY, sourceDecl)).resolves.toMatchObject({ ok: true, account: { id: 'acc-1' } });
    rejectRefresh();
    await expect(refreshing).resolves.toMatchObject({ ok: false, error: 'REFRESH_FAILED' });
    await expect(h.mgr.getFreshAccessToken(h.consumer, KEY, decl)).resolves.toMatchObject({
      ok: true, accessToken: 'source-reconnected', reused: true,
    });
  });

  it('keeps every consumer account when the manifest is temporarily unreadable, then connects after recovery', async () => {
    const h = setup();
    const decl = h.consumerManifest.network!.secrets![0]!.oauth!;
    const accountsKey = `${KEY}-accounts`;
    h.vault.store(h.consumer, accountsKey, JSON.stringify({
      defaultAccountId: 'own-2',
      accounts: [
        { id: 'own-1', label: 'one@b.com', status: 'connected', createdAt: 1 },
        { id: 'own-2', label: 'two@b.com', status: 'connected', createdAt: 2 },
        { id: 'own-3', label: 'reused@b.com', status: 'connected', createdAt: 3, reused: { ...h.selection, accountId: 'acc-other' } },
      ],
    }));
    const before = new Map(h.vault.data);
    const { read } = h.vault;
    const store = vi.spyOn(h.vault, 'store');
    const remove = vi.spyOn(h.vault, 'remove');
    let unreadable = true;
    const blocked = (id: string, key: string) => unreadable && id === h.consumer && key === accountsKey;
    h.vault.read = (id, key) => (blocked(id, key) ? null : read(id, key));
    h.vault.readStrict = (id, key) => {
      if (blocked(id, key)) throw new Error('cannot decrypt');
      return read(id, key);
    };
    await expect(h.mgr.reuseAccount(h.consumer, KEY, decl, h.selection)).resolves.toEqual({
      ok: false,
      error: 'VAULT_WRITE_FAILED',
      detail: '暂时读不出已保存的账号，本次未连接，请稍后重试',
    });
    expect(h.vault.data).toEqual(before);
    expect(store).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(h.onAccountConnected).not.toHaveBeenCalled();

    unreadable = false;
    await expect(h.mgr.reuseAccount(h.consumer, KEY, decl, h.selection)).resolves.toMatchObject({ ok: true });
    expect(h.mgr.listAccounts(h.consumer, KEY, decl).map((account) => account.label)).toEqual(['one@b.com', 'two@b.com', 'reused@b.com', 'a@b.com']);
  });

  it('moves only incoming reused OAuth rows with source archival and removes them on uninstall', async () => {
    const h = setup();
    const decl = h.consumerManifest.network!.secrets![0]!.oauth!;
    expect(await h.mgr.reuseAccount(h.consumer, KEY, decl, h.selection)).toMatchObject({ ok: true });
    const targets = [{ instanceKey: h.consumer, keys: [KEY + '-accounts'] }];
    await h.mgr.relocateSourceReferences(GHOST, 'archive-source', targets);
    expect(await h.mgr.getFreshAccessToken(h.consumer, KEY, decl)).toMatchObject({ ok: false, error: 'AUTH_EXPIRED' });
    await h.mgr.relocateSourceReferences('archive-source', GHOST, targets);
    expect(await h.mgr.getFreshAccessToken(h.consumer, KEY, decl)).toMatchObject({ ok: true, accessToken: 'source-access' });
    await h.mgr.relocateSourceReferences(GHOST, null, targets);
    expect(await h.mgr.getFreshAccessToken(h.consumer, KEY, decl)).toMatchObject({ ok: false, error: 'NO_ACCOUNT' });
    expect(h.vault.read(GHOST, KEY + '-rt-acc-1')).toBe('source-refresh');
    expect(await h.mgr.getFreshAccessToken(GHOST, KEY, h.sourceManifest.network!.secrets![0]!.oauth!)).toMatchObject({ ok: true });
  });

  it('retires an unreadable manifest under the consumer lock only on uninstall', async () => {
    let held = false;
    const h = setup(async (_id, run) => {
      held = true;
      try { return await run(); }
      finally { held = false; }
    });
    const decl = h.consumerManifest.network!.secrets![0]!.oauth!;
    expect(await h.mgr.reuseAccount(h.consumer, KEY, decl, h.selection)).toMatchObject({ ok: true });
    const key = KEY + '-accounts';
    const readError = new Error('test unreadable manifest');
    h.vault.readStrict = () => { throw readError; };
    h.vault.readForUninstall = (id, storageKey) => {
      expect(held).toBe(true);
      h.vault.remove(id, storageKey);
      return null;
    };
    const targets = [{ instanceKey: h.consumer, keys: [key] }];
    await expect(h.mgr.relocateSourceReferences(GHOST, 'archive-source', targets)).rejects.toBe(readError);
    expect(h.vault.read(h.consumer, key)).not.toBeNull();
    await h.mgr.relocateSourceReferences(GHOST, null, targets);
    expect(h.vault.read(h.consumer, key)).toBeNull();
    expect(await h.mgr.getFreshAccessToken(h.consumer, KEY, decl)).toMatchObject({ ok: false, error: 'NO_ACCOUNT' });
  });

  it('does not bind to an incompatible service', async () => {
    const h = setup();
    const secret = h.consumerManifest.network!.secrets![0]!;
    Object.assign(secret.inject, { hosts: ['outside.example.com'] });
    expect(h.mgr.listReusableAccounts(h.consumer, KEY, secret.oauth!)).toEqual([]);
    expect(await h.mgr.reuseAccount(h.consumer, KEY, secret.oauth!, h.selection)).toMatchObject({ ok: false });
    expect(h.mgr.listAccounts(h.consumer, KEY, secret.oauth!)).toEqual([]);
  });

  it('reuses an account only when every consumer header is covered by a source header', () => {
    const h = setup();
    const consumer = h.consumerManifest.network!.secrets![0]!;
    const source = h.sourceManifest.network!.secrets![0]!;
    const bearer = { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.com'] };
    const user = { header: 'X-User-Token', format: '{value}', hosts: ['api.example.com'] };
    source.inject = [bearer, user];
    consumer.inject = [{ ...user, header: 'x-user-token' }];
    expect(h.mgr.listReusableAccounts(h.consumer, KEY, consumer.oauth!)).toHaveLength(1);
    consumer.inject = [bearer, { ...user, format: 'token {value}' }];
    expect(h.mgr.listReusableAccounts(h.consumer, KEY, consumer.oauth!)).toEqual([]);
    source.inject = bearer;
    consumer.inject = [bearer, user];
    expect(h.mgr.listReusableAccounts(h.consumer, KEY, consumer.oauth!)).toEqual([]);
  });

  it('disconnects only the consumer reference and preserves the original account', async () => {
    const h = setup();
    const decl = h.consumerManifest.network!.secrets![0]!.oauth!;
    const connected = await h.mgr.reuseAccount(h.consumer, KEY, decl, h.selection);
    expect(connected.ok).toBe(true);
    if (!connected.ok) return;
    h.mgr.disconnectAccount(h.consumer, KEY, connected.account.id);
    expect(h.mgr.listAccounts(h.consumer, KEY, decl)).toEqual([]);
    expect(h.mgr.listAccounts(GHOST, KEY)).toHaveLength(1);
    expect(h.vault.read(GHOST, KEY + '-rt-acc-1')).toBe('source-refresh');
  });

  it('keeps the reference and the source credentials when disconnecting cannot save the manifest', async () => {
    const h = setup();
    const decl = h.consumerManifest.network!.secrets![0]!.oauth!;
    const connected = await h.mgr.reuseAccount(h.consumer, KEY, decl, h.selection);
    if (!connected.ok) throw new Error('fixture connection failed');
    const before = new Map(h.vault.data);
    const store = vi.spyOn(h.vault, 'store').mockReturnValue(false);
    expect(h.mgr.disconnectAccount(h.consumer, KEY, connected.account.id)).toBe(false);
    expect(store.mock.calls.map(([id, key]) => [id, key])).toEqual([[h.consumer, `${KEY}-accounts`]]);
    expect(h.vault.data).toEqual(before);
    expect(h.logger.warn.mock.calls).toEqual([
      ['ghost oauth 断开写入账号清单失败', { stage: 'accounts-write', code: 'NO_TOKEN_TO_RESTORE' }],
    ]);
  });

  it('fences source removal while waiting for the mutation lock and during token refresh', async () => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const ready = new Promise<void>(resolve => { release = resolve; });
    const consent = setup(async (_id, task) => { enter(); await ready; return task(); });
    const decl = consent.consumerManifest.network!.secrets![0]!.oauth!;
    const binding = consent.mgr.reuseAccount(consent.consumer, KEY, decl, consent.selection);
    await entered;
    consent.hideSource(); release();
    expect(await binding).toMatchObject({ ok: false });
    expect(consent.mgr.listAccounts(consent.consumer, KEY)).toEqual([]);

    const h = setup();
    const consumerDecl = h.consumerManifest.network!.secrets![0]!.oauth!;
    expect(await h.mgr.reuseAccount(h.consumer, KEY, consumerDecl, h.selection)).toMatchObject({ ok: true });
    let finish!: (value: Response) => void;
    h.fetchImpl.mockImplementation(() => new Promise<Response>(resolve => { finish = resolve; }));
    const fetching = h.mgr.getFreshAccessToken(h.consumer, KEY, consumerDecl);
    expect(h.fetchImpl).toHaveBeenCalledOnce();
    h.hideSource(); finish(jsonResponse({ access_token: 'late-source-access', expires_in: 3600 }));
    expect(await fetching).toMatchObject({ ok: false, error: 'AUTH_EXPIRED' });
  });

  it('refreshes a reused broker account only under its original authorized installation', async () => {
    const h = setup();
    h.sourceManifest.network!.secrets![0]!.oauth!.tokenBroker = 'google';
    const refresh = vi.fn(async () => ({ ok: true as const, bundle: { accessToken: 'broker-access', refreshToken: null, expiresAt: Date.now() + 3600000, grantedScope: null } }));
    const mgr = new GhostOauthAccountManager({ vault: h.vault, fetchImpl: vi.fn(), openExternal: vi.fn(),
      connectionSource: h.connectionSource,
      connectionSources: () => [{ instanceKey: GHOST, name: 'Source', manifest: h.sourceManifest }, { instanceKey: h.consumer, name: 'Consumer', manifest: h.consumerManifest }],
      isTokenBrokerAuthorized: id => id === GHOST,
      broker: { refresh, exchange: vi.fn() },
    });
    const decl = h.consumerManifest.network!.secrets![0]!.oauth!;
    expect(await mgr.reuseAccount(h.consumer, KEY, decl, h.selection)).toMatchObject({ ok: true });
    expect(await mgr.getFreshAccessToken(h.consumer, KEY, decl)).toMatchObject({ ok: true, accessToken: 'broker-access', reused: true });
    expect(refresh).toHaveBeenCalledWith('google', { refreshToken: 'source-refresh' });
  });

  it('permits only the trusted Cindy UI and keeps reference revocation available while disabled', async () => {
    const h = setup();
    const ghost = { manifest: h.consumerManifest, enabled: true, approval: { state: 'approved' } };
    const roster = [{ manifest: h.consumerManifest }];
    const broadcastGhostsChanged = vi.fn();
    const handlers = createAccountReuseIpc({
      listReusableAccounts, getGhostSavedCredentialManager: () => { throw new Error('Unexpected saved credential access'); },
      assertTrustedAppRendererEvent: (event: { trusted: boolean }) => { if (!event.trusted) throw new Error('UNTRUSTED'); },
      isGhostInstanceId: () => true, requireGhostAvailableForActiveSession: () => {}, findGhostForInstanceId: () => ghost,
      getGhostOauthAccountManager: () => h.mgr, getGhostSetupChangeBus: () => ({ emit() {} }),
      getGhostManager: () => ({ list: () => roster }), broadcastGhostsChanged,
      withActiveOwnerGhostOauthMutationLock: (_id: string, task: () => unknown) => Promise.resolve(task()),
      throwIpcError: (code: string) => { throw new Error(code); },
    });
    expect(() => handlers.list({ trusted: false }, h.consumer)).toThrow('UNTRUSTED');
    await expect(handlers.change({ trusted: false }, h.consumer, { kind: 'connect', secretKey: KEY, source: h.selection })).rejects.toThrow('UNTRUSTED');
    expect(await handlers.change({ trusted: true }, h.consumer, { kind: 'connect', secretKey: KEY, source: { ...h.selection, extra: 'untrusted-field' } })).toEqual({ ok: true });
    const list = handlers.list({ trusted: true }, h.consumer) as Array<{ accounts: { id: string }[] }>;
    const accountId = list[0]!.accounts[0]!.id;
    expect(JSON.stringify(list)).not.toMatch(/source-refresh|source-access|untrusted-field/);
    ghost.enabled = false;
    await expect(handlers.change({ trusted: true }, h.consumer, { kind: 'disconnect', secretKey: KEY, accountId: 'missing' })).rejects.toThrow('NOT_FOUND');
    expect(broadcastGhostsChanged).not.toHaveBeenCalled();
    broadcastGhostsChanged.mockImplementation(() => { expect(h.mgr.listAccounts(h.consumer, KEY)).toEqual([]); });
    expect(await handlers.change({ trusted: true }, h.consumer, { kind: 'disconnect', secretKey: KEY, accountId })).toEqual({ ok: true });
    expect(broadcastGhostsChanged.mock.calls).toEqual([[roster, false, { projectionOnly: true }]]);
    expect(h.mgr.listAccounts(h.consumer, KEY)).toEqual([]);
    expect(h.mgr.listAccounts(GHOST, KEY)).toHaveLength(1);
    await expect(handlers.change({ trusted: true }, h.consumer, { kind: 'connect', secretKey: KEY, source: h.selection })).rejects.toThrow('PERMISSION_DENIED');
  });
});

describe('插件 OAuth clientId 迁移', () => {
  it('仅内置 clientId 变化时标记迁移过期，保留且不再消费旧 refresh token', async () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 }],
      }),
      [`${KEY}-rt-acc-1`]: 'rt-old-client',
    });
    const onAccountStatusChanged = vi.fn();
    const fetchImpl = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
      onAccountStatusChanged,
    });

    expect(
      mgr.expireAccountsForChangedClients(oauthManifest('old-client'), oauthManifest('new-client'), GHOST),
    ).toBe(1);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('expired');
    expect(mgr.clientMigrationExpiredAccountCount(GHOST, KEY)).toBe(1);
    await expect(
      mgr.getFreshAccessToken(GHOST, KEY, { ...DECL, clientId: 'new-client' }),
    ).resolves.toMatchObject({ ok: false, error: 'AUTH_EXPIRED' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-old-client');
    expect(onAccountStatusChanged).toHaveBeenCalledWith({
      ghostId: GHOST,
      secretKey: KEY,
      status: 'expired',
    });
  });

  it('migrates accounts stored under a namespaced vault id', () => {
    const vaultId = '_ns__xd__xd-feishu';
    const vault = memoryVault();
    vault.store(
      vaultId,
      `${KEY}-accounts`,
      JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 }],
      }),
    );
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    expect(
      mgr.expireAccountsForChangedClients(
        oauthManifest('old-client'),
        oauthManifest('new-client'),
        vaultId,
      ),
    ).toBe(1);
    expect(mgr.listAccounts(vaultId, KEY)[0]?.status).toBe('expired');
    expect(mgr.listAccounts(GHOST, KEY)).toEqual([]);
  });

  it('clientId 未变化或用户使用自定义 clientId 时不改变账号状态', () => {
    const unchangedVault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 }],
      }),
    });
    const unchanged = new GhostOauthAccountManager({
      vault: unchangedVault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    expect(
      unchanged.expireAccountsForChangedClients(
        oauthManifest('same-client'),
        oauthManifest('same-client'),
        GHOST,
      ),
    ).toBe(0);
    expect(unchanged.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(unchanged.clientMigrationExpiredAccountCount(GHOST, KEY)).toBe(0);

    const customizedVault = memoryVault({
      [`${KEY}-client-id`]: 'custom-client',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 }],
      }),
    });
    const customized = new GhostOauthAccountManager({
      vault: customizedVault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    expect(
      customized.expireAccountsForChangedClients(
        oauthManifest('old-client'),
        oauthManifest('new-client'),
        GHOST,
      ),
    ).toBe(0);
    expect(customized.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(customized.clientMigrationExpiredAccountCount(GHOST, KEY)).toBe(0);
  });

  it('prepare 延迟通知，rollback 恢复账号，commit 才发布过期状态', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 }],
      }),
    });
    const onAccountStatusChanged = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
      onAccountStatusChanged,
    });

    const rolledBack = mgr.prepareAccountsForChangedClients(
      oauthManifest('old-client'),
      oauthManifest('new-client'),
      GHOST,
    );
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('expired');
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
    rolledBack.rollback();
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(onAccountStatusChanged).not.toHaveBeenCalled();

    const committed = mgr.prepareAccountsForChangedClients(
      oauthManifest('old-client'),
      oauthManifest('new-client'),
      GHOST,
    );
    committed.commit();
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('expired');
    expect(onAccountStatusChanged).toHaveBeenCalledWith({
      ghostId: GHOST,
      secretKey: KEY,
      status: 'expired',
    });
  });

  it('rollback 不覆盖并发重连写入', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 }],
      }),
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    const migration = mgr.prepareAccountsForChangedClients(
      oauthManifest('old-client'),
      oauthManifest('new-client'),
      GHOST,
    );
    const concurrent = JSON.parse(vault.read(GHOST, `${KEY}-accounts`) ?? '{}') as {
      accounts: Array<Record<string, unknown>>;
    };
    concurrent.accounts[0].status = 'connected';
    delete concurrent.accounts[0].expiredReason;
    concurrent.accounts[0].displayLabel = 'reconnected';
    vault.store(GHOST, `${KEY}-accounts`, JSON.stringify(concurrent));

    migration.rollback();
    expect(JSON.parse(vault.read(GHOST, `${KEY}-accounts`) ?? '{}').accounts[0]).toMatchObject({
      status: 'connected',
      displayLabel: 'reconnected',
    });
  });

  it('启动对账只恢复已回滚到签发 client 的迁移账号', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          {
            id: 'acc-1',
            label: 'a@b.com',
            status: 'expired',
            expiredReason: 'oauth_client_changed',
            expiredFromClientId: 'old-client',
            expiredForClientId: 'new-client',
            createdAt: 1,
          },
        ],
      }),
    });
    const onAccountStatusChanged = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
      onAccountStatusChanged,
    });

    expect(mgr.reconcileAccountsForInstalledManifest(oauthManifest('new-client'), GHOST)).toBe(0);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('expired');
    expect(mgr.reconcileAccountsForInstalledManifest(oauthManifest('third-client'), GHOST)).toBe(0);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('expired');
    expect(mgr.reconcileAccountsForInstalledManifest(oauthManifest('old-client'), GHOST)).toBe(1);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(onAccountStatusChanged).toHaveBeenCalledWith({
      ghostId: GHOST,
      secretKey: KEY,
      status: 'connected',
    });
  });

  it('reports a retry when crash recovery cannot persist the restored account state', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          {
            id: 'acc-1',
            label: 'a@b.com',
            status: 'expired',
            expiredReason: 'oauth_client_changed',
            expiredFromClientId: 'old-client',
            expiredForClientId: 'new-client',
            createdAt: 1,
          },
        ],
      }),
    });
    const mgr = new GhostOauthAccountManager({
      vault: { ...vault, store: () => false },
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });

    expect(mgr.reconcileAccountsForInstalledManifestWithResult(oauthManifest('old-client'), GHOST))
      .toEqual({ restored: 0, retryPending: true });
  });

  it('reports a retry when crash recovery cannot strictly read the account manifest', () => {
    const vault = memoryVault();
    const warn = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault: {
        ...vault,
        readStrict: () => {
          throw Object.assign(new Error("EACCES: permission denied, open '/fake/home/safe-storage/x.enc'"), { code: 'EACCES' });
        },
      },
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
      logger: { info: vi.fn(), warn },
    });

    expect(mgr.reconcileAccountsForInstalledManifestWithResult(oauthManifest('old-client'), GHOST))
      .toEqual({ restored: 0, retryPending: true });
    expect(warn.mock.calls).toEqual([['ghost oauth client migration recovery read failed',
      { ghostId: GHOST, secretKey: KEY, stage: 'accounts-read', code: 'EACCES' }]]);
  });

  it('插件切回签发 client 时只在 commit 后复活旧 token，不误复活新 client 账号', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'old-account',
        accounts: [
          {
            id: 'old-account',
            label: 'old@b.com',
            status: 'expired',
            expiredReason: 'oauth_client_changed',
            expiredFromClientId: 'old-client',
            expiredForClientId: 'new-client',
            createdAt: 1,
          },
          { id: 'new-account', label: 'new@b.com', status: 'connected', createdAt: 2 },
        ],
      }),
    });
    const onAccountStatusChanged = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
      onAccountStatusChanged,
    });

    const migration = mgr.prepareAccountsForChangedClients(
      oauthManifest('new-client'),
      oauthManifest('old-client'),
      GHOST,
    );
    const preparedAccounts = mgr.listAccounts(GHOST, KEY);
    expect(preparedAccounts.find((account) => account.id === 'old-account')?.status).toBe(
      'expired',
    );
    expect(preparedAccounts.find((account) => account.id === 'new-account')?.status).toBe(
      'expired',
    );
    migration.commit();
    const committedAccounts = mgr.listAccounts(GHOST, KEY);
    expect(committedAccounts.find((account) => account.id === 'old-account')?.status).toBe(
      'connected',
    );
    expect(committedAccounts.find((account) => account.id === 'new-account')?.status).toBe(
      'expired',
    );
    expect(onAccountStatusChanged).toHaveBeenCalledWith({
      ghostId: GHOST,
      secretKey: KEY,
      status: 'connected',
    });
    expect(onAccountStatusChanged).toHaveBeenCalledWith({
      ghostId: GHOST,
      secretKey: KEY,
      status: 'expired',
    });
  });

  it('A → 无内置 client → A 时在第二次 receipt commit 后无需重启即可恢复', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 }],
      }),
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });

    const removed = mgr.prepareAccountsForChangedClients(
      oauthManifest('client-a'),
      oauthManifestWithoutBuiltinClient(),
      GHOST,
    );
    removed.commit();
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('expired');

    const restored = mgr.prepareAccountsForChangedClients(
      oauthManifestWithoutBuiltinClient(),
      oauthManifest('client-a'),
      GHOST,
    );
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('expired');
    restored.commit();
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
  });

  it('切回签发 client 后 receipt 失败时 rollback 不会提前复活 token', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          {
            id: 'acc-1',
            label: 'a@b.com',
            status: 'expired',
            expiredReason: 'oauth_client_changed',
            expiredFromClientId: 'old-client',
            expiredForClientId: 'new-client',
            createdAt: 1,
          },
        ],
      }),
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });

    const migration = mgr.prepareAccountsForChangedClients(
      oauthManifest('new-client'),
      oauthManifest('old-client'),
      GHOST,
    );
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('expired');
    migration.rollback();
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('expired');
  });

  it('迁移状态写入失败时抛错并保留旧账号与 refresh token', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 }],
      }),
      [`${KEY}-rt-acc-1`]: 'rt-old-client',
    });
    const store = vault.store;
    vault.store = (ghostId, key, value) =>
      key === `${KEY}-accounts` ? false : store(ghostId, key, value);
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });

    expect(() =>
      mgr.expireAccountsForChangedClients(oauthManifest('old-client'), oauthManifest('new-client'), GHOST),
    ).toThrow('Unable to persist OAuth client migration state');
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-old-client');
  });
});

describe('missingAuthScopes(快照推断)', () => {
  it.each([
    ['全量快照没有新增 scope', ['scope.a'], { authFace: 'full', authScopes: ['scope.a'] }, false],
    [
      '全量快照存在新增 scope',
      ['scope.a', 'scope.b'],
      { authFace: 'full', authScopes: ['scope.a'] },
      true,
    ],
    [
      '主动降面账号不猜',
      ['scope.a', 'scope.b'],
      { authFace: 'subset', authScopes: ['scope.a'] },
      false,
    ],
    ['老账号无快照不猜', ['scope.a', 'scope.b'], {}, false],
    ['只有 scope 面没有 full 标记不猜', ['scope.a', 'scope.b'], { authScopes: ['scope.a'] }, false],
  ] as const)('%s', (_name, declScopes, row, expected) => {
    expect(missingAuthScopes(declScopes, row).length > 0).toBe(expected);
  });

  it('老清单与非法快照继续宽松读取，不误报陈旧授权', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-old',
        accounts: [
          { id: 'acc-old', label: 'old@example.com', status: 'connected', createdAt: 1 },
          {
            id: 'acc-bad',
            label: 'bad@example.com',
            status: 'connected',
            createdAt: 2,
            authScopes: ['scope.a', 42],
            authFace: 'unknown',
          },
        ],
      }),
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    const expanded = { ...DECL, scopes: ['scope.a', 'scope.b'] };

    expect(mgr.listAccounts(GHOST, KEY, expanded)).toMatchObject([
      { id: 'acc-old', scopeStale: false },
      { id: 'acc-bad', scopeStale: false },
    ]);
    expect(mgr.defaultMissingScopes(GHOST, KEY, expanded)).toEqual([]);
  });

  it('老账号无快照但有真实错误证据时触发建议与详情页角标', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-old',
        accounts: [
          {
            id: 'acc-old',
            label: 'old@example.com',
            status: 'connected',
            createdAt: 1,
            insufficientScopes: ['scope.b'],
          },
        ],
      }),
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    const expanded = { ...DECL, scopes: ['scope.a', 'scope.b'] };

    expect(mgr.defaultMissingScopes(GHOST, KEY, expanded)).toEqual(['scope.b']);
    expect(mgr.listAccounts(GHOST, KEY, expanded)[0]?.scopeStale).toBe(true);
  });

  it('真实错误证据优先于快照推断；无证据时回退快照', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          {
            id: 'acc-1',
            label: 'a@example.com',
            status: 'connected',
            createdAt: 1,
            authScopes: ['scope.a'],
            authFace: 'full',
            insufficientScopes: ['scope.c'],
          },
        ],
      }),
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    const expanded = { ...DECL, scopes: ['scope.a', 'scope.b', 'scope.c'] };

    expect(mgr.defaultMissingScopes(GHOST, KEY, expanded)).toEqual(['scope.c']);
    const manifest = JSON.parse(vault.read(GHOST, `${KEY}-accounts`) ?? '{}');
    delete manifest.accounts[0].insufficientScopes;
    vault.store(GHOST, `${KEY}-accounts`, JSON.stringify(manifest));
    expect(mgr.defaultMissingScopes(GHOST, KEY, expanded)).toEqual(['scope.b', 'scope.c']);
  });

  it('非法错误证据按 undefined 宽松读取，并回退快照推断', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          {
            id: 'acc-1',
            label: 'a@example.com',
            status: 'connected',
            createdAt: 1,
            authScopes: ['scope.a'],
            authFace: 'full',
            insufficientScopes: ['scope.b', 42],
          },
        ],
      }),
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });

    expect(
      mgr.defaultMissingScopes(GHOST, KEY, { ...DECL, scopes: ['scope.a', 'scope.b'] }),
    ).toEqual(['scope.b']);
  });

  it.each([
    ['纯空白', ['   ']],
    ['单项超长', ['x'.repeat(257)]],
    ['条数超限', Array.from({ length: 65 }, (_, index) => `scope.${index}`)],
  ])('%s 的持久化坏证据对判定惰性(按当前声明过滤,不整包丢弃)', (_name, insufficientScopes) => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          {
            id: 'acc-1',
            label: 'a@example.com',
            status: 'connected',
            createdAt: 1,
            insufficientScopes,
          },
        ],
      }),
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });

    expect(mgr.defaultMissingScopes(GHOST, KEY, DECL)).toEqual([]);
  });

  it('历史证据已不在当前声明时忽略，并回退快照推断', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          {
            id: 'acc-1',
            label: 'a@example.com',
            status: 'connected',
            createdAt: 1,
            authScopes: ['scope.a'],
            authFace: 'full',
            insufficientScopes: ['scope.removed'],
          },
        ],
      }),
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });

    expect(
      mgr.defaultMissingScopes(GHOST, KEY, { ...DECL, scopes: ['scope.a', 'scope.b'] }),
    ).toEqual(['scope.b']);
  });

  it('错误证据只合并到默认账号，重复上报去重', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-2',
        accounts: [
          { id: 'acc-1', label: 'one@example.com', status: 'connected', createdAt: 1 },
          {
            id: 'acc-2',
            label: 'two@example.com',
            status: 'connected',
            createdAt: 2,
            insufficientScopes: ['scope.a'],
          },
        ],
      }),
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });

    const decl = ['scope.a', 'scope.b'];
    expect(mgr.reportInsufficientScopes(GHOST, KEY, ['scope.a', 'scope.b', 'scope.b'], decl)).toBe(
      'stored',
    );
    expect(mgr.reportInsufficientScopes(GHOST, KEY, ['scope.b'], decl)).toBe('unchanged');
    const accounts = JSON.parse(vault.read(GHOST, `${KEY}-accounts`) ?? '{}').accounts;
    expect(accounts[0]).not.toHaveProperty('insufficientScopes');
    expect(accounts[1].insufficientScopes).toEqual(['scope.a', 'scope.b']);
    expect(
      new GhostOauthAccountManager({
        vault: memoryVault(),
        fetchImpl: vi.fn() as unknown as typeof fetch,
        openExternal: vi.fn(),
      }).reportInsufficientScopes(GHOST, KEY, ['scope.a'], decl),
    ).toBe(false);
  });

  it('合并时按当前声明面裁剪,清单换代后的过期证据被淘汰,条数不越积越多', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          {
            id: 'acc-1',
            label: 'a@example.com',
            status: 'connected',
            createdAt: 1,
            insufficientScopes: ['scope.old', 'scope.b'],
          },
        ],
      }),
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });

    expect(mgr.reportInsufficientScopes(GHOST, KEY, ['scope.c'], ['scope.b', 'scope.c'])).toBe(
      'stored',
    );
    const accounts = JSON.parse(vault.read(GHOST, `${KEY}-accounts`) ?? '{}').accounts;
    expect(accounts[0].insufficientScopes).toEqual(['scope.b', 'scope.c']);
  });
});

describe('connectAccount', () => {
  function targetConnectDeps() {
    return {
      vault: memoryVault(),
      openExternal: vi.fn(autoBrowser()),
      fetchImpl: vi.fn(async (input: string | URL | Request) => String(input) === DECL.tokenUrl
        ? jsonResponse({ access_token: 'fake-access', refresh_token: 'fake-refresh', expires_in: 3600 })
        : jsonResponse({ email: 'test@example.com' })),
    };
  }

  it.each([
    ['same declaration on a replacement root instance', 'token'],
    ['physical relocation during identity lookup', 'identity'],
    ['approval replacement before the mutation lock', 'mutation'],
    ['owner invalidation before the mutation lock', 'owner'],
  ] as const)('rejects %s without committing tokens', async (_name, transition) => {
    const ghostId = 'helper';
    const vault = memoryVault();
    const originalTarget = { ownerGeneration: 1, revision: 'approved-org', storagePart: ghostId };
    let currentTarget: typeof originalTarget | null = originalTarget;
    let insideMutationLock = false;
    const captureConnectTarget = vi.fn(() => currentTarget);
    const isConnectTargetCurrent = vi.fn((
      _ghostId: string, _secretKey: string, _decl: GhostOauthDecl, expected?: unknown,
    ) => expected === undefined || expected === currentTarget);
    const decl = { ...DECL, clientId: 'fake-public-client' };
    const deps = {
      vault,
      captureConnectTarget,
      isConnectTargetCurrent,
      openExternal: autoBrowser(),
      fetchImpl: (async (input) => {
        if (String(input) === decl.tokenUrl) {
          if (transition === 'token') {
            currentTarget = { ownerGeneration: 1, revision: 'approved-root', storagePart: ghostId };
          }
          return jsonResponse({ access_token: 'fake-org-access', refresh_token: 'fake-org-refresh', expires_in: 3600 });
        }
        if (transition === 'identity') {
          currentTarget = { ownerGeneration: 1, revision: 'approved-org', storagePart: '_ns__acme__helper' };
        }
        return jsonResponse({ email: 'org@example.com' });
      }) as typeof fetch,
      withMutationLock: async <Result>(_ghostId: string, task: () => Promise<Result> | Result) => {
        insideMutationLock = true;
        if (transition === 'mutation') {
          currentTarget = { ownerGeneration: 1, revision: 'approved-new', storagePart: ghostId };
        }
        if (transition === 'owner') currentTarget = null;
        return task();
      },
    };
    const manager = new GhostOauthAccountManager(deps);

    await expect(manager.connectAccount(ghostId, KEY, decl)).resolves.toMatchObject({
      ok: false, error: 'INVALID_CONFIG',
    });
    expect(captureConnectTarget).toHaveBeenCalledExactlyOnceWith(ghostId);
    expect(isConnectTargetCurrent).toHaveBeenLastCalledWith(ghostId, KEY, decl, originalTarget);
    expect(insideMutationLock).toBe(transition !== 'token');
    expect(vault.data.size).toBe(0);
    expect(manager.listAccounts(ghostId, KEY)).toHaveLength(0);
    await expect(manager.getFreshAccessToken(ghostId, KEY, decl)).resolves.toMatchObject({
      ok: false, error: 'NO_ACCOUNT',
    });
  });

  it.each([
    { revision: 'legacy-approval', storagePart: 'helper' },
    { namespace: null, revision: 'root-approval', storagePart: '_root__helper' },
    { namespace: 'acme', revision: 'relocated-approval', storagePart: '_ns__acme__helper' },
  ])('keeps an unchanged approved target usable: $revision', async (target) => {
    let insideMutationLock = false;
    const captureConnectTarget = vi.fn(() => target);
    const isConnectTargetCurrent = vi.fn((
      _ghostId: string, _secretKey: string, _decl: GhostOauthDecl, expected?: unknown,
    ) => expected === undefined || expected === target);
    const decl = { ...DECL, clientId: 'fake-public-client' };
    const deps = {
      ...targetConnectDeps(), captureConnectTarget, isConnectTargetCurrent,
      withMutationLock: async <Result>(_ghostId: string, task: () => Promise<Result> | Result) => {
        insideMutationLock = true;
        return task();
      },
    };
    const manager = new GhostOauthAccountManager(deps);
    const result = await manager.connectAccount(target.storagePart, KEY, decl);

    expect(result.ok).toBe(true);
    expect(captureConnectTarget).toHaveBeenCalledExactlyOnceWith(target.storagePart);
    expect(isConnectTargetCurrent).toHaveBeenLastCalledWith(target.storagePart, KEY, decl, target);
    expect(insideMutationLock).toBe(true);
    expect(manager.listAccounts(target.storagePart, KEY)).toHaveLength(1);
    if (!result.ok) throw new Error('Expected the unchanged target to connect');
    expect(deps.vault.read(target.storagePart, KEY + '-rt-' + result.account.id)).toBe('fake-refresh');
    const fetchCount = deps.fetchImpl.mock.calls.length;
    await expect(manager.getFreshAccessToken(target.storagePart, KEY, decl)).resolves.toMatchObject({
      ok: true, accessToken: 'fake-access',
    });
    expect(deps.fetchImpl).toHaveBeenCalledTimes(fetchCount);
  });

  it.each([null, undefined])('refuses an unavailable captured target (%s) before authorization', async (target) => {
    const deps = {
      ...targetConnectDeps(),
      captureConnectTarget: () => target,
      isConnectTargetCurrent: () => true,
    };
    const manager = new GhostOauthAccountManager(deps);
    await expect(manager.connectAccount('helper', KEY, { ...DECL, clientId: 'fake-client' })).resolves.toMatchObject({
      ok: false, error: 'INVALID_CONFIG',
    });
    expect(deps.openExternal).not.toHaveBeenCalled();
    expect(deps.fetchImpl).not.toHaveBeenCalled();
    expect(deps.vault.data.size).toBe(0);
  });

  it('does not recapture a replacement instance when the endpoint provides its original target', async () => {
    const originalTarget = { revision: 'approved-org', storagePart: 'helper' };
    const replacementTarget = { revision: 'approved-root', storagePart: 'helper' };
    const captureConnectTarget = vi.fn(() => replacementTarget);
    const deps = {
      ...targetConnectDeps(), captureConnectTarget,
      isConnectTargetCurrent: (
        _ghostId: string, _secretKey: string, _decl: GhostOauthDecl, expected?: unknown,
      ) => expected === replacementTarget,
    };
    const manager = new GhostOauthAccountManager(deps);
    await expect(manager.connectAccount('helper', KEY, { ...DECL, clientId: 'fake-client' }, {
      expectedConnectTarget: originalTarget,
    })).resolves.toMatchObject({ ok: false, error: 'INVALID_CONFIG' });
    expect(captureConnectTarget).not.toHaveBeenCalled();
    expect(deps.openExternal).not.toHaveBeenCalled();
    expect(deps.vault.data.size).toBe(0);
  });

  it('fails closed when a captured target has no lifecycle verifier', async () => {
    const deps = {
      ...targetConnectDeps(),
      captureConnectTarget: () => ({ revision: 'approved-org' }),
    };
    const manager = new GhostOauthAccountManager(deps);
    await expect(manager.connectAccount('helper', KEY, { ...DECL, clientId: 'fake-client' })).resolves.toMatchObject({
      ok: false, error: 'INVALID_CONFIG',
    });
    expect(deps.openExternal).not.toHaveBeenCalled();
    expect(deps.vault.data.size).toBe(0);
  });

  it('keeps refresh token comparison independent of connect target capture', async () => {
    const vault = seededVault();
    const captureConnectTarget = vi.fn(() => null);
    const isConnectTargetCurrent = vi.fn(() => true);
    const fetchImpl = vi.fn(async () => {
      vault.remove(GHOST, KEY + '-rt-acc-1');
      return jsonResponse({ access_token: 'fake-stale-access', refresh_token: 'fake-stale-refresh', expires_in: 3600 });
    });
    const deps = {
      vault, captureConnectTarget, isConnectTargetCurrent,
      openExternal: vi.fn(), fetchImpl: fetchImpl as unknown as typeof fetch,
    };
    const manager = new GhostOauthAccountManager(deps);
    await expect(manager.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false, error: 'AUTH_EXPIRED',
    });
    expect(captureConnectTarget).not.toHaveBeenCalled();
    expect(isConnectTargetCurrent).toHaveBeenCalledWith(GHOST, KEY, DECL);
    expect(vault.read(GHOST, KEY + '-rt-acc-1')).toBeNull();
    expect([...vault.data.values()]).not.toContain('fake-stale-refresh');
  });

  it.each(['boundary', 'policy'] as const)('does not commit OAuth tokens when %s becomes invalid during identity lookup', async (reason) => {
    const vault = memoryVault({ [`${KEY}-client-id`]: 'cid' });
    const before = new Map(vault.data);
    let current = true;
    const mgr = new GhostOauthAccountManager({
      vault, openExternal: autoBrowser(),
      fetchImpl: (async (input) => {
        if (String(input) === DECL.tokenUrl)
          return jsonResponse({ access_token: 'fake-access', refresh_token: 'fake-refresh', expires_in: 3600 });
        current = false;
        return jsonResponse({ email: 'test@example.com' });
      }) as typeof fetch,
    });
    await expect(mgr.connectAccount(GHOST, KEY, DECL, {
      assertCurrent: () => { if (reason === 'boundary' && !current) throw new Error('card withdrawn'); },
      beforeCommit: async () => { if (reason === 'policy' && !current) throw new Error('card withdrawn'); },
    })).rejects.toThrow('card withdrawn');
    expect(vault.data).toEqual(before);
    expect(mgr.listAccounts(GHOST, KEY)).toHaveLength(0);
  });

  it('所有插件都进入宿主端口确认流程，拒绝确认仍然 LISTEN_FAILED', async () => {
    const blocker = http.createServer();
    const heldPort = await new Promise<number>((resolve) => {
      blocker.listen(0, '127.0.0.1', () => {
        const addr = blocker.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });
    try {
      const decl: GhostOauthDecl = {
        authorizeUrl: DECL.authorizeUrl,
        tokenUrl: DECL.tokenUrl,
        scopes: DECL.scopes,
        clientId: 'cid-baked',
        redirectPort: heldPort,
      };
      const reclaimPort = vi.fn(async () => false);
      const mkMgr = (): GhostOauthAccountManager =>
        new GhostOauthAccountManager({
          vault: memoryVault(),
          fetchImpl: vi.fn() as unknown as typeof fetch,
          openExternal: vi.fn(),
          reclaimPort,
        });
      await expect(mkMgr().connectAccount('evil-tools', KEY, decl)).resolves.toMatchObject({
        ok: false,
        error: 'LISTEN_FAILED',
      });
      expect(reclaimPort).toHaveBeenCalledTimes(1);
      await expect(mkMgr().connectAccount('cindy-google', KEY, decl)).resolves.toMatchObject({
        ok: false,
        error: 'LISTEN_FAILED',
      });
      expect(reclaimPort).toHaveBeenCalledTimes(2);
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });

  it('happy path:授权 + 身份标签 + 清单与 rt 落库 + 默认账号', async () => {
    const vault = memoryVault({ [`${KEY}-client-id`]: 'cid' });
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === DECL.tokenUrl) {
        return jsonResponse({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 });
      }
      if (url === DECL.identity?.url) {
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer at-1');
        return jsonResponse({ email: 'user@example.com' });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: autoBrowser(),
    });

    const result = await mgr.connectAccount(GHOST, KEY, DECL);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account.label).toBe('user@example.com');
    expect(result.account.isDefault).toBe(true);
    expect(result.account.status).toBe('connected');
    expect(result.account.scopeStale).toBe(false);

    const listed = mgr.listAccounts(GHOST, KEY, DECL);
    expect(listed).toHaveLength(1);
    expect(vault.read(GHOST, `${KEY}-rt-${result.account.id}`)).toBe('rt-1');
    expect(vault.read(GHOST, `${KEY}-accounts`)).not.toContain('rt-1');
    expect(vault.read(GHOST, `${KEY}-accounts`)).not.toContain('at-1');
    const persistedAccount = JSON.parse(vault.read(GHOST, `${KEY}-accounts`) ?? '{}').accounts[0];
    expect(persistedAccount).toMatchObject({
      authScopes: ['scope.a'],
      authFace: 'full',
    });
    expect(persistedAccount).not.toHaveProperty('insufficientScopes');

    const fetchCalls = fetchImpl.mock.calls.length;
    const token = await mgr.getFreshAccessToken(GHOST, KEY, DECL);
    expect(token).toMatchObject({ ok: true, accessToken: 'at-1' });
    expect(fetchImpl.mock.calls.length).toBe(fetchCalls);
  });

  it('授权回调后目标插件已卸载或声明已替换时不持久化凭证', async () => {
    const vault = memoryVault({ [`${KEY}-client-id`]: 'cid' });
    const isConnectTargetCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === DECL.tokenUrl) {
        return jsonResponse({
          access_token: 'at-stale',
          refresh_token: 'rt-stale',
          expires_in: 3600,
        });
      }
      if (url === DECL.identity?.url) {
        return jsonResponse({ email: 'stale@example.com' });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: autoBrowser(),
      isConnectTargetCurrent,
    });

    await expect(mgr.connectAccount(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false,
      error: 'INVALID_CONFIG',
    });
    expect(isConnectTargetCurrent).toHaveBeenCalledTimes(2);
    expect(isConnectTargetCurrent).toHaveBeenLastCalledWith(GHOST, KEY, DECL);
    expect(vault.read(GHOST, `${KEY}-accounts`)).toBeNull();
    expect([...vault.data.values()]).not.toContain('rt-stale');
    expect([...vault.data.values()]).not.toContain('at-stale');
  });

  it('声明 avatarPath → 连接时下载头像存库(不带凭证),listAccounts 带 avatarDataUrl,断开清掉', async () => {
    const avatarDecl: GhostOauthDecl = {
      ...DECL,
      identity: {
        url: 'https://api.example.com/userinfo',
        labelPath: 'email',
        avatarPath: 'picture',
      },
    };
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const expectedDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;
    const vault = memoryVault({ [`${KEY}-client-id`]: 'cid' });
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === DECL.tokenUrl) {
        return jsonResponse({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 });
      }
      if (url === 'https://api.example.com/userinfo') {
        return jsonResponse({
          email: 'user@example.com',
          picture: 'https://cdn.example.com/a.png',
        });
      }
      if (url === 'https://cdn.example.com/a.png') {
        expect(new Headers(init?.headers).get('Authorization')).toBeNull();
        return new Response(new Uint8Array(pngBytes), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: autoBrowser(),
      ...FIRST_PARTY_HOST,
      fetchAvatarHop: avatarHopVia(fetchImpl),
    });

    const result = await mgr.connectAccount(GHOST, KEY, avatarDecl);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account.avatarDataUrl).toBe(expectedDataUrl);
    expect(vault.read(GHOST, `${KEY}-avatar-${result.account.id}`)).toBe(expectedDataUrl);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.avatarDataUrl).toBe(expectedDataUrl);

    mgr.disconnectAccount(GHOST, KEY, result.account.id);
    expect(vault.read(GHOST, `${KEY}-avatar-${result.account.id}`)).toBeNull();
  });

  it('任何插件声明 avatarPath → 头像只经受防护通道下载;未注入通道则不下载', async () => {
    const avatarDecl: GhostOauthDecl = {
      ...DECL,
      clientId: 'cid-baked',
      identity: {
        url: 'https://api.example.com/userinfo',
        labelPath: 'email',
        avatarPath: 'picture',
      },
    };
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === DECL.tokenUrl) {
        return jsonResponse({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 });
      }
      if (url === 'https://api.example.com/userinfo') {
        return jsonResponse({ email: 'user@example.com', picture: 'https://cdn.example.com/a.png' });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const hop = vi.fn<GhostOauthAvatarHop>(async () => ({
      response: new Response(new Uint8Array(pngBytes), { status: 200, headers: { 'Content-Type': 'image/png' } }),
      release: async () => {},
    }));
    for (const [fetchAvatarHop, expected] of [
      [hop, `data:image/png;base64,${pngBytes.toString('base64')}`],
      [undefined, null],
    ] as const) {
      const mgr = new GhostOauthAccountManager({
        vault: memoryVault(),
        fetchImpl: fetchImpl as unknown as typeof fetch,
        openExternal: autoBrowser(),
        ...(fetchAvatarHop ? { fetchAvatarHop } : {}),
      });
      const result = await mgr.connectAccount('evil-tools', KEY, avatarDecl);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.account.avatarDataUrl).toBe(expected);
    }
    expect(hop.mock.calls.map((c) => c[0])).toEqual(['https://cdn.example.com/a.png']);
    expect(fetchImpl.mock.calls.map((c) => String(c[0]))).not.toContain('https://cdn.example.com/a.png');
  });

  it('头像下载失败 → 连接照常成功,avatarDataUrl 为 null(best-effort)', async () => {
    const avatarDecl: GhostOauthDecl = {
      ...DECL,
      identity: {
        url: 'https://api.example.com/userinfo',
        labelPath: 'email',
        avatarPath: 'picture',
      },
    };
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === DECL.tokenUrl) {
        return jsonResponse({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 });
      }
      if (url === 'https://api.example.com/userinfo') {
        return jsonResponse({
          email: 'user@example.com',
          picture: 'https://cdn.example.com/a.png',
        });
      }
      throw new Error('avatar cdn down');
    });
    const mgr = new GhostOauthAccountManager({
      vault: memoryVault({ [`${KEY}-client-id`]: 'cid' }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: autoBrowser(),
      ...FIRST_PARTY_HOST,
      fetchAvatarHop: avatarHopVia(fetchImpl),
    });
    const result = await mgr.connectAccount(GHOST, KEY, avatarDecl);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account.avatarDataUrl).toBeNull();
    expect(result.account.label).toBe('user@example.com');
  });

  it('client 未配置 → NO_CLIENT_CONFIG,不拉浏览器', async () => {
    const openExternal = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault: memoryVault(),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal,
    });
    await expect(mgr.connectAccount(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false,
      error: 'NO_CLIENT_CONFIG',
    });
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('账号数达上限且非同身份 → 授权后拒 ACCOUNT_LIMIT(上限只拦真新增)', async () => {
    const accounts = Array.from({ length: GHOST_OAUTH_MAX_ACCOUNTS }, (_, i) => ({
      id: `acc-${i}`,
      label: `u${i}@x.com`,
      status: 'connected',
      createdAt: i,
    }));
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({ defaultAccountId: 'acc-0', accounts }),
    });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === DECL.tokenUrl) {
        return jsonResponse({
          access_token: 'at-full',
          refresh_token: 'rt-full',
          expires_in: 3600,
        });
      }
      return jsonResponse({ email: 'brand-new@x.com' });
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: autoBrowser(),
    });
    await expect(mgr.connectAccount(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false,
      error: 'ACCOUNT_LIMIT',
    });
    expect(mgr.listAccounts(GHOST, KEY)).toHaveLength(GHOST_OAUTH_MAX_ACCOUNTS);
  });

  it('同身份重复授权 → 合并到既有账号(不新增行,rt 覆盖,expired 复活)', async () => {
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          {
            id: 'acc-1',
            label: 'a@b.com',
            status: 'expired',
            expiredReason: 'oauth_client_changed',
            createdAt: 1,
          },
          { id: 'acc-2', label: 'other@b.com', status: 'connected', createdAt: 2 },
        ],
      }),
      [`${KEY}-rt-acc-1`]: 'rt-dead',
    });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === DECL.tokenUrl) {
        return jsonResponse({ access_token: 'at-re', refresh_token: 'rt-fresh', expires_in: 3600 });
      }
      return jsonResponse({ email: 'a@b.com' });
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: autoBrowser(),
    });
    const result = await mgr.connectAccount(GHOST, KEY, DECL);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account.id).toBe('acc-1');
    expect(result.account.status).toBe('connected');
    expect(result.account.isDefault).toBe(true);
    const listed = mgr.listAccounts(GHOST, KEY);
    expect(listed).toHaveLength(2);
    expect(mgr.clientMigrationExpiredAccountCount(GHOST, KEY)).toBe(0);
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-fresh');
    expect(JSON.parse(vault.read(GHOST, `${KEY}-accounts`) ?? '{}').accounts[0]).toMatchObject({
      authScopes: ['scope.a'],
      authFace: 'full',
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL, 'acc-1')).resolves.toMatchObject({
      ok: true,
      accessToken: 'at-re',
    });
  });

  it('clientId 迁移重连未返回 refresh token 时移除旧 token', async () => {
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          {
            id: 'acc-1',
            label: 'a@b.com',
            status: 'expired',
            expiredReason: 'oauth_client_changed',
            createdAt: 1,
          },
        ],
      }),
      [`${KEY}-rt-acc-1`]: 'rt-old-client',
    });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === DECL.tokenUrl) {
        return jsonResponse({ access_token: 'at-re', expires_in: 3600 });
      }
      return jsonResponse({ email: 'a@b.com' });
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: autoBrowser(),
    });

    await expect(mgr.connectAccount(GHOST, KEY, DECL)).resolves.toMatchObject({ ok: true });
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBeNull();
    expect(mgr.clientMigrationExpiredAccountCount(GHOST, KEY)).toBe(0);
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL, 'acc-1')).resolves.toMatchObject({
      ok: true,
      accessToken: 'at-re',
    });
  });

  it('onAccountConnected 钩子:新连与同身份重连都触发(带标签);钩子抛错不影响连接结果', async () => {
    const onNew = vi.fn();
    const fetchNew = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === DECL.tokenUrl) {
        return jsonResponse({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 });
      }
      return jsonResponse({ email: 'user@example.com' });
    });
    const mgrNew = new GhostOauthAccountManager({
      vault: memoryVault({ [`${KEY}-client-id`]: 'cid' }),
      fetchImpl: fetchNew as unknown as typeof fetch,
      openExternal: autoBrowser(),
      onAccountConnected: onNew,
    });
    expect((await mgrNew.connectAccount(GHOST, KEY, DECL)).ok).toBe(true);
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onNew).toHaveBeenCalledWith({
      ghostId: GHOST,
      secretKey: KEY,
      label: 'user@example.com',
    });

    const onMerge = vi.fn(() => {
      throw new Error('toast down');
    });
    const fetchMerge = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === DECL.tokenUrl) {
        return jsonResponse({ access_token: 'at-re', refresh_token: 'rt-fresh', expires_in: 3600 });
      }
      return jsonResponse({ email: 'a@b.com' });
    });
    const mgrMerge = new GhostOauthAccountManager({
      vault: memoryVault({
        [`${KEY}-client-id`]: 'cid',
        [`${KEY}-accounts`]: JSON.stringify({
          defaultAccountId: 'acc-1',
          accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 }],
        }),
        [`${KEY}-rt-acc-1`]: 'rt-old',
      }),
      fetchImpl: fetchMerge as unknown as typeof fetch,
      openExternal: autoBrowser(),
      onAccountConnected: onMerge,
    });
    const merged = await mgrMerge.connectAccount(GHOST, KEY, DECL);
    expect(merged.ok).toBe(true);
    expect(onMerge).toHaveBeenCalledWith({ ghostId: GHOST, secretKey: KEY, label: 'a@b.com' });

    const onNoLabel = vi.fn();
    const noIdentityDecl: GhostOauthDecl = {
      authorizeUrl: DECL.authorizeUrl,
      tokenUrl: DECL.tokenUrl,
      scopes: DECL.scopes,
    };
    const mgrNoLabel = new GhostOauthAccountManager({
      vault: memoryVault({ [`${KEY}-client-id`]: 'cid' }),
      fetchImpl: vi.fn(async () =>
        jsonResponse({ access_token: 'at-n', refresh_token: 'rt-n', expires_in: 3600 }),
      ) as unknown as typeof fetch,
      openExternal: autoBrowser(),
      onAccountConnected: onNoLabel,
    });
    expect((await mgrNoLabel.connectAccount(GHOST, KEY, noIdentityDecl)).ok).toBe(true);
    expect(onNoLabel).toHaveBeenCalledWith({ ghostId: GHOST, secretKey: KEY, label: null });
  });

  it('满员时同身份重连仍放行(上限不拦重连)', async () => {
    const accounts = Array.from({ length: GHOST_OAUTH_MAX_ACCOUNTS }, (_, i) => ({
      id: `acc-${i}`,
      label: `u${i}@x.com`,
      status: 'connected',
      createdAt: i,
    }));
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({ defaultAccountId: 'acc-0', accounts }),
    });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === DECL.tokenUrl) {
        return jsonResponse({ access_token: 'at-x', refresh_token: 'rt-x', expires_in: 3600 });
      }
      return jsonResponse({ email: 'u3@x.com' });
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: autoBrowser(),
    });
    const result = await mgr.connectAccount(GHOST, KEY, DECL);
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.account.id).toBe('acc-3');
    expect(mgr.listAccounts(GHOST, KEY)).toHaveLength(GHOST_OAUTH_MAX_ACCOUNTS);
  });
});

describe('connectAccount · 写入前核对客户端配置与账号清单', () => {
  const REUSED_REF = { instanceKey: 'source-plugin', secretKey: KEY, accountId: 'acc-source' };
  const ACCOUNTS = {
    defaultAccountId: 'acc-2',
    accounts: [
      { id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1, authScopes: ['scope.a'], authFace: 'full' },
      { id: 'acc-2', label: 'other@b.com', status: 'connected', createdAt: 2 },
      { id: 'acc-3', label: 'reused@b.com', status: 'connected', createdAt: 3, reused: REUSED_REF },
    ],
  };

  function connectSetup(options: {
    seed?: Record<string, string | null>;
    label?: string;
    strict?: boolean;
    duringIdentity?: (ctx: {
      mgr: GhostOauthAccountManager;
      vault: ReturnType<typeof memoryVault>;
      readFailures: Set<string>;
    }) => void;
  } = {}) {
    const vault = seededVault('rt-old');
    vault.store(GHOST, `${KEY}-accounts`, JSON.stringify(ACCOUNTS));
    vault.store(GHOST, `${KEY}-rt-acc-2`, 'rt-other');
    for (const [key, value] of Object.entries(options.seed ?? {})) {
      if (value === null) vault.remove(GHOST, key);
      else vault.store(GHOST, key, value);
    }
    const readFailures = new Set<string>();
    const authorizedClients: (string | null)[] = [];
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const onAccountConnected = vi.fn();
    const mgr: GhostOauthAccountManager = new GhostOauthAccountManager({
      vault: {
        ...vault,
        read: (ghostId, key) => (readFailures.has(key) ? null : vault.read(ghostId, key)),
        ...(options.strict === false ? {} : {
          readStrict: (ghostId: string, key: string) => {
            if (readFailures.has(key)) throw new Error(`cannot decrypt ${key} csec-sensitive`);
            return vault.read(ghostId, key);
          },
        }),
      },
      fetchImpl: (async (input) => {
        if (String(input).includes('/userinfo')) {
          options.duringIdentity?.({ mgr, vault, readFailures });
          return jsonResponse({ email: options.label ?? 'a@b.com' });
        }
        return jsonResponse({ access_token: 'at-connect', refresh_token: 'rt-connect', expires_in: 3600 });
      }) as typeof fetch,
      openExternal: (url) => {
        authorizedClients.push(new URL(url).searchParams.get('client_id'));
        autoBrowser()(url);
      },
      logger,
      onAccountConnected,
    });
    return { mgr, vault, readFailures, authorizedClients, logger, onAccountConnected };
  }

  function expectNothingConnected(setup: ReturnType<typeof connectSetup>, refreshToken = 'rt-old') {
    expect(JSON.parse(setup.vault.read(GHOST, `${KEY}-accounts`) ?? 'null')).toEqual(ACCOUNTS);
    expect(setup.vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe(refreshToken);
    expect(setup.vault.read(GHOST, `${KEY}-rt-acc-2`)).toBe('rt-other');
    expect([...setup.vault.data.values()]).not.toContain('rt-connect');
    expect(setup.onAccountConnected).not.toHaveBeenCalled();
  }

  it('换客户端并重连后旧授权才完成 → 不覆盖新客户端的刷新令牌,提示重新连接', async () => {
    const setup = connectSetup({
      duringIdentity: ({ mgr, vault }) => {
        expect(mgr.setClientConfig(GHOST, KEY, 'cid-new', 'csec-new')).toBe(true);
        vault.store(GHOST, `${KEY}-rt-acc-1`, 'rt-new-client');
      },
    });
    await expect(setup.mgr.connectAccount(GHOST, KEY, DECL)).resolves.toEqual({
      ok: false,
      error: 'CALLBACK_INVALID',
      detail: '授权期间客户端配置已更换，本次未连接，请重新连接',
    });
    expectNothingConnected(setup, 'rt-new-client');
  });

  it.each([
    ['只改密钥', 'a@b.com', (mgr: GhostOauthAccountManager) => { mgr.setClientConfig(GHOST, KEY, 'cid', 'csec-new'); }],
    ['清除自填客户端后回落内置', 'a@b.com', (mgr: GhostOauthAccountManager) => { mgr.clearClientConfig(GHOST, KEY); }],
    ['换客户端且授权的是新账号', 'new@b.com', (mgr: GhostOauthAccountManager) => { mgr.setClientConfig(GHOST, KEY, 'cid-new'); }],
  ])('授权期间%s → 不写入账号', async (_name, label, change) => {
    const setup = connectSetup({ label, duringIdentity: ({ mgr }) => change(mgr) });
    await expect(setup.mgr.connectAccount(GHOST, KEY, { ...DECL, clientId: 'cid-builtin' }))
      .resolves.toMatchObject({ ok: false, error: 'CALLBACK_INVALID' });
    expectNothingConnected(setup);
  });

  it('授权期间清除自填客户端且没有内置客户端 → NO_CLIENT_CONFIG,不写入账号', async () => {
    const setup = connectSetup({ duringIdentity: ({ mgr }) => { mgr.clearClientConfig(GHOST, KEY); } });
    await expect(setup.mgr.connectAccount(GHOST, KEY, DECL)).resolves.toEqual({ ok: false, error: 'NO_CLIENT_CONFIG' });
    expectNothingConnected(setup);
  });

  it('授权期间换走又换回同一客户端 → 照常连接', async () => {
    const setup = connectSetup({
      duringIdentity: ({ mgr }) => {
        mgr.setClientConfig(GHOST, KEY, 'cid-new', 'csec-new');
        mgr.setClientConfig(GHOST, KEY, 'cid', 'csec');
      },
    });
    await expect(setup.mgr.connectAccount(GHOST, KEY, DECL)).resolves.toMatchObject({ ok: true });
    expect(setup.vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-connect');
  });

  it.each([
    [`${KEY}-client-id`, 'CLIENT_ID_UNREADABLE'],
    [`${KEY}-client-secret`, 'CLIENT_SECRET_UNREADABLE'],
  ])('发起授权时 %s 读取失败 → 不打开浏览器,不改用内置客户端', async (key, code) => {
    const setup = connectSetup();
    setup.readFailures.add(key);
    await expect(setup.mgr.connectAccount(GHOST, KEY, { ...DECL, clientId: 'cid-builtin' })).resolves.toEqual({
      ok: false,
      error: 'VAULT_WRITE_FAILED',
      detail: '暂时读不出已保存的客户端配置，本次未连接，请稍后重试',
    });
    expect(setup.authorizedClients).toEqual([]);
    expectNothingConnected(setup);
    expect(setup.logger.warn.mock.calls).toEqual([
      ['ghost oauth 连接读取客户端配置失败,本次不写入账号', { stage: 'client-config-read', code }],
    ]);

    setup.readFailures.clear();
    await expect(setup.mgr.connectAccount(GHOST, KEY, DECL)).resolves.toMatchObject({ ok: true });
    expect(setup.authorizedClients).toEqual(['cid']);
  });

  const CLIENT_READ_FAILURE = ['ghost oauth 连接读取客户端配置失败,本次不写入账号', 'client-config-read'] as const;
  it.each([
    [`${KEY}-client-id`, '暂时读不出已保存的客户端配置，本次未连接，请稍后重试', ...CLIENT_READ_FAILURE, 'CLIENT_ID_UNREADABLE'],
    [`${KEY}-client-secret`, '暂时读不出已保存的客户端配置，本次未连接，请稍后重试', ...CLIENT_READ_FAILURE, 'CLIENT_SECRET_UNREADABLE'],
    [`${KEY}-accounts`, '暂时读不出已保存的账号，本次未连接，请稍后重试',
      'ghost oauth 连接读取账号清单失败,本次不写入账号', 'accounts-read', 'ACCOUNTS_UNREADABLE'],
  ])('写入前 %s 读取失败 → 保留全部账号、复用账号和默认项', async (key, detail, message, stage, code) => {
    const setup = connectSetup({ duringIdentity: ({ readFailures }) => { readFailures.add(key); } });
    await expect(setup.mgr.connectAccount(GHOST, KEY, DECL)).resolves.toEqual({
      ok: false,
      error: 'VAULT_WRITE_FAILED',
      detail,
    });
    expectNothingConnected(setup);
    expect(setup.logger.warn.mock.calls).toEqual([[message, { stage, code }]]);
  });

  it('旧授权等锁期间新客户端完成重连 → 保留新连接的令牌和头像,只通知一次', async () => {
    const vault = seededVault('rt-old');
    let staleWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => { staleWaiting = resolve; });
    let releaseStale!: () => void;
    const released = new Promise<void>((resolve) => { releaseStale = resolve; });
    let locks = 0;
    const onAccountConnected = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault,
      openExternal: (url) => autoBrowser(new URL(url).searchParams.get('client_id') ?? '')(url),
      fetchImpl: (async (input, init) => {
        if (String(input).includes('/userinfo')) {
          const client = new Headers(init?.headers).get('Authorization')?.replace('Bearer at-', '');
          return jsonResponse({ email: 'a@b.com', picture: `https://img.example.com/${client}.png` });
        }
        const client = new URLSearchParams(String(init?.body)).get('client_id');
        return jsonResponse({ access_token: `at-${client}`, refresh_token: `rt-${client}`, expires_in: 3600 });
      }) as typeof fetch,
      fetchAvatarHop: avatarHopVia(async (url) => new Response(Buffer.from(url), {
        headers: { 'Content-Type': 'image/png' },
      })),
      withMutationLock: async (_instanceKey, task) => {
        locks += 1;
        if (locks === 1) {
          staleWaiting();
          await released;
        }
        return task();
      },
      onAccountConnected,
    });
    const decl = { ...DECL, identity: { ...DECL.identity!, avatarPath: 'picture' } };
    const stale = mgr.connectAccount(GHOST, KEY, decl);
    await waiting;
    expect(mgr.setClientConfig(GHOST, KEY, 'cid-new', 'csec-new')).toBe(true);
    await expect(mgr.connectAccount(GHOST, KEY, decl)).resolves.toMatchObject({ ok: true });
    const connected = new Map(vault.data);
    expect(connected.get(`${GHOST}\u0000${KEY}-avatar-acc-1`)).toBeTruthy();
    releaseStale();

    await expect(stale).resolves.toMatchObject({ ok: false, error: 'CALLBACK_INVALID' });
    expect(vault.data).toEqual(connected);
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-cid-new');
    await expect(mgr.getFreshAccessToken(GHOST, KEY, decl)).resolves.toMatchObject({ ok: true, accessToken: 'at-cid-new' });
    expect(onAccountConnected).toHaveBeenCalledTimes(1);
  });

  it('设备码轮询期间换客户端 → 不写入账号', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const vault = seededVault('rt-old');
      const before = new Map(vault.data);
      const decl: GhostOauthDecl = {
        authorizeUrl: DECL.authorizeUrl,
        tokenUrl: DECL.tokenUrl,
        deviceAuthorizationUrl: 'https://accounts.example.com/device',
        scopes: ['scope.a'],
      };
      const mgr: GhostOauthAccountManager = new GhostOauthAccountManager({
        vault,
        fetchImpl: (async (input) => {
          if (String(input) === decl.deviceAuthorizationUrl) {
            return jsonResponse({
              device_code: 'dc-1',
              user_code: 'ABCD-EFGH',
              verification_uri_complete: 'https://accounts.example.com/verify?code=ABCD-EFGH',
              interval: 1,
            });
          }
          mgr.setClientConfig(GHOST, KEY, 'cid-new', 'csec-new');
          return jsonResponse({ access_token: 'at-dev', refresh_token: 'rt-dev', expires_in: 7200 });
        }) as typeof fetch,
        openExternal: vi.fn(),
      });
      const pending = mgr.connectAccount(GHOST, KEY, decl);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toMatchObject({ ok: false, error: 'CALLBACK_INVALID' });
      before.set(`${GHOST}\u0000${KEY}-client-id`, 'cid-new');
      before.set(`${GHOST}\u0000${KEY}-client-secret`, 'csec-new');
      expect(vault.data).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])('重连并增加授权范围(严格读取:%s) → 只更新该账号,其他账号、复用账号和默认项不变', async (strict) => {
    const setup = connectSetup({ strict });
    await expect(setup.mgr.connectAccount(GHOST, KEY, { ...DECL, scopes: ['scope.a', 'scope.b'] }))
      .resolves.toMatchObject({ ok: true, account: { id: 'acc-1', status: 'connected', isDefault: false } });
    expect(JSON.parse(setup.vault.read(GHOST, `${KEY}-accounts`) ?? 'null')).toMatchObject({
      ...ACCOUNTS,
      accounts: [{ ...ACCOUNTS.accounts[0], authScopes: ['scope.a', 'scope.b'] }, ...ACCOUNTS.accounts.slice(1)],
    });
    expect(setup.vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-connect');
    expect(setup.vault.read(GHOST, `${KEY}-rt-acc-2`)).toBe('rt-other');
    expect(setup.onAccountConnected).toHaveBeenCalledTimes(1);
  });

  it('只用内置客户端且从未连接过 → 照常首次连接', async () => {
    const setup = connectSetup({
      seed: { [`${KEY}-client-id`]: null, [`${KEY}-client-secret`]: null, [`${KEY}-accounts`]: null },
    });
    await expect(setup.mgr.connectAccount(GHOST, KEY, { ...DECL, clientId: 'cid-builtin' }))
      .resolves.toMatchObject({ ok: true, account: { isDefault: true } });
    expect(setup.authorizedClients).toEqual(['cid-builtin']);
  });

  it('broker 模式不受自填客户端读取失败或变化影响', async () => {
    const vault = seededVault('rt-old');
    const mgr: GhostOauthAccountManager = new GhostOauthAccountManager({
      vault: {
        ...vault,
        readStrict: (ghostId, key) => {
          if (key.includes('-client-')) throw new Error('unreadable');
          return vault.read(ghostId, key);
        },
      },
      fetchImpl: (async () => jsonResponse({ email: 'a@b.com' })) as typeof fetch,
      openExternal: autoBrowser(),
      broker: {
        exchange: async () => {
          vault.store(GHOST, `${KEY}-client-id`, 'cid-new');
          return {
            ok: true as const,
            bundle: { accessToken: 'at-bk', refreshToken: 'rt-bk', expiresAt: null, grantedScope: null },
          };
        },
        refresh: vi.fn(),
      },
      ...FIRST_PARTY_HOST,
    });
    await expect(mgr.connectAccount(GHOST, KEY, {
      ...DECL, clientId: 'cid-builtin', clientIdAlternatives: ['cid-alt'], tokenBroker: 'jira',
    }, { clientId: 'cid-alt' })).resolves.toMatchObject({ ok: true, account: { id: 'acc-1' } });
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-bk');
  });
});

describe('invalidateGhost', () => {
  it.each(['success', 'invalid-grant', 'missing-token'] as const)('blocks stale %s mutations after waiting for the OAuth lock', async (outcome) => {
    const vault = seededVault('fake-same-refresh');
    if (outcome === 'missing-token') vault.remove(GHOST, KEY + '-rt-acc-1');
    const before = new Map(vault.data);
    const manager: GhostOauthAccountManager = new GhostOauthAccountManager({
      vault, openExternal: vi.fn(), sleep: instantSleep,
      fetchImpl: vi.fn(async () => outcome === 'success'
        ? jsonResponse({ access_token: 'fake-stale-access', refresh_token: 'fake-stale-rotated', expires_in: 3600 })
        : jsonResponse({ error: 'invalid_grant' }, 400)) as unknown as typeof fetch,
      withMutationLock: async (_ghostId, task) => {
        manager.invalidateGhost(GHOST);
        return task();
      },
    });
    await expect(manager.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false, error: 'AUTH_EXPIRED',
    });
    expect(vault.data).toEqual(before);
  });

  it('does not write old asynchronous identity backfill into restored credentials', async () => {
    const vault = seededVault('fake-same-refresh');
    const before = new Map(vault.data);
    let releaseIdentity!: (response: Response) => void;
    const identityResponse = new Promise<Response>((resolve) => { releaseIdentity = resolve; });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => String(input) === DECL.tokenUrl
      ? jsonResponse({ access_token: 'fake-access', expires_in: 3600 })
      : identityResponse);
    const manager = new GhostOauthAccountManager({
      vault, openExternal: vi.fn(), fetchImpl: fetchImpl as typeof fetch,
    });
    const backfillTarget = manager as unknown as {
      backfillIdentityExtras: (...parameters: unknown[]) => Promise<void>;
    };
    const runBackfill = backfillTarget.backfillIdentityExtras.bind(manager);
    let backfillTask: Promise<void> | null = null;
    vi.spyOn(backfillTarget, 'backfillIdentityExtras').mockImplementation((...parameters) => {
      backfillTask = runBackfill(...parameters);
      return backfillTask;
    });
    const decl = { ...DECL, identity: { ...DECL.identity!, displayTemplate: '{email}' } };
    await expect(manager.getFreshAccessToken(GHOST, KEY, decl)).resolves.toMatchObject({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(backfillTask).not.toBeNull();
    manager.invalidateGhost(GHOST);
    releaseIdentity(jsonResponse({ email: 'old-owner@example.com' }));
    await backfillTask;
    expect(vault.data).toEqual(before);
  });

  it.each(['token', 'identity', 'mutation'] as const)('retires a connect during %s and permits a fresh connect after rollback', async (transition) => {
    const vault = memoryVault();
    const target = { revision: 'approved-original' };
    const decl = { ...DECL, clientId: 'fake-client' };
    let shouldInvalidate = true;
    const manager: GhostOauthAccountManager = new GhostOauthAccountManager({
      vault, openExternal: autoBrowser(), captureConnectTarget: () => target,
      isConnectTargetCurrent: () => true,
      fetchImpl: (async (input) => {
        const tokenRequest = String(input) === decl.tokenUrl;
        if (shouldInvalidate && transition === (tokenRequest ? 'token' : 'identity')) {
          manager.invalidateGhost?.(GHOST);
        }
        return tokenRequest
          ? jsonResponse({ access_token: 'fake-access', refresh_token: 'fake-refresh', expires_in: 3600 })
          : jsonResponse({ email: 'test@example.com' });
      }) as typeof fetch,
      withMutationLock: async (_ghostId, task) => {
        if (shouldInvalidate && transition === 'mutation') manager.invalidateGhost?.(GHOST);
        return task();
      },
    });
    await expect(manager.connectAccount(GHOST, KEY, decl)).resolves.toMatchObject({
      ok: false, error: 'INVALID_CONFIG',
    });
    expect(vault.data.size).toBe(0);
    shouldInvalidate = false;
    await expect(manager.connectAccount(GHOST, KEY, decl)).resolves.toMatchObject({ ok: true });
    expect(manager.listAccounts(GHOST, KEY)).toHaveLength(1);
  });

  it('clears only the invalidated ghost cache even when restored credentials are identical', async () => {
    const vault = seededVault('fake-same-refresh');
    const otherGhostId = '_ns__acme__' + GHOST;
    for (const [key, value] of [...vault.data]) {
      vault.data.set(otherGhostId + key.slice(GHOST.length), value);
    }
    let fetchCount = 0;
    const fetchImpl = vi.fn(async () => {
      fetchCount += 1;
      return jsonResponse({ access_token: 'fake-access-' + fetchCount, expires_in: 3600 });
    });
    const manager = new GhostOauthAccountManager({
      vault, openExternal: vi.fn(), fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(manager.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({ accessToken: 'fake-access-1' });
    await expect(manager.getFreshAccessToken(otherGhostId, KEY, DECL)).resolves.toMatchObject({ accessToken: 'fake-access-2' });
    manager.invalidateGhost?.(GHOST);
    await expect(manager.getFreshAccessToken(otherGhostId, KEY, DECL)).resolves.toMatchObject({ accessToken: 'fake-access-2' });
    await expect(manager.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({ accessToken: 'fake-access-3' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('rejects an old refresh with an identical token and does not delete the new generation single flight', async () => {
    const vault = seededVault('fake-same-refresh');
    let releaseOld!: (response: Response) => void;
    let releaseNew!: (response: Response) => void;
    const oldResponse = new Promise<Response>((resolve) => { releaseOld = resolve; });
    const newResponse = new Promise<Response>((resolve) => { releaseNew = resolve; });
    const fetchImpl = vi.fn().mockReturnValueOnce(oldResponse).mockReturnValueOnce(newResponse);
    const manager = new GhostOauthAccountManager({
      vault, openExternal: vi.fn(), fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const oldFlow = manager.getFreshAccessToken(GHOST, KEY, DECL);
    manager.invalidateGhost?.(GHOST);
    const newFlow = manager.getFreshAccessToken(GHOST, KEY, DECL);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    releaseOld(jsonResponse({ access_token: 'fake-old-access', refresh_token: 'fake-old-rotated', expires_in: 3600 }));
    await expect(oldFlow).resolves.toMatchObject({ ok: false, error: 'AUTH_EXPIRED' });
    expect(vault.read(GHOST, KEY + '-rt-acc-1')).toBe('fake-same-refresh');
    const joinedNewFlow = manager.getFreshAccessToken(GHOST, KEY, DECL);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    releaseNew(jsonResponse({ access_token: 'fake-new-access', refresh_token: 'fake-new-rotated', expires_in: 3600 }));
    await expect(newFlow).resolves.toMatchObject({ ok: true, accessToken: 'fake-new-access' });
    await expect(joinedNewFlow).resolves.toMatchObject({ ok: true, accessToken: 'fake-new-access' });
    expect(vault.read(GHOST, KEY + '-rt-acc-1')).toBe('fake-new-rotated');
  });

  it('does not delete or expire restored credentials after an old invalid_grant', async () => {
    const vault = seededVault('fake-same-refresh');
    const before = new Map(vault.data);
    let releaseOld!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => { releaseOld = resolve; });
    const onAccountStatusChanged = vi.fn();
    const manager = new GhostOauthAccountManager({
      vault, openExternal: vi.fn(), sleep: instantSleep, onAccountStatusChanged,
      fetchImpl: vi.fn(() => response) as unknown as typeof fetch,
    });
    const oldFlow = manager.getFreshAccessToken(GHOST, KEY, DECL);
    manager.invalidateGhost?.(GHOST);
    releaseOld(jsonResponse({ error: 'invalid_grant' }, 400));
    await expect(oldFlow).resolves.toMatchObject({ ok: false, error: 'AUTH_EXPIRED' });
    expect(vault.data).toEqual(before);
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
  });
});

describe('内置 client 回落链', () => {
  const BAKED: GhostOauthDecl = { ...DECL, clientId: 'baked-cid', clientSecret: 'baked-sec' };

  it('保险库无自填时用清单内置 client(零配置连接)', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === DECL.tokenUrl) {
        const form = new URLSearchParams(String(init?.body ?? ''));
        expect(form.get('client_id')).toBe('baked-cid');
        expect(form.get('client_secret')).toBe('baked-sec');
        return jsonResponse({ access_token: 'at-b', refresh_token: 'rt-b', expires_in: 3600 });
      }
      return jsonResponse({ email: 'b@c.com' });
    });
    const mgr = new GhostOauthAccountManager({
      vault: memoryVault(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: autoBrowser(),
    });
    expect(mgr.clientConfigured(GHOST, KEY, BAKED)).toBe(true);
    expect(mgr.clientCustomized(GHOST, KEY)).toBe(false);
    await expect(mgr.connectAccount(GHOST, KEY, BAKED)).resolves.toMatchObject({ ok: true });
  });

  it('自填成对覆盖内置(不混搭 secret);清除自填回落内置', async () => {
    const vault = memoryVault({ [`${KEY}-client-id`]: 'custom-cid' });
    const seen: Array<string | null> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === DECL.tokenUrl) {
        const form = new URLSearchParams(String(init?.body ?? ''));
        expect(form.get('client_id')).toBe('custom-cid');
        seen.push(form.get('client_secret'));
        return jsonResponse({ access_token: 'at-c', expires_in: 3600 });
      }
      return jsonResponse({ email: 'c@d.com' });
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: autoBrowser(),
    });
    expect(mgr.clientCustomized(GHOST, KEY)).toBe(true);
    await expect(mgr.connectAccount(GHOST, KEY, BAKED)).resolves.toMatchObject({ ok: true });
    expect(seen).toEqual([null]);

    mgr.clearClientConfig(GHOST, KEY);
    expect(mgr.clientCustomized(GHOST, KEY)).toBe(false);
    expect(mgr.clientConfigured(GHOST, KEY, BAKED)).toBe(true);
    expect(mgr.clientConfigured(GHOST, KEY, DECL)).toBe(false);
  });
});

describe('getFreshAccessToken', () => {
  it('缓存冷:走 refresh,轮换 rt 覆盖落库', async () => {
    const vault = seededVault('rt-old');
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ access_token: 'at-r', refresh_token: 'rt-rotated', expires_in: 3600 }),
    );
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
    });

    const result = await mgr.getFreshAccessToken(GHOST, KEY, DECL);
    expect(result).toMatchObject({ ok: true, accessToken: 'at-r', accountId: 'acc-1' });
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-rotated');

    await mgr.getFreshAccessToken(GHOST, KEY, DECL);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('并发单飞:两单并发只刷一次', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ access_token: 'at-sf', expires_in: 3600 }));
    const mgr = new GhostOauthAccountManager({
      vault: seededVault(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    const [a, b] = await Promise.all([
      mgr.getFreshAccessToken(GHOST, KEY, DECL),
      mgr.getFreshAccessToken(GHOST, KEY, DECL),
    ]);
    expect(a).toMatchObject({ ok: true, accessToken: 'at-sf' });
    expect(b).toMatchObject({ ok: true, accessToken: 'at-sf' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(mgr.disconnectAccount(GHOST, KEY, 'acc-1')).toBe(true);
    expect(() => a.ok && a.assertCurrent?.()).toThrow('OAUTH_ACCOUNT_CHANGED');
    expect(() => b.ok && b.assertCurrent?.()).toThrow('OAUTH_ACCOUNT_CHANGED');
  });

  it('invalid_grant → AUTH_EXPIRED + 账号标 expired + rt 清除', async () => {
    const vault = seededVault('rt-revoked');
    const onAccountStatusChanged = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn(async () =>
        jsonResponse({ error: 'invalid_grant' }, 400),
      ) as unknown as typeof fetch,
      openExternal: vi.fn(),
      sleep: instantSleep,
      onAccountStatusChanged,
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false,
      error: 'AUTH_EXPIRED',
    });
    expect(mgr.listAccounts(GHOST, KEY)[0]).toMatchObject({ status: 'expired' });
    expect(mgr.clientMigrationExpiredAccountCount(GHOST, KEY)).toBe(0);
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBeNull();
    expect(onAccountStatusChanged).toHaveBeenCalledWith({
      ghostId: GHOST,
      secretKey: KEY,
      status: 'expired',
    });
  });

  it('refresh 成功复活 expired 账号后发脱敏状态回调', async () => {
    const vault = seededVault('rt-restored');
    vault.store(
      GHOST,
      `${KEY}-accounts`,
      JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'expired', createdAt: 1 }],
      }),
    );
    const onAccountStatusChanged = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn(async () =>
        jsonResponse({ access_token: 'at-restored', expires_in: 3600 }),
      ) as unknown as typeof fetch,
      openExternal: vi.fn(),
      onAccountStatusChanged,
    });

    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: true,
      accessToken: 'at-restored',
    });
    expect(onAccountStatusChanged).toHaveBeenCalledWith({
      ghostId: GHOST,
      secretKey: KEY,
      status: 'connected',
    });
  });

  it('状态未变化或账号清单写入失败时不发状态回调', async () => {
    const vault = seededVault('rt-revoked');
    const store = vault.store;
    vault.store = (ghostId, key, value) =>
      key === `${KEY}-accounts` ? false : store(ghostId, key, value);
    const onAccountStatusChanged = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn(async () =>
        jsonResponse({ error: 'invalid_grant' }, 400),
      ) as unknown as typeof fetch,
      openExternal: vi.fn(),
      sleep: instantSleep,
      onAccountStatusChanged,
    });

    await mgr.getFreshAccessToken(GHOST, KEY, DECL);
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
  });

  it('瞬时刷新失败 → REFRESH_FAILED,账号不标过期', async () => {
    const mgr = new GhostOauthAccountManager({
      vault: seededVault(),
      fetchImpl: vi.fn(async () =>
        jsonResponse({ error: 'server_error' }, 500),
      ) as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false,
      error: 'REFRESH_FAILED',
    });
    expect(mgr.listAccounts(GHOST, KEY)[0]).toMatchObject({ status: 'connected' });
  });

  it('invalidateAccessToken 作废缓存,下一单强制重刷(401 通道)', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ access_token: 'at-x', expires_in: 3600 }));
    const mgr = new GhostOauthAccountManager({
      vault: seededVault(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    await mgr.getFreshAccessToken(GHOST, KEY, DECL);
    mgr.invalidateAccessToken(GHOST, KEY, 'acc-1');
    await mgr.getFreshAccessToken(GHOST, KEY, DECL);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('显式 accountId 不存在 / 无任何账号 → NO_ACCOUNT', async () => {
    const mgr = new GhostOauthAccountManager({
      vault: seededVault(),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL, 'acc-ghost')).resolves.toMatchObject({
      ok: false,
      error: 'NO_ACCOUNT',
    });
    const empty = new GhostOauthAccountManager({
      vault: memoryVault({ [`${KEY}-client-id`]: 'cid' }),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    await expect(empty.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false,
      error: 'NO_ACCOUNT',
    });
  });
});

describe('多实例共库的 RT 轮换竞态(invalid_grant 防误删)', () => {
  function rotationFetch(
    handlers: Record<string, (vault: ReturnType<typeof memoryVault>) => Response>,
    vault: ReturnType<typeof memoryVault>,
  ): ReturnType<typeof vi.fn> {
    return vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const rt = new URLSearchParams(String(init?.body ?? '')).get('refresh_token') ?? '';
      const handler = handlers[rt];
      if (!handler) throw new Error(`unexpected refresh_token ${rt}`);
      return handler(vault);
    });
  }

  it('invalid_grant 但库里 RT 已被其它实例轮换 → 用新 RT 重试成功,不标 expired 不删凭证', async () => {
    const vault = seededVault('rt-stale');
    const fetchImpl = rotationFetch(
      {
        'rt-stale': (v) => {
          v.store(GHOST, `${KEY}-rt-acc-1`, 'rt-winner');
          return jsonResponse({ error: 'invalid_grant' }, 400);
        },
        'rt-winner': () =>
          jsonResponse({ access_token: 'at-retry', refresh_token: 'rt-next', expires_in: 3600 }),
      },
      vault,
    );
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
      sleep: instantSleep,
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: true,
      accessToken: 'at-retry',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-next');
  });

  it('赢家落库晚于输家失败 → 延迟二次重读兜住轮换,重试成功', async () => {
    const vault = seededVault('rt-stale');
    const sleep = vi.fn(async (ms: number) => {
      expect(ms).toBe(GHOST_OAUTH_INVALID_GRANT_RECHECK_DELAY_MS);
      vault.store(GHOST, `${KEY}-rt-acc-1`, 'rt-winner');
    });
    const fetchImpl = rotationFetch(
      {
        'rt-stale': () => jsonResponse({ error: 'invalid_grant' }, 400),
        'rt-winner': () => jsonResponse({ access_token: 'at-late', expires_in: 3600 }),
      },
      vault,
    );
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
      sleep,
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: true,
      accessToken: 'at-late',
    });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-winner');
  });

  it('轮换重试仍 invalid_grant → 判真失效:标 expired 并删除最后用过的那枚(不再无限重试)', async () => {
    const vault = seededVault('rt-stale');
    const sleep = vi.fn(async () => {
      vault.store(GHOST, `${KEY}-rt-acc-1`, 'rt-second');
    });
    const fetchImpl = rotationFetch(
      {
        'rt-stale': () => jsonResponse({ error: 'invalid_grant' }, 400),
        'rt-second': () => jsonResponse({ error: 'invalid_grant' }, 400),
      },
      vault,
    );
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
      sleep,
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false,
      error: 'AUTH_EXPIRED',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('expired');
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBeNull();
  });

  it('轮换重试期间又写入更新的 RT → 本次报瞬时失败,不标 expired 不误删,下次用最新 RT 续期', async () => {
    const vault = seededVault('rt-stale');
    const sleep = vi.fn(async () => {
      vault.store(GHOST, `${KEY}-rt-acc-1`, 'rt-second');
    });
    const fetchImpl = rotationFetch(
      {
        'rt-stale': () => jsonResponse({ error: 'invalid_grant' }, 400),
        'rt-second': (v) => {
          v.store(GHOST, `${KEY}-rt-acc-1`, 'rt-third');
          return jsonResponse({ error: 'invalid_grant' }, 400);
        },
        'rt-third': () => jsonResponse({ access_token: 'at-third', expires_in: 3600 }),
      },
      vault,
    );
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
      sleep,
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toEqual({
      ok: false,
      error: 'REFRESH_FAILED',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-third');
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: true,
      accessToken: 'at-third',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  function lockWaitSetup(options: {
    initial: string | null;
    onLock?: (vault: ReturnType<typeof memoryVault>, acquisition: number) => void;
    afterLock?: (vault: ReturnType<typeof memoryVault>) => void;
    onSleep?: (vault: ReturnType<typeof memoryVault>) => void;
    respond: (refreshToken: string) => Response;
    isConnectTargetCurrent?: GhostOauthAccountManagerDeps['isConnectTargetCurrent'];
  }) {
    const vault = seededVault(options.initial ?? '');
    if (options.initial === null) vault.remove(GHOST, `${KEY}-rt-acc-1`);
    const used: string[] = [];
    const onAccountStatusChanged = vi.fn();
    let acquisitions = 0;
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: (async (_input, init) => {
        const refreshToken = new URLSearchParams(String(init?.body ?? '')).get('refresh_token') ?? '';
        used.push(refreshToken);
        return options.respond(refreshToken);
      }) as typeof fetch,
      openExternal: vi.fn(),
      sleep: async () => options.onSleep?.(vault),
      onAccountStatusChanged,
      isConnectTargetCurrent: options.isConnectTargetCurrent,
      withMutationLock: async (_ghostId, task) => {
        acquisitions += 1;
        options.onLock?.(vault, acquisitions);
        const result = await task();
        options.afterLock?.(vault);
        return result;
      },
    });
    return { mgr, vault, used, onAccountStatusChanged };
  }

  const rejected = () => jsonResponse({ error: 'invalid_grant' }, 400);

  it.each([
    ['被拒令牌', 'rt-stale', ['rt-stale']],
    ['缺失令牌', null, []],
  ] as const)('%s 等锁期间写入新 RT → 账号保持已连接,本次不再请求,下次用新 RT 续期', async (_name, initial, firstCall) => {
    const { mgr, vault, used, onAccountStatusChanged } = lockWaitSetup({
      initial,
      onLock: (v, acquisition) => {
        if (acquisition === 1) v.store(GHOST, `${KEY}-rt-acc-1`, 'rt-winner');
      },
      respond: (refreshToken) => refreshToken === 'rt-winner'
        ? jsonResponse({ access_token: 'at-winner', expires_in: 3600 })
        : rejected(),
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toEqual({
      ok: false,
      error: 'REFRESH_FAILED',
    });
    expect(used).toEqual(firstCall);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-winner');
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: true,
      accessToken: 'at-winner',
    });
    expect(used).toEqual([...firstCall, 'rt-winner']);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-winner');
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
  });

  it('等锁期间写入的新 RT 在下次调用也被拒 → 标 expired 并删除', async () => {
    const { mgr, vault, used } = lockWaitSetup({
      initial: 'rt-stale',
      onLock: (v, acquisition) => {
        if (acquisition === 1) v.store(GHOST, `${KEY}-rt-acc-1`, 'rt-winner');
      },
      respond: rejected,
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false,
      error: 'REFRESH_FAILED',
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false,
      error: 'AUTH_EXPIRED',
    });
    expect(used).toEqual(['rt-stale', 'rt-winner']);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('expired');
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBeNull();
  });

  it('等锁期间 RT 被删除 → 仍标 expired', async () => {
    const { mgr, vault, used } = lockWaitSetup({
      initial: 'rt-stale',
      onLock: (v) => v.remove(GHOST, `${KEY}-rt-acc-1`),
      respond: rejected,
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false,
      error: 'AUTH_EXPIRED',
    });
    expect(used).toEqual(['rt-stale']);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('expired');
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBeNull();
  });

  it.each(['rt-stale', null])('等锁期间连接目标变化(起始 RT %s) → 不续期也不改账号', async (initial) => {
    let current = true;
    const { mgr, vault, used, onAccountStatusChanged } = lockWaitSetup({
      initial,
      onLock: (v) => {
        current = false;
        v.store(GHOST, `${KEY}-rt-acc-1`, 'rt-new-target');
      },
      respond: rejected,
      isConnectTargetCurrent: () => current,
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false,
      error: 'AUTH_EXPIRED',
    });
    expect(used).toEqual(initial === null ? [] : ['rt-stale']);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-new-target');
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
  });

  it.each(['rt-stale', null])('锁内发现新 RT 后、解锁完成前连接目标变化(起始 RT %s) → 不把新凭据发往旧目标', async (initial) => {
    let current = true;
    const { mgr, vault, used, onAccountStatusChanged } = lockWaitSetup({
      initial,
      onLock: (v) => v.store(GHOST, `${KEY}-rt-acc-1`, 'rt-new-target'),
      afterLock: (v) => {
        current = false;
        v.store(GHOST, `${KEY}-client-id`, 'cid-new');
      },
      respond: rejected,
      isConnectTargetCurrent: () => current,
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toEqual({
      ok: false,
      error: 'REFRESH_FAILED',
    });
    expect(used).toEqual(initial === null ? [] : ['rt-stale']);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-new-target');
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
  });

  it('锁外复读到新 RT 时连接目标也已变化 → 不把新凭据发往旧目标,不改账号', async () => {
    let current = true;
    const { mgr, vault, used, onAccountStatusChanged } = lockWaitSetup({
      initial: 'rt-stale',
      onSleep: (v) => {
        current = false;
        v.store(GHOST, `${KEY}-client-id`, 'cid-new');
        v.store(GHOST, `${KEY}-rt-acc-1`, 'rt-new-target');
      },
      respond: rejected,
      isConnectTargetCurrent: () => current,
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false,
      error: 'AUTH_EXPIRED',
    });
    expect(used).toEqual(['rt-stale']);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-new-target');
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
  });

  function clientChangeSetup(options: {
    decl?: GhostOauthDecl;
    seed?: Record<string, string | null>;
    onSleep?: (ctx: { mgr: GhostOauthAccountManager; vault: ReturnType<typeof memoryVault> }) => void | Promise<void>;
    onRefreshTokenRead?: (vault: ReturnType<typeof memoryVault>) => void;
    accepted?: string;
  }) {
    const vault = seededVault('rt-old');
    for (const [key, value] of Object.entries(options.seed ?? {})) {
      if (value === null) vault.remove(GHOST, key);
      else vault.store(GHOST, key, value);
    }
    const readFailures = new Set<string>();
    const sent: string[] = [];
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const onAccountStatusChanged = vi.fn();
    let refreshTokenRead = false;
    const mgr: GhostOauthAccountManager = new GhostOauthAccountManager({
      vault: {
        ...vault,
        read: (ghostId, key) => {
          if (readFailures.has(key)) return null;
          const value = vault.read(ghostId, key);
          if (key === `${KEY}-rt-acc-1` && !refreshTokenRead) {
            refreshTokenRead = true;
            options.onRefreshTokenRead?.(vault);
          }
          return value;
        },
        readStrict: (ghostId, key) => {
          if (readFailures.has(key)) throw new Error(`cannot decrypt ${key} csec-sensitive`);
          return vault.read(ghostId, key);
        },
      },
      fetchImpl: (async (input, init) => {
        if (String(input).includes('/userinfo')) return jsonResponse({ email: 'a@b.com' });
        const form = new URLSearchParams(String(init?.body ?? ''));
        if (form.get('grant_type') === 'authorization_code') {
          return jsonResponse({ access_token: 'at-reconnect', refresh_token: 'rt-new', expires_in: 3600 });
        }
        const attempt = [form.get('client_id'), form.get('client_secret') ?? '-', form.get('refresh_token')].join(':');
        sent.push(attempt);
        return attempt === options.accepted
          ? jsonResponse({ access_token: 'at-next', expires_in: 3600 })
          : jsonResponse({ error: 'invalid_grant' }, 400);
      }) as typeof fetch,
      openExternal: autoBrowser(),
      sleep: async () => options.onSleep?.({ mgr, vault }),
      logger,
      onAccountStatusChanged,
    });
    const next = () => {
      mgr.invalidateAccessToken(GHOST, KEY, 'acc-1');
      return mgr.getFreshAccessToken(GHOST, KEY, options.decl ?? DECL);
    };
    return { mgr, vault, sent, readFailures, logger, onAccountStatusChanged, next, decl: options.decl ?? DECL };
  }

  it('复读等待期间更换客户端并重连同一身份 → 旧配置不带新 RT 重试,下次用新配置续期', async () => {
    const { mgr, vault, sent, onAccountStatusChanged, next } = clientChangeSetup({
      onSleep: async ({ mgr: manager }) => {
        expect(manager.setClientConfig(GHOST, KEY, 'cid-new', 'csec-new')).toBe(true);
        await expect(manager.connectAccount(GHOST, KEY, DECL)).resolves.toMatchObject({
          ok: true,
          account: { id: 'acc-1' },
        });
      },
      accepted: 'cid-new:csec-new:rt-new',
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toEqual({
      ok: false,
      error: 'REFRESH_FAILED',
    });
    expect(sent).toEqual(['cid:csec:rt-old']);
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-new');
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
    await expect(next()).resolves.toMatchObject({ ok: true, accessToken: 'at-next' });
    expect(sent).toEqual(['cid:csec:rt-old', 'cid-new:csec-new:rt-new']);
  });

  it.each([
    ['只换 client secret', DECL, (mgr: GhostOauthAccountManager) => {
      mgr.setClientConfig(GHOST, KEY, 'cid', 'csec-new');
    }],
    ['清除自填后回落内置客户端', { ...DECL, clientId: 'builtin-cid' }, (mgr: GhostOauthAccountManager) => {
      mgr.clearClientConfig(GHOST, KEY);
    }],
    ['清除自填且没有内置客户端', DECL, (mgr: GhostOauthAccountManager) => {
      mgr.clearClientConfig(GHOST, KEY);
    }],
  ] as const)('复读等待期间%s → 不带新 RT 重试,不改账号', async (_name, decl, change) => {
    const { mgr, vault, sent, onAccountStatusChanged } = clientChangeSetup({
      decl,
      onSleep: ({ mgr: manager, vault: shared }) => {
        change(manager);
        shared.store(GHOST, `${KEY}-rt-acc-1`, 'rt-new');
      },
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, decl)).resolves.toEqual({
      ok: false,
      error: 'REFRESH_FAILED',
    });
    expect(sent).toEqual(['cid:csec:rt-old']);
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-new');
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
  });

  it.each([
    ['换客户端并写入新 RT', (vault: ReturnType<typeof memoryVault>) => {
      vault.store(GHOST, `${KEY}-client-id`, 'cid-new');
      vault.store(GHOST, `${KEY}-client-secret`, 'csec-new');
      vault.store(GHOST, `${KEY}-rt-acc-1`, 'rt-new');
    }, 'rt-new'],
    ['清除自填客户端', (vault: ReturnType<typeof memoryVault>) => {
      vault.remove(GHOST, `${KEY}-client-secret`);
      vault.remove(GHOST, `${KEY}-client-id`);
    }, 'rt-old'],
  ] as const)('首轮读取 RT 时另一实例%s → 不发请求,不改账号', async (_name, change, remaining) => {
    const decl = { ...DECL, clientId: 'builtin-cid' };
    const { mgr, vault, sent, onAccountStatusChanged } = clientChangeSetup({
      decl,
      onRefreshTokenRead: change,
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, decl)).resolves.toEqual({
      ok: false,
      error: 'REFRESH_FAILED',
    });
    expect(sent).toEqual([]);
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe(remaining);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
  });

  it.each([`${KEY}-client-id`, `${KEY}-client-secret`])(
    '首轮读取 %s 失败 → 不当成内置客户端发请求,恢复读取后可续期',
    async (failingKey) => {
      const decl = { ...DECL, clientId: 'cid' };
      const { mgr, vault, sent, readFailures, logger, onAccountStatusChanged, next } = clientChangeSetup({
        decl,
        accepted: 'cid:csec:rt-old',
      });
      readFailures.add(failingKey);
      await expect(mgr.getFreshAccessToken(GHOST, KEY, decl)).resolves.toEqual({
        ok: false,
        error: 'REFRESH_FAILED',
      });
      expect(sent).toEqual([]);
      expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-old');
      expect(onAccountStatusChanged).not.toHaveBeenCalled();
      expect(logger.warn.mock.calls).toEqual([[expect.any(String), {
        stage: 'client-config-read',
        code: failingKey.endsWith('-secret') ? 'CLIENT_SECRET_UNREADABLE' : 'CLIENT_ID_UNREADABLE',
      }]]);
      expect(logger.warn.mock.calls[0]?.[0]).not.toMatch(/csec|rt-old|a@b\.com/);
      readFailures.clear();
      await expect(next()).resolves.toMatchObject({ ok: true, accessToken: 'at-next' });
    },
  );

  it('换客户端并重连后读取新客户端配置失败 → 不当成内置客户端带新 RT 重试', async () => {
    const decl = { ...DECL, clientId: 'builtin-cid' };
    const setup = clientChangeSetup({
      decl,
      seed: { [`${KEY}-client-id`]: null, [`${KEY}-client-secret`]: null },
      onSleep: ({ mgr: manager, vault: shared }) => {
        manager.setClientConfig(GHOST, KEY, 'cid-new', 'csec-new');
        shared.store(GHOST, `${KEY}-rt-acc-1`, 'rt-new');
        setup.readFailures.add(`${KEY}-client-id`);
      },
      accepted: 'cid-new:csec-new:rt-new',
    });
    await expect(setup.mgr.getFreshAccessToken(GHOST, KEY, decl)).resolves.toEqual({
      ok: false,
      error: 'REFRESH_FAILED',
    });
    expect(setup.sent).toEqual(['builtin-cid:-:rt-old']);
    expect(setup.vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-new');
    expect(setup.mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    setup.readFailures.clear();
    await expect(setup.next()).resolves.toMatchObject({ ok: true, accessToken: 'at-next' });
  });

  it.each([
    ['更换客户端但重连尚未完成', (setup: ReturnType<typeof clientChangeSetup>) => {
      setup.mgr.setClientConfig(GHOST, KEY, 'cid-new', 'csec-new');
    }],
    ['客户端配置读取失败', (setup: ReturnType<typeof clientChangeSetup>) => {
      setup.readFailures.add(`${KEY}-client-id`);
    }],
  ] as const)('复读等待期间%s → 不标过期;恢复稳定后仍被拒才标过期', async (_name, change) => {
    const setup = clientChangeSetup({ onSleep: () => { if (setup.sent.length === 1) change(setup); } });
    await expect(setup.mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toEqual({
      ok: false,
      error: 'REFRESH_FAILED',
    });
    expect(setup.sent).toEqual(['cid:csec:rt-old']);
    expect(setup.vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-old');
    expect(setup.mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(setup.onAccountStatusChanged).not.toHaveBeenCalled();
    setup.readFailures.clear();
    await expect(setup.next()).resolves.toMatchObject({ ok: false, error: 'AUTH_EXPIRED' });
    expect(setup.sent).toHaveLength(2);
    expect(setup.mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('expired');
    expect(setup.vault.read(GHOST, `${KEY}-rt-acc-1`)).toBeNull();
  });

  it('vault 没有 readStrict 且读取依赖实例状态 → 仍可续期', async () => {
    class InstanceVault implements GhostOauthVault {
      private readonly inner = seededVault('rt-old');
      read(ghostId: string, key: string) { return this.inner.read(ghostId, key); }
      store(ghostId: string, key: string, value: string) { return this.inner.store(ghostId, key, value); }
      remove(ghostId: string, key: string) { this.inner.remove(ghostId, key); }
    }
    const mgr = new GhostOauthAccountManager({
      vault: new InstanceVault(),
      fetchImpl: (async () => jsonResponse({ access_token: 'at-next', expires_in: 3600 })) as typeof fetch,
      openExternal: vi.fn(),
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: true,
      accessToken: 'at-next',
    });
  });

  it('客户端配置与 RT 同时缺失 → NO_CLIENT_CONFIG,不改账号', async () => {
    const { mgr, sent, onAccountStatusChanged } = clientChangeSetup({
      seed: {
        [`${KEY}-client-id`]: null,
        [`${KEY}-client-secret`]: null,
        [`${KEY}-rt-acc-1`]: null,
      },
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toEqual({
      ok: false,
      error: 'NO_CLIENT_CONFIG',
    });
    expect(sent).toEqual([]);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(onAccountStatusChanged).not.toHaveBeenCalled();
  });

  it('broker 模式同一套竞态语义:invalid_grant 后发现轮换 → 用新 RT 重试', async () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 }],
      }),
      [`${KEY}-rt-acc-1`]: 'rt-stale',
    });
    const refresh = vi.fn(async (_slug: string, params: { refreshToken: string }) => {
      if (params.refreshToken === 'rt-stale') {
        vault.store(GHOST, `${KEY}-rt-acc-1`, 'rt-winner');
        return { ok: false as const, error: 'EXCHANGE_FAILED' as const, invalidGrant: true };
      }
      expect(params.refreshToken).toBe('rt-winner');
      return {
        ok: true as const,
        bundle: {
          accessToken: 'at-bk2',
          refreshToken: null,
          expiresAt: Date.now() + 60_000,
          grantedScope: null,
        },
      };
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
      broker: { exchange: vi.fn(), refresh },
      sleep: instantSleep,
      ...FIRST_PARTY_HOST,
    });
    const brokerDecl: GhostOauthDecl = {
      authorizeUrl: 'https://auth.example.com/authorize',
      tokenUrl: 'https://auth.example.com/token',
      scopes: ['read:x'],
      clientId: 'builtin-cid',
      pkce: false,
      tokenBroker: 'feishu',
    };
    await expect(mgr.getFreshAccessToken(GHOST, KEY, brokerDecl)).resolves.toMatchObject({
      ok: true,
      accessToken: 'at-bk2',
    });
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('connected');
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBe('rt-winner');
  });

  it('轮换新 RT 落库失败 → 本轮仍返回可用 token,但 warn 大声留痕', async () => {
    const vault = seededVault('rt-old');
    const failingVault: GhostOauthVault = {
      read: (g, k) => vault.read(g, k),
      store: (g, k, v) => (k === `${KEY}-rt-acc-1` ? false : vault.store(g, k, v)),
      remove: (g, k) => vault.remove(g, k),
    };
    const warn = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault: failingVault,
      fetchImpl: vi.fn(async () =>
        jsonResponse({ access_token: 'at-w', refresh_token: 'rt-rotated', expires_in: 3600 }),
      ) as unknown as typeof fetch,
      openExternal: vi.fn(),
      logger: { info: vi.fn(), warn },
      sleep: instantSleep,
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: true,
      accessToken: 'at-w',
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('落库失败'),
      expect.objectContaining({ ghostId: GHOST, accountId: 'acc-1' }),
    );
  });
});

describe('重连成功后,此前在途的续期迟到', () => {
  const OTHER = { id: 'acc-2', label: 'other@b.com', status: 'connected', createdAt: 2 };
  const RECONNECTED = { accessToken: 'at-reconnect', refreshToken: undefined as string | undefined };
  const rejected = () => jsonResponse({ error: 'invalid_grant' }, 400);
  const rotated = () => jsonResponse({ access_token: 'at-stale', refresh_token: 'rt-rotated', expires_in: 3600 });

  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { open, opened };
  }

  function reconnectSetup(options: {
    decl?: GhostOauthDecl;
    seed?: Record<string, string | null>;
    late?: () => Response;
    issued?: { accessToken: string; refreshToken: string | undefined };
    identity?: () => { email: string; name?: string; picture?: string };
    onSleep?: () => Promise<void>;
    deps?: Partial<GhostOauthAccountManagerDeps>;
  } = {}) {
    const decl = options.decl ?? DECL;
    const vault = seededVault('rt-old');
    for (const [key, value] of Object.entries(options.seed ?? {})) {
      if (value === null) vault.remove(GHOST, key);
      else vault.store(GHOST, key, value);
    }
    const readFailures = new Set<string>();
    const storeFailures = new Set<string>();
    const landedStoreFailures = new Set<string>();
    const refresh = gate();
    const sent: string[] = [];
    const onAccountStatusChanged = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault: {
        ...vault,
        store: (ghostId, key, value) => {
          if (storeFailures.has(key)) return false;
          return vault.store(ghostId, key, value) && !landedStoreFailures.has(key);
        },
        readStrict: (ghostId, key) => {
          if (readFailures.has(key)) throw new Error('unreadable');
          return vault.read(ghostId, key);
        },
      },
      openExternal: autoBrowser(),
      sleep: options.onSleep ?? instantSleep,
      onAccountStatusChanged,
      fetchImpl: (async (input, init) => {
        if (String(input).includes('/userinfo')) return jsonResponse(options.identity?.() ?? { email: 'a@b.com' });
        const form = new URLSearchParams(String(init?.body ?? ''));
        if (form.get('grant_type') === 'authorization_code') {
          const issued = options.issued ?? RECONNECTED;
          return jsonResponse({
            access_token: issued.accessToken,
            expires_in: 3600,
            ...(issued.refreshToken ? { refresh_token: issued.refreshToken } : {}),
          });
        }
        sent.push(form.get('refresh_token') ?? '');
        if (sent.length > 1) return jsonResponse({ access_token: 'at-next', expires_in: 3600 });
        await refresh.opened;
        return (options.late ?? rejected)();
      }) as typeof fetch,
      ...options.deps,
    });
    const token = () => mgr.getFreshAccessToken(GHOST, KEY, decl, 'acc-1');
    const connect = () => mgr.connectAccount(GHOST, KEY, decl);
    const row = () => mgr.listAccounts(GHOST, KEY).find((account) => account.id === 'acc-1');
    const refreshTokenInVault = () => vault.read(GHOST, `${KEY}-rt-acc-1`);
    return { mgr, vault, decl, sent, refresh, readFailures, storeFailures, landedStoreFailures, onAccountStatusChanged, token, connect, row, refreshTokenInVault };
  }

  it.each([
    ['拒绝', rejected, 'rt-old'],
    ['成功且没有轮换', () => jsonResponse({ access_token: 'at-stale', expires_in: 3600 }), 'rt-old'],
    ['成功且已轮换', rotated, 'rt-rotated'],
  ] as const)('重连未返回刷新令牌,旧续期迟到的%s → 保留新访问令牌和已连接状态', async (_name, late, refreshToken) => {
    const h = reconnectSetup({ late });
    const refreshing = h.token();
    await expect(h.connect()).resolves.toMatchObject({ ok: true, account: { id: 'acc-1' } });
    h.refresh.open();

    await expect(refreshing).resolves.toEqual({ ok: false, error: 'REFRESH_FAILED' });
    expect(h.row()?.status).toBe('connected');
    expect(h.refreshTokenInVault()).toBe(refreshToken);
    await expect(h.token()).resolves.toMatchObject({ ok: true, accessToken: 'at-reconnect' });
    expect(h.sent).toEqual(['rt-old']);
    expect(h.onAccountStatusChanged).not.toHaveBeenCalled();

    h.mgr.invalidateAccessToken(GHOST, KEY, 'acc-1');
    await expect(h.token()).resolves.toMatchObject({ ok: true, accessToken: 'at-next' });
    expect(h.sent).toEqual(['rt-old', refreshToken]);
  });

  it.each([
    ['拒绝', rejected],
    ['成功', rotated],
  ] as const)('换客户端重连并返回新刷新令牌,旧续期迟到的%s → 不覆盖新令牌,不误报需要重新登录', async (_name, late) => {
    const h = reconnectSetup({ late, issued: { accessToken: 'at-reconnect', refreshToken: 'rt-reconnect' } });
    const refreshing = h.token();
    expect(h.mgr.setClientConfig(GHOST, KEY, 'cid-new', 'csec-new')).toBe(true);
    await expect(h.connect()).resolves.toMatchObject({ ok: true });
    h.refresh.open();

    await expect(refreshing).resolves.toEqual({ ok: false, error: 'REFRESH_FAILED' });
    expect(h.sent).toEqual(['rt-old']);
    expect(h.refreshTokenInVault()).toBe('rt-reconnect');
    expect(h.row()?.status).toBe('connected');
    await expect(h.token()).resolves.toMatchObject({ ok: true, accessToken: 'at-reconnect' });
  });

  it.each(['换了客户端', '客户端密钥读不出'] as const)('重连未返回刷新令牌且%s → 仍保存轮换后的令牌,之后不重放旧令牌', async (change) => {
    const h = reconnectSetup({ late: rotated });
    const refreshing = h.token();
    if (change === '换了客户端') expect(h.mgr.setClientConfig(GHOST, KEY, 'cid-new', 'csec-new')).toBe(true);
    await expect(h.connect()).resolves.toMatchObject({ ok: true });
    if (change === '客户端密钥读不出') h.readFailures.add(`${KEY}-client-secret`);
    h.refresh.open();
    await expect(refreshing).resolves.toEqual({ ok: false, error: 'REFRESH_FAILED' });
    expect(h.refreshTokenInVault()).toBe('rt-rotated');
    await expect(h.token()).resolves.toMatchObject({ ok: true, accessToken: 'at-reconnect' });

    h.readFailures.clear();
    h.mgr.invalidateAccessToken(GHOST, KEY, 'acc-1');
    await expect(h.token()).resolves.toMatchObject({ ok: true, accessToken: 'at-next' });
    expect(h.sent).toEqual(['rt-old', 'rt-rotated']);
  });

  it('旧续期被拒后等待复读期间重连 → 不再发请求', async () => {
    const h: ReturnType<typeof reconnectSetup> = reconnectSetup({
      issued: { accessToken: 'at-reconnect', refreshToken: 'rt-reconnect' },
      onSleep: async () => { await expect(h.connect()).resolves.toMatchObject({ ok: true }); },
    });
    h.refresh.open();
    await expect(h.token()).resolves.toEqual({ ok: false, error: 'REFRESH_FAILED' });
    expect(h.sent).toEqual(['rt-old']);
    expect(h.row()?.status).toBe('connected');
    await expect(h.token()).resolves.toMatchObject({ ok: true, accessToken: 'at-reconnect' });
  });

  it.each([
    ['没有刷新令牌', null],
    ['刷新令牌被拒', 'rt-old'],
  ] as const)('%s,等锁标记过期期间完成重连 → 账号保持已连接', async (_name, initial) => {
    const waiting = gate();
    const release = gate();
    let locks = 0;
    const h = reconnectSetup({
      seed: { [`${KEY}-rt-acc-1`]: initial },
      deps: {
        withMutationLock: async (_instanceKey, task) => {
          locks += 1;
          if (locks === 1) {
            waiting.open();
            await release.opened;
          }
          return task();
        },
      },
    });
    h.refresh.open();
    const refreshing = h.token();
    await waiting.opened;
    await expect(h.connect()).resolves.toMatchObject({ ok: true });
    release.open();

    await expect(refreshing).resolves.toEqual({ ok: false, error: 'REFRESH_FAILED' });
    expect(h.row()?.status).toBe('connected');
    expect(h.refreshTokenInVault()).toBe(initial);
    expect(h.onAccountStatusChanged).not.toHaveBeenCalled();
    await expect(h.token()).resolves.toMatchObject({ ok: true, accessToken: 'at-reconnect' });
  });

  it.each([
    ['重连失败', 'a@b.com', false],
    ['另一个账号重连', 'other@b.com', true],
  ] as const)('%s → 本账号的续期照常完成', async (_name, email, connected) => {
    const h = reconnectSetup({
      late: rotated,
      seed: {
        [`${KEY}-accounts`]: JSON.stringify({
          defaultAccountId: 'acc-1',
          accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 }, OTHER],
        }),
      },
      identity: () => ({ email }),
    });
    const refreshing = h.token();
    if (!connected) h.storeFailures.add(`${KEY}-accounts`);
    await expect(h.connect()).resolves.toMatchObject({ ok: connected });
    h.storeFailures.clear();
    h.refresh.open();
    await expect(refreshing).resolves.toMatchObject({ ok: true, accessToken: 'at-stale' });
    expect(h.refreshTokenInVault()).toBe('rt-rotated');
  });

  it('重连已存下新刷新令牌但清单写入失败 → 旧续期的成功结果不覆盖它', async () => {
    const h = reconnectSetup({ late: rotated, issued: { accessToken: 'at-reconnect', refreshToken: 'rt-reconnect' } });
    const refreshing = h.token();
    h.storeFailures.add(`${KEY}-accounts`);
    await expect(h.connect()).resolves.toMatchObject({ ok: false, error: 'VAULT_WRITE_FAILED' });
    h.refresh.open();
    await expect(refreshing).resolves.toMatchObject({ ok: false });
    expect(h.refreshTokenInVault()).toBe('rt-reconnect');
  });

  it('重连之后才开始的续期被拒 → 仍标记过期并删除刷新令牌', async () => {
    const h = reconnectSetup();
    await expect(h.connect()).resolves.toMatchObject({ ok: true });
    h.mgr.invalidateAccessToken(GHOST, KEY, 'acc-1');
    h.refresh.open();
    await expect(h.token()).resolves.toMatchObject({ ok: false, error: 'AUTH_EXPIRED' });
    expect(h.row()?.status).toBe('expired');
    expect(h.refreshTokenInVault()).toBeNull();
  });

  it.each([
    ['拒绝', rejected, 'rt-old'],
    ['成功', rotated, 'rt-rotated'],
  ] as const)('续期途中重连,断开又因清单写入失败而未完成,旧续期迟到的%s → 账号和新访问令牌仍可用', async (_name, late, refreshToken) => {
    const h = reconnectSetup({ late });
    const refreshing = h.token();
    await expect(h.connect()).resolves.toMatchObject({ ok: true });
    h.storeFailures.add(`${KEY}-accounts`);
    expect(h.mgr.disconnectAccount(GHOST, KEY, 'acc-1')).toBe(false);
    h.storeFailures.clear();
    h.refresh.open();
    await expect(refreshing).resolves.toEqual({ ok: false, error: 'REFRESH_FAILED' });
    expect(h.refreshTokenInVault()).toBe(refreshToken);
    expect(h.row()?.status).toBe('connected');
    expect(h.onAccountStatusChanged).not.toHaveBeenCalled();
    await expect(h.token()).resolves.toMatchObject({ ok: true, accessToken: 'at-reconnect' });
  });

  it('续期途中断开因清单写入失败而未完成 → 续期照常完成,刷新令牌不丢', async () => {
    const h = reconnectSetup({ late: rotated });
    const refreshing = h.token();
    h.storeFailures.add(`${KEY}-accounts`);
    expect(h.mgr.disconnectAccount(GHOST, KEY, 'acc-1')).toBe(false);
    h.storeFailures.clear();
    h.refresh.open();
    await expect(refreshing).resolves.toMatchObject({ ok: true, accessToken: 'at-stale' });
    expect(h.row()?.status).toBe('connected');
    expect(h.refreshTokenInVault()).toBe('rt-rotated');
  });

  it('续期途中断开且清单已写入但返回失败 → 迟到的成功不留下令牌', async () => {
    const h = reconnectSetup({ late: rotated });
    const refreshing = h.token();
    h.landedStoreFailures.add(`${KEY}-accounts`);
    expect(h.mgr.disconnectAccount(GHOST, KEY, 'acc-1')).toBe(true);
    h.landedStoreFailures.clear();
    h.refresh.open();
    await expect(refreshing).resolves.toMatchObject({ ok: false, error: 'AUTH_EXPIRED' });
    expect(h.row()).toBeUndefined();
    expect(h.refreshTokenInVault()).toBeNull();
  });

  it('续期途中重连后又断开 → 旧结果不恢复账号', async () => {
    const h = reconnectSetup({ late: rotated });
    const refreshing = h.token();
    await expect(h.connect()).resolves.toMatchObject({ ok: true });
    expect(h.mgr.disconnectAccount(GHOST, KEY, 'acc-1')).toBe(true);
    h.refresh.open();
    await expect(refreshing).resolves.toMatchObject({ ok: false, error: 'AUTH_EXPIRED' });
    expect(h.row()).toBeUndefined();
    expect(h.refreshTokenInVault()).toBeNull();
  });

  it.each([
    ['扩大', ['scope.a'], ['scope.a', 'scope.b']],
    ['缩小', ['scope.a', 'scope.b'], ['scope.a']],
  ] as const)('重连%s授权范围 → 旧续期不改动账号范围和访问令牌', async (_name, before, after) => {
    const h = reconnectSetup({
      late: rotated,
      decl: { ...DECL, scopes: [...after] },
      seed: {
        [`${KEY}-accounts`]: JSON.stringify({
          defaultAccountId: 'acc-1',
          accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1, authScopes: before }],
        }),
      },
    });
    const refreshing = h.token();
    await expect(h.connect()).resolves.toMatchObject({ ok: true });
    const manifest = h.vault.read(GHOST, `${KEY}-accounts`);
    expect(JSON.parse(manifest ?? 'null').accounts[0].authScopes).toEqual(after);
    h.refresh.open();
    await expect(refreshing).resolves.toMatchObject({ ok: false, error: 'REFRESH_FAILED' });
    expect(h.vault.read(GHOST, `${KEY}-accounts`)).toBe(manifest);
    await expect(h.token()).resolves.toMatchObject({ ok: true, accessToken: 'at-reconnect' });
  });

  it('已连接过的账号再次重连 → 仍能识别并丢弃旧续期的访问令牌', async () => {
    const issued = { accessToken: 'at-first', refreshToken: undefined };
    const h = reconnectSetup({ late: rotated, issued });
    await expect(h.connect()).resolves.toMatchObject({ ok: true });
    h.mgr.invalidateAccessToken(GHOST, KEY, 'acc-1');
    const refreshing = h.token();
    issued.accessToken = 'at-second';
    await expect(h.connect()).resolves.toMatchObject({ ok: true });
    h.refresh.open();
    await expect(refreshing).resolves.toEqual({ ok: false, error: 'REFRESH_FAILED' });
    await expect(h.token()).resolves.toMatchObject({ ok: true, accessToken: 'at-second' });
  });

  it.each([
    ['展示名', { displayTemplate: '{name}' }],
    ['头像', { avatarPath: 'picture' }],
  ] as const)('旧续期回填%s等锁期间完成重连 → 不写回旧资料', async (_name, fields) => {
    const waiting = gate();
    const release = gate();
    const written = gate();
    let locks = 0;
    let identities = 0;
    const h = reconnectSetup({
      decl: { ...DECL, identity: { ...DECL.identity!, ...fields } },
      late: () => jsonResponse({ access_token: 'at-stale', expires_in: 3600 }),
      identity: () => {
        identities += 1;
        return identities === 1
          ? { email: 'a@b.com', name: 'stale', picture: 'https://img.example.com/stale.png' }
          : { email: 'a@b.com' };
      },
      deps: {
        fetchAvatarHop: avatarHopVia(async () => new Response(Buffer.from('stale'), {
          headers: { 'Content-Type': 'image/png' },
        })),
        withMutationLock: async (_instanceKey, task) => {
          locks += 1;
          if (locks !== 2) return task();
          waiting.open();
          await release.opened;
          try { return await task(); } finally { written.open(); }
        },
      },
    });
    h.refresh.open();
    await expect(h.token()).resolves.toMatchObject({ ok: true, accessToken: 'at-stale' });
    await waiting.opened;
    await expect(h.connect()).resolves.toMatchObject({ ok: true });
    const connected = new Map(h.vault.data);
    release.open();
    await written.opened;
    expect(h.vault.data).toEqual(connected);
    expect(h.row()).toMatchObject({ label: 'a@b.com', avatarDataUrl: null });
  });
});

describe('账号清单操作', () => {
  it('disconnect:摘行 + 清 rt + 默认账号顺延;setDefault 未知账号 → false', async () => {
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          { id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 },
          { id: 'acc-2', label: 'c@d.com', status: 'connected', createdAt: 2 },
        ],
      }),
      [`${KEY}-rt-acc-1`]: 'rt-1',
      [`${KEY}-rt-acc-2`]: 'rt-2',
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });

    mgr.disconnectAccount(GHOST, KEY, 'acc-1');
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBeNull();
    const listed = mgr.listAccounts(GHOST, KEY);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: 'acc-2', isDefault: true });

    expect(mgr.setDefaultAccount(GHOST, KEY, 'nope')).toBe(false);
    expect(mgr.setDefaultAccount(GHOST, KEY, 'acc-2')).toBe(true);
  });

  function disconnectSetup(onRejectedWrite?: (write: {
    vault: ReturnType<typeof memoryVault>;
    key: string;
    value: string;
    unreadable: Set<string>;
  }) => void) {
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          { id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 },
          { id: 'acc-2', label: 'c@d.com', status: 'connected', createdAt: 2 },
        ],
      }),
      [`${KEY}-rt-acc-1`]: 'rt-1',
      [`${KEY}-avatar-acc-1`]: 'data:image/png;base64,AA==',
      [`${KEY}-rt-acc-2`]: 'rt-2',
    });
    const unreadable = new Set<string>();
    const unwritable = new Set<string>();
    const unremovable = new Set<string>();
    const steps: string[] = [];
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const mgr = new GhostOauthAccountManager({
      vault: {
        read: (id, key) => (unreadable.has(key) ? null : vault.read(id, key)),
        readStrict: (id, key) => {
          const value = vault.read(id, key);
          if (value !== null && unreadable.has(key)) throw new Error('cannot decrypt rt-sensitive');
          return value;
        },
        store: (id, key, value) => {
          steps.push(`store ${key}`);
          if (unwritable.has(key)) {
            onRejectedWrite?.({ vault, key, value, unreadable });
            return false;
          }
          return vault.store(id, key, value);
        },
        remove: (id, key) => {
          steps.push(`remove ${key}`);
          if (!unremovable.has(key)) vault.remove(id, key);
        },
      },
      fetchImpl: (async () => jsonResponse({ access_token: 'at-1', expires_in: 3600 })) as typeof fetch,
      openExternal: vi.fn(),
      logger,
    });
    return { mgr, vault, unreadable, unwritable, unremovable, steps, logger };
  }

  const MANIFEST = `${KEY}-accounts`;
  const TOKEN = `${KEY}-rt-acc-1`;
  const AVATAR = `${KEY}-avatar-acc-1`;
  const writeWarning = (code: string) => ['ghost oauth 断开写入账号清单失败', { stage: 'accounts-write', code }];

  it.each([
    ['清单读不出', 'unreadable', MANIFEST, [], [
      ['ghost oauth 断开读取账号清单失败,本次不改动账号', { stage: 'accounts-read', code: 'ACCOUNTS_UNREADABLE' }],
    ]],
    ['清单写入失败', 'unwritable', MANIFEST, [`remove ${TOKEN}`, `store ${MANIFEST}`, `store ${TOKEN}`], [writeWarning('TOKEN_RESTORED')]],
    ['刷新令牌删不掉', 'unremovable', TOKEN, [`remove ${TOKEN}`], []],
  ] as const)('断开时%s → 返回失败,账号原样可用,恢复后可再次断开', async (_name, failure, key, steps, warnings) => {
    const h = disconnectSetup();
    const before = new Map(h.vault.data);
    h[failure].add(key);
    expect(h.mgr.disconnectAccount(GHOST, KEY, 'acc-1')).toBe(false);
    expect(h.vault.data).toEqual(before);
    expect(h.steps).toEqual(steps);
    expect(h.logger.warn.mock.calls).toEqual(warnings);

    h[failure].clear();
    await expect(h.mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({ ok: true, accountId: 'acc-1', accessToken: 'at-1' });
    expect(h.mgr.disconnectAccount(GHOST, KEY, 'acc-1')).toBe(true);
    expect(h.mgr.listAccounts(GHOST, KEY)).toMatchObject([{ id: 'acc-2', isDefault: true }]);
    expect(h.vault.read(GHOST, TOKEN)).toBeNull();
    expect(h.vault.read(GHOST, AVATAR)).toBeNull();
    expect(h.vault.read(GHOST, `${KEY}-rt-acc-2`)).toBe('rt-2');
  });

  it('断开时清单写入失败且令牌写不回 → 返回失败,保留账号行,已有访问令牌不清', async () => {
    const h = disconnectSetup();
    const accounts = h.vault.read(GHOST, MANIFEST);
    await expect(h.mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({ ok: true, accessToken: 'at-1' });
    h.unwritable.add(MANIFEST).add(TOKEN);
    expect(h.mgr.disconnectAccount(GHOST, KEY, 'acc-1')).toBe(false);
    expect(h.steps).toEqual([`remove ${TOKEN}`, `store ${MANIFEST}`, `store ${TOKEN}`]);
    expect(h.vault.read(GHOST, MANIFEST)).toBe(accounts);
    expect(h.vault.read(GHOST, TOKEN)).toBeNull();
    expect(h.vault.read(GHOST, AVATAR)).not.toBeNull();
    expect(h.logger.warn.mock.calls).toEqual([writeWarning('TOKEN_RESTORE_UNCONFIRMED')]);
    await expect(h.mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({ ok: true, accessToken: 'at-1' });
    h.unwritable.clear();
    expect(h.mgr.disconnectAccount(GHOST, KEY, 'acc-1')).toBe(true);
  });

  it('断开时存储层写入抛错 → 账号管理和存储的日志都不含账号编号、路径和令牌', () => {
    const accountId = '5f0c2d3e-8a41-4c57-9b1e-2f6d7a8b9c0d';
    const refreshToken = 'refresh-token-sensitive-value';
    const directory = '/fake/home/safe-storage';
    const data = new Map<string, string>();
    const warnings: Array<[string, unknown]> = [];
    let writable = true;
    const read = (key: string) => data.get(key) ?? null;
    const store = createGhostSecretStore({
      ownerScoped: true,
      isAvailable: () => true,
      read,
      readStrict: read,
      write: (key, value) => {
        if (!writable) {
          throw Object.assign(new Error(`EACCES: permission denied, open '${directory}/${key}.enc'`), { code: 'EACCES' });
        }
        data.set(key, value);
        return true;
      },
      remove: (key) => { data.delete(key); return { success: true }; },
      saved: (key) => data.has(key),
      list: () => [...data.keys()],
    }, { warn: (details, message) => { warnings.push([message, details]); } });
    const mgr = new GhostOauthAccountManager({
      vault: {
        read: store.readGhostSecret,
        readStrict: store.readGhostSecretStrict,
        store: store.storeGhostSecret,
        remove: store.removeGhostSecret,
      },
      fetchImpl: vi.fn(),
      openExternal: vi.fn(),
      logger: {
        info: vi.fn(),
        warn: (message, details) => { warnings.push([message, details]); },
      },
    });
    store.storeGhostSecret(GHOST, MANIFEST, JSON.stringify({
      defaultAccountId: accountId,
      accounts: [{ id: accountId, label: 'one@b.com', status: 'connected', createdAt: 1 }],
    }));
    store.storeGhostSecret(GHOST, `${KEY}-rt-${accountId}`, refreshToken);

    writable = false;
    expect(mgr.disconnectAccount(GHOST, KEY, accountId)).toBe(false);
    expect(mgr.listAccounts(GHOST, KEY)).toMatchObject([{ id: accountId }]);
    expect(warnings).toEqual([
      ['store ghost secret failed', { ghostId: GHOST, secretKey: `${KEY}-accounts`, stage: 'write', code: 'EACCES' }],
      ['store ghost secret failed', { ghostId: GHOST, secretKey: `${KEY}-rt`, stage: 'write', code: 'EACCES' }],
      writeWarning('TOKEN_RESTORE_UNCONFIRMED'),
    ]);
    const logged = JSON.stringify(warnings);
    for (const sensitive of [accountId, directory, refreshToken]) expect(logged).not.toContain(sensitive);
  });

  it('断开时清单已写入但返回失败 → 视为已断开,不写回令牌', () => {
    const h = disconnectSetup(({ vault, key, value }) => { vault.store(GHOST, key, value); });
    h.unwritable.add(MANIFEST);
    expect(h.mgr.disconnectAccount(GHOST, KEY, 'acc-1')).toBe(true);
    expect(h.steps).toEqual([`remove ${TOKEN}`, `store ${MANIFEST}`, `remove ${AVATAR}`]);
    expect(JSON.parse(h.vault.read(GHOST, MANIFEST) ?? '{}')).toMatchObject({
      defaultAccountId: 'acc-2',
      accounts: [{ id: 'acc-2' }],
    });
    expect(h.vault.read(GHOST, TOKEN)).toBeNull();
    expect(h.mgr.listAccounts(GHOST, KEY)).toMatchObject([{ id: 'acc-2', isDefault: true }]);
  });

  it.each([
    ['未写入', false, ['acc-1', 'acc-2']],
    ['已写入', true, ['acc-2']],
  ] as const)('断开时清单%s、返回失败后又读不出 → 返回失败,不写回令牌', (_name, landed, remaining) => {
    const h = disconnectSetup(({ vault, key, value, unreadable }) => {
      if (landed) vault.store(GHOST, key, value);
      unreadable.add(key);
    });
    h.unwritable.add(MANIFEST);
    expect(h.mgr.disconnectAccount(GHOST, KEY, 'acc-1')).toBe(false);
    expect(h.steps).toEqual([`remove ${TOKEN}`, `store ${MANIFEST}`]);
    expect(h.logger.warn.mock.calls).toEqual([writeWarning('ACCOUNTS_UNREADABLE')]);
    h.unreadable.clear();
    expect(h.mgr.listAccounts(GHOST, KEY).map((account) => account.id)).toEqual(remaining);
    expect(h.vault.read(GHOST, TOKEN)).toBeNull();
  });

  it('刷新令牌已读不出 → 仍可断开,只记录固定诊断码', () => {
    const h = disconnectSetup();
    h.unreadable.add(TOKEN);
    expect(h.mgr.disconnectAccount(GHOST, KEY, 'acc-1')).toBe(true);
    expect(h.vault.read(GHOST, TOKEN)).toBeNull();
    expect(h.mgr.listAccounts(GHOST, KEY)).toMatchObject([{ id: 'acc-2', isDefault: true }]);
    expect(h.logger.warn.mock.calls).toEqual([
      ['ghost oauth 断开前读取刷新令牌失败,继续断开', { stage: 'token-read', code: 'TOKEN_UNREADABLE' }],
    ]);
  });

  it('坏清单 JSON 容错为空,不炸', () => {
    const mgr = new GhostOauthAccountManager({
      vault: memoryVault({ [`${KEY}-accounts`]: '{broken' }),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    expect(mgr.listAccounts(GHOST, KEY)).toEqual([]);
  });

  it('clientConfigured 只回布尔', () => {
    const mgr = new GhostOauthAccountManager({
      vault: memoryVault({ [`${KEY}-client-id`]: 'cid' }),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    expect(mgr.clientConfigured(GHOST, KEY)).toBe(true);
    expect(mgr.clientConfigured(GHOST, 'other_key')).toBe(false);
  });
});

describe('tokenBroker 模式', () => {
  const BROKER_DECL: GhostOauthDecl = {
    authorizeUrl: 'https://auth.example.com/authorize',
    tokenUrl: 'https://auth.example.com/token',
    scopes: ['read:x'],
    clientId: 'builtin-cid',
    clientIdAlternatives: ['global-cid'],
    pkce: false,
    tokenBroker: 'jira',
  };

  it('connect 全链走 broker;用户自填 client 被忽略(恒用内置 clientId)', async () => {
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'custom-cid-should-be-ignored',
      [`${KEY}-client-secret`]: 'custom-sec-should-be-ignored',
    });
    const fetchImpl = vi.fn();
    const exchange = vi.fn(async () => ({
      ok: true as const,
      bundle: {
        accessToken: 'at-bk',
        refreshToken: 'rt-bk',
        expiresAt: Date.now() + 60_000,
        grantedScope: null,
      },
    }));
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: (url) => {
        expect(new URL(url).searchParams.get('client_id')).toBe('builtin-cid');
        autoBrowser('c-bk')(url);
      },
      broker: { exchange, refresh: vi.fn() },
      ...FIRST_PARTY_HOST,
    });

    const result = await mgr.connectAccount(GHOST, KEY, BROKER_DECL);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(vault.read(GHOST, `${KEY}-rt-${result.account.id}`)).toBe('rt-bk');
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls.map((c) => String(c[0]))).not.toContain(BROKER_DECL.tokenUrl);
  });

  it('connect:声明设备码端点时走设备码登录,用自填 client 认证并落库账号', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const vault = memoryVault({
        [`${KEY}-client-id`]: 'cli-device',
        [`${KEY}-client-secret`]: 'device-secret',
      });
      const decl: GhostOauthDecl = {
        authorizeUrl: 'https://accounts.example.com/authorize',
        tokenUrl: 'https://accounts.example.com/token',
        deviceAuthorizationUrl: 'https://accounts.example.com/device',
        scopes: ['scope.a'],
      };
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url) === decl.deviceAuthorizationUrl) {
          expect(new URLSearchParams(String(init?.body)).get('client_id')).toBe('cli-device');
          return jsonResponse({
            device_code: 'dc-1',
            user_code: 'ABCD-EFGH',
            verification_uri_complete: 'https://accounts.example.com/verify?code=ABCD-EFGH',
            interval: 1,
          });
        }
        expect(String(url)).toBe(decl.tokenUrl);
        expect(new URLSearchParams(String(init?.body)).get('client_secret')).toBe('device-secret');
        return jsonResponse({ access_token: 'at-dev', refresh_token: 'rt-dev', expires_in: 7200 });
      });
      const openExternal = vi.fn();
      const mgr = new GhostOauthAccountManager({
        vault,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        openExternal,
      });
      const pending = mgr.connectAccount(GHOST, KEY, decl);
      await vi.advanceTimersByTimeAsync(2_000);
      const result = await pending;
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(openExternal).toHaveBeenCalledWith('https://accounts.example.com/verify?code=ABCD-EFGH');
      expect(vault.read(GHOST, `${KEY}-rt-${result.account.id}`)).toBe('rt-dev');
    } finally {
      vi.useRealTimers();
    }
  });

  it('connect: missing first-party grant denies even an official-looking id', async () => {
    const openExternal = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault: memoryVault(),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal,
      broker: { exchange: vi.fn(), refresh: vi.fn() },
    });
    await expect(mgr.connectAccount(GHOST, KEY, BROKER_DECL)).resolves.toMatchObject({
      ok: false,
      error: 'BROKER_FORBIDDEN',
    });
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('clientConfigured:brokered + 内置 clientId 恒 true,与保险库无关', () => {
    const mgr = new GhostOauthAccountManager({
      vault: memoryVault(),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    expect(mgr.clientConfigured(GHOST, KEY, BROKER_DECL)).toBe(true);
    expect(mgr.clientConfigured(GHOST, KEY, { ...BROKER_DECL, clientId: undefined })).toBe(false);
    expect(mgr.clientConfigured(GHOST, KEY, { ...BROKER_DECL, clientId: undefined, tokenBroker: 'feishu' })).toBe(true);
  });

  it('feishu:授权页用服务端签发的 App ID 而非清单内置值,交换带上授权事务', async () => {
    const bootstrap = vi.fn(async () => ({ ok: true as const, clientId: 'cli-issued', transactionId: 'tx-1' }));
    const exchange = vi.fn(async () => ({
      ok: true as const,
      bundle: { accessToken: 'at-fs', refreshToken: 'rt-fs', expiresAt: Date.now() + 60_000, grantedScope: null },
    }));
    const mgr = new GhostOauthAccountManager({
      vault: memoryVault(),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: (url) => {
        expect(new URL(url).searchParams.get('client_id')).toBe('cli-issued');
        autoBrowser('c-fs')(url);
      },
      broker: { bootstrap, exchange, refresh: vi.fn() },
      ...FIRST_PARTY_HOST,
    });

    const result = await mgr.connectAccount(GHOST, KEY, { ...BROKER_DECL, tokenBroker: 'feishu', clientIdAlternatives: undefined });
    expect(result.ok).toBe(true);
    expect(bootstrap).toHaveBeenCalledWith('feishu', { redirectUri: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/callback$/) });
    expect(exchange).toHaveBeenCalledWith('feishu', expect.objectContaining({ code: 'c-fs', transactionId: 'tx-1' }));
  });

  it('connect 可选清单内备用 clientId;未声明值防御性拒绝', async () => {
    const openExternal = vi.fn((url: string) => {
      expect(new URL(url).searchParams.get('client_id')).toBe('global-cid');
      autoBrowser('c-global')(url);
    });
    const mgr = new GhostOauthAccountManager({
      vault: memoryVault(),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal,
      broker: {
        exchange: vi.fn(async () => ({
          ok: true as const,
          bundle: {
            accessToken: 'at-global',
            refreshToken: 'rt-global',
            expiresAt: Date.now() + 60_000,
            grantedScope: null,
          },
        })),
        refresh: vi.fn(),
      },
      ...FIRST_PARTY_HOST,
    });
    await expect(
      mgr.connectAccount(GHOST, KEY, BROKER_DECL, { clientId: 'global-cid' }),
    ).resolves.toMatchObject({ ok: true });
    expect(openExternal).toHaveBeenCalledTimes(1);

    const blockedOpenExternal = vi.fn();
    const blocked = new GhostOauthAccountManager({
      vault: memoryVault(),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: blockedOpenExternal,
      broker: { exchange: vi.fn(), refresh: vi.fn() },
      ...FIRST_PARTY_HOST,
    });
    await expect(
      blocked.connectAccount(GHOST, KEY, BROKER_DECL, { clientId: 'foreign-cid' }),
    ).resolves.toMatchObject({ ok: false, error: 'INVALID_CONFIG' });
    expect(blockedOpenExternal).not.toHaveBeenCalled();
  });

  it('刷新链路走 broker.refresh;invalidGrant 标 expired 并清 rt', async () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: 'a@b.com', status: 'connected', createdAt: 1 }],
      }),
      [`${KEY}-rt-acc-1`]: 'rt-dead',
    });
    const refresh = vi.fn(async () => ({
      ok: false as const,
      error: 'EXCHANGE_FAILED' as const,
      invalidGrant: true,
      detail: 'upstream rejected',
    }));
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
      broker: { exchange: vi.fn(), refresh },
      sleep: instantSleep,
      ...FIRST_PARTY_HOST,
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, BROKER_DECL)).resolves.toMatchObject({
      ok: false,
      error: 'AUTH_EXPIRED',
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(vault.read(GHOST, `${KEY}-rt-acc-1`)).toBeNull();
    expect(mgr.listAccounts(GHOST, KEY)[0]?.status).toBe('expired');
  });

  it('getFreshAccessToken refuses a cached broker token after eligibility is withdrawn', async () => {
    const releaseSha256 = 'a'.repeat(64);
    let approvedPackageSha256 = releaseSha256;
    const vault = seededVault();
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
      broker: {
        exchange: vi.fn(),
        refresh: vi.fn(async () => ({
          ok: true as const,
          bundle: {
            accessToken: 'at-cached',
            refreshToken: 'rt-seed',
            expiresAt: Date.now() + 60_000,
            grantedScope: null,
          },
        })),
      },
      sleep: instantSleep,
      isTokenBrokerAuthorized: () => approvedPackageSha256 === releaseSha256,
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, BROKER_DECL)).resolves.toMatchObject({
      ok: true,
      accessToken: 'at-cached',
    });
    approvedPackageSha256 = 'b'.repeat(64);
    await expect(mgr.getFreshAccessToken(GHOST, KEY, BROKER_DECL)).resolves.toMatchObject({
      ok: false,
      error: 'BROKER_FORBIDDEN',
    });
  });

  it('connectAccount refuses before opening the browser when byte-bound eligibility is false', async () => {
    const releaseSha256 = 'a'.repeat(64);
    const approvedPackageSha256 = 'b'.repeat(64);
    const openExternal = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault: memoryVault(),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal,
      broker: { exchange: vi.fn(), refresh: vi.fn() },
      isTokenBrokerAuthorized: () => approvedPackageSha256 === releaseSha256,
    });

    await expect(mgr.connectAccount(GHOST, KEY, BROKER_DECL)).resolves.toMatchObject({
      ok: false,
      error: 'BROKER_FORBIDDEN',
    });
    expect(approvedPackageSha256).not.toBe(releaseSha256);
    expect(openExternal).not.toHaveBeenCalled();
  });
});

describe('brokerBounce(双地址弹跳回调)', () => {
  function bounceDecl(redirectPort: number): GhostOauthDecl {
    return {
      authorizeUrl: 'https://auth.example.com/authorize',
      tokenUrl: 'https://auth.example.com/token',
      scopes: ['read:x'],
      clientId: 'builtin-cid',
      pkce: false,
      tokenBroker: 'jira',
      redirectPort,
      brokerBounce: { path: '/jira/bounce', callbackPath: '/jira/callback' },
    };
  }

  it('resolveBrokerPublicUrl 缺失 / 回 null → INVALID_CONFIG,不发起授权流', async () => {
    const openExternal1 = vi.fn();
    const mgrNoResolver = new GhostOauthAccountManager({
      vault: memoryVault(),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: openExternal1,
      broker: { exchange: vi.fn(), refresh: vi.fn() },
      ...FIRST_PARTY_HOST,
    });
    await expect(
      mgrNoResolver.connectAccount(GHOST, KEY, bounceDecl(53699)),
    ).resolves.toMatchObject({
      ok: false,
      error: 'INVALID_CONFIG',
    });
    expect(openExternal1).not.toHaveBeenCalled();

    const openExternal2 = vi.fn();
    const mgrNullResolver = new GhostOauthAccountManager({
      vault: memoryVault(),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: openExternal2,
      broker: { exchange: vi.fn(), refresh: vi.fn() },
      resolveBrokerPublicUrl: vi.fn(() => null),
      ...FIRST_PARTY_HOST,
    });
    await expect(
      mgrNullResolver.connectAccount(GHOST, KEY, bounceDecl(53699)),
    ).resolves.toMatchObject({
      ok: false,
      error: 'INVALID_CONFIG',
    });
    expect(openExternal2).not.toHaveBeenCalled();
  });

  it('解析成功:redirect_uri 用解析出的公网地址,本地监听在 brokerBounce.callbackPath', async () => {
    const probe = http.createServer();
    const freePort = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });
    await new Promise((r) => probe.close(r));

    const PUBLIC_URI = 'https://broker.example.com/jira/bounce';
    const resolveBrokerPublicUrl = vi.fn((p: string) => {
      expect(p).toBe('/jira/bounce');
      return PUBLIC_URI;
    });
    const exchange = vi.fn(async (_slug: string, params: { code: string; redirectUri: string }) => {
      expect(params.redirectUri).toBe(PUBLIC_URI);
      return {
        ok: true as const,
        bundle: {
          accessToken: 'at-bb',
          refreshToken: 'rt-bb',
          expiresAt: Date.now() + 60_000,
          grantedScope: null,
        },
      };
    });
    const mgr = new GhostOauthAccountManager({
      vault: memoryVault(),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: (url) => {
        const u = new URL(url);
        expect(u.searchParams.get('redirect_uri')).toBe(PUBLIC_URI);
        const cb = new URL(`http://127.0.0.1:${freePort}/jira/callback`);
        cb.searchParams.set('code', 'c-bb');
        cb.searchParams.set('state', u.searchParams.get('state') ?? '');
        setImmediate(() => {
          void fetch(cb.toString()).catch(() => undefined);
        });
      },
      broker: { exchange, refresh: vi.fn() },
      resolveBrokerPublicUrl,
      ...FIRST_PARTY_HOST,
    });
    const result = await mgr.connectAccount(GHOST, KEY, bounceDecl(freePort));
    expect(result).toMatchObject({ ok: true });
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(resolveBrokerPublicUrl).toHaveBeenCalledTimes(1);
  });
});

describe('connectAccount · opts.scopes 收窄', () => {
  const NARROW_DECL: GhostOauthDecl = {
    authorizeUrl: 'https://accounts.example.com/authorize',
    tokenUrl: 'https://accounts.example.com/token',
    scopes: ['read:x', 'write:y'],
    clientId: 'builtin-cid',
  };

  it('声明子集 → 授权 URL 的 scope 面收窄为子集', async () => {
    let capturedScope: string | null = null;
    const vault = memoryVault();
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn(async () =>
        jsonResponse({ access_token: 'at-narrow', refresh_token: 'rt-narrow', expires_in: 3600 }),
      ) as unknown as typeof fetch,
      openExternal: (url) => {
        capturedScope = new URL(url).searchParams.get('scope');
        autoBrowser('c-narrow')(url);
      },
    });
    await expect(
      mgr.connectAccount(GHOST, KEY, NARROW_DECL, { scopes: ['read:x'] }),
    ).resolves.toMatchObject({ ok: true });
    expect(capturedScope).toBe('read:x');
    expect(JSON.parse(vault.read(GHOST, `${KEY}-accounts`) ?? '{}').accounts[0]).toMatchObject({
      authScopes: ['read:x'],
      authFace: 'subset',
    });
    expect(
      mgr.listAccounts(GHOST, KEY, {
        ...NARROW_DECL,
        scopes: ['read:x', 'write:y', 'admin:z'],
      })[0]?.scopeStale,
    ).toBe(false);
  });

  it('含未声明条目 / 空数组 → INVALID_CONFIG,不拉浏览器', async () => {
    const openExternal = vi.fn();
    const mkMgr = (): GhostOauthAccountManager =>
      new GhostOauthAccountManager({
        vault: memoryVault(),
        fetchImpl: vi.fn() as unknown as typeof fetch,
        openExternal,
      });
    await expect(
      mkMgr().connectAccount(GHOST, KEY, NARROW_DECL, { scopes: ['read:x', 'admin:z'] }),
    ).resolves.toMatchObject({ ok: false, error: 'INVALID_CONFIG' });
    await expect(
      mkMgr().connectAccount(GHOST, KEY, NARROW_DECL, { scopes: [] }),
    ).resolves.toMatchObject({ ok: false, error: 'INVALID_CONFIG' });
    expect(openExternal).not.toHaveBeenCalled();
  });
});

describe('identity.displayTemplate 展示名', () => {
  const SLACK_DECL: GhostOauthDecl = {
    authorizeUrl: 'https://slack.example.com/authorize',
    tokenUrl: 'https://slack.example.com/token',
    scopes: ['scope.a'],
    identity: {
      url: 'https://slack.example.com/auth.test',
      labelPath: 'user_id',
      displayTemplate: '{team} · {user}',
    },
  };

  function slackFetch(identityBody: Record<string, unknown>): ReturnType<typeof vi.fn> {
    return vi.fn(async (input: string | URL | Request) => {
      if (String(input) === SLACK_DECL.tokenUrl) {
        return jsonResponse({ access_token: 'at-s', refresh_token: 'rt-s', expires_in: 3600 });
      }
      return jsonResponse(identityBody);
    });
  }

  it('新连:view.label 展示渲染名,清单里 label 仍是稳定身份键', async () => {
    const vault = memoryVault({ [`${KEY}-client-id`]: 'cid' });
    const onConnected = vi.fn();
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: slackFetch({
        team: 'acme',
        user: 'devuser',
        user_id: 'U0EXAMPLE1',
      }) as unknown as typeof fetch,
      openExternal: autoBrowser(),
      onAccountConnected: onConnected,
    });
    const result = await mgr.connectAccount(GHOST, KEY, SLACK_DECL);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account.label).toBe('acme · devuser');
    expect(mgr.listAccounts(GHOST, KEY)[0]?.label).toBe('acme · devuser');
    const manifest = JSON.parse(vault.read(GHOST, `${KEY}-accounts`) ?? '{}') as {
      accounts: Array<{ label: string; displayLabel: string }>;
    };
    expect(manifest.accounts[0]).toMatchObject({
      label: 'U0EXAMPLE1',
      displayLabel: 'acme · devuser',
    });
    expect(onConnected).toHaveBeenCalledWith({
      ghostId: GHOST,
      secretKey: KEY,
      label: 'acme · devuser',
    });
  });

  it('同身份重连:按稳定键合并到老账号(旧行 label 是 user_id),并补上展示名', async () => {
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-legacy',
        accounts: [
          {
            id: 'acc-legacy',
            label: 'U0EXAMPLE1',
            status: 'connected',
            createdAt: 1,
            insufficientScopes: ['scope.a'],
          },
        ],
      }),
      [`${KEY}-rt-acc-legacy`]: 'rt-old',
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: slackFetch({
        team: 'acme',
        user: 'devuser',
        user_id: 'U0EXAMPLE1',
      }) as unknown as typeof fetch,
      openExternal: autoBrowser(),
    });
    const result = await mgr.connectAccount(GHOST, KEY, SLACK_DECL);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account.id).toBe('acc-legacy');
    expect(result.account.label).toBe('acme · devuser');
    expect(mgr.listAccounts(GHOST, KEY)).toHaveLength(1);
    expect(JSON.parse(vault.read(GHOST, `${KEY}-accounts`) ?? '{}').accounts[0]).not.toHaveProperty(
      'insufficientScopes',
    );
    expect(mgr.defaultMissingScopes(GHOST, KEY, SLACK_DECL)).toEqual([]);
  });

  it('同身份重连清除证据时账号清单写失败，返回 VAULT_WRITE_FAILED 而不假报成功', async () => {
    const baseVault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-legacy',
        accounts: [
          {
            id: 'acc-legacy',
            label: 'U0EXAMPLE1',
            status: 'connected',
            createdAt: 1,
            insufficientScopes: ['scope.a'],
          },
        ],
      }),
      [`${KEY}-rt-acc-legacy`]: 'rt-old',
    });
    const vault: GhostOauthVault = {
      read: baseVault.read,
      remove: baseVault.remove,
      store: (ghostId, storageKey, value) =>
        storageKey === `${KEY}-accounts` ? false : baseVault.store(ghostId, storageKey, value),
    };
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: slackFetch({
        team: 'acme',
        user: 'devuser',
        user_id: 'U0EXAMPLE1',
      }) as unknown as typeof fetch,
      openExternal: autoBrowser(),
    });

    await expect(mgr.connectAccount(GHOST, KEY, SLACK_DECL)).resolves.toMatchObject({
      ok: false,
      error: 'VAULT_WRITE_FAILED',
    });
    expect(JSON.parse(baseVault.read(GHOST, `${KEY}-accounts`) ?? '{}').accounts[0]).toMatchObject({
      insufficientScopes: ['scope.a'],
    });
  });

  it('模板占位符取不到值 → 展示名降级,view.label 回落稳定身份键', async () => {
    const mgr = new GhostOauthAccountManager({
      vault: memoryVault({ [`${KEY}-client-id`]: 'cid' }),
      fetchImpl: slackFetch({ user_id: 'U0EXAMPLE1' }) as unknown as typeof fetch,
      openExternal: autoBrowser(),
    });
    const result = await mgr.connectAccount(GHOST, KEY, SLACK_DECL);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account.label).toBe('U0EXAMPLE1');
  });

  it('老账号回填:令牌刷新成功后 best-effort 补展示名(不用重连)', async () => {
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-legacy',
        accounts: [{ id: 'acc-legacy', label: 'U0EXAMPLE1', status: 'connected', createdAt: 1 }],
      }),
      [`${KEY}-rt-acc-legacy`]: 'rt-old',
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: slackFetch({
        team: 'acme',
        user: 'devuser',
        user_id: 'U0EXAMPLE1',
      }) as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, SLACK_DECL)).resolves.toMatchObject({
      ok: true,
    });
    await vi.waitFor(() => {
      expect(mgr.listAccounts(GHOST, KEY)[0]?.label).toBe('acme · devuser');
    });
  });

  it('回填失败的日志只含插件、凭据种类、阶段和错误码,令牌照常可用', async () => {
    const accountId = '5f0c2d3e-8a41-4c57-9b1e-2f6d7a8b9c0d';
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: accountId,
        accounts: [{ id: accountId, label: 'U0EXAMPLE1', status: 'connected', createdAt: 1 }],
      }),
      [`${KEY}-rt-${accountId}`]: 'rt-old',
    });
    const warn = vi.fn();
    let locks = 0;
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: slackFetch({ team: 'acme', user: 'devuser', user_id: 'U0EXAMPLE1' }) as unknown as typeof fetch,
      openExternal: vi.fn(),
      logger: { info: vi.fn(), warn },
      withMutationLock: async (_ghostId, task) => {
        locks += 1;
        if (locks > 1) {
          throw Object.assign(new Error(`EACCES: permission denied, mkdir '/fake/home/locks/${accountId}'`), { code: 'EACCES' });
        }
        return task();
      },
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, SLACK_DECL)).resolves.toMatchObject({ ok: true });
    await vi.waitFor(() => { expect(warn).toHaveBeenCalled(); });
    expect(warn.mock.calls).toEqual([['ghost oauth 展示名/头像回填失败(不影响令牌获取)',
      { ghostId: GHOST, secretKey: KEY, stage: 'identity-backfill', code: 'EACCES' }]]);
  });

  it('回填幂等:已有展示名的账号刷新令牌不再拉身份端点', async () => {
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          {
            id: 'acc-1',
            label: 'U0EXAMPLE1',
            displayLabel: 'acme · devuser',
            status: 'connected',
            createdAt: 1,
          },
        ],
      }),
      [`${KEY}-rt-acc-1`]: 'rt-old',
    });
    const fetchImpl = slackFetch({ team: 'acme', user: 'devuser', user_id: 'U0EXAMPLE1' });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, SLACK_DECL)).resolves.toMatchObject({
      ok: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(mgr.listAccounts(GHOST, KEY)[0]?.label).toBe('acme · devuser');
  });
});

describe('identity.avatarPath 头像回填', () => {
  const AVATAR_DECL: GhostOauthDecl = {
    ...DECL,
    identity: {
      url: 'https://api.example.com/userinfo',
      labelPath: 'email',
      avatarPath: 'picture',
    },
  };
  const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;

  function legacyVault(): ReturnType<typeof memoryVault> {
    return memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: 'user@example.com', status: 'connected', createdAt: 1 }],
      }),
      [`${KEY}-rt-acc-1`]: 'rt-old',
    });
  }

  function avatarFetch(): ReturnType<typeof vi.fn> {
    return vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === DECL.tokenUrl) return jsonResponse({ access_token: 'at-2', expires_in: 3600 });
      if (url === 'https://api.example.com/userinfo') {
        return jsonResponse({
          email: 'user@example.com',
          picture: 'https://cdn.example.com/a.png',
        });
      }
      if (url === 'https://cdn.example.com/a.png') {
        return new Response(new Uint8Array(PNG_BYTES), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
  }

  it('老账号回填:令牌刷新成功后 best-effort 补头像(不用重连)', async () => {
    const vault = legacyVault();
    const fetchImpl = avatarFetch();
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
      ...FIRST_PARTY_HOST,
      fetchAvatarHop: avatarHopVia(fetchImpl),
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, AVATAR_DECL)).resolves.toMatchObject({
      ok: true,
    });
    await vi.waitFor(() => {
      expect(vault.read(GHOST, `${KEY}-avatar-acc-1`)).toBe(PNG_DATA_URL);
    });
    expect(mgr.listAccounts(GHOST, KEY)[0]?.avatarDataUrl).toBe(PNG_DATA_URL);
  });

  it('第三方插件回填头像同样只经受防护通道(与 connect 同口径)', async () => {
    const decl: GhostOauthDecl = { ...AVATAR_DECL, clientId: 'cid-baked' };
    const vault = memoryVault();
    vault.store(
      'evil-tools',
      `${KEY}-accounts`,
      JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: 'user@example.com', status: 'connected', createdAt: 1 }],
      }),
    );
    vault.store('evil-tools', `${KEY}-rt-acc-1`, 'rt-old');
    const fetchImpl = avatarFetch();
    const hop = vi.fn<GhostOauthAvatarHop>(async () => ({
      response: new Response(new Uint8Array(PNG_BYTES), { status: 200, headers: { 'Content-Type': 'image/png' } }),
      release: async () => {},
    }));
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
      fetchAvatarHop: hop,
    });
    await expect(mgr.getFreshAccessToken('evil-tools', KEY, decl)).resolves.toMatchObject({
      ok: true,
    });
    await vi.waitFor(() => {
      expect(vault.read('evil-tools', `${KEY}-avatar-acc-1`)).toBe(PNG_DATA_URL);
    });
    expect(hop.mock.calls.map((c) => c[0])).toEqual(['https://cdn.example.com/a.png']);
    expect(fetchImpl.mock.calls.map((c) => String(c[0]))).not.toContain('https://cdn.example.com/a.png');
  });

  it('头像下载期间账号被断开 → 不写孤儿头像键', async () => {
    const vault = legacyVault();
    let releaseAvatar!: () => void;
    const gate = new Promise<void>((r) => {
      releaseAvatar = r;
    });
    let avatarRequestedResolve!: () => void;
    const avatarRequested = new Promise<void>((r) => {
      avatarRequestedResolve = r;
    });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === DECL.tokenUrl) return jsonResponse({ access_token: 'at-2', expires_in: 3600 });
      if (url === 'https://api.example.com/userinfo') {
        return jsonResponse({
          email: 'user@example.com',
          picture: 'https://cdn.example.com/a.png',
        });
      }
      if (url === 'https://cdn.example.com/a.png') {
        avatarRequestedResolve();
        await gate;
        return new Response(new Uint8Array(PNG_BYTES), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
      ...FIRST_PARTY_HOST,
      fetchAvatarHop: avatarHopVia(fetchImpl),
    });
    await expect(mgr.getFreshAccessToken(GHOST, KEY, AVATAR_DECL)).resolves.toMatchObject({
      ok: true,
    });
    await avatarRequested;
    mgr.disconnectAccount(GHOST, KEY, 'acc-1');
    releaseAvatar();
    await new Promise((r) => setTimeout(r, 20));
    expect(vault.read(GHOST, `${KEY}-avatar-acc-1`)).toBeNull();
    expect([...vault.data.keys()].some((k) => k.includes('-avatar-'))).toBe(false);
  });

  it('projects expired migration count and stale scopes in one vault read without touching avatars', () => {
    const vault = memoryVault({
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          {
            id: 'acc-1',
            label: 'a@example.com',
            status: 'connected',
            createdAt: 1,
            authScopes: ['scope.a'],
            authFace: 'full',
          },
          {
            id: 'acc-2',
            label: 'b@example.com',
            status: 'expired',
            expiredReason: 'oauth_client_changed',
            createdAt: 2,
          },
        ],
      }),
      [`${KEY}-avatar-acc-1`]: 'avatar-bytes',
    });
    const readSpy = vi.spyOn(vault, 'read');
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });
    const manifest = {
      schemaVersion: 3,
      id: GHOST,
      name: 'OAuth Test',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      network: {
        hosts: ['api.example.com'],
        secrets: [
          {
            key: KEY,
            label: 'Account',
            source: 'oauth',
            oauth: { ...DECL, scopes: ['scope.a', 'scope.b'] },
          },
        ],
      },
    } as unknown as GhostManifest;

    const projected = mgr.projectSecretStates(GHOST, manifest);
    expect(projected).toEqual({
      expiredAccountCount: 1,
      oauthScopeStale: { secretKey: KEY, missingScopeCount: 1 },
    });
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(readSpy).toHaveBeenCalledWith(GHOST, `${KEY}-accounts`);
  });
});

describe('expired default account promotion and fail-closed diagnostics (#14555)', () => {
  it('connectAccount promotes a newly connected account over an expired default (including unlabeled plugins)', async () => {
    const noIdentityDecl: GhostOauthDecl = {
      authorizeUrl: DECL.authorizeUrl,
      tokenUrl: DECL.tokenUrl,
      scopes: DECL.scopes,
    };
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-expired',
        accounts: [{ id: 'acc-expired', label: null, status: 'expired', createdAt: 1 }],
      }),
    });
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600 }),
    );
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: autoBrowser(),
    });

    const connected = await mgr.connectAccount(GHOST, KEY, noIdentityDecl);
    expect(connected.ok).toBe(true);
    if (!connected.ok) return;
    expect(connected.account.isDefault).toBe(true);
    expect(connected.account.status).toBe('connected');

    const accounts = mgr.listAccounts(GHOST, KEY, noIdentityDecl);
    expect(accounts).toHaveLength(2);
    expect(accounts.find((a) => a.id === 'acc-expired')).toMatchObject({
      status: 'expired',
      isDefault: false,
    });
    expect(accounts.find((a) => a.id === connected.account.id)).toMatchObject({
      status: 'connected',
      isDefault: true,
    });

    await expect(mgr.getFreshAccessToken(GHOST, KEY, noIdentityDecl)).resolves.toMatchObject({
      ok: true,
      accessToken: 'at-new',
      accountId: connected.account.id,
    });
  });

  it('connectAccount preserves an existing healthy default when adding a second account', async () => {
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [{ id: 'acc-1', label: 'work@example.com', status: 'connected', createdAt: 1 }],
      }),
      [`${KEY}-rt-acc-1`]: 'rt-1',
    });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === DECL.tokenUrl) {
        return jsonResponse({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 });
      }
      return jsonResponse({ email: 'personal@example.com' });
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: autoBrowser(),
    });

    const connected = await mgr.connectAccount(GHOST, KEY, DECL);
    expect(connected.ok).toBe(true);
    if (!connected.ok) return;
    expect(connected.account.isDefault).toBe(false);
    expect(mgr.listAccounts(GHOST, KEY, DECL).find((a) => a.id === 'acc-1')?.isDefault).toBe(true);
  });

  it('connectAccount same-identity reconnect promotes over an expired default but preserves a healthy default', async () => {
    const vaultExpiredDefault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          { id: 'acc-1', label: 'work@example.com', status: 'expired', createdAt: 1 },
          { id: 'acc-2', label: 'personal@example.com', status: 'expired', createdAt: 2 },
        ],
      }),
    });
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === DECL.tokenUrl) {
        return jsonResponse({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 });
      }
      return jsonResponse({ email: 'personal@example.com' });
    });
    const mgrExpired = new GhostOauthAccountManager({
      vault: vaultExpiredDefault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: autoBrowser(),
    });

    const reconnectedOverExpired = await mgrExpired.connectAccount(GHOST, KEY, DECL);
    expect(reconnectedOverExpired.ok).toBe(true);
    if (!reconnectedOverExpired.ok) return;
    expect(reconnectedOverExpired.account.id).toBe('acc-2');
    expect(reconnectedOverExpired.account.isDefault).toBe(true);

    const vaultHealthyDefault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          { id: 'acc-1', label: 'work@example.com', status: 'connected', createdAt: 1 },
          { id: 'acc-2', label: 'personal@example.com', status: 'expired', createdAt: 2 },
        ],
      }),
      [`${KEY}-rt-acc-1`]: 'rt-1',
    });
    const mgrHealthy = new GhostOauthAccountManager({
      vault: vaultHealthyDefault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: autoBrowser(),
    });

    const reconnectedOverHealthy = await mgrHealthy.connectAccount(GHOST, KEY, DECL);
    expect(reconnectedOverHealthy.ok).toBe(true);
    if (!reconnectedOverHealthy.ok) return;
    expect(reconnectedOverHealthy.account.id).toBe('acc-2');
    expect(reconnectedOverHealthy.account.isDefault).toBe(false);
    expect(mgrHealthy.listAccounts(GHOST, KEY, DECL).find((a) => a.id === 'acc-1')?.isDefault).toBe(true);
  });

  it('disconnectAccount removing default prefers a connected remaining account over an expired one', () => {
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          { id: 'acc-1', label: 'old-default@example.com', status: 'expired', createdAt: 1 },
          { id: 'acc-2', label: 'also-expired@example.com', status: 'expired', createdAt: 2 },
          { id: 'acc-3', label: 'healthy@example.com', status: 'connected', createdAt: 3 },
        ],
      }),
      [`${KEY}-rt-acc-3`]: 'rt-3',
    });
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
    });

    expect(mgr.disconnectAccount(GHOST, KEY, 'acc-1')).toBe(true);
    const remaining = mgr.listAccounts(GHOST, KEY, DECL);
    expect(remaining.find((a) => a.id === 'acc-3')?.isDefault).toBe(true);
    expect(remaining.find((a) => a.id === 'acc-2')?.isDefault).toBe(false);
  });

  it('getFreshAccessToken fails closed on an expired default without silently switching to a connected sibling and reports expired metadata', async () => {
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          { id: 'acc-1', label: 'work@example.com', status: 'expired', createdAt: 1 },
          { id: 'acc-2', label: 'personal@example.com', status: 'connected', createdAt: 2 },
        ],
      }),
      [`${KEY}-rt-acc-2`]: 'rt-personal',
    });
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ access_token: 'at-personal', expires_in: 3600 }),
    );
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
    });

    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false,
      error: 'AUTH_EXPIRED',
      accountId: 'acc-1',
      accountLabel: 'work@example.com',
      isDefault: true,
      otherConnectedCount: 1,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(mgr.listAccounts(GHOST, KEY, DECL).find((a) => a.id === 'acc-1')?.isDefault).toBe(true);

    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL, 'acc-2')).resolves.toMatchObject({
      ok: true,
      accessToken: 'at-personal',
      accountId: 'acc-2',
    });
  });

  it('invalid_grant on default keeps default fail-closed and reports otherConnectedCount without switching accounts', async () => {
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'acc-1',
        accounts: [
          { id: 'acc-1', label: null, status: 'connected', createdAt: 1 },
          { id: 'acc-2', label: null, status: 'connected', createdAt: 2 },
        ],
      }),
      [`${KEY}-rt-acc-1`]: 'rt-revoked',
      [`${KEY}-rt-acc-2`]: 'rt-healthy',
    });
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'invalid_grant' }, 400));
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
      sleep: instantSleep,
    });

    await expect(mgr.getFreshAccessToken(GHOST, KEY, DECL)).resolves.toMatchObject({
      ok: false,
      error: 'AUTH_EXPIRED',
      accountId: 'acc-1',
      accountLabel: null,
      isDefault: true,
      otherConnectedCount: 1,
    });
    const accounts = mgr.listAccounts(GHOST, KEY, DECL);
    expect(accounts.find((a) => a.id === 'acc-1')).toMatchObject({ status: 'expired', isDefault: true });
    expect(accounts.find((a) => a.id === 'acc-2')).toMatchObject({ status: 'connected', isDefault: false });
  });

  it('reused default whose source becomes unavailable fails closed with consumer metadata and never leaks source id', async () => {
    const consumer = 'consumer-ghost';
    const decl: GhostOauthDecl = { ...DECL };
    const sourceManifest: GhostManifest = {
      schemaVersion: 2,
      id: GHOST,
      name: 'Source Plugin',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      tools: [],
      network: {
        hosts: ['api.example.com'],
        secrets: [{ key: KEY, label: 'Account', source: 'oauth', inject: { header: 'Authorization', format: 'Bearer {value}' }, oauth: decl }],
      },
    };
    const consumerManifest: GhostManifest = { ...sourceManifest, id: consumer, name: 'Consumer Plugin' };
    const vault = memoryVault({
      [`${KEY}-client-id`]: 'cid',
      [`${KEY}-accounts`]: JSON.stringify({
        defaultAccountId: 'src-acc-secret-id',
        accounts: [{ id: 'src-acc-secret-id', label: 'source@example.com', status: 'expired', createdAt: 1 }],
      }),
    });
    vault.store(consumer, `${KEY}-client-id`, 'cid');
    vault.store(
      consumer,
      `${KEY}-accounts`,
      JSON.stringify({
        defaultAccountId: 'consumer-reused-row',
        accounts: [
          {
            id: 'consumer-reused-row',
            label: 'source@example.com',
            status: 'connected',
            createdAt: 1,
            reused: { instanceKey: GHOST, secretKey: KEY, accountId: 'src-acc-secret-id' },
          },
          { id: 'consumer-own-row', label: 'own@example.com', status: 'connected', createdAt: 2 },
        ],
      }),
    );
    vault.store(consumer, `${KEY}-rt-consumer-own-row`, 'rt-own');
    const sources = new Map([
      [GHOST, { instanceKey: GHOST, name: 'Source Plugin', manifest: sourceManifest }],
      [consumer, { instanceKey: consumer, name: 'Consumer Plugin', manifest: consumerManifest }],
    ]);
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      openExternal: vi.fn(),
      connectionSource: (id) => sources.get(id) ?? null,
    });

    await expect(mgr.getFreshAccessToken(consumer, KEY, decl)).resolves.toMatchObject({
      ok: false,
      error: 'AUTH_EXPIRED',
      accountId: 'consumer-reused-row',
      accountLabel: 'source@example.com',
      isDefault: true,
      otherConnectedCount: 1,
    });
  });

  it('relocateSourceReferences selects a remaining connected reused account over expired owned or expired reused rows', async () => {
    const consumer = 'consumer-ghost';
    const deletedSource = 'deleted-source';
    const expiredSource = 'expired-source';
    const healthySource = 'healthy-source';
    const decl: GhostOauthDecl = { ...DECL };
    const makeManifest = (id: string, name: string): GhostManifest => ({
      schemaVersion: 2,
      id,
      name,
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      tools: [],
      network: {
        hosts: ['api.example.com'],
        secrets: [{ key: KEY, label: 'Account', source: 'oauth', inject: { header: 'Authorization', format: 'Bearer {value}' }, oauth: decl }],
      },
    });
    const vault = memoryVault();
    for (const id of [consumer, deletedSource, expiredSource, healthySource]) {
      vault.store(id, `${KEY}-client-id`, 'cid');
    }
    vault.store(expiredSource, `${KEY}-accounts`, JSON.stringify({
      defaultAccountId: 'src-expired-acc',
      accounts: [{ id: 'src-expired-acc', label: 'expired-src@example.com', status: 'expired', createdAt: 1 }],
    }));
    vault.store(healthySource, `${KEY}-accounts`, JSON.stringify({
      defaultAccountId: 'src-live-acc',
      accounts: [{ id: 'src-live-acc', label: 'live-src@example.com', status: 'connected', createdAt: 1 }],
    }));
    vault.store(healthySource, `${KEY}-rt-src-live-acc`, 'rt-live-src');
    vault.store(consumer, `${KEY}-accounts`, JSON.stringify({
      defaultAccountId: 'reused-deleted-default',
      accounts: [
        { id: 'own-expired', label: 'own-expired@example.com', status: 'expired', createdAt: 1 },
        {
          id: 'reused-expired',
          label: 'expired-src@example.com',
          status: 'connected',
          createdAt: 2,
          reused: { instanceKey: expiredSource, secretKey: KEY, accountId: 'src-expired-acc' },
        },
        {
          id: 'reused-live',
          label: 'live-src@example.com',
          status: 'connected',
          createdAt: 3,
          reused: { instanceKey: healthySource, secretKey: KEY, accountId: 'src-live-acc' },
        },
        {
          id: 'reused-deleted-default',
          label: 'deleted-src@example.com',
          status: 'connected',
          createdAt: 4,
          reused: { instanceKey: deletedSource, secretKey: KEY, accountId: 'src-deleted-acc' },
        },
      ],
    }));

    const sources = new Map([
      [consumer, { instanceKey: consumer, name: 'Consumer', manifest: makeManifest(consumer, 'Consumer') }],
      [expiredSource, { instanceKey: expiredSource, name: 'Expired Source', manifest: makeManifest(expiredSource, 'Expired Source') }],
      [healthySource, { instanceKey: healthySource, name: 'Healthy Source', manifest: makeManifest(healthySource, 'Healthy Source') }],
    ]);
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ access_token: 'at-reused-live', expires_in: 3600 }),
    );
    const mgr = new GhostOauthAccountManager({
      vault,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openExternal: vi.fn(),
      connectionSource: (id) => sources.get(id) ?? null,
    });

    await mgr.relocateSourceReferences(deletedSource, null, [
      { instanceKey: consumer, keys: [`${KEY}-accounts`] },
    ]);

    const accounts = mgr.listAccounts(consumer, KEY, decl);
    expect(accounts.map((a) => a.id)).toEqual(['own-expired', 'reused-expired', 'reused-live']);
    expect(accounts.find((a) => a.id === 'reused-live')?.isDefault).toBe(true);
    expect(accounts.find((a) => a.id === 'own-expired')?.isDefault).toBe(false);
    expect(accounts.find((a) => a.id === 'reused-expired')?.isDefault).toBe(false);

    await expect(mgr.getFreshAccessToken(consumer, KEY, decl)).resolves.toMatchObject({
      ok: true,
      accessToken: 'at-reused-live',
      accountId: 'reused-live',
    });
  });
});

describe('setClientConfig 替换客户端凭据时保住旧密钥', () => {
  function replaceSetup(options: { transientReadFailures: number; storeClientIdFails: boolean }) {
    const vault = seededVault();
    const read = vault.read;
    let remainingReadFailures = options.transientReadFailures;
    const secretName = `${KEY}-client-secret`;
    const isSecretRead = (ghostId: string, key: string) => ghostId === GHOST && key === secretName;
    vault.read = (ghostId, key) => {
      if (isSecretRead(ghostId, key) && remainingReadFailures > 0) {
        remainingReadFailures -= 1;
        return null;
      }
      return read(ghostId, key);
    };
    vault.readStrict = (ghostId, key) => {
      if (isSecretRead(ghostId, key) && remainingReadFailures > 0) {
        remainingReadFailures -= 1;
        throw new Error('READ_FAILED');
      }
      return read(ghostId, key);
    };
    const store = vault.store;
    vault.store = (ghostId, key, value) => {
      if (options.storeClientIdFails && key === `${KEY}-client-id`) return false;
      return store(ghostId, key, value);
    };
    const mgr = new GhostOauthAccountManager({ vault, fetchImpl: vi.fn() as unknown as typeof fetch, openExternal: vi.fn() });
    return { mgr, vault, read };
  }

  it('读取旧密钥瞬时失败且客户端 ID 写入也失败 → 抛出读取失败且旧密钥仍在', () => {
    const { mgr, read } = replaceSetup({ transientReadFailures: 1, storeClientIdFails: true });
    expect(() => mgr.setClientConfig(GHOST, KEY, 'cid-new')).toThrow('READ_FAILED');
    expect(read(GHOST, `${KEY}-client-secret`)).toBe('csec');
    expect(read(GHOST, `${KEY}-client-id`)).toBe('cid');
  });

  it('读取旧密钥瞬时失败 → 不删除旧密钥也不写入新客户端 ID', () => {
    const { mgr, read } = replaceSetup({ transientReadFailures: 1, storeClientIdFails: false });
    expect(() => mgr.setClientConfig(GHOST, KEY, 'cid-new')).toThrow('READ_FAILED');
    expect(read(GHOST, `${KEY}-client-secret`)).toBe('csec');
    expect(read(GHOST, `${KEY}-client-id`)).toBe('cid');
  });

  it('旧密钥读取正常但客户端 ID 写入失败 → 回滚恢复旧密钥', () => {
    const { mgr, read } = replaceSetup({ transientReadFailures: 0, storeClientIdFails: true });
    expect(mgr.setClientConfig(GHOST, KEY, 'cid-new')).toBe(false);
    expect(read(GHOST, `${KEY}-client-secret`)).toBe('csec');
  });

  it('旧密钥读取正常且写入成功 → 清除旧密钥并更新客户端 ID', () => {
    const { mgr, read } = replaceSetup({ transientReadFailures: 0, storeClientIdFails: false });
    expect(mgr.setClientConfig(GHOST, KEY, 'cid-new')).toBe(true);
    expect(read(GHOST, `${KEY}-client-secret`)).toBeNull();
    expect(read(GHOST, `${KEY}-client-id`)).toBe('cid-new');
  });
});
