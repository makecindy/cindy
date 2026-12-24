import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ProviderView } from '@cindy/model-providers';
import type { ProviderShareOwned } from '@cindy/device-link';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { createHostProviderShareOwnerLocal } from '../../assembly/provider-share-owner-local.js';
import {
  composeProviderShareLocal,
  createProviderShareOwnerLocal,
  PROVIDER_SHARE_OWNER_ACTIVE_MS,
  type ProviderShareOwnerLocalSources,
  type ProviderShareOwnerLocalViews,
} from './providerShareOwnerLocalCore.js';

const src = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const engine = 'acp-plugin:sample-plugin:sample';
const subscription = { id: 'openai', auth: { method: 'oauth', native: 'codex' } } as unknown as ProviderView;

const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  signal: new AbortController().signal,
};
const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent() {} };

function code(expected: string) {
  return (error: { code?: string }) => error.code === expected;
}

function share(shareId: string, providerId: string, members: number): ProviderShareOwned {
  return {
    shareId, providerId, providerLabel: providerId, hostDeviceId: 'host', createdAt: '2026-12-01T00:00:00.000Z',
    members: Array.from({ length: members }, (_, index) => ({ memberId: `${shareId}-m${index}` })) as ProviderShareOwned['members'],
    requests: [],
  };
}

function views(overrides: Partial<ProviderShareOwnerLocalViews> = {}): ProviderShareOwnerLocalViews & { active: number[] } {
  const active: number[] = [];
  return {
    active,
    running: () => true,
    ownedShares: () => [share('s1', 'openai', 1), share('s2', 'openai', 2), share('s3', 'anthropic', 0)],
    usageStore: () => null,
    partyUsage: () => ({ query: () => ({ local: null, devices: [], relays: [] }), history: () => ({ self: { days: [] }, relays: [] }) }) as never,
    reshares: () => [],
    memberNotes: () => ({}),
    activeControllers: () => [],
    memberTokenLimit: () => null,
    quietRequestIds: () => [],
    watchedRequests: () => [],
    deviceName: () => null,
    pricing: { gateway: async () => null, reference: () => { throw Error('unused'); }, overrides: () => { throw Error('unused'); } },
    markActive: ms => { active.push(ms); },
    ...overrides,
  };
}

function local(overrides: Partial<ProviderShareOwnerLocalSources> = {}) {
  return createProviderShareOwnerLocal({ captureOwner: () => () => undefined, assertCurrent() {}, ...overrides });
}

async function read(port: ReturnType<typeof local>, raw: Record<string, unknown>) {
  const prepared = await port(registration, String(raw.action))!.prepare(raw, scope);
  assert.ok('result' in prepared);
  return prepared.result;
}

test('the owner local actions are assembled but no production module loads them yet', () => {
  const importers: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|mts|mjs)$/.test(entry.name) && !/\.test\.|\.fixture\./.test(entry.name)) {
        const text = fs.readFileSync(file, 'utf8');
        const dormantSibling = path.dirname(file) === path.dirname(fileURLToPath(import.meta.url)) && /^providerShare\w+LocalCore\.ts$/.test(entry.name);
        if (text.includes('provider-share-owner-local') || (text.includes('providerShareOwnerLocalCore') && !dormantSibling && !file.endsWith('provider-share-owner-local.ts'))) {
          importers.push(path.relative(src, file));
        }
      }
    }
  };
  walk(src);
  assert.deepEqual(importers, [path.join('agent', 'wave4', 'providerShareCommandRoutesCore.ts'), path.join('assembly', 'provider-share-command.ts')]);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
});

test('owner views refuse without a share source and leave other actions to the next local port', async () => {
  const port = local();
  for (const raw of [{ action: 'owned', range: '7d' }, { action: 'shared-provider-ids' }, { action: 'own-usage', providerId: 'openai', range: 'all' }, { action: 'usage-history', providerId: 'openai' }]) {
    await assert.rejects(port(registration, raw.action)!.prepare(raw, scope), code('PRECONDITION_FAILED'));
  }
  assert.equal(port(registration, 'create-link'), undefined);
  const other = { registration, assertCurrent() {}, prepare: async () => ({ result: 'other' }) };
  const composed = composeProviderShareLocal(port, (_registration, action) => action === 'create-link' ? other : undefined);
  assert.equal(composed(registration, 'create-link'), other);
  assert.notEqual(composed(registration, 'owned'), undefined);
});

