import { describe, expect, it, vi } from 'vitest';
import { createGhostSecretStore, type GhostSecretStorageIo } from '../../secrets/ghostSecretStoreCore.js';
import { ghostSecretStorageKey } from '../../../shared/providerSecrets.js';
import { GhostOauthAccountManager, type GhostOauthDecl } from '../ghostOauthAccounts.js';
import { handleGhostOauthRequest } from '../runtime/ghostOauthEndpoint.js';
import { GhostConnectionManager } from '../ghostConnections.js';
import { handleGhostConnectionsRequest } from '../runtime/ghostConnectionsEndpoint.js';

type RemovalFailure = 'result' | 'throw';
const failureModes: RemovalFailure[] = ['result', 'throw'];

function createIo() {
  const records = new Map<string, string>();
  const failures = new Map<string, RemovalFailure>();
  const failWrites = new Set<string>();
  const io: GhostSecretStorageIo & {
    records: Map<string, string>;
    failures: Map<string, RemovalFailure>;
    failWrites: Set<string>;
  } = {
    records,
    failures,
    failWrites,
    isAvailable: () => true,
    read: (key) => records.get(key) ?? null,
    readStrict: (key) => records.get(key) ?? null,
    saved: (key) => records.has(key),
    write: (key, value) => {
      if (failWrites.has(key)) return false;
      records.set(key, value);
      return true;
    },
    remove: (key) => {
      const failure = failures.get(key);
      if (failure === 'throw') throw new Error('disk failure fake-secret-value /private/fixture/secret.enc');
      if (failure === 'result') return { success: false, error: 'remove_failed' };
      records.delete(key);
      return { success: true };
    },
    list: () => [...records.keys()],
  };
  return io;
}

function secretKey(instanceKey: string, storageKey: string): string {
  return ghostSecretStorageKey(instanceKey, storageKey);
}

const GHOST = 'demo';
const OAUTH_KEY = 'acct';
const OAUTH_DECL: GhostOauthDecl = {
  authorizeUrl: 'https://accounts.example.test/authorize',
  tokenUrl: 'https://accounts.example.test/token',
  scopes: ['scope.a'],
  identity: { url: 'https://api.example.test/userinfo', labelPath: 'email' },
};
const OAUTH_SECRETS = new Map([[OAUTH_KEY, OAUTH_DECL]]);

function createSetup() {
  const io = createIo();
  const log = { warn: vi.fn() };
  const store = createGhostSecretStore(io, { warn: log.warn });
  const oauth = new GhostOauthAccountManager({
    vault: {
      read: store.readGhostSecret,
      readStrict: store.readGhostSecretStrict,
      store: store.storeGhostSecret,
      remove: store.removeGhostSecret,
    },
    fetchImpl: vi.fn() as unknown as typeof fetch,
    openExternal: vi.fn(),
  });
  const connections = new GhostConnectionManager({
    vault: {
      read: store.readGhostSecret,
      readStrict: store.readGhostSecretStrict,
      store: store.storeGhostSecret,
      remove: store.removeGhostSecret,
      readTail: store.readGhostSecretTail,
    },
  });
  return { io, log, store, oauth, connections };
}

function callOauth(manager: GhostOauthAccountManager, method: string, pathname: string, body = '') {
  return handleGhostOauthRequest({
    method,
    pathname,
    ghostId: GHOST,
    oauthSecrets: OAUTH_SECRETS,
    manager,
    readBodyText: async () => body,
    isCurrent: () => true,
  });
}

function callConnections(manager: GhostConnectionManager, method: string, pathname: string, onChanged = vi.fn()) {
  return handleGhostConnectionsRequest({
    method,
    pathname,
    ghostId: GHOST,
    decls: new Map([['gitlab', { label: 'GitLab', maxConnections: 4 }]]),
    manager,
    readBodyText: async () => '',
    isCurrent: () => true,
    confirmAddHost: async () => true,
    onChanged,
  });
}

