import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createGhostSecretStore } from '../../../secrets/ghostSecretStoreCore.js';
import { GhostConnectionManager } from '../../ghostConnections.js';
import { GhostOauthAccountManager, type GhostOauthDecl } from '../../ghostOauthAccounts.js';
import { withGhostOauthMutationLock } from '../../ghostOauthMutationLock.js';
import { handleGhostConnectionsRequest } from '../ghostConnectionsEndpoint.js';
import { handleGhostOauthRequest } from '../ghostOauthEndpoint.js';
import { handleGhostSecretsRequest } from '../ghostSecretsEndpoint.js';

const GHOST = 'demo';
const ACCOUNT_ID = '5f0c2d3e-8a41-4c57-9b1e-2f6d7a8b9c0d';
const CONNECTION_ID = '7b9e4f10-3c62-4d8a-a5f7-1e0d9c8b7a65';
const TOKEN = 'token-sensitive-value';
const DIRECTORY = '/fake/home/safe-storage';
const DECL: GhostOauthDecl = {
  authorizeUrl: 'https://accounts.example.test/authorize',
  tokenUrl: 'https://accounts.example.test/token',
  scopes: ['read.a'],
};

type Logged = [message: string, details?: Record<string, unknown>];

function setup() {
  const data = new Map<string, string>();
  const warnings: Logged[] = [];
  const log = { info: vi.fn(), warn: (message: string, details?: Record<string, unknown>) => { warnings.push([message, details]); } };
  let failure: ((key: string) => Error) | null = null;
  let writeFailure: ((key: string) => Error) | null = null;
  const check = (key: string): void => { if (failure) throw failure(key); };
  const store = createGhostSecretStore({
    ownerScoped: true,
    isAvailable: () => true,
    read: (key) => data.get(key) ?? null,
    readStrict: (key) => { check(key); return data.get(key) ?? null; },
    saved: (key) => { check(key); return data.has(key); },
    write: (key, value) => { if (writeFailure) throw writeFailure(key); data.set(key, value); return true; },
    remove: (key) => { data.delete(key); return { success: true }; },
    list: () => [...data.keys()],
  }, { warn: (details, message) => { warnings.push([message, details]); } });
  const vault = {
    read: store.readGhostSecret,
    readStrict: store.readGhostSecretStrict,
    readTail: store.readGhostSecretTail,
    store: store.storeGhostSecret,
    remove: (id: string, key: string) => store.removeGhostSecret(id, key),
  };
  return {
    store, vault, log, warnings,
    oauth: new GhostOauthAccountManager({ vault, fetchImpl: vi.fn(), openExternal: vi.fn(), logger: log }),
    connections: new GhostConnectionManager({ vault }),
    failWith(next: (key: string) => Error) { failure = next; },
    failWritesWith(next: (key: string) => Error) { writeFailure = next; },
    expectWarnings(expected: Logged[]) {
      expect(warnings).toEqual(expected);
      const logged = JSON.stringify(warnings);
      for (const sensitive of [ACCOUNT_ID, CONNECTION_ID, TOKEN, DIRECTORY, os.tmpdir()]) {
        expect(logged).not.toContain(sensitive);
      }
    },
  };
}

type Setup = ReturnType<typeof setup>;

const denied = (key: string): Error =>
  Object.assign(new Error(`EACCES: permission denied, open '${DIRECTORY}/${key}.enc' ${TOKEN}`), { code: 'EACCES' });

const unreadable = (field: 'code' | 'message') => (key: string): Error =>
  Object.defineProperty(new Error(), field, { get() { throw denied(key); } });

function secretsRequest(h: Setup, method: string, pathname: string, body = '') {
  return handleGhostSecretsRequest({
    method, pathname, readBodyText: async () => body, ghostId: GHOST, userSecretKeys: ['token'],
    vault: { ...h.vault, saved: h.store.ghostSecretSaved, tail: h.store.readGhostSecretTail }, log: h.log,
  });
}

function seedAccount(h: Setup): void {
  h.store.storeGhostSecret(GHOST, 'acct-accounts', JSON.stringify({
    defaultAccountId: ACCOUNT_ID,
    accounts: [{ id: ACCOUNT_ID, label: 'a@b.test', status: 'connected', createdAt: 1 }],
  }));
  h.store.storeGhostSecret(GHOST, `acct-rt-${ACCOUNT_ID}`, TOKEN);
}