test('owner views parse like the desktop command and list only shared providers with members', async () => {
  const live = views();
  const port = local({ views: () => live });
  assert.deepEqual(await read(port, { action: 'shared-provider-ids' }), { ready: true, providerIds: ['openai'] });
  await assert.rejects(port(registration, 'owned')!.prepare({ action: 'owned', range: 'year' }, scope), code('INVALID_PARAMS'));
  await assert.rejects(port(registration, 'owned')!.prepare({ action: 'owned', range: '7d', includeUsage: 'no' }, scope), code('INVALID_PARAMS'));
  await assert.rejects(port(registration, 'own-usage')!.prepare({ action: 'own-usage', providerId: '', range: '7d' }, scope), code('INVALID_PARAMS'));
  await assert.rejects(port(registration, 'owned')!.prepare({ action: 'usage-history', providerId: 'openai' }, scope), code('INVALID_PARAMS'));
  const stopped = views({ running: () => false });
  assert.deepEqual(await read(local({ views: () => stopped }), { action: 'shared-provider-ids' }), { ready: false, providerIds: [] });
});

test('owned asks the views to keep the owner active whenever usage is requested', async () => {
  const live = views();
  const port = local({ views: () => live });
  const owned = await read(port, { action: 'owned', range: '7d', includeUsage: false }) as { ready: boolean; shares: unknown[] };
  assert.equal(owned.ready, true);
  assert.equal(owned.shares.length, 3);
  assert.deepEqual(live.active, []);
  await read(port, { action: 'owned', range: '7d' });
  assert.deepEqual(live.active, [PROVIDER_SHARE_OWNER_ACTIVE_MS]);
  const stopped = views({ running: () => false });
  assert.equal((await read(local({ views: () => stopped }), { action: 'owned', range: '7d' }) as { ready: boolean }).ready, false);
  assert.deepEqual(stopped.active, [PROVIDER_SHARE_OWNER_ACTIVE_MS]);
  await read(local({ views: () => stopped }), { action: 'owned', range: '7d', includeUsage: false });
  assert.deepEqual(stopped.active, [PROVIDER_SHARE_OWNER_ACTIVE_MS]);
});

test('owner views refuse a reply when the share runtime changed while usage was loading', async () => {
  let current: ProviderShareOwnerLocalViews;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const slow = views({ usageStore: () => ({ preload: () => gate, history: () => [] }) as never });
  current = slow;
  const port = local({ views: () => current });
  const pending = port(registration, 'usage-history')!.prepare({ action: 'usage-history', providerId: 'openai' }, scope);
  current = views();
  release();
  await assert.rejects(pending, code('PRECONDITION_FAILED'));
  const steady = await read(port, { action: 'usage-history', providerId: 'openai' }) as { providerId: string; members: unknown[] };
  assert.equal(steady.providerId, 'openai');
  assert.deepEqual(steady.members, []);
  const failing = views({ usageStore: () => ({ preload: async () => { current = views(); throw Error('store gone'); } }) as never });
  current = failing;
  await assert.rejects(port(registration, 'owned')!.prepare({ action: 'owned', range: '7d' }, scope), code('PRECONDITION_FAILED'));
  const broken = views({ usageStore: () => ({ preload: async () => { throw Error('store broken'); } }) as never });
  current = broken;
  await assert.rejects(port(registration, 'owned')!.prepare({ action: 'owned', range: '7d' }, scope), /store broken/);
});

test('fast policy for plugin engines needs no store and stays read-only', async () => {
  const port = local();
  assert.deepEqual(await read(port, { action: 'get-fast-policy', providerId: engine }), { supported: false, allowFast: false });
  await assert.rejects(port(registration, 'set-fast-policy')!.prepare({ action: 'set-fast-policy', providerId: engine, allowFast: true }, scope), code('INVALID_PARAMS'));
});

