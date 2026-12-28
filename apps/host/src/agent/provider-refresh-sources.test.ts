import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { promises as fs } from 'node:fs';
import Database from 'better-sqlite3';
import { drizzle as nativeDrizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { applyAgentSwitchToSessionRowWithPorts } from '../../../desktop/src/main/localDb/agentSwitchRows.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { persistSessionFieldsWith } from '../../../desktop/src/main/localDb/sessionFieldPersistence.js';
import {
  createAgentSwitchBoundaryInsert,
  createAgentSwitchDbApply,
  createSwitchedSessionBootstrap,
  readAgentSwitchSessionRow,
} from '../../../desktop/src/main/maker-ipc/agentSwitchDepsCore.js';
import { performSessionAgentSwitch, type MakerSessionAgentSwitchHandlerDeps } from '../../../desktop/src/main/maker-ipc/sessionAgentSwitchHandler.js';
import { createHandleSetModel, type SessionRuntimeSelectionPorts } from '../../../desktop/src/main/maker-ipc/sessionRuntimeSelectionApply.js';
import { ClaudeCodeAgent } from '../../../../packages/maker-core/src/agents/claude-code/index.js';
import { drizzle } from 'drizzle-orm/sqlite-proxy';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { clearSessionRuntimeControlState, getSessionRuntimeControlSnapshot } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.js';
import { createSessionRuntimeFallback } from '../../../desktop/src/main/maker-ipc/sessionRuntimeFallback.js';
import type { ModelGroupSwitchOffer } from '../../../desktop/src/shared/modelGroups.js';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ProviderView } from '@cindy/model-providers';
import { CodexAgent } from '../../../../packages/maker-core/src/agents/codex/index.js';
import { createProviderModelRefreshCoordinator } from '../../../desktop/src/main/maker-host/provider-model-auto-refresh.js';
import { createHostModelRefreshSources } from './provider-refresh-sources.js';

function barrier() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

type Execution = ReturnType<Parameters<typeof createHostModelRefreshSources>[1]>;
async function fixture(t: TestContext, switching?: Partial<Execution>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-model-refresh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'models.json');
  await writeFile(file, 'initial');
  const state = { hold: 0, generation: 1, owner: 'A', boundary: false, authorized: true, leased: true };
  const owner = () => ({ dataOwnerId: state.owner, ownerGeneration: state.generation });
  const caller = { remote: false, owner: owner(), signal: new AbortController().signal,
    assertAuthorized() { assert.ok(state.authorized, 'authorization revoked'); } };
  const log = { debug() {}, warn() {} };
  const reads = { listProviders: async () => [{ id: 'anthropic', source: 'builtin', connected: true } as ProviderView] };
  const coordinator = createProviderModelRefreshCoordinator({ ...reads, refreshProvider: async () => assert.fail('unscoped'),
    getScopeKey: () => state.generation, now: Date.now, log });
  const started = barrier();
  const release = barrier();
  const calls: string[] = [];
  const afterCommit = { run() {} };
  const admission = {
    profile: dir, release() {},
    assertCurrent() { this.assertDeliveryCurrent(); assert.equal(state.hold, 0, 'profile held'); },
    assertDeliveryCurrent() { assert.ok(state.leased, 'lease expired'); },
  };
  const capture = createHostModelRefreshSources({
    admission,
    localDbAdmission: { readOwnerStamp: owner, isOwnerBoundaryPending: () => state.boundary,
      profileHoldGeneration: () => state.hold, assertWritable() {} },
  }, (_owner, check) => ({
    coordinator, refresh: { ...reads, async refreshProvider(id) {
      calls.push('dispatch');
      started.open();
      await release.promise;
      check();
      await writeFile(file, id);
      check();
      calls.push('publish');
      afterCommit.run();
    } },
    maker: { refreshAgentLocalModels: async (_agent, opts) => {
      await opts!.onModelsListed!([]);
      return true;
    } },
    subscription: () => 'openai',
    onCodexModels: async id => { check(); await writeFile(file, id); calls.push('publish'); afterCommit.run(); },
    onClaudeModels: () => assert.fail('unexpected provider'),
    offers: { readOffer: async () => null },
    fallback: async () => assert.fail('unexpected fallback'),
    projection: { observeControl() {}, broadcastSessionPatched: () => assert.fail('unexpected projection') },
    ...switching,
  }), log);
  return { capture, file, caller, calls, started, release, state, afterCommit };
}

