import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { SUPPORTED_TOKEN_BROKERS } from '../../../desktop/src/main/cindy-brain/ghostOauthBroker.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { createHostServerApi } from '../server-api.js';
import { createHostPluginAccountPost } from './accountPost.js';
import { createHostPluginAuthorization } from './authorization.js';

type AuthorizationOptions = Parameters<typeof createHostPluginAuthorization>[0];
type OauthDecl = Parameters<ReturnType<typeof createHostPluginAuthorization>['oauth']['getFreshAccessToken']>[2];

async function hostAuthorization(t: TestContext, slug: string, status: number, code: string) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-plugin-account-post-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  const routes: string[] = [];
  const broker = createServer((req, res) => {
    routes.push(req.url ?? '');
    res.writeHead(status, { 'content-type': 'application/json' })
      .end(JSON.stringify({ error: { code, message: 'synthetic upstream detail' } }));
  });
  broker.listen(0, '127.0.0.1');
  await once(broker, 'listening');
  t.after(() => { broker.close(); broker.closeAllConnections(); });
  const endpoint = `http://127.0.0.1:${(broker.address() as AddressInfo).port}`;

  const decl = { authorizeUrl: 'https://accounts.example.test/authorize', tokenUrl: 'https://accounts.example.test/token',
    scopes: ['read'], clientId: 'fixture-client', tokenBroker: slug } as OauthDecl;
  const ghost = { enabled: true, dir: '/fixture/target', approval: { state: 'approved', revision: 'fixture' },
    manifest: { id: 'target', name: 'target', version: '1.0.0', network: { hosts: ['api.example.test'],
      secrets: [{ key: 'account', label: 'Account', source: 'oauth', oauth: decl,
        inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.test'] } }] } },
  } as unknown as InstalledGhost;
  const records = new Map([
    ['target:account-accounts', JSON.stringify({ defaultAccountId: 'one', accounts: [{ id: 'one', label: 'Fixture', status: 'connected' }] })],
    ['target:account-rt-one', 'synthetic-refresh-token'],
  ]);
  const read = (id: string, key: string) => records.get(`${id}:${key}`) ?? null;
  const authorization = createHostPluginAuthorization({
    owner: 'owner', root: (...parts) => path.join(profile, ...parts), current: () => true, assertCurrent() {},
    getGhost: id => id === 'target' ? ghost : null, list: () => [ghost],
    secret: { readGhostSecret: read, readGhostSecretStrict: read, readGhostSecretTail: () => null, revision: () => 'fixture',
      storeGhostSecret: (id: string, key: string, value: string) => { records.set(`${id}:${key}`, value); return true; },
      removeGhostSecret: (id: string, key: string) => { records.delete(`${id}:${key}`); },
    } as unknown as AuthorizationOptions['secret'],
    kv: {} as AuthorizationOptions['kv'],
    identity: { brokerAuthorized: () => true } as unknown as AuthorizationOptions['identity'],
    account: { hasLogin: () => true, endpoint: () => endpoint, openExternal: async () => {},
      post: createHostPluginAccountPost({ endpoint: () => endpoint, request: createHostServerApi({
        token: () => 'synthetic-session', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }) }) },
    publish() {}, signal: new AbortController().signal,
  });
  return { authorization, decl, records, routes };
}

async function refreshThroughHost(t: TestContext, slug: string, status: number, code: string) {
  const { authorization, decl, records, routes } = await hostAuthorization(t, slug, status, code);
  const result = await authorization.oauth.getFreshAccessToken('target', 'account', decl);
  assert.deepEqual(routes, [`/api/integrations/${slug}/oauth/refresh`], JSON.stringify(result));
  return { result, records, account: authorization.oauth.listAccounts('target', 'account', decl)[0]?.status };
}

for (const slug of SUPPORTED_TOKEN_BROKERS) {
  const code = `${slug.toUpperCase()}_OAUTH_FAILED`;

  test(`a revoked ${slug} sign-in asks the Host plugin user to reconnect`, async t => {
    const { result, records, account } = await refreshThroughHost(t, slug, 401, code);
    assert.equal(result.ok === false && result.error, 'AUTH_EXPIRED');
    assert.equal(account, 'expired');
    assert.equal(records.has('target:account-rt-one'), false);
  });

  test(`a temporary ${slug} broker failure keeps the Host plugin sign-in`, async t => {
    const { result, records, account } = await refreshThroughHost(t, slug, 502, code);
    assert.equal(result.ok === false && result.error, 'REFRESH_FAILED');
    assert.equal(account, 'connected');
    assert.equal(records.get('target:account-rt-one'), 'synthetic-refresh-token');
  });
}

test('an unlisted broker error code stays hidden and keeps the Host plugin sign-in', async t => {
  const { result, account } = await refreshThroughHost(t, 'slack', 401, 'EXAMPLE_INTERNAL_CODE');
  assert.equal(result.ok === false && result.error, 'REFRESH_FAILED');
  assert.doesNotMatch(JSON.stringify(result), /EXAMPLE_INTERNAL_CODE|synthetic upstream detail/);
  assert.equal(account, 'connected');
});

test('sign-in rejection codes stay hidden on the Host plugin identity endpoint', async t => {
  const { authorization, routes } = await hostAuthorization(t, 'slack', 401, 'SLACK_OAUTH_FAILED');
  await assert.rejects(authorization.connectionTokens.getToken({ membershipId: 'member', audience: 'org:plugin-a' }), error => {
    assert.doesNotMatch(`${String(error)} ${JSON.stringify(error)}`, /SLACK_OAUTH_FAILED|synthetic upstream detail/);
    return true;
  });
  assert.deepEqual(routes, ['/api/auth/connections/token']);
});
