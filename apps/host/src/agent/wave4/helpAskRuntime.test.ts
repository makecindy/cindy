import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { admitHostProfile } from '../handover-admission.js';
import type { Maker, OneShotOptions } from '@cindy/maker-core';
import { createHostAuxiliaryModelChain } from '../auxiliary-model-chain.js';
import { createHelpAskRuntime } from './helpAskRuntime.js';
async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'group-a-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = { held: false, generation: 0, current: true };
  await fs.promises.mkdir(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.current); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp();
  const dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'test.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const registry = createRequestDocumentRegistry();
  function window(document = 'main') {
    const lifetime = new AbortController(), stream = new AbortController();
    const checks: Array<() => boolean> = [];
    const ctx: HostIpcHandlerContext = {
      caller: 'local', nativeHostInstance: 'original', callerDocument: document, signal: stream.signal, owner,
      assertCallerAuthorized: () => lifetime.signal.throwIfAborted(),
      registerReplyCheck: check => checks.push(check), onReplyFinished: close => cleanup.push(close),
    };
    registry.bindAuthenticatedRequest(ctx, { owner, document, connection: Symbol(), signal: lifetime.signal });
    const grant = registry.capture(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease!.assertDeliveryCurrent })!;
    const hold = state.generation;
    const scope = { ...grant, assertBeforeCommit() {
      grant.assertCurrent();
      lease!.assertCurrent();
      assert.equal(state.generation, hold);
    } };
    return { ctx, scope, lifetime, stream, reply: () => checks.every(check => check()) };
  }
  const hold = () => { state.held = true; state.generation++; };
  return { db, client, dir, root, profile, window, hold, lease, state, cleanup,
    ports: { admission: () => lease, holdGeneration: () => state.generation } };
}

const question = { messages: [{ role: 'user', content: 'How can I change the theme?' }] };
async function help(t: TestContext) {
  const f = await fixture(t);
  f.db.exec(`CREATE TABLE sessions (agent_kind TEXT, source TEXT, status TEXT, updated_at INTEGER);
    INSERT INTO sessions VALUES ('cc','desktop','active',1), ('pi','desktop','active',2),
    ('cc','bot','active',3), ('codex','desktop','deleted',4)`);
  const calls: string[] = [];
  const control = { fallback: false, disabled: false, before: (_: string) => {}, after: (_: string) => {} };
  async function send(name: string, options: OneShotOptions) {
    control.before(name);
    if (!await options.beforeDispatch?.()) throw Error('denied');
    calls.push(name);
    control.after(name);
    return name === 'router' ? 'appearance' : 'answer';
  }
  const maker = {
    listAvailableAgents: () => ['claude-code', 'pi', 'codex'],
    getAgentAuthState: async () => ({ authenticated: true }),
    oneShot: (kind: string, _prompt: string, options: OneShotOptions) => send(kind, options),
  } as unknown as Maker;
  const { chain } = createHostAuxiliaryModelChain({ userDataDir: f.profile });
  const review = {
    chain, isOneShotRouteDisabled: async () => control.disabled,
    oneShot: {
      agentSupportsOneShot: () => true,
      requestUtilityText: async (_maker: Maker, _prompt: string, options: OneShotOptions) => {
        const name = options.maxTokens === 30 ? 'router' : 'utility';
        const text = await send(name, options);
        return control.fallback && name === 'utility' ? { ok: false } : { ok: true, text };
      },
    },
  };
  const ports = { ...f.ports, maker: () => maker, autoReview: () => review as unknown as
    ReturnType<Parameters<typeof createHelpAskRuntime>[0]['autoReview']> };
  const runtime = createHelpAskRuntime(ports);
  const call = f.window();
  const ask = runtime('maker:help:ask', call.ctx, call.scope)!;
  return { ...f, calls, call, control, ask: () => ask(question) };
}

for (const fallback of [false, true]) {
  test('delivers the completed help answer under hold, fallback=' + fallback, async t => {
    const f = await help(t);
    f.control.fallback = fallback;
    f.control.after = name => { if (name === (fallback ? 'pi' : 'utility')) f.hold(); };
    assert.deepEqual(await f.ask(), { kind: 'ai', answer: 'answer' });
    assert.deepEqual(f.calls, fallback ? ['router', 'utility', 'pi'] : ['router', 'utility']);
    assert.equal(f.call.reply(), true);
    f.lease.release();
    assert.equal(f.call.reply(), false);
  });
}

test('respects a disabled session route after utility exhaustion', async t => {
  const f = await help(t);
  f.control.fallback = f.control.disabled = true;
  assert.deepEqual(await f.ask(), { kind: 'no-answer' });
  assert.deepEqual(f.calls, ['router', 'utility']);
});

for (const stage of ['router', 'utility', 'pi']) {
  test('a hold at final dispatch stops ' + stage + ' and every later candidate', async t => {
    const f = await help(t);
    f.control.fallback = true;
    f.control.before = name => { if (name === stage) f.hold(); };
    await assert.rejects(f.ask());
    assert.deepEqual(f.calls, ['router', 'utility', 'pi'].slice(0, ['router', 'utility', 'pi'].indexOf(stage)));
  });
}

for (const edge of ['account', 'document', 'lease', 'database', 'stream']) {
  test('help cannot turn loss of ' + edge + ' into no-answer', async t => {
    const f = await help(t);
    f.control.after = name => {
      if (name !== 'utility') return;
      if (edge === 'account') commitVolatileAppSession('cloud', 'B', true);
      if (edge === 'document') f.call.lifetime.abort();
      if (edge === 'lease') f.lease.release();
      if (edge === 'database') setCurrentDbClient(f.client, 'A');
      if (edge === 'stream') f.call.stream.abort();
    };
    await assert.rejects(f.ask());
    assert.deepEqual(f.calls, ['router', 'utility']);
    assert.equal(f.call.reply(), false);
  });
}