test('one authorized refresh commits once and a repeated receipt observes the same result', async t => {
  const f = await fixture(t);
  const receipt = f.capture('maker:provider:models-refresh', 'anthropic', f.caller);
  const first = receipt();
  await f.started.promise;
  f.release.open();
  assert.deepEqual(await first, { ok: true, providerId: 'anthropic' });
  assert.deepEqual(await receipt(), await first);
  assert.equal(await readFile(f.file, 'utf8'), 'anthropic');
  assert.deepEqual(f.calls, ['dispatch', 'publish']);
});

test('automatic refresh includes connected custom API-key providers', async t => {
  const calls: string[] = [];
  const customProvider = {
    id: 'magpie', source: 'user', connected: true, suspended: false,
    auth: { method: 'apiKey' }, agents: ['codex'], models: {}, routing: {},
  } as unknown as ProviderView;
  const f = await fixture(t, {
    refresh: {
      listProviders: async () => [customProvider],
      refreshProvider: async () => assert.fail('unexpected builtin refresh'),
      refreshCustomProvider: async (id, assertCurrent) => {
        calls.push(id);
        assertCurrent();
        return true;
      },
    },
  });
  assert.deepEqual(await f.capture('maker:provider:models-auto-refresh', 'model-selector-open', f.caller)(), { ok: true });
  assert.deepEqual(calls, ['magpie']);
});

test('a revoked queued manual refresh does not dispatch after the earlier auto refresh', async t => {
  const f = await fixture(t);
  const auto = f.capture('maker:provider:models-auto-refresh', 'providers-open', f.caller)();
  await f.started.promise;
  let manualAllowed = true;
  const manual = f.capture('maker:provider:models-refresh', 'anthropic', { ...f.caller,
    assertAuthorized: () => assert.ok(manualAllowed, 'revoked') })();
  await Promise.resolve();
  manualAllowed = false;
  f.release.open();
  await assert.rejects(manual, /revoked/);
  assert.deepEqual(await auto, { ok: true });
  assert.deepEqual(f.calls, ['dispatch', 'publish']);
});

for (const reason of ['owner', 'generation', 'hold', 'lease', 'boundary', 'authorization'] as const) {
  test('a pending refresh loses ' + reason + ' before saving the snapshot', async t => {
    const f = await fixture(t);
    const receipt = f.capture('maker:provider:models-refresh', 'anthropic', f.caller);
    const pending = receipt();
    await f.started.promise;
    switch (reason) {
      case 'owner': f.state.owner = 'B'; break;
      case 'generation': f.state.generation += 2; break;
      case 'hold': f.state.hold++; break;
      case 'lease': f.state.leased = false; break;
      case 'boundary': f.state.boundary = true; break;
      case 'authorization': f.state.authorized = false; break;
    }
    f.release.open();
    await assert.rejects(pending);
    await assert.rejects(receipt());
    assert.equal(await readFile(f.file, 'utf8'), 'initial');
    assert.deepEqual(f.calls, ['dispatch']);
  });
}

test('subscription rediscovery reaches the selected model sink once and remote switch is refused', async t => {
  const f = await fixture(t);
  const receipt = f.capture('maker:provider:models-rediscover', 'subscription-a', f.caller);
  assert.deepEqual(await receipt(), { ok: true });
  await receipt();
  assert.equal(await readFile(f.file, 'utf8'), 'subscription-a');
  assert.deepEqual(f.calls, ['publish']);
  await assert.rejects(f.capture('model-groups:apply-switch-offer', {}, { ...f.caller, remote: true })(), /PERMISSION_DENIED/);
});

