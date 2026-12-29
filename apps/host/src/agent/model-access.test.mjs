import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostModelAccess } from './model-access.ts';
import { setProviderDisabled } from '../../../desktop/src/main/maker-host/model-disable-store.ts';
import { effectiveXdGatewayBaseUrl } from '../../../desktop/src/main/model-access/effectiveEndpoint.ts';

function fixture(request, requestDelta) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-model-access-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'gateway-owner' });
  let key = null;
  let changed = 0;
  let requests = 0;
  const statuses = [];
  const service = createHostModelAccess({ ownerId: 'gateway-owner', region: 'global',
    readKey: () => key, writeKey: value => { key = value; return true; },
    request: (...args) => { requests++; return request(...args); }, requestDelta,
    publish: status => statuses.push(status), onKeyChanged: () => { changed++; },
    isProfileHeld: () => false, profileHoldGeneration: () => 0,
  });
  return { service, profile, statuses, get key() { return key; }, get changed() { return changed; },
    get requests() { return requests; },
    close() { service.close(); configureHostOwner({ userDataDir: profile, ownerId: null }); fs.rmSync(profile, { recursive: true, force: true }); },
  };
}

test('live gateway uses the shared credential store and refreshes once for a rejected current key', async () => {
  let payload = { endpoint: 'https://gateway.invalid/', apiKey: 'fixture-key-1' };
  const f = fixture(async () => payload);
  try {
    await f.service.start();
    const gateway = f.service.gateway;
    assert.equal(gateway.credential, 'fixture-key-1');
    assert.equal(gateway.endpoint, 'https://gateway.invalid');
    assert.equal(f.service.sync.getStatus().state, 'ok');
    assert.equal(f.changed, 1);
    await f.service.sync.sync();
    assert.equal(f.changed, 1, 'unchanged credentials must not restart Codex');
    payload = { endpoint: 'https://next-gateway.invalid', apiKey: 'fixture-key-2' };
    f.service.reportRejectedKey('fixture-key-1');
    f.service.reportRejectedKey('fixture-key-1');
    await f.service.sync.sync();
    assert.equal(gateway.credential, 'fixture-key-2');
    assert.equal(gateway.endpoint, 'https://next-gateway.invalid');
    assert.equal(f.changed, 2);
    assert.equal(f.requests, 3);
    assert.equal(f.service.isReplacedKey('fixture-key-1'), true);
    f.service.reportRejectedKey('fixture-key-1');
    assert.equal(f.requests, 3, 'old child-process failures cannot rotate a new credential');
    assert.ok(!JSON.stringify(f.statuses).includes('fixture-key'));
    f.service.close();
    assert.equal(gateway.credential, '');
    assert.equal(gateway.endpoint, '');
  } finally { f.close(); }
});

test('an in-flight result from a previous account cannot write credentials or publish readiness', async () => {
  let resolve;
  const f = fixture(() => new Promise(done => { resolve = done; }));
  try {
    const started = f.service.start();
    configureHostOwner({ userDataDir: f.profile, ownerId: 'next-owner' });
    resolve({ endpoint: 'https://old.invalid', apiKey: 'old-owner-key' });
    await assert.rejects(started, /MODEL_ACCESS_OWNER_CHANGED/);
    assert.equal(f.key, null);
    assert.equal(f.changed, 0);
    assert.equal(f.service.gateway.credential, '');
    assert.equal(f.statuses.some(status => status.state === 'ok'), false);
  } finally { f.close(); }
});

