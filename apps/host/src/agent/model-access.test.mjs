import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostModelAccess } from './model-access.ts';
import { createProviderCatalog } from './providers.mjs';
import { effectiveXdGatewayBaseUrl } from '../../../desktop/src/main/model-access/effectiveEndpoint.ts';

function fixture(request) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-model-access-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'gateway-owner' });
  let key = null;
  let changed = 0;
  let requests = 0;
  const statuses = [];
  const service = createHostModelAccess({ ownerId: 'gateway-owner', region: 'global',
    readKey: () => key, writeKey: value => { key = value; return true; },
    request: (...args) => { requests++; return request(...args); },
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

test('standalone Host recovers at retryAt after startup 429 Retry-After: 9 and lifts catalog hold', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const startAt = Date.now();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-model-access-recovery-'));
  configureHostOwner({ userDataDir: profile, ownerId: 'gateway-owner' });
  let key = null;
  let requests = 0;
  let modelFetches = 0;
  let models = [];
  const listProviders = createProviderCatalog({
    readProviders: async () => [{ id: 'xd', models }],
    fetchModels: async () => { modelFetches += 1; return [{ id: 'claude-sonnet-4-5' }]; },
    applyModels: next => { models = next; },
    readModels: () => models,
  });
  const service = createHostModelAccess({
    ownerId: 'gateway-owner',
    region: 'global',
    readKey: () => key,
    writeKey: value => { key = value; return true; },
    request: async () => {
      requests += 1;
      if (Date.now() < startAt + 9_000) {
        throw Object.assign(new Error('rate limited'), {
          code: 'RATE_LIMITED',
          statusCode: 429,
          retryAt: startAt + 9_000,
        });
      }
      return { endpoint: 'https://gateway.invalid', apiKey: 'fixture-key-recovered' };
    },
    publish: status => { listProviders.noteCredentialStatus(status); },
    onKeyChanged: () => {},
    isProfileHeld: () => false,
    profileHoldGeneration: () => 0,
  });
  try {
    const initial = await service.start();
    assert.equal(initial.state, 'failed');
    assert.equal(requests, 1);
    await listProviders({ ownerId: 'gateway-owner', gateway: null });
    assert.equal(modelFetches, 0);

    t.mock.timers.tick(8_999);
    await new Promise(r => setImmediate(r));
    assert.equal(requests, 1);
    assert.equal(service.sync.getStatus().state, 'failed');

    t.mock.timers.tick(1);
    await new Promise(r => setImmediate(r));
    assert.equal(requests, 2);
    assert.equal(service.sync.getStatus().state, 'ok');
    assert.equal(service.gateway.credential, 'fixture-key-recovered');

    await listProviders({
      ownerId: 'gateway-owner',
      gateway: { endpoint: service.gateway.endpoint, credential: service.gateway.credential },
    });
    assert.equal(modelFetches, 1);
    assert.deepEqual(models, [{ id: 'claude-sonnet-4-5' }]);
  } finally {
    service.close();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('standalone Host bounds auto-recovery attempts and cancels timers on close or owner change', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f1 = fixture(async () => {
    throw Object.assign(new Error('rate limited'), {
      code: 'RATE_LIMITED',
      statusCode: 429,
      retryAt: Date.now() + 9_000,
    });
  });
  try {
    const initial = await f1.service.start();
    assert.equal(initial.state, 'failed');
    assert.equal(f1.requests, 1);
    for (let i = 0; i < 6; i += 1) {
      t.mock.timers.tick(9_000);
      await new Promise(r => setImmediate(r));
    }
    assert.equal(f1.requests, 4, 'initial attempt plus 3 bounded auto-recovery retries');
  } finally { f1.close(); }

  const f2 = fixture(async () => {
    throw Object.assign(new Error('rate limited'), {
      code: 'RATE_LIMITED',
      statusCode: 429,
      retryAt: Date.now() + 9_000,
    });
  });
  try {
    await f2.service.start();
    assert.equal(f2.requests, 1);
    f2.service.close();
    t.mock.timers.tick(120_000);
    await new Promise(r => setImmediate(r));
    assert.equal(f2.requests, 1, 'close() cancels pending auto-recovery timer');
  } finally { f2.close(); }

  const f3 = fixture(async () => {
    throw Object.assign(new Error('rate limited'), {
      code: 'RATE_LIMITED',
      statusCode: 429,
      retryAt: Date.now() + 9_000,
    });
  });
  try {
    await f3.service.start();
    assert.equal(f3.requests, 1);
    configureHostOwner({ userDataDir: f3.profile, ownerId: 'other-owner' });
    t.mock.timers.tick(120_000);
    await new Promise(r => setImmediate(r));
    assert.equal(f3.requests, 1, 'owner change blocks pending auto-recovery request');
  } finally { f3.close(); }
});