function oauthRequest(h: Setup, method: string, pathname: string, body = '', overrides: {
  withMutationLock?: Parameters<typeof handleGhostOauthRequest>[0]['withMutationLock'];
  manager?: Parameters<typeof handleGhostOauthRequest>[0]['manager'];
} = {}) {
  return handleGhostOauthRequest({
    method, pathname, readBodyText: async () => body, oauthSecrets: new Map([['acct', DECL]]),
    manager: h.oauth, ghostId: GHOST, log: h.log, ...overrides,
  });
}

function deleteConnection(h: Setup) {
  h.store.storeGhostSecret(GHOST, 'gitlab-connections', JSON.stringify({
    defaultConnectionId: CONNECTION_ID,
    connections: [{ id: CONNECTION_ID, host: 'gitlab.example.test', label: null, createdAt: 1 }],
  }));
  h.store.storeGhostSecret(GHOST, `gitlab-token-${CONNECTION_ID}`, TOKEN);
  return () => handleGhostConnectionsRequest({
    method: 'DELETE', pathname: `/connections/gitlab/${CONNECTION_ID}`, readBodyText: async () => '',
    decls: new Map([['gitlab', { label: 'GitLab', maxConnections: 2 }]]),
    manager: h.connections, ghostId: GHOST, confirmAddHost: async () => true, log: h.log,
  });
}

