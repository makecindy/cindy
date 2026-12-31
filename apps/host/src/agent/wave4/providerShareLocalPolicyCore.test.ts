import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ProviderView } from '@cindy/model-providers';
import { createRemoteModelAccessStore } from '../../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import type { ProviderShareMemberTokenLimitStatus } from '../../../../desktop/src/shared/providerShareBudget.js';
import { DEFAULT_REMOTE_AGENT_LIMITS, type RemoteAgentLimits } from '../../../../desktop/src/shared/remoteAgentLimits.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { createProviderShareLocalPolicy, type ProviderShareLocalPolicySources } from './providerShareLocalPolicyCore.js';

const engine = 'acp-plugin:sample-plugin:sample';
const limit = { basis: 'member-input-output-30d', enabled: true, maxTokens: 5000 } as const;

type Options = { members?: boolean; afterSaved?: boolean; listProviders?: boolean };

function fixture(t: TestContext, options: Options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-share-local-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'remote-model-access.json');
  const store = createRemoteModelAccessStore({ filePath: () => file, scopeKey: () => 'owner-a' });
  const state = { current: true, owner: true, member: true, status: true, roster: true, saved: [] as { providerId: string; pluginEngine: boolean }[],
    limitSaves: [] as (Partial<RemoteAgentLimits> | null)[] };
  const registration: DocumentRegistration = {
    connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
    signal: new AbortController().signal,
  };
  const scope: RequestDocumentScope = {
    registration, signal: registration.signal,
    assertCurrent() { if (!state.current) throw Object.assign(new Error('document gone'), { code: 'PRECONDITION_FAILED' }); },
  };
  const members: NonNullable<ProviderShareLocalPolicySources['members']> = () => !state.roster ? null : ({
    requireRunning() {},
    refreshHost: async () => undefined,
    preloadUsage: async () => undefined,
    memberExists: (_providerId, memberId) => memberId === 'guest',
    captureMemberWrite: () => () => { if (!state.member) throw Object.assign(new Error('member changed'), { code: 'PRECONDITION_FAILED' }); },
    budgetStatus: () => null,
    tokenLimitStatus: () => state.status ? ({ usedTokens: 0 }) as unknown as ProviderShareMemberTokenLimitStatus : null,
  });
  const provider = { id: 'openai', name: 'OpenAI', models: { chat: [{ id: 'gpt-a', name: 'A' }] } } as unknown as ProviderView;
  const policy = createProviderShareLocalPolicy({
    limits: {
      read: () => ({ value: { ...DEFAULT_REMOTE_AGENT_LIMITS }, defaults: DEFAULT_REMOTE_AGENT_LIMITS, isCustomized: false, customizedKeys: [] }),
      async save(patch) { state.limitSaves.push(patch); },
    },
    access: {
      read: (providerId, memberId) => store.read(providerId, memberId),
      readInheritedReserve: () => 0,
      save: (providerId, models, memberId, assertScope, memberBudget, assertOwner) =>
        store.set(providerId, models, memberId, assertScope, memberBudget, assertOwner),
      readLimit: (providerId, memberId) => store.read(providerId, memberId).memberTokenLimit,
      setLimit: (providerId, memberId, tokenLimit, assertScope, assertOwner) =>
        store.setTokenLimit(providerId, memberId, tokenLimit, assertScope, assertOwner),
    },
    ...(options.members === false ? {} : { members }),
    ...(options.listProviders === false ? {} : { listProviders: async () => [provider] }),
    ...(options.afterSaved === false ? {} : { afterSaved: async (change: { providerId: string; pluginEngine: boolean }) => {
      state.saved.push(change);
    } }),
    pluginEngine: providerId => providerId === engine ? { name: 'Sample', models: [{ id: 'm1' }, { id: 'm2' }] } : undefined,
    captureOwner: () => () => { if (!state.owner) throw Object.assign(new Error('owner changed'), { code: 'PRECONDITION_FAILED' }); },
    assertCurrent() { if (!state.current) throw Object.assign(new Error('owner changed'), { code: 'OWNER_CHANGED' }); },
  });
  const disk = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  return { policy, registration, scope, state, store, disk };
}