test('Codex checks original admission before the next page and before publishing a final page', async () => {
  for (const nextCursor of ['page-2', null]) {
    const started = barrier();
    const release = barrier();
    let admitted = true;
    const pages: unknown[] = [];
    const host = { ensureStarted: async () => ({}), request: async (_method: string, params: { cursor: unknown }) => {
      pages.push(params.cursor);
      started.open();
      await release.promise;
      return { data: [], nextCursor: params.cursor ? null : nextCursor };
    } };
    const hosts = new Map();
    const agent = Object.assign(Object.create(CodexAgent.prototype), { getHost: async () => host, hosts,
      acquireHostOperation: async (get: () => Promise<{ key: string }>) => {
        const target = await get();
        hosts.set(target.key, host);
        return { ...target, release() {} };
      } }) as CodexAgent;
    const pending = agent.refreshLocalModels({ providerId: 'subscription-a', credentialMode: 'oauth-bearer',
      assertCurrent: () => assert.ok(admitted, 'expired'), onModelsListed: () => assert.fail('published stale models') });
    await started.promise;
    admitted = false;
    release.open();
    await assert.rejects(pending, /expired/);
    assert.deepEqual(pages, [null]);
  }
});

for (const timing of ['valid', 'beforeCommit', 'afterCommitHold'] as const) {
  test('original switch selection commits and acknowledges its SQLite write: ' + timing, async t => {
    const revoke = timing === 'beforeCommit';
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-model-refresh-'));
    const db = new DatabaseSync(path.join(dir, 'owner-A.sqlite'));
    t.after(async () => { clearCurrentDbClient(); db.close(); await rm(dir, { recursive: true, force: true }); });
    db.exec('CREATE TABLE bot_delegations(child_session_id TEXT, permission_snapshot_json TEXT); CREATE TABLE picks(model TEXT)');
    const client = { drizzle: drizzle(async (sql, params) => ({
      rows: db.prepare(sql).all(...params).map(row => Object.values(row)),
    })) } as unknown as DbClient;
    setCurrentDbClient(client, 'A');
    const before = barrier();
    const proceed = barrier();
    const effective = { agentKind: 'codex' as const, model: 'old', providerId: 'openai', effort: null, fastMode: false };
    const offer: ModelGroupSwitchOffer = { agentKind: 'codex', model: 'new', providerId: 'openai', groupName: 'g',
      crossEngine: false, modelName: 'new', sourceName: 'OpenAI', selection: { type: 'route', id: 'g' } };
    const fallback = createSessionRuntimeFallback({
      readSessionRuntimeProfiles: async () => ({ effective, control: { pending: null, generation: 0, visitedRoutes: [], fallbackHop: 0 } }),
      canApplyAutomaticRuntimeSelection: () => true, readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async () => ({ candidate: { ...effective, model: offer.model },
        localAccount: { changes: false, commit: async () => { db.prepare('INSERT INTO picks VALUES (?)').run(offer.model); } } }),
      maker: { getSession: () => undefined }, applySessionRuntimeSelection: async () => {
        before.open(); await proceed.promise; return { deferred: false, superseded: false, persistedRoute: true };
      }, runtimeSelectionRequiresModelWindowConfirmation: () => false, log: { info() {}, warn() {} },
    } as unknown as Parameters<typeof createSessionRuntimeFallback>[0]);
    const f = await fixture(t, { offers: { readOffer: async () => offer }, fallback: async (...args) => {
      const result = await fallback(...args);
      if (timing === 'afterCommitHold') f.state.hold++;
      return result;
    } });
    const receipt = f.capture('model-groups:apply-switch-offer', { sessionId: 'task', offer }, f.caller);
    const reply = receipt();
    await before.promise;
    if (revoke) f.state.hold++;
    proceed.open();
    if (revoke) await assert.rejects(reply);
    else {
      assert.equal(await reply, 'switched');
      assert.equal(await receipt(), 'switched');
      f.state.leased = false;
      await assert.rejects(receipt(), /lease expired/);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM picks').get()?.n, revoke ? 0 : 1);
  });
}

for (const crossEngine of [false, true]) {
  test('default fallback accounts for a committed ' + (crossEngine ? 'engine switch' : 'route') + ' after pause', async t => {
    const id = 'paused-' + crossEngine;
    const client = { drizzle: drizzle(async () => ({ rows: [] })) } as unknown as DbClient;
    setCurrentDbClient(client, 'A');
    t.after(() => { clearCurrentDbClient(client); clearSessionRuntimeControlState(id); });
    const before = { agentKind: 'codex', model: 'old', providerId: 'a', effort: null, fastMode: false };
    const after = { ...before, model: 'new', providerId: 'b', agentKind: crossEngine ? 'claude-code' : 'codex' };
    let current = true;
    let released = 0;
    const fallback = createSessionRuntimeFallback({
      readSessionRuntimeProfiles: async () => ({ effective: before, control: getSessionRuntimeControlSnapshot(id) }),
      canApplyAutomaticRuntimeSelection: () => true, maker: { getSession: () => undefined },
      readBotFallbackCandidate: async () => ({ isBot: true, candidate: after }),
      performSessionAgentSwitch: async () => { current = false; return { switched: true, engineReady: true }; },
      applySessionRuntimeSelection: async () => { current = false; return { persistedRoute: true }; },
      releaseProviderGroup: async () => { released++; },
      runtimeSelectionRequiresModelWindowConfirmation: () => false, log: { info() {}, warn() {} },
    } as unknown as Parameters<typeof createSessionRuntimeFallback>[0]);
    assert.equal((await fallback(id, 1, 1, true, () => current)).outcome, 'switched');
    if (crossEngine) {
      const state = getSessionRuntimeControlSnapshot(id);
      assert.equal(state.fallbackHop, 1);
      assert.equal(state.effectiveOverride?.model, 'new');
    } else assert.equal(released, 1);
  });
}

for (const [command, input] of [
  ['maker:provider:models-refresh', 'anthropic'],
  ['maker:provider:models-auto-refresh', 'providers-open'],
  ['maker:provider:models-rediscover', 'subscription-a'],
] as const) {
  test(command + ' delivers the committed receipt across hold and refuses it after owner change', async t => {
    const f = await fixture(t);
    f.afterCommit.run = () => { f.state.hold++; };
    f.release.open();
    const receipt = f.capture(command, input, f.caller);
    const reply = await receipt();
    assert.equal((reply as { ok: boolean }).ok, true);
    assert.deepEqual(await receipt(), reply);
    assert.equal(await readFile(f.file, 'utf8'), command.endsWith('rediscover') ? input : 'anthropic');
    f.state.generation++;
    await assert.rejects(receipt(), /OWNER_CHANGED/);
    assert.equal(f.calls.filter(call => call === 'publish').length, 1);
  });
}

for (const revokeAt of ['preSend', 'afterCommitLeaseLoss', 'never'] as const) {
  test('switch selection with original SQLite writer, revoke at ' + revokeAt, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-model-refresh-'));
    const file = path.join(dir, 'owner.sqlite');
    const db = new Database(file);
    const client = createDbClientForHandle({ db, drizzle: nativeDrizzle(db, { schema }) });
    t.after(async () => { clearCurrentDbClient(client); db.close(); await rm(dir, { recursive: true, force: true }); });
    const table = getTableConfig(schema.sessions);
    db.exec('CREATE TABLE sessions (' + table.columns.map(c => '"' + c.name + '" ' + c.getSQLType()).join(',') + ')');
    const provider = 'acp-plugin:test:harness';
    db.prepare('INSERT INTO sessions(id,status,model,provider_id,agent_kind) VALUES (?,?,?,?,?)')
      .run('session', 'active', 'old', provider, 'acp');
    setCurrentDbClient(client, 'A');
    const before = await readFile(file);
    let allowed = true;
    let sent = 0;
    const published: string[] = [];
    const originalExec = client.exec;
    client.exec = async (sql, params, preSend) => {
      await Promise.resolve();
      if (revokeAt === 'preSend') allowed = false;
      const result = await originalExec(sql, params, preSend);
      sent += result.changes;
      if (revokeAt === 'afterCommitLeaseLoss') allowed = false;
      return result;
    };
    const assertCurrent = () => assert.ok(allowed, 'request retired');
    const onPatch = () => { published.push('patch'); };
    const persistSessionFields: SessionRuntimeSelectionPorts['persistSessionFields'] = (id, patch, options) => persistSessionFieldsWith({
      captureOwnerScope: () => null, isOwnerScopeCurrent: () => true, broadcastSessionPatched: onPatch,
      applyContextWindowBudget: () => undefined,
    }, id, patch, options);
    const apply = createHandleSetModel(() => ({
      agentSwitchPending: {}, maker: { getSession: () => undefined }, canApplyAutomaticRuntimeSelection: () => true,
      captureSharedTaskSettingGuard: () => Object.assign(() => {}, { admit() {} }), assertReviewSettingsUnlocked: async () => {},
      agentSwitchDeps: { admitPluginEngineTarget: () => ({ model: 'new' }) },
      persistSessionFields,
    } as unknown as SessionRuntimeSelectionPorts));
    const result = apply('session', 'new', provider, undefined, undefined, {
      source: 'fallback', sessionLockHeld: true, assertSelectionCurrent: assertCurrent,
      switchOfferAdmission: { assertCurrent, publishProjection: async () => { assertCurrent(); published.push('projection'); } },
    });
    if (revokeAt === 'never') assert.equal((await result).persistedRoute, true);
    else await assert.rejects(result, /request retired/);
    const expected = revokeAt === 'preSend' ? 'old' : 'new';
    assert.equal(db.prepare('SELECT model FROM sessions').pluck().get(), expected);
    if (revokeAt === 'preSend') assert.deepEqual(await readFile(file), before);
    assert.equal(sent, revokeAt === 'preSend' ? 0 : 1);
    assert.deepEqual(published, revokeAt === 'never' ? ['patch'] : []);
  });
}