test('the shared gateway endpoint reader follows what the Host sync writes', async () => {
  let payload = { endpoint: 'https://gateway.invalid/', apiKey: 'fixture-key-1' };
  const f = fixture(async () => payload);
  try {
    assert.equal(effectiveXdGatewayBaseUrl(), '');
    await f.service.start();
    assert.equal(effectiveXdGatewayBaseUrl(), 'https://gateway.invalid');
    payload = { endpoint: 'https://next-gateway.invalid', apiKey: 'fixture-key-2' };
    f.service.reportRejectedKey('fixture-key-1');
    for (let i = 0; i < 50 && f.service.gateway.endpoint !== 'https://next-gateway.invalid'; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(f.service.gateway.endpoint, 'https://next-gateway.invalid');
    assert.equal(effectiveXdGatewayBaseUrl(), f.service.gateway.endpoint);
  } finally { f.close(); }
});

test('an agent turn rejected on the current key resynchronizes once per window', { timeout: 60_000 }, async () => {
  let payload = { endpoint: 'https://gateway.invalid/', apiKey: 'fixture-key-1' };
  const f = fixture(async () => payload);
  try {
    await f.service.start();
    assert.equal(f.requests, 1);
    payload = { endpoint: 'https://gateway.invalid/', apiKey: 'fixture-key-2' };
    f.service.reportCurrentKeyRejected();
    f.service.reportCurrentKeyRejected();
    for (let attempt = 0; attempt < 200 && f.service.gateway.credential !== 'fixture-key-2'; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(f.service.gateway.credential, 'fixture-key-2');
    assert.equal(f.requests, 2, 'the second report inside the window sends nothing');
  } finally { f.close(); }
});

test('managed request delta status follows admitted credentials without delaying them', async () => {
  let payload = { endpoint: 'https://gateway.invalid', apiKey: 'fixture-key' };
  const lookups = [];
  let f;
  try {
    f = fixture(async () => payload, {
      baseUrl: () => 'https://access.invalid',
      query: (baseUrl, signal) => new Promise(resolve => { lookups.push({ baseUrl, signal, resolve }); }),
    });
    assert.equal(f.service.gateway.requestDeltaEnabled, false);
    await f.service.start();
    assert.equal(f.requests, 1);
    assert.equal(f.service.gateway.credential, 'fixture-key');
    assert.equal(f.service.gateway.requestDeltaEnabled, false);
    assert.deepEqual(lookups.map(({ baseUrl }) => baseUrl), ['https://access.invalid']);
    lookups[0].resolve({ enabled: true });
    await Promise.resolve();
    assert.equal(f.service.gateway.requestDeltaEnabled, true);
    await f.service.sync.sync();
    assert.equal(lookups.length, 1);
    payload = { ...payload, endpoint: 'https://different-gateway.invalid' };
    await f.service.sync.sync();
    assert.equal(f.service.gateway.requestDeltaEnabled, false);
    assert.equal(lookups.length, 2);
    f.service.close();
    assert.equal(lookups[1].signal.aborted, true);
    lookups[1].resolve({ enabled: true });
    await Promise.resolve();
    assert.equal(f.service.gateway.requestDeltaEnabled, false);
  } finally { f?.close(); }
});

test('live BYOK credentials alone trigger one rollout lookup while Cindy AI is disabled', async () => {
  let ready = false;
  const lookups = [];
  const f = fixture(async () => { throw new Error('disabled credential endpoint called'); }, {
    baseUrl: () => 'https://access.invalid',
    hasReadyByokCredentials: () => ready,
    query: (baseUrl, signal) => new Promise(resolve => { lookups.push({ baseUrl, signal, resolve }); }),
  });
  try {
    setProviderDisabled('xd', true);
    await f.service.start();
    await Promise.resolve();
    assert.equal(f.requests, 0);
    assert.equal(lookups.length, 0);
    assert.equal(f.service.gateway.requestDeltaEnabled, false);

    ready = true;
    f.service.refreshRequestDeltaScope();
    f.service.refreshRequestDeltaScope();
    await Promise.resolve();
    assert.deepEqual(lookups.map(({ baseUrl }) => baseUrl), ['https://access.invalid']);
    assert.equal(f.service.gateway.requestDeltaEnabled, false);
    lookups[0].resolve({ enabled: true });
    await Promise.resolve();
    assert.equal(f.service.gateway.requestDeltaEnabled, true);

    ready = false;
    f.service.refreshRequestDeltaScope();
    assert.equal(f.service.gateway.requestDeltaEnabled, false);
    ready = true;
    f.service.refreshRequestDeltaScope();
    await Promise.resolve();
    assert.equal(lookups.length, 2);
    lookups[1].resolve({ enabled: false });
    await Promise.resolve();
    assert.equal(f.service.gateway.requestDeltaEnabled, false);
    assert.equal(f.requests, 0);
  } finally { f.close(); }
});
