import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ProviderView } from '@cindy/model-providers';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import {
  createProviderShareQuotaAccounts,
  type ProviderShareQuotaAccountPorts,
} from '../../../../desktop/src/main/device-link/providerShareQuotaAccountCore.js';
import { createProviderShareQuotaAccountLocal } from './providerShareQuotaAccountLocalCore.js';

const src = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  signal: new AbortController().signal,
};
const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent() {} };
const NOW = Date.UTC(2026, 11, 21, 8);

const xd = { id: 'xd', name: 'XD', connected: true, agents: ['claude'], auth: { method: 'cloud' } } as unknown as ProviderView;

function ports(overrides: Partial<ProviderShareQuotaAccountPorts> = {}) {
  const calls: string[] = [];
  const state = { providers: [xd] as ProviderView[], scope: 'owner-a', personal: false };
  const value: ProviderShareQuotaAccountPorts = {
    captureManagement: () => () => undefined,
    scopeKey: () => state.scope,
    listProviders: async () => { calls.push('list'); return state.providers; },
    pluginEngineSuspended: () => false,
    pluginEnginePoolUsages: async () => undefined,
    subscriptionPoolUsages: async () => undefined,
    claudeSubscriptionUsage: async () => null,
    xaiSubscriptionUsage: async () => null,
    codexRateLimits: async () => null,
    personalCloudMember: () => state.personal,
    creditUsage: async () => { calls.push('credit'); return {}; },
    refreshClaudeAccountUsage: async () => { calls.push('refresh'); },
    claudeAccountUsage: () => ({ fetchedAt: NOW, maxBudget: 100, spend: 30, currency: 'USD', budgetResetAt: null }) as never,
    claudeAccountQuotaClear: () => null,
    now: () => NOW,
    ...overrides,
  };
  return { calls, state, value };
}

test('the quota port is built but no production module loads it yet', () => {
  const importers: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|mts|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name)
        && fs.readFileSync(file, 'utf8').includes('providerShareQuotaAccountLocalCore')) importers.push(path.relative(src, file));
    }
  };
  walk(src);
  assert.deepEqual(importers, [path.join('assembly', 'provider-share-command.ts')]);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
});

test('quota-account is a read that refuses bad ids and a missing quota source', async () => {
  const local = createProviderShareQuotaAccountLocal({ assertCurrent() {} });
  assert.equal(local(registration, 'insights'), undefined);
  await assert.rejects(local(registration, 'quota-account')!.prepare({ action: 'quota-account', providerId: '../x' }, scope),
    (error: { code?: string }) => error.code === 'INVALID_PARAMS');
  await assert.rejects(local(registration, 'quota-account')!.prepare({ action: 'quota-account', providerId: 'xd' }, scope),
    (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
});

test('the shared quota reader runs on Host with injected sources and returns the XD budget', async () => {
  const { value, calls } = ports();
  const local = createProviderShareQuotaAccountLocal({ quota: createProviderShareQuotaAccounts(value), assertCurrent() {} });
  const prepared = await local(registration, 'quota-account')!.prepare({ action: 'quota-account', providerId: 'xd' }, scope);
  assert.ok('result' in prepared);
  assert.deepEqual(prepared.result, {
    state: 'ready', updatedAt: NOW, windows: [],
    balance: { remaining: 70, total: 100, currency: 'USD', resetsAt: null, pools: [] },
  });
  assert.deepEqual(calls, ['list', 'refresh', 'list']);
});

test('a provider that changes while reading is reported unavailable, and a scope change is refused', async () => {
  const changed = ports();
  changed.value.refreshClaudeAccountUsage = async () => { changed.state.providers = [{ ...xd, name: 'XD 2' } as ProviderView]; };
  const quota = createProviderShareQuotaAccounts(changed.value);
  assert.equal((await quota.result('xd')).state, 'unavailable');
  const moved = ports();
  moved.value.refreshClaudeAccountUsage = async () => { moved.state.scope = 'owner-b'; };
  await assert.rejects(createProviderShareQuotaAccounts(moved.value).result('xd'), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
});

test('the request scope is checked again after the read', async () => {
  const { value } = ports();
  let live = true;
  const local = createProviderShareQuotaAccountLocal({ quota: createProviderShareQuotaAccounts(value), assertCurrent() {} });
  const stale: RequestDocumentScope = { ...scope, assertCurrent() { if (!live) throw Object.assign(Error('stale'), { code: 'PRECONDITION_FAILED' }); } };
  value.refreshClaudeAccountUsage = async () => { live = false; };
  await assert.rejects(local(registration, 'quota-account')!.prepare({ action: 'quota-account', providerId: 'xd' }, stale),
    (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
});
