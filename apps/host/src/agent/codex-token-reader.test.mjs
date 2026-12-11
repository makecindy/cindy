import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createHostCodexAuthTokenReader } from './codex-token-reader.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { beginAppSessionBoundary, commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT_MS = 60_000;

function profile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-codex-reader-'));
  configureHostOwner({ userDataDir: dir, ownerId: 'reader-owner' });
  t.after(() => { configureHostOwner({ userDataDir: dir, ownerId: null }); fs.rmSync(dir, { recursive: true, force: true }); });
}

function fixture() {
  const facts = { state: { authenticated: true, authSource: 'oauth' }, creds: { accessToken: 'synthetic-token', accountId: 'synthetic-account' },
    agentCurrent: true, realm: 'global', duringGetState: () => {} };
  const calls = { getState: [], readOneShotCreds: [] };
  const reader = createHostCodexAuthTokenReader({
    codexAuthAdapter: { async getState(opts) { calls.getState.push(opts); facts.duringGetState(); return facts.state; } },
    readOneShotCreds: providerId => { calls.readOneShotCreds.push(providerId); return facts.creds; },
    isCodexAgentCurrent: () => facts.agentCurrent,
    readAuthRealm: () => facts.realm,
  });
  return { facts, calls, reader };
}

test('the Codex token reader reads the login only through an authenticated oauth-bearer state', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  profile(t);
  commitVolatileAppSession('cloud', 'reader-owner', true);
  const f = fixture();
  const read = f.reader('codex-account');
  assert.deepEqual(await read(), { accessToken: 'synthetic-token', chatgptAccountId: 'synthetic-account' });
  assert.deepEqual(f.calls.getState, [{ credentialMode: 'oauth-bearer', providerId: 'codex-account' }]);
  assert.deepEqual(f.calls.readOneShotCreds, ['codex-account']);
  f.facts.state = { authenticated: false, errorReason: 'token_revoked' };
  await assert.rejects(read(), /Codex account credentials are unavailable/);
  assert.equal(f.calls.readOneShotCreds.length, 1);
  f.facts.state = { authenticated: true, authSource: 'oauth' };
  f.facts.creds = null;
  await assert.rejects(read(), /Codex account credentials are unavailable/);
});

test('every read is fenced to the owner, the realm, this agent and the session boundary', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  profile(t);
  const owner = () => commitVolatileAppSession('cloud', 'reader-owner', true);
  const changed = /Codex authentication owner changed/;
  owner();
  let f = fixture();
  let read = f.reader();
  commitVolatileAppSession('cloud', 'another-owner', true);
  await assert.rejects(read(), changed, 'another owner');
  owner(); f = fixture(); read = f.reader();
  f.facts.realm = 'cn';
  await assert.rejects(read(), changed, 'another realm');
  owner(); f = fixture(); read = f.reader();
  f.facts.agentCurrent = false;
  await assert.rejects(read(), changed, 'a replaced Codex agent');
  owner(); f = fixture(); read = f.reader();
  const release = beginAppSessionBoundary();
  try { await assert.rejects(read(), changed, 'a pending session boundary'); } finally { release(); }
  owner(); f = fixture(); read = f.reader();
  f.facts.duringGetState = () => commitVolatileAppSession('cloud', 'another-owner', true);
  await assert.rejects(read(), changed, 'an owner change across the await');
  assert.equal(f.calls.readOneShotCreds.length, 0);
  owner(); f = fixture(); read = f.reader();
  f.facts.duringGetState = () => { f.facts.realm = 'cn'; };
  await assert.rejects(read(), changed, 'a realm change across the await');
  owner(); f = fixture(); read = f.reader();
  f.facts.duringGetState = () => { f.facts.agentCurrent = false; };
  await assert.rejects(read(), changed, 'an agent replaced across the await');
  assert.equal(f.calls.readOneShotCreds.length, 0);
  owner(); f = fixture(); read = f.reader();
  f.facts.duringGetState = () => commitVolatileAppSession('cloud', 'reader-owner', true);
  await assert.rejects(read(), changed, 'a scope change across the await');
});