test('Claude rechecks the request after authentication and before creating its probe directory', async t => {
  const entered = barrier();
  const release = barrier();
  const createDirectory = t.mock.method(fs, 'mkdtemp', async () => { throw Error('unexpected probe directory'); });
  const agent = Object.assign(Object.create(ClaudeCodeAgent.prototype), {
    deps: { logger: { child: () => ({ warn() {} }) }, auth: {
      getState: async () => { entered.open(); await release.promise; return { authenticated: true }; },
    } },
  }) as ClaudeCodeAgent;
  let allowed = true;
  const result = agent.refreshLocalModels({ assertCurrent: () => assert.ok(allowed, 'request retired'),
    throwOnError: true, onSupportedModels: () => assert.fail('unexpected models') });
  await entered.promise;
  allowed = false;
  release.open();
  await assert.rejects(result, /request retired/);
  assert.equal(createDirectory.mock.callCount(), 0);
});

test('real Codex rediscovery delivers committed receipt across post-save hold and rejects revoked delivery', async t => {
  for (const outcome of ['hold', 'revoked'] as const) {
    const hosts = new Map();
    const host = {
      ensureStarted: async () => ({}),
      request: async () => ({ data: [{ id: 'gpt-5' }], nextCursor: null }),
    };
    const agent = Object.assign(Object.create(CodexAgent.prototype), {
      getHost: async () => host,
      hosts,
      acquireHostOperation: async (get: () => Promise<{ key: string }>) => {
        const target = await get();
        hosts.set(target.key, host);
        return { ...target, release() {} };
      },
    }) as CodexAgent;
    const f = await fixture(t, {
      maker: { refreshAgentLocalModels: (_kind, opts) => agent.refreshLocalModels(opts) },
    });
    f.afterCommit.run = () => {
      if (outcome === 'hold') f.state.hold++;
      else f.state.authorized = false;
    };
    const receipt = f.capture('maker:provider:models-rediscover', 'subscription-a', f.caller);
    if (outcome === 'hold') {
      assert.deepEqual(await receipt(), { ok: true });
      assert.deepEqual(await receipt(), { ok: true });
      assert.equal(await readFile(f.file, 'utf8'), 'subscription-a');
      f.state.leased = false;
      await assert.rejects(receipt(), /lease expired/);
    } else {
      await assert.rejects(receipt(), /authorization revoked/);
    }
    assert.deepEqual(f.calls, ['publish']);
  }
});