async function prepare(f: ReturnType<typeof fixture>, raw: Record<string, unknown>) {
  const port = f.policy(f.registration, String(raw.action));
  assert.ok(port, String(raw.action));
  return port.prepare(raw, f.scope);
}

async function commit(f: ReturnType<typeof fixture>, raw: Record<string, unknown>, check: () => void = () => undefined) {
  const prepared = await prepare(f, raw);
  assert.ok('commit' in prepared, 'writes wait for the transaction commit');
  return prepared.commit(check);
}

test('only model access, member token limit and run limit actions get a local port', t => {
  const f = fixture(t);
  for (const action of ['get-model-access', 'set-model-access', 'get-member-token-limit', 'set-member-token-limit', 'get-run-limits']) {
    assert.equal(f.policy(f.registration, action)?.registration, f.registration, action);
  }
  for (const action of ['set-fast-policy', 'leave', 'set-visibility']) assert.equal(f.policy(f.registration, action), undefined, action);
});

test('owner token limits are claimed here and refused as unsupported without touching the store', async t => {
  const f = fixture(t);
  const before = f.disk();
  for (const raw of [{ action: 'get-owner-token-limit', providerId: engine },
    { action: 'set-owner-token-limit', providerId: engine, tokenLimit: null }]) {
    await assert.rejects(prepare(f, raw), (error: { code?: string }) => error.code === 'UNSUPPORTED_CAPABILITY', raw.action);
  }
  assert.equal(f.disk(), before);
});

test('a model range write lands in the shared store only at commit and answers with the saved range', async t => {
  const f = fixture(t);
  const raw = { action: 'set-model-access', providerId: engine, models: ['m1'] };
  const prepared = await prepare(f, raw);
  assert.ok('commit' in prepared);
  assert.equal(f.disk(), null, 'prepare never writes');
  const checks: string[] = [];
  const view = await prepared.commit(() => { checks.push('check'); }) as { models: unknown; availableModels: unknown };
  assert.deepEqual(view.models, ['m1']);
  assert.deepEqual(f.store.read(engine).models, ['m1']);
  assert.match(f.disk() ?? '', /"m1"/);
  assert.deepEqual(f.state.saved, [{ providerId: engine, pluginEngine: true }]);
  assert.ok(checks.length >= 2, 'the transaction check guards the write and the answer');
  const read = await prepare(f, { action: 'get-model-access', providerId: engine });
  assert.ok('result' in read);
  assert.deepEqual((read.result as { models: unknown }).models, ['m1']);
});

test('a member token limit is stored for that member and announced once', async t => {
  const f = fixture(t);
  const answer = await commit(f, { action: 'set-member-token-limit', providerId: engine, memberId: 'guest', tokenLimit: limit }) as
    { tokenLimit: unknown };
  assert.deepEqual(answer.tokenLimit, limit);
  assert.deepEqual(f.store.read(engine, 'guest').memberTokenLimit, limit);
  assert.deepEqual(f.state.saved, [{ providerId: engine, pluginEngine: true }]);
  await assert.rejects(commit(f, { action: 'set-member-token-limit', providerId: engine, memberId: 'stranger', tokenLimit: limit }),
    (error: { code?: string }) => error.code === 'NOT_FOUND');
});

test('authority lost before the write leaves the stored ranges untouched', async t => {
  const f = fixture(t);
  await commit(f, { action: 'set-model-access', providerId: engine, models: ['m1'] });
  const before = f.disk();
  await assert.rejects(commit(f, { action: 'set-model-access', providerId: engine, models: ['m2'] },
    () => { throw Object.assign(new Error('held'), { code: 'PRECONDITION_FAILED' }); }), /held/);
  f.state.owner = false;
  await assert.rejects(commit(f, { action: 'set-model-access', providerId: engine, models: ['m2'] }), /owner changed/);
  f.state.owner = true;
  f.state.member = false;
  await assert.rejects(commit(f, { action: 'set-model-access', providerId: engine, memberId: 'guest', models: ['m2'] }), /member changed/);
  await assert.rejects(commit(f, { action: 'set-member-token-limit', providerId: engine, memberId: 'guest', tokenLimit: limit }),
    /member changed/);
  f.state.member = true;
  f.state.current = false;
  await assert.rejects(prepare(f, { action: 'set-model-access', providerId: engine, models: ['m2'] }));
  assert.equal(f.disk(), before);
  assert.deepEqual(f.store.read(engine).models, ['m1']);
  assert.deepEqual(f.store.read(engine, 'guest').memberTokenLimit, null);
  assert.equal(f.state.saved.length, 1);
});