describe('credential endpoint failure logs', () => {
  it.each<[string, (key: string) => Error]>([
    ['EACCES', denied],
    ['CREDENTIAL_STORE_UNAVAILABLE', () => new Error('safeStorage is unavailable')],
    ['UNKNOWN', (key) => new Error(`unexpected ${DIRECTORY}/${key} ${TOKEN}`)],
  ])('disconnecting an account logs the stage and %s only', async (code, error) => {
    const h = setup();
    seedAccount(h);
    const remove = h.vault.remove;
    h.vault.remove = (id, key) => { remove(id, key); h.failWith(error); };
    await expect(oauthRequest(h, 'DELETE', `/oauth/acct/accounts/${ACCOUNT_ID}`)).resolves.toEqual({ status: 500 });
    h.expectWarnings([['ghost oauth 断开账号意外失败', { instanceKey: GHOST, secretKey: 'acct', stage: 'disconnect', code }]]);
  });

  it.each([
    ['PUT', '{"clientId":"cid"}', 'ghost oauth client 凭证入库意外失败', 'client-store'],
    ['DELETE', '', 'ghost oauth client 凭证清除意外失败', 'client-clear'],
  ])('%s client credentials logs the stage and code only', async (method, body, message, stage) => {
    const h = setup();
    h.failWith(denied);
    await expect(oauthRequest(h, method, '/oauth/acct/client', body)).resolves.toEqual({ status: 500 });
    h.expectWarnings([[message, { instanceKey: GHOST, secretKey: 'acct', stage, code: 'EACCES' }]]);
  });

  it('clearing client credentials logs VAULT_WRITE_FAILED', async () => {
    const h = setup();
    h.store.storeGhostSecret(GHOST, 'acct-client-secret', TOKEN);
    h.vault.remove = () => {};
    await expect(oauthRequest(h, 'DELETE', '/oauth/acct/client')).resolves.toEqual({ status: 500 });
    h.expectWarnings([['ghost oauth client 凭证清除意外失败',
      { instanceKey: GHOST, secretKey: 'acct', stage: 'client-clear', code: 'VAULT_WRITE_FAILED' }]]);
  });

  it.each<[string, (key: string) => Error]>([
    ['EACCES', denied],
    ['UNKNOWN', (key) => new Error(`unexpected ${DIRECTORY}/${key} ${TOKEN}`)],
  ])('deleting a connection logs the stage and %s only', async (code, error) => {
    const h = setup();
    const run = deleteConnection(h);
    h.failWith(error);
    await expect(run()).resolves.toEqual({ status: 500 });
    h.expectWarnings([['ghost connections 删除连接意外失败', { ghostId: GHOST, declKey: 'gitlab', stage: 'remove', code }]]);
  });

  it('deleting a connection logs VAULT_WRITE_FAILED', async () => {
    const h = setup();
    const run = deleteConnection(h);
    h.vault.remove = () => {};
    await expect(run()).resolves.toEqual({ status: 500 });
    h.expectWarnings([['ghost connections 删除连接意外失败',
      { ghostId: GHOST, declKey: 'gitlab', stage: 'remove', code: 'VAULT_WRITE_FAILED' }]]);
  });

  it('listing saved credentials logs the stage and code only', async () => {
    const h = setup();
    h.failWith(denied);
    await expect(secretsRequest(h, 'GET', '/secrets')).resolves.toEqual({ status: 500 });
    h.expectWarnings([['ghost secrets 状态回查失败', { instanceKey: GHOST, stage: 'status-read', code: 'EACCES' }]]);
  });

  describe.each(['code', 'message'] as const)('when the error %s cannot be read', (field) => {
    it('listing saved credentials returns 500 and logs UNKNOWN', async () => {
      const h = setup();
      h.failWith(unreadable(field));
      await expect(secretsRequest(h, 'GET', '/secrets')).resolves.toEqual({ status: 500 });
      h.expectWarnings([['ghost secrets 状态回查失败', { instanceKey: GHOST, stage: 'status-read', code: 'UNKNOWN' }]]);
    });

    it('saving a credential returns 500 and logs UNKNOWN once', async () => {
      const h = setup();
      h.failWritesWith(unreadable(field));
      await expect(secretsRequest(h, 'PUT', '/secrets/token', `{"value":"${TOKEN}"}`)).resolves.toEqual({ status: 500 });
      h.expectWarnings([['store ghost secret failed', { ghostId: GHOST, secretKey: 'token', stage: 'write', code: 'UNKNOWN' }]]);
    });
  });

  describe('account lock', () => {
    let root = '';
    let code = '';
    let lockPath = '';

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-endpoint-'));
      fs.writeFileSync(path.join(root, 'occupied'), '');
      lockPath = path.join(root, 'occupied', 'locks', `${ACCOUNT_ID}.lock`);
      try { fs.mkdirSync(path.dirname(lockPath), { recursive: true }); }
      catch (error) { code = (error as NodeJS.ErrnoException).code ?? ''; }
      expect(code).not.toBe('');
    });

    afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

    it.each([
      ['disconnect', 'DELETE', `accounts/${ACCOUNT_ID}`, '', 'ghost oauth 断开账号意外失败'],
      ['set-default', 'POST', 'default', `{"accountId":"${ACCOUNT_ID}"}`, 'ghost oauth 设默认账号意外失败'],
      ['scope-evidence', 'POST', 'insufficient-scopes', '{"scopes":["read.a"]}', 'ghost oauth 缺失 scope 证据入库失败'],
      ['connect', 'POST', 'connect', '', 'ghost oauth 授权流程意外失败'],
    ])('%s logs the stage and code only', async (stage, method, action, body, message) => {
      const h = setup();
      seedAccount(h);
      const withMutationLock = <T>(id: string, task: () => Promise<T> | T): Promise<T> =>
        withGhostOauthMutationLock('owner', id, lockPath, task);
      const manager = Object.assign(Object.create(h.oauth) as GhostOauthAccountManager, {
        connectAccount: () => withMutationLock(GHOST, () => ({ ok: false as const, error: 'NETWORK' as const })),
      });
      await expect(oauthRequest(h, method, `/oauth/acct/${action}`, body, { withMutationLock, manager }))
        .resolves.toEqual({ status: 500 });
      h.expectWarnings([[message, { instanceKey: GHOST, secretKey: 'acct', stage, code }]]);
    });

    it('disconnect logs OAUTH_LOCK_UNAVAILABLE', async () => {
      const h = setup();
      seedAccount(h);
      await expect(oauthRequest(h, 'DELETE', `/oauth/acct/accounts/${ACCOUNT_ID}`, '', {
        withMutationLock: async () => { throw new Error('Plugin OAuth mutation lock is busy or unavailable'); },
      })).resolves.toEqual({ status: 500 });
      h.expectWarnings([['ghost oauth 断开账号意外失败',
        { instanceKey: GHOST, secretKey: 'acct', stage: 'disconnect', code: 'OAUTH_LOCK_UNAVAILABLE' }]]);
    });
  });
});