test('remote automatic refresh enforces model-selector-open and acknowledges without waiting', async t => {
  const f = await fixture(t);
  await assert.rejects(
    f.capture('maker:provider:models-auto-refresh', 'providers-open', { ...f.caller, remote: true })(),
    /INVALID_PARAMS/,
  );
  assert.deepEqual(f.calls, []);
  const settled = barrier();
  const f2 = await fixture(t, {
    refresh: {
      listProviders: async () => [{ id: 'anthropic', source: 'builtin', connected: true } as ProviderView],
      async refreshProvider() {
        f2.calls.push('dispatch');
        f2.started.open();
        await f2.release.promise;
        try {
          assert.equal(f2.state.hold, 0, 'profile held');
          await writeFile(f2.file, 'anthropic');
          f2.calls.push('publish');
        } finally {
          settled.open();
        }
      },
    },
  });
  const receipt = f2.capture('maker:provider:models-auto-refresh', 'model-selector-open', { ...f2.caller, remote: true });
  assert.deepEqual(await receipt(), { ok: true });
  await f2.started.promise;
  f2.state.hold++;
  f2.release.open();
  await settled.promise;
  assert.equal(await readFile(f2.file, 'utf8'), 'initial');
  assert.deepEqual(f2.calls, ['dispatch']);
});

