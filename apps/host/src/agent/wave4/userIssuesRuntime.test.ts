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
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { myIssueUrl } from '../../../../desktop/src/shared/myIssues.js';
import type { InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import { GhostPipeDispatcher } from '../../../../desktop/src/main/cindy-brain/pipeDispatcher.js';
import { getSharedGhCliTokenSource } from '../../../../desktop/src/main/git-context/ghCliTokenSource.js';
import { createHostServerApi } from '../../server-api.js';
import { createUserIssuesRuntime, readSubmittedIssues } from './userIssuesRuntime.js';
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

const entry = (number: number) => ({ number, url: myIssueUrl(number), type: 'bug', title: 'submitted ' + number,
  identity: 'platform', submittedAt: new Date(1700000000000 + number * 1000).toISOString() });
const key = 'maker:issues:list-mine';

test('cold ledger projection validates fields, sorts before deduplication and never repairs', async t => {
  const { dir } = await fixture(t);
  const file = path.join(dir, 'submitted-issues.json');
  assert.deepEqual(readSubmittedIssues(dir), []);
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, '{');
  assert.deepEqual(readSubmittedIssues(dir), []);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
  const invalid = [{ number: 1.1 }, { number: 0 }, { url: myIssueUrl(2) }, { type: 'other' },
    { title: null }, { identity: 'unknown' }, { submittedAt: 'invalid' }].map(fields => ({ ...entry(999), ...fields }));
  const issues = [...invalid, { ...entry(501), title: 'older', submittedAt: entry(498).submittedAt },
    ...Array.from({ length: 501 }, (_, i) => entry(i + 1))];
  const bytes = JSON.stringify({ issues });
  fs.writeFileSync(file, bytes);
  assert.deepEqual(readSubmittedIssues(dir), Array.from({ length: 500 }, (_, i) => entry(501 - i)));
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
});

async function issues(t: TestContext, installed = false, alias = false) {
  const f = await fixture(t);
  const profileDir = alias ? path.join(f.root, 'profile-alias') : f.profile;
  if (alias) {
    fs.symlinkSync(f.profile, profileDir, 'junction');
    configureUserDataDir(profileDir);
  }
  const arrivals: string[] = [], tools: string[] = [];
  const hooks: {
    handle: () => Promise<number>;
    after: () => void;
    revision: string;
    callTool?: (req: Parameters<GhostPipeDispatcher['callGhostTool']>[0]) => ReturnType<GhostPipeDispatcher['callGhostTool']>;
  } = { handle: async () => 200, after: () => {}, revision: 'approved-A' };
  const server = http.createServer(async (req, res) => {
    arrivals.push(req.url!);
    const status = await hooks.handle();
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ issues: [], total: 0 }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  f.cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const gh = t.mock.method(getSharedGhCliTokenSource(), 'readToken', async () => null);
  const ghost = () => ({ dir: f.dir, namespace: null, namespaceState: 'confirmed', enabled: true,
    manifest: { id: 'cindy-github' }, approval: { state: 'approved', revision: hooks.revision } } as InstalledGhost);
  const plugins = {
    ownerId: 'A', profileDir,
    manager: { isReadOnlyRosterTargetCurrent: (g: InstalledGhost) =>
      g.approval.state === 'approved' && g.approval.revision === hooks.revision },
    current: () => true, secret: { ghostSecretSaved: () => installed },
    readOnlyRoster: () => ({ ghosts: installed ? [ghost()] : [], lookup: () => installed ? ghost() : null, readFacts: <T>(run: () => T) => run() }),
    async callTool(req: Parameters<GhostPipeDispatcher['callGhostTool']>[0]) {
      if (hooks.callTool) return hooks.callTool(req);
      const name = String(req.args.name);
      tools.push(name);
      hooks.after();
      return { ok: true as const, result: { data: name === 'get_current_user' ? { login: 'fixture' } : { items: [], total_count: 0 } } };
    },
  };
  const serverApi = createHostServerApi({ token: () => 'synthetic-access', locale: () => 'en',
    refresh: async () => { arrivals.push('refresh'); return true; }, invalidate: async () => { arrivals.push('invalidate'); } });
  const capture = createUserIssuesRuntime({ ...f.ports, plugins: () => plugins, platformBaseUrl: () => url, serverApi });
  const snapshot = path.join(f.dir, 'my-issues-snapshot.json');
  const ledger = path.join(f.dir, 'submitted-issues.json');
  fs.writeFileSync(ledger, JSON.stringify({ issues: [entry(1)] }));
  function call(id: string) {
    const w = f.window(id);
    const run = capture(key, w.ctx, w.scope)!;
    return { ...w, list: (force = true) => run({ force }) };
  }
  return { ...f, hooks, arrivals, tools, gh, snapshot, ledger, call };
}

test('queued revoked document cannot refresh or publish and the old account cannot reuse cached data', async t => {
  const f = await issues(t);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<number>();
  f.hooks.handle = () => { entered.resolve(); return resume.promise; };
  const first = f.call('A');
  const work = first.list();
  await entered.promise;
  const next = f.call('B');
  const queued = assert.rejects(next.list());
  next.lifetime.abort();
  resume.resolve(200);
  const result = await work;
  assert.ok(result.success);
  assert.deepEqual(result.items.map(x => x.number), [1]);
  const stamp = () => fs.statSync(f.snapshot, { bigint: true }).ino;
  const published = stamp();
  await queued;
  assert.deepEqual(await f.call('C').list(false), result);
  assert.equal(f.gh.mock.callCount(), 1);
  assert.deepEqual(f.arrivals, ['/api/github/issues/mine']);
  assert.equal(stamp(), published);
  const cached = f.call('D');
  commitVolatileAppSession('cloud', 'B', true);
  commitVolatileAppSession('cloud', 'A', true);
  await assert.rejects(cached.list(false));
  assert.equal(first.reply(), false);
});

test('approved plugin searches the pinned installation and hold after snapshot still delivers', async t => {
  const f = await issues(t, true);
  const call = f.call('A');
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (args[1] === f.snapshot) f.hold();
  });
  const result = await call.list();
  assert.equal(result.success, true);
  assert.deepEqual(f.tools, ['get_current_user', 'search_issues_and_prs']);
  assert.equal(f.gh.mock.callCount(), 0);
  assert.equal(f.state.held, true);
  assert.equal(call.reply(), true);
  f.lease.release();
  assert.equal(call.reply(), false);
});