test('without a way to announce changes every write is refused before it reaches the store', async t => {
  const f = fixture(t, { afterSaved: false });
  for (const raw of [
    { action: 'set-model-access', providerId: engine, models: ['m1'] },
    { action: 'set-member-token-limit', providerId: engine, memberId: 'guest', tokenLimit: limit },
  ]) await assert.rejects(prepare(f, raw), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED', raw.action);
  const read = await prepare(f, { action: 'get-model-access', providerId: engine });
  assert.ok('result' in read, 'reads stay available');
  assert.equal(f.disk(), null);
});

test('without the shared member roster member actions are refused and nothing is written', async t => {
  const f = fixture(t, { members: false });
  for (const raw of [
    { action: 'get-model-access', providerId: engine, memberId: 'guest' },
    { action: 'set-model-access', providerId: engine, memberId: 'guest', models: ['m1'] },
    { action: 'get-member-token-limit', providerId: engine, memberId: 'guest' },
    { action: 'set-member-token-limit', providerId: engine, memberId: 'guest', tokenLimit: limit },
  ]) await assert.rejects(prepare(f, raw), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED', raw.action);
  await commit(f, { action: 'set-model-access', providerId: engine, models: ['m1'] });
  assert.deepEqual(f.store.read(engine).models, ['m1'], 'owner-wide ranges still work');
  assert.deepEqual(f.store.read(engine, 'guest').memberTokenLimit, null);
});

test('a provider group range needs the provider list and refuses without it', async t => {
  const f = fixture(t);
  await commit(f, { action: 'set-model-access', providerId: 'openai', models: ['gpt-a'] });
  assert.deepEqual(f.store.read('openai').models, ['gpt-a']);
  assert.deepEqual(f.state.saved, [{ providerId: 'openai', pluginEngine: false }]);
  const g = fixture(t, { listProviders: false });
  await assert.rejects(commit(g, { action: 'set-model-access', providerId: 'openai', models: ['gpt-a'] }),
    (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  assert.equal(g.disk(), null);
});

test('a member token limit without its usage status is refused before the limit is stored', async t => {
  const f = fixture(t);
  f.state.status = false;
  const raw = { action: 'set-member-token-limit', providerId: engine, memberId: 'guest', tokenLimit: limit };
  await assert.rejects(prepare(f, raw), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  f.state.status = true;
  const prepared = await prepare(f, raw);
  assert.ok('commit' in prepared);
  f.state.status = false;
  await assert.rejects(prepared.commit(() => undefined), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  f.state.status = true;
  f.state.roster = false;
  await assert.rejects(prepared.commit(() => undefined), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  assert.equal(f.disk(), null);
  assert.deepEqual(f.state.saved, []);
});

test('authority lost at any check before the store write leaves the stored ranges as they were', async t => {
  const f = fixture(t);
  await commit(f, { action: 'set-model-access', providerId: engine, models: ['m1'] });
  const before = f.disk();
  let unwritten = 0;
  let landed = false;
  for (let allowed = 0; ; allowed++) {
    let calls = 0;
    const prepared = await prepare(f, { action: 'set-model-access', providerId: engine, models: ['m2'] });
    assert.ok('commit' in prepared);
    const outcome = await prepared.commit(() => {
      if (calls++ >= allowed) throw Object.assign(new Error('held'), { code: 'PRECONDITION_FAILED' });
    }).then(() => 'committed', () => 'refused');
    if (outcome === 'committed') break;
    if (f.disk() === before) {
      assert.equal(landed, false, `check ${allowed + 1} refused after an earlier check already let the write land`);
      unwritten++;
    } else {
      landed = true;
      assert.deepEqual(f.store.read(engine).models, ['m2'], 'a landed write is the complete requested range');
    }
  }
  assert.ok(unwritten >= 2, 'the commit consults the check before and inside the store write');
  assert.ok(landed, 'checks after the write still guard the answer');
  assert.deepEqual(f.store.read(engine).models, ['m2']);
});
