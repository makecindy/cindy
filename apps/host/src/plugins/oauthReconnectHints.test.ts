import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { createHostServerApi } from '../server-api.js';
import { createHostPluginAccountPost } from './accountPost.js';
import { createHostPluginAuthorization } from './authorization.js';
import { ghostReconnectSuggestion, projectGhostRoster, provideGhostReconnectLookup } from './roster-changed.js';

type AuthorizationOptions = Parameters<typeof createHostPluginAuthorization>[0];
type OauthDecl = Parameters<ReturnType<typeof createHostPluginAuthorization>['oauth']['getFreshAccessToken']>[2];
type Reply = { status: number; body: unknown };

const failure = (status: number, code: string): Reply => ({ status, body: { error: { code, message: 'synthetic upstream detail' } } });
const SUGGESTED = failure(502, 'JIRA_REAUTHORIZATION_SUGGESTED');
const UNAVAILABLE = failure(502, 'JIRA_OAUTH_FAILED');
const REFRESHED: Reply = { status: 200, body: { accessToken: 'synthetic-access', expiresIn: 3600 } };

async function host(t: TestContext) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-reconnect-hints-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  const server = { reply: SUGGESTED, before: async () => {} };
  const broker = createServer((_req, res) => {
    const { reply, before } = server;
    void before().then(() => res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body)));
  });
  broker.listen(0, '127.0.0.1');
  await once(broker, 'listening');
  t.after(() => { broker.close(); broker.closeAllConnections(); });
  const endpoint = `http://127.0.0.1:${(broker.address() as AddressInfo).port}`;
  const decl = { authorizeUrl: 'https://accounts.example.test/authorize', tokenUrl: 'https://accounts.example.test/token',
    scopes: ['read'], clientId: 'fixture-client', tokenBroker: 'jira' } as OauthDecl;
  const ghost = { enabled: true, dir: '/fixture/target', approval: { state: 'approved', revision: 'fixture' },
    manifest: { id: 'target', name: 'target', version: '1.0.0', network: { hosts: ['api.example.test'],
      secrets: [{ key: 'account', label: 'Account', source: 'oauth', oauth: decl,
        inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.test'] } }] } },
  } as unknown as InstalledGhost;
  const vaults = new Map<string, Map<string, string>>();

  const open = (owner: string) => {
    const records = vaults.get(owner) ?? new Map([
      ['target:account-accounts', JSON.stringify({ defaultAccountId: 'one', accounts: [{ id: 'one', label: 'Fixture', status: 'connected' }] })],
      ['target:account-rt-one', 'synthetic-refresh-token'],
    ]);
    vaults.set(owner, records);
    let active = true;
    const read = (id: string, key: string) => records.get(`${id}:${key}`) ?? null;
    const pushes: InstalledGhost[][] = [];
    const authorization = createHostPluginAuthorization({
      owner, root: (...parts) => path.join(profile, 'owners', owner, ...parts), current: () => active,
      assertCurrent() { if (!active) throw new Error('PLUGIN_OWNER_CHANGED'); },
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
      publish: (_channel, payload) => { pushes.push((payload as { ghosts: InstalledGhost[] }).ghosts); },
      signal: new AbortController().signal,
    });
    const release = provideGhostReconnectLookup(item => active
      ? authorization.oauth.reconnectSuggestion('target', item.manifest) : undefined);
    t.after(release);
    return {
      records, pushes,
      refresh: () => authorization.oauth.getFreshAccessToken('target', 'account', decl),
      suggested: () => {
        const listed = projectGhostRoster([ghost])[0]!.oauthReauthorizationSuggested !== undefined;
        assert.equal(ghostReconnectSuggestion(ghost) !== undefined, listed);
        return listed;
      },
      close() { active = false; release(); },
    };
  };
  return { server, open };
}

test('a Jira reconnect suggestion reaches the Host plugin list and leaves it after a successful refresh', async t => {
  const { server, open } = await host(t);
  const runtime = open('a');
  const before = new Map(runtime.records);
  const result = await runtime.refresh();
  assert.deepEqual(result, { ok: false, error: 'REFRESH_FAILED', detail: undefined, reauthorizationSuggested: true });
  assert.deepEqual(runtime.records, before);
  await runtime.refresh();
  assert.deepEqual(runtime.pushes.map(([ghost]) => ghost!.oauthReauthorizationSuggested), [{}]);

  server.reply = UNAVAILABLE;
  await runtime.refresh();
  assert.equal(runtime.suggested(), true);
  server.reply = REFRESHED;
  assert.equal((await runtime.refresh()).ok, true);
  assert.equal(runtime.suggested(), false);
  assert.deepEqual(runtime.pushes.map(([ghost]) => ghost!.oauthReauthorizationSuggested), [{}, undefined]);
});

test('an older server response never suggests reconnecting', async t => {
  const { server, open } = await host(t);
  server.reply = UNAVAILABLE;
  const runtime = open('a');
  assert.deepEqual(await runtime.refresh(), { ok: false, error: 'REFRESH_FAILED', detail: undefined });
  assert.equal(runtime.suggested(), false);
});

test('a reconnect suggestion returns with its owner after switching accounts or reopening the same one', async t => {
  const { server, open } = await host(t);
  const first = open('a');
  await first.refresh();
  first.close();
  assert.equal(first.suggested(), false);

  const other = open('b');
  assert.equal(other.suggested(), false);
  other.close();

  const returned = open('a');
  assert.equal(returned.suggested(), true);
  returned.close();
  const reopened = open('a');
  server.reply = UNAVAILABLE;
  assert.deepEqual(await reopened.refresh(), { ok: false, error: 'REFRESH_FAILED', detail: undefined });
  assert.equal(reopened.suggested(), true);
  server.reply = REFRESHED;
  await reopened.refresh();
  reopened.close();
  assert.equal(open('a').suggested(), false);
});

test('a closed runtime cannot add a late suggestion after its successor refreshed the same credential', async t => {
  const { server, open } = await host(t);
  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });
  let received!: () => void;
  const arrival = new Promise<void>(resolve => { received = resolve; });
  server.before = () => { received(); return answered; };
  const first = open('a');
  const pending = first.refresh();
  await arrival;
  first.close();
  server.reply = REFRESHED;
  server.before = async () => {};
  const second = open('a');
  assert.equal((await second.refresh()).ok, true);
  answer();
  assert.equal((await pending).ok, false);
  assert.equal(second.suggested(), false);
});

test('one unreadable plugin keeps the list and the suggestions of other plugins', t => {
  const release = provideGhostReconnectLookup(ghost => {
    if (ghost.manifest.id === 'target') throw new Error('unreadable');
    return {};
  });
  t.after(release);
  const ghosts = [{ manifest: { id: 'target' } }, { manifest: { id: 'other' } }] as unknown as InstalledGhost[];
  assert.deepEqual(projectGhostRoster(ghosts), [ghosts[0], { ...ghosts[1], oauthReauthorizationSuggested: {} }]);
});