test('a new approval cannot complete the original search or publish its snapshot', async t => {
  const f = await issues(t, true);
  f.hooks.after = () => { f.hooks.revision = 'approved-B'; };
  await assert.rejects(f.call('A').list());
  assert.deepEqual(f.tools, ['get_current_user']);
  assert.equal(fs.existsSync(f.snapshot), false);
});

test('401 after hold cannot refresh or publish a fallback snapshot', async t => {
  const f = await issues(t);
  f.hooks.handle = async () => { f.hold(); return 401; };
  await assert.rejects(f.call('A').list());
  assert.deepEqual(f.arrivals, ['/api/github/issues/mine']);
  assert.equal(fs.existsSync(f.snapshot), false);
});

test('new approval cannot inherit the previous plugin cache', async t => {
  const f = await issues(t, true);
  const old = f.call('A');
  await old.list(false);
  f.hooks.revision = 'approved-B';
  assert.equal(old.reply(), false);
  await f.call('B').list(false);
  assert.equal(f.arrivals.length, 2);
  assert.equal(f.tools.length, 4);
});

test('profile alias uses the admitted physical ledger and leaves its bytes unchanged', async t => {
  const f = await issues(t, false, true);
  const bytes = fs.readFileSync(f.ledger);
  const result = await f.call('alias').list();
  assert.ok(result.success);
  assert.deepEqual(result.items.map(x => x.number), [1]);
  assert.deepEqual(fs.readFileSync(f.ledger), bytes);
});

test('revoking the document, holding the profile, or changing approval while waiting for plugin spawn prevents tool dispatch', async t => {
  for (const mutate of ['revoke', 'hold', 'revision'] as const) {
    await t.test(mutate, async sub => {
      const f = await issues(sub, true);
      const waiting = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
      const sent: string[] = [];
      let state: 'off' | 'running' = 'off';
      const currentGhost = () => ({
        dir: f.dir, namespace: null, namespaceState: 'confirmed', enabled: true,
        manifest: { id: 'cindy-github', tools: [{ name: 'call_tool', description: 'call', inputSchema: { type: 'object' } }] },
        approval: { state: 'approved', revision: f.hooks.revision },
      } as unknown as InstalledGhost);
      const dispatcher = new GhostPipeDispatcher({
        getGhost: () => currentGhost(),
        runtimeStateOf: () => state,
        async spawn() {
          waiting.resolve();
          await resume.promise;
          state = 'running';
          return { ok: true };
        },
        sendToGhost(_, payload) {
          sent.push(String(payload.args.name));
          return true;
        },
      });
      let seenSignal: AbortSignal | undefined;
      let seenIsCurrent: (() => boolean) | undefined;
      f.hooks.callTool = req => {
        seenSignal = req.signal;
        seenIsCurrent = req.isCurrent;
        return dispatcher.callGhostTool(req);
      };
      const call = f.call(mutate);
      const pending = assert.rejects(call.list());
      await waiting.promise;
      assert.ok(seenSignal);
      assert.ok(seenIsCurrent);
      assert.equal(seenIsCurrent(), true);
      if (mutate === 'revoke') {
        call.lifetime.abort();
        assert.equal(seenSignal.aborted, true);
      } else if (mutate === 'hold') {
        f.hold();
      } else {
        f.hooks.revision = 'approved-B';
      }
      assert.equal(seenIsCurrent(), false);
      resume.resolve();
      await pending;
      assert.deepEqual(sent, []);
      assert.equal(f.gh.mock.callCount(), 0);
      assert.equal(fs.existsSync(f.snapshot), false);
      assert.equal(call.reply(), mutate === 'hold');
    });
  }
});