describe('settings credential removal reports storage failures for oauth and connections', () => {
  it.each(failureModes)('DELETE oauth client reports 500 and keeps both client credentials when clearing the secret fails with %s', async (mode) => {
    const { io, store, oauth } = createSetup();
    store.storeGhostSecret(GHOST, `${OAUTH_KEY}-client-id`, 'fake-client-id');
    store.storeGhostSecret(GHOST, `${OAUTH_KEY}-client-secret`, 'fake-client-secret-value');
    io.failures.set(secretKey(GHOST, `${OAUTH_KEY}-client-secret`), mode);
    const outcome = await callOauth(oauth, 'DELETE', `/oauth/${OAUTH_KEY}/client`);
    expect(outcome).toEqual({ status: 500 });
    expect(store.readGhostSecret(GHOST, `${OAUTH_KEY}-client-id`)).toBe('fake-client-id');
    expect(store.readGhostSecret(GHOST, `${OAUTH_KEY}-client-secret`)).toBe('fake-client-secret-value');
    io.failures.clear();
    expect(await callOauth(oauth, 'DELETE', `/oauth/${OAUTH_KEY}/client`)).toEqual({ status: 204 });
    expect(store.readGhostSecret(GHOST, `${OAUTH_KEY}-client-id`)).toBeNull();
    expect(store.readGhostSecret(GHOST, `${OAUTH_KEY}-client-secret`)).toBeNull();
  });

  it.each(failureModes)('PUT oauth client replacing the client without a new secret reports 500 and keeps the old credentials when clearing the old secret fails with %s', async (mode) => {
    const { io, store, oauth } = createSetup();
    store.storeGhostSecret(GHOST, `${OAUTH_KEY}-client-id`, 'fake-old-client-id');
    store.storeGhostSecret(GHOST, `${OAUTH_KEY}-client-secret`, 'fake-old-client-secret-value');
    io.failures.set(secretKey(GHOST, `${OAUTH_KEY}-client-secret`), mode);
    const outcome = await callOauth(oauth, 'PUT', `/oauth/${OAUTH_KEY}/client`, JSON.stringify({ clientId: 'fake-new-client-id' }));
    expect(outcome).toEqual({ status: 500 });
    expect(store.readGhostSecret(GHOST, `${OAUTH_KEY}-client-id`)).toBe('fake-old-client-id');
    expect(store.readGhostSecret(GHOST, `${OAUTH_KEY}-client-secret`)).toBe('fake-old-client-secret-value');
    io.failures.clear();
    expect(await callOauth(oauth, 'PUT', `/oauth/${OAUTH_KEY}/client`, JSON.stringify({ clientId: 'fake-new-client-id' }))).toEqual({ status: 204 });
    expect(store.readGhostSecret(GHOST, `${OAUTH_KEY}-client-id`)).toBe('fake-new-client-id');
    expect(store.readGhostSecret(GHOST, `${OAUTH_KEY}-client-secret`)).toBeNull();
  });

  it.each(failureModes)('DELETE oauth account reports 500 and keeps the account listed when clearing the refresh token fails with %s', async (mode) => {
    const { io, store, oauth } = createSetup();
    store.storeGhostSecret(GHOST, `${OAUTH_KEY}-client-id`, 'fake-client-id');
    store.storeGhostSecret(GHOST, `${OAUTH_KEY}-accounts`, JSON.stringify({
      defaultAccountId: 'a1',
      accounts: [{ id: 'a1', label: 'user@example.test', status: 'connected', createdAt: 1 }],
    }));
    store.storeGhostSecret(GHOST, `${OAUTH_KEY}-rt-a1`, 'fake-refresh-token-value');
    io.failures.set(secretKey(GHOST, `${OAUTH_KEY}-rt-a1`), mode);
    const outcome = await callOauth(oauth, 'DELETE', `/oauth/${OAUTH_KEY}/accounts/a1`);
    expect(outcome).toEqual({ status: 500 });
    expect(oauth.listAccounts(GHOST, OAUTH_KEY, OAUTH_DECL).map((account) => account.id)).toEqual(['a1']);
    expect(store.readGhostSecret(GHOST, `${OAUTH_KEY}-rt-a1`)).toBe('fake-refresh-token-value');
    io.failures.clear();
    expect(await callOauth(oauth, 'DELETE', `/oauth/${OAUTH_KEY}/accounts/a1`)).toEqual({ status: 204 });
    expect(oauth.listAccounts(GHOST, OAUTH_KEY, OAUTH_DECL)).toEqual([]);
    expect(store.readGhostSecret(GHOST, `${OAUTH_KEY}-rt-a1`)).toBeNull();
  });

  it.each(failureModes)('DELETE connection reports 500 and keeps the connection when clearing its token fails with %s', async (mode) => {
    const { io, store, connections } = createSetup();
    const added = connections.upsert(GHOST, 'gitlab', { host: 'gitlab.example.test', token: 'fake-connection-token-value', max: 4 });
    if (!added.ok) throw new Error('fixture setup failed');
    const id = added.connection.id;
    io.failures.set(secretKey(GHOST, `gitlab-token-${id}`), mode);
    const onChanged = vi.fn();
    const outcome = await callConnections(connections, 'DELETE', `/connections/gitlab/${id}`, onChanged);
    expect(outcome).toEqual({ status: 500 });
    expect(onChanged).not.toHaveBeenCalled();
    expect(connections.list(GHOST, 'gitlab').map((connection) => connection.id)).toEqual([id]);
    expect(store.readGhostSecret(GHOST, `gitlab-token-${id}`)).toBe('fake-connection-token-value');
    io.failures.clear();
    expect(await callConnections(connections, 'DELETE', `/connections/gitlab/${id}`)).toEqual({ status: 204 });
    expect(connections.list(GHOST, 'gitlab')).toEqual([]);
    expect(store.readGhostSecret(GHOST, `gitlab-token-${id}`)).toBeNull();
  });

  it('DELETE connection reports 500 when updating the connection list fails and allows a retry', async () => {
    const { io, store, connections } = createSetup();
    const added = connections.upsert(GHOST, 'gitlab', { host: 'gitlab.example.test', token: 'fake-connection-token-value', max: 4 });
    if (!added.ok) throw new Error('fixture setup failed');
    const id = added.connection.id;
    io.failWrites.add(secretKey(GHOST, 'gitlab-connections'));
    const onChanged = vi.fn();
    expect(await callConnections(connections, 'DELETE', `/connections/gitlab/${id}`, onChanged)).toEqual({ status: 500 });
    expect(onChanged).not.toHaveBeenCalled();
    io.failWrites.clear();
    expect(await callConnections(connections, 'DELETE', `/connections/gitlab/${id}`, onChanged)).toEqual({ status: 204 });
    expect(onChanged).toHaveBeenCalledWith('gitlab');
    expect(connections.list(GHOST, 'gitlab')).toEqual([]);
    expect(store.readGhostSecret(GHOST, `gitlab-token-${id}`)).toBeNull();
  });
});