for (const timing of ['afterCommitHold', 'afterCommitRevoked'] as const) {
  test('real SQLite switch selection handles ' + timing + ' after commit without corrupting receipt', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-model-refresh-'));
    const file = path.join(dir, 'owner.sqlite');
    const db = new Database(file);
    const client = createDbClientForHandle({ db, drizzle: nativeDrizzle(db, { schema }) });
    t.after(async () => { clearCurrentDbClient(client); db.close(); await rm(dir, { recursive: true, force: true }); });
    const table = getTableConfig(schema.sessions);
    db.exec('CREATE TABLE sessions (' + table.columns.map(c => '"' + c.name + '" ' + c.getSQLType()).join(',') + ')');
    db.exec('CREATE TABLE bot_delegations(child_session_id TEXT, permission_snapshot_json TEXT)');
    const provider = 'acp-plugin:test:harness';
    db.prepare('INSERT INTO sessions(id,status,model,provider_id,agent_kind) VALUES (?,?,?,?,?)')
      .run('session', 'active', 'old', provider, 'acp');
    setCurrentDbClient(client, 'A');
    const published: string[] = [];
    let onAfterExec = () => {};
    const originalExec = client.exec;
    client.exec = async (sql, params, preSend) => {
      const result = await originalExec(sql, params, preSend);
      onAfterExec();
      return result;
    };
    const persistSessionFields: SessionRuntimeSelectionPorts['persistSessionFields'] = (id, patch, options) => persistSessionFieldsWith({
      captureOwnerScope: () => null, isOwnerScopeCurrent: () => true, broadcastSessionPatched: () => { published.push('patch'); },
      applyContextWindowBudget: () => undefined,
    }, id, patch, options);
    const apply = createHandleSetModel(() => ({
      agentSwitchPending: {}, maker: { getSession: () => undefined }, canApplyAutomaticRuntimeSelection: () => true,
      captureSharedTaskSettingGuard: () => Object.assign(() => {}, { admit() {} }), assertReviewSettingsUnlocked: async () => {},
      agentSwitchDeps: { admitPluginEngineTarget: () => ({ model: 'new', effort: '' }) },
      persistSessionFields,
    } as unknown as SessionRuntimeSelectionPorts));
    const effective = { agentKind: 'acp' as const, model: 'old', providerId: provider, effort: null, fastMode: false };
    const offer: ModelGroupSwitchOffer = { agentKind: 'acp', model: 'new', providerId: provider, groupName: 'g',
      crossEngine: false, modelName: 'new', sourceName: 'Plugin', selection: { type: 'route', id: 'g' } };
    const fallback = createSessionRuntimeFallback({
      readSessionRuntimeProfiles: async () => ({ effective, control: { pending: null, generation: 0, visitedRoutes: [], fallbackHop: 0 } }),
      canApplyAutomaticRuntimeSelection: () => true, readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async () => ({ candidate: { ...effective, model: 'new' } }),
      maker: { getSession: () => undefined },
      applySessionRuntimeSelection: (
        sid: string,
        model: string,
        pid: string | null | undefined,
        sel: Parameters<typeof apply>[4],
        opts: Parameters<typeof apply>[5],
      ) => apply(sid, model, pid, undefined, sel, opts),
      runtimeSelectionRequiresModelWindowConfirmation: () => false, log: { info() {}, warn() {} },
    } as unknown as Parameters<typeof createSessionRuntimeFallback>[0]);
    const f = await fixture(t, { offers: { readOffer: async () => offer }, fallback });
    onAfterExec = () => {
      if (timing === 'afterCommitHold') f.state.hold++;
      else f.state.authorized = false;
    };
    const receipt = f.capture('model-groups:apply-switch-offer', { sessionId: 'session', offer }, f.caller);
    if (timing === 'afterCommitHold') {
      assert.equal(await receipt(), 'switched');
      assert.equal(await receipt(), 'switched');
      assert.deepEqual(published, ['patch']);
      f.state.leased = false;
      await assert.rejects(receipt(), /lease expired/);
    } else {
      await assert.rejects(receipt(), /authorization revoked/);
      assert.deepEqual(published, []);
    }
    assert.equal(db.prepare('SELECT model FROM sessions').pluck().get(), 'new');
  });
}