test('fast policy refuses missing sources before reading or writing anything', async () => {
  const saved: unknown[] = [];
  const fastPolicy = { allows: () => true, save: async (...args: unknown[]) => { saved.push(args); } };
  const get = { action: 'get-fast-policy', providerId: 'openai' };
  const set = { action: 'set-fast-policy', providerId: 'openai', allowFast: false };
  await assert.rejects(local({ fastPolicy })(registration, 'get-fast-policy')!.prepare(get, scope), code('PRECONDITION_FAILED'));
  let listed = 0;
  await assert.rejects(local({ listProviders: async () => { listed++; return [subscription]; } })(registration, 'get-fast-policy')!.prepare(get, scope), code('PRECONDITION_FAILED'));
  assert.equal(listed, 0);
  await assert.rejects(local({ fastPolicy, listProviders: async () => [subscription] })(registration, 'set-fast-policy')!.prepare(set, scope), code('PRECONDITION_FAILED'));
  await assert.rejects(local({ fastPolicy, listProviders: async () => [subscription] })(registration, 'set-fast-policy')!.prepare({ ...set, allowFast: 'false' }, scope), code('INVALID_PARAMS'));
  assert.deepEqual(saved, []);
});

test('fast policy writes through commit, publishes once and reports the stored value', async () => {
  const stored = new Map<string, boolean>();
  const changed: string[] = [];
  let owner = 'a';
  const port = local({
    listProviders: async () => [subscription, { id: 'custom', auth: { method: 'apiKey' } } as unknown as ProviderView],
    fastPolicy: { allows: id => stored.get(id) ?? true, save: async (id, allowFast, assertScope) => { assertScope(); stored.set(id, allowFast); } },
    fastPolicyChanged: async providerId => { changed.push(providerId); },
    captureOwner: () => { const captured = owner; return () => { if (owner !== captured) throw Object.assign(Error('owner'), { code: 'PRECONDITION_FAILED' }); }; },
  });
  assert.deepEqual(await read(port, { action: 'get-fast-policy', providerId: 'openai' }), { supported: true, allowFast: true });
  assert.deepEqual(await read(port, { action: 'get-fast-policy', providerId: 'custom' }), { supported: false, allowFast: true });
  const prepared = await port(registration, 'set-fast-policy')!.prepare({ action: 'set-fast-policy', providerId: 'openai', allowFast: false }, scope);
  assert.ok('commit' in prepared);
  assert.equal(stored.size, 0);
  assert.deepEqual(await prepared.commit(() => undefined), { supported: true, allowFast: false });
  assert.deepEqual(changed, ['openai']);
  const custom = await port(registration, 'set-fast-policy')!.prepare({ action: 'set-fast-policy', providerId: 'custom', allowFast: false }, scope);
  assert.ok('commit' in custom);
  await assert.rejects(custom.commit(() => undefined), code('INVALID_PARAMS'));
  assert.equal(stored.has('custom'), false);
  const raced = await port(registration, 'set-fast-policy')!.prepare({ action: 'set-fast-policy', providerId: 'openai', allowFast: true }, scope);
  assert.ok('commit' in raced);
  let checks = 0;
  await assert.rejects(raced.commit(() => { if (++checks > 1) owner = 'b'; }), code('PRECONDITION_FAILED'));
  assert.equal(stored.get('openai'), false);
});

test('the host assembly refuses owner views until both the share and gateway pricing sources exist', async () => {
  const state = { ...views() };
  const { pricing: _pricing, ...shareState } = state;
  const noShare = createHostProviderShareOwnerLocal({ gatewayPricing: async () => null, captureOwner: () => () => undefined, assertCurrent() {} });
  await assert.rejects(noShare(registration, 'owned')!.prepare({ action: 'owned', range: '7d' }, scope), code('PRECONDITION_FAILED'));
  const noPricing = createHostProviderShareOwnerLocal({ share: () => shareState, captureOwner: () => () => undefined, assertCurrent() {} });
  await assert.rejects(noPricing(registration, 'owned')!.prepare({ action: 'owned', range: '7d' }, scope), code('PRECONDITION_FAILED'));
  const ready = createHostProviderShareOwnerLocal({ share: () => shareState, gatewayPricing: async () => null, captureOwner: () => () => undefined, assertCurrent() {} });
  assert.deepEqual(await read(ready, { action: 'shared-provider-ids' }), { ready: true, providerIds: ['openai'] });
});