for (const stage of ['beforeSqlSend', 'whileWaitingDb', 'beforeBoundary', 'beforeBootstrap', 'afterSwitchHold'] as const) {
  test('cross-engine switch guards SQL dispatch, broadcasts, boundary insert, and bootstrap: ' + stage, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-model-refresh-'));
    const file = path.join(dir, 'owner.sqlite');
    const db = new Database(file);
    const client = createDbClientForHandle({ db, drizzle: nativeDrizzle(db, { schema }) });
    t.after(async () => {
      clearSessionRuntimeControlState('session');
      clearCurrentDbClient(client);
      db.close();
      await rm(dir, { recursive: true, force: true });
    });
    const table = getTableConfig(schema.sessions);
    db.exec('CREATE TABLE sessions (' + table.columns.map(c => '"' + c.name + '" ' + c.getSQLType()).join(',') + ')');
    db.exec('CREATE TABLE bot_delegations(child_session_id TEXT, permission_snapshot_json TEXT)');
    db.prepare('INSERT INTO sessions(id,status,model,provider_id,agent_kind,working_dir) VALUES (?,?,?,?,?,?)')
      .run('session', 'active', 'gpt-5', 'openai', 'codex', dir);
    setCurrentDbClient(client, 'A');
    const events: string[] = [];
    let revoke = () => {};
    let holdAfterSwitch = () => {};
    const originalExec = client.exec;
    client.exec = async (sql, params, preSend) => {
      await Promise.resolve();
      if (stage === 'beforeSqlSend') revoke();
      const result = await originalExec(sql, params, preSend);
      if (stage === 'whileWaitingDb') revoke();
      return result;
    };
    const agentSwitchDeps = {
      getSessionRow: readAgentSwitchSessionRow,
      getLiveSession: () => undefined,
      closeSession: async () => {},
      listMessagesForHandoff: async () => [],
      applyAgentSwitchToDb: createAgentSwitchDbApply(
        (sid, patch, commit, admission) => applyAgentSwitchToSessionRowWithPorts(sid, patch, {
          captureOwnerScope: () => null,
          isOwnerScopeCurrent: () => true,
          broadcastSessionPatched: () => { events.push('patch'); },
        }, commit, admission),
        () => 200_000,
      ),
      setSessionProvider: () => { events.push('provider'); },
      insertBoundaryMessage: createAgentSwitchBoundaryInsert(async (_sid, _body, _pub, admission) => {
        if (stage === 'beforeBoundary') revoke();
        admission?.assertCurrent?.();
        events.push('boundary');
      }),
      applyResumeFallbackAtomically: async () => {},
      setPendingHandoff: () => {},
      bootstrapSwitchedSession: createSwitchedSessionBootstrap({
        getActiveAppSession: () => ({ generation: 1 }),
        buildCreateOptsWithStderr: opts => opts,
        resolveSwitchedSessionVendorOptions: () => undefined,
        synthesizeOrcaVendorOptionsFromDb: async () => {},
        readSessionExtraDirsFromDb: async () => [],
        directoryGrantsForRuntime: () => ({}),
        readSessionWritableDirsFromDb: async () => [],
        prepareWorkingDirForStart: async () => {
          events.push('workdir');
          if (stage === 'afterSwitchHold') throw new Error('worktree restore failed');
          return true;
        },
        ensureRemoteReadyForSessionStart: async () => {
          if (stage === 'beforeBootstrap') revoke();
        },
        bootstrapSession: async (_opts, assertAccess) => {
          assertAccess?.();
          events.push('bootstrap');
        },
        broadcastSessionCreated: () => { events.push('created'); },
        log: { warn() {} },
      }),
      withCloseSuppressed: <T>(_sid: string, fn: () => Promise<T>) => fn(),
      log: { info() {}, warn() {} },
    } as unknown as MakerSessionAgentSwitchHandlerDeps;
    const effective = { agentKind: 'codex' as const, model: 'gpt-5', providerId: 'openai', effort: null, fastMode: false };
    const candidate = { agentKind: 'claude-code' as const, model: 'claude-sonnet-4-6', providerId: 'anthropic', effort: null, fastMode: false };
    const offer: ModelGroupSwitchOffer = { agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'anthropic', groupName: 'g',
      crossEngine: true, modelName: 'Sonnet', sourceName: 'Anthropic', selection: { type: 'route', id: 'g' } };
    const fallback = createSessionRuntimeFallback({
      readSessionRuntimeProfiles: async () => ({ effective, control: { pending: null, generation: 0, visitedRoutes: [], fallbackHop: 0 } }),
      canApplyAutomaticRuntimeSelection: () => true, readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async () => ({ candidate }),
      maker: { getSession: () => undefined },
      agentSwitchDeps,
      performSessionAgentSwitch: async (
        deps: Parameters<typeof performSessionAgentSwitch>[0],
        params: Parameters<typeof performSessionAgentSwitch>[1],
      ) => {
        const result = await performSessionAgentSwitch(deps, params);
        if (stage === 'afterSwitchHold') holdAfterSwitch();
        return result;
      },
      runtimeSelectionRequiresModelWindowConfirmation: () => false, log: { info() {}, warn() {} },
    } as unknown as Parameters<typeof createSessionRuntimeFallback>[0]);
    const f = await fixture(t, { offers: { readOffer: async () => offer }, fallback });
    revoke = () => { f.state.authorized = false; };
    holdAfterSwitch = () => { f.state.hold++; };
    const receipt = f.capture('model-groups:apply-switch-offer', { sessionId: 'session', offer }, f.caller);
    if (stage === 'afterSwitchHold') {
      assert.equal(await receipt(), 'switched');
      assert.equal(await receipt(), 'switched');
      assert.deepEqual(events, ['patch', 'provider', 'boundary', 'workdir', 'bootstrap', 'created']);
      f.state.leased = false;
      await assert.rejects(receipt(), /lease expired/);
    } else {
      await assert.rejects(receipt(), /authorization revoked/);
      if (stage === 'beforeSqlSend') {
        assert.equal(db.prepare('SELECT agent_kind FROM sessions').pluck().get(), 'codex');
        assert.deepEqual(events, []);
      } else if (stage === 'whileWaitingDb') {
        assert.equal(db.prepare('SELECT agent_kind FROM sessions').pluck().get(), 'cc');
        assert.deepEqual(events, []);
      } else if (stage === 'beforeBoundary') {
        assert.deepEqual(events, ['patch', 'provider']);
      } else if (stage === 'beforeBootstrap') {
        assert.deepEqual(events, ['patch', 'provider', 'boundary', 'workdir']);
      }
    }
  });
}
