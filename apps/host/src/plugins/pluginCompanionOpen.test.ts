import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { companionHomes, companionSnapshot } from '../../../desktop/src/main/companion-cloud/homes.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { PluginTaskApprovalGate } from '../../../desktop/src/main/cindy-brain/taskCapability.js';
import { interactionRef } from '../../../desktop/src/main/maker-ipc/companionLiveLocalCore.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { createHostPluginTaskFocus } from '../agent/wave4/pluginTaskFocusCore.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostPluginPipeQueries } from './pluginPipeQueryAssembly.js';
import type { HostPluginCapabilityAnswer } from './pluginCapabilityConsentCore.js';
import type { HostPluginTaskWindow } from './pluginTaskControlsCore.js';

const OWNER = 'local-owner';
const PLUGIN = 'companions-plugin';
const ALPHA = 'sess-bot-alpha';
const BETA = 'sess-bot-beta';
const AWAY = 'sess-bot-away';
const MIRROR = 'sess-bot-mirror';

type Result = { ok: true; data: unknown } | { ok: false; error: { code: string } };

function actor(botId: string, home: string) {
  return { id: `act-${botId}`, kind: 'bot', externalId: botId, name: botId, homeDeviceId: home };
}

function homes(alphaHome = 'local-dev') {
  companionHomes.update(companionSnapshot({
    enabled: true,
    selfDeviceId: 'local-dev',
    humanActorId: null,
    actors: [actor('bot-alpha', alphaHome), actor('bot-beta', 'local-dev'), actor('bot-away', 'device-2'), actor('bot-mirror', 'local-dev')],
    demotedBotIds: ['bot-away'],
  }));
}

function recordingWindow(state: { attached: boolean; focusable: boolean }, focused: string[]): HostPluginTaskWindow {
  return {
    available: () => state.attached,
    async focus(sessionId) {
      if (!state.attached || !state.focusable) return false;
      focused.push(sessionId);
      return true;
    },
  };
}

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-companion-open-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const dbPath = path.join(profile, 'companions.sqlite');
  const db = new Database(dbPath);
  loadSqliteVec(db);
  await runMigrations(db, dbPath);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, OWNER);
  cleanup.after(() => { clearCurrentDbClient(client); db.close(); });

  db.prepare(`
    INSERT INTO bot_profiles (id, display_name, description, avatar, status, created_at, updated_at)
    VALUES
      ('bot-alpha', 'Alpha', 'Local helper', '', 'active', 1000, 5000),
      ('bot-beta', 'Beta', 'Local helper', '', 'active', 1000, 4000),
      ('bot-away', 'Away', 'Homed on another device', '', 'active', 1000, 3000),
      ('bot-mirror', 'Mirror', 'Conversation hosted elsewhere', '', 'active', 1000, 2000)
  `).run();
  db.prepare(`
    INSERT INTO sessions (id, agent_kind, title, source, status, remote_host_id, created_at, updated_at)
    VALUES
      (?, 'cc', 'Alpha Chat', 'bot', 'active', NULL, 1000, 5000),
      (?, 'cc', 'Beta Chat', 'bot', 'active', NULL, 1000, 4000),
      (?, 'cc', 'Away Chat', 'bot', 'active', NULL, 1000, 3000),
      (?, 'cc', 'Mirror Chat', 'bot', 'active', 'device-2', 1000, 2000)
  `).run(ALPHA, BETA, AWAY, MIRROR);
  db.prepare(`
    INSERT INTO bot_session_links (id, bot_id, session_id, role, archived_at, created_at)
    VALUES
      ('link-a', 'bot-alpha', ?, 'canonical', NULL, 1000),
      ('link-b', 'bot-beta', ?, 'canonical', NULL, 1000),
      ('link-w', 'bot-away', ?, 'canonical', NULL, 1000),
      ('link-m', 'bot-mirror', ?, 'canonical', NULL, 1000)
  `).run(ALPHA, BETA, AWAY, MIRROR);
  homes();
  cleanup.after(() => companionHomes.reset());

  const waiting = (requestId: string) => [{ requestId, request: { kind: 'permission', requestId, toolName: 'Bash', input: { command: 'ls' } } }];
  const pending = new Map([[ALPHA, waiting('perm-a')], [BETA, waiting('perm-b')], [AWAY, waiting('perm-w')], [MIRROR, waiting('perm-m')]]);
  const state: {
    revision: string;
    boundary: boolean;
    writable: boolean;
    window: HostPluginTaskWindow | undefined;
    duringView?: () => void;
    approved: boolean;
    answer: HostPluginCapabilityAnswer;
    asked: string[][];
  } = { revision: 'rev-1', boundary: false, writable: true, window: undefined, approved: true, answer: 'declined', asked: [] };
  const ghost = () => ({
    enabled: true,
    manifest: { id: PLUGIN, name: 'Companions Plugin', agent: { companions: true } },
    approval: { state: 'approved', revision: state.revision },
    companionsCapabilityApproved: state.approved || undefined,
  }) as unknown as InstalledGhost;
  const gate = new PluginTaskApprovalGate();
  const queries = createHostPluginPipeQueries({
    ownerId: OWNER,
    capabilityConsent: {
      owner: () => ({ dataOwnerId: OWNER, ownerGeneration: 1 }),
      gate: () => gate,
      canPrompt: () => true,
      async prompt(_id, facts) {
        assert.equal(facts.kind, 'update');
        state.asked.push(facts.added.map(item => item.key));
        return state.answer;
      },
      async approve() { return state.approved = true; },
      approved() {},
    },
    execution: () => undefined,
    taskWindow: () => state.window,
    hostRequests: {
      media: () => null,
      machineStatus: async () => { throw new Error('unexpected machine status request'); },
      warn() {},
    },
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    profileDir: profile,
    ownerRoot: () => profile,
    getGhost: id => (id === PLUGIN ? ghost() : null),
    availableGhosts: () => [ghost()],
    getSession: id => (pending.has(id) ? { isTurnRunning: () => true } as never : undefined),
    setSessionHidden: async () => false,
    sendToPlugin: () => false,
    interactions: () => ({
      pending(sessionId) {
        state.duringView?.();
        return pending.get(sessionId) ?? [];
      },
      respond: () => false,
    }),
  });
  cleanup.after(() => queries.close());
  const ctx = {
    isLive: () => true,
    canWrite: () => state.writable,
    isDbOwnerCurrent: () => true,
    isBoundaryPending: () => state.boundary,
  };
  const open = (body: Record<string, unknown>) =>
    queries.handleCompanionsRequest(PLUGIN, { type: 'companions-request', kind: 'open', ...body }, ctx) as Promise<Result>;
  const code = async (body: Record<string, unknown>) => {
    const result = await open(body);
    assert.equal(result.ok, false, JSON.stringify(result));
    return (result as Extract<Result, { ok: false }>).error.code;
  };
  return { db, client, state, open, code };
}

test('open focuses a local companion conversation or its own waiting interaction in the original window', async t => {
  const f = await fixture(t);
  const focused: string[] = [];
  const window = { attached: true, focusable: true };
  f.state.window = recordingWindow(window, focused);

  assert.deepEqual(await f.open({ companionId: 'bot-alpha' }), { ok: true, data: { opened: true } });
  assert.deepEqual(await f.open({ companionId: 'bot-alpha', interactionRef: interactionRef(ALPHA, 'perm-a') }), { ok: true, data: { opened: true } });
  f.state.writable = false;
  assert.deepEqual(await f.open({ companionId: 'bot-beta' }), { ok: true, data: { opened: true } });
  f.state.writable = true;

  assert.equal(await f.code({ companionId: 'bot-alpha', interactionRef: interactionRef(BETA, 'perm-b') }), 'TARGET_UNAVAILABLE');
  assert.equal(await f.code({ companionId: 'bot-alpha', interactionRef: interactionRef(ALPHA, 'perm-gone') }), 'TARGET_UNAVAILABLE');
  assert.equal(await f.code({ companionId: 'bot-away' }), 'TARGET_UNAVAILABLE');
  assert.equal(await f.code({ companionId: 'bot-away', interactionRef: interactionRef(AWAY, 'perm-w') }), 'TARGET_UNAVAILABLE');
  assert.equal(await f.code({ companionId: 'bot-mirror' }), 'TARGET_UNAVAILABLE');
  assert.equal(await f.code({ companionId: 'bot-mirror', interactionRef: interactionRef(MIRROR, 'perm-m') }), 'TARGET_UNAVAILABLE');
  assert.equal(await f.code({ companionId: 'bot-missing' }), 'TARGET_UNAVAILABLE');
  assert.equal(await f.code({ companionId: 'bot-alpha', interactionRef: 7 }), 'INVALID_PARAMS');
  assert.equal(await f.code({ companionId: 'bot-alpha', mobilePageId: 'page-1' }), 'UNSUPPORTED_CAPABILITY');
  f.db.prepare(`UPDATE sessions SET status = 'deleted' WHERE id = ?`).run(BETA);
  assert.equal(await f.code({ companionId: 'bot-beta' }), 'TARGET_UNAVAILABLE');

  window.focusable = false;
  assert.equal(await f.code({ companionId: 'bot-alpha' }), 'HOST_NOT_READY');
  window.attached = false;
  assert.equal(await f.code({ companionId: 'bot-alpha' }), 'HOST_NOT_READY');
  f.state.window = undefined;
  assert.equal(await f.code({ companionId: 'bot-alpha' }), 'HOST_NOT_READY');
  assert.deepEqual(focused, [ALPHA, ALPHA, BETA]);
});

test('open asks for the companions capability before anything else and opens nothing until it is granted', async t => {
  const f = await fixture(t);
  const focused: string[] = [];
  f.state.window = recordingWindow({ attached: true, focusable: true }, focused);
  f.state.approved = false;
  f.state.duringView = () => assert.fail('the companion view was read before consent');

  assert.equal(await f.code({ companionId: 'bot-alpha' }), 'PERMISSION_DENIED');
  assert.equal(await f.code({ companionId: 'bot-alpha' }), 'PERMISSION_DENIED');
  assert.deepEqual([f.state.asked, focused], [[['agent:companions']], []]);

  f.state.duringView = undefined;
  f.state.revision = 'rev-2';
  f.state.answer = 'granted';
  assert.deepEqual(await f.open({ companionId: 'bot-alpha' }), { ok: true, data: { opened: true } });
  assert.deepEqual([f.state.asked, focused], [[['agent:companions'], ['agent:companions']], [ALPHA]]);
});

test('open refuses without focusing when authorization, owner, account, home or window changes while the companion view is read', async t => {
  const f = await fixture(t);
  const focused: string[] = [];
  const first = recordingWindow({ attached: true, focusable: true }, focused);
  f.state.window = first;
  const changes: Array<[string, () => void, () => void, string]> = [
    ['revoked', () => { f.state.revision = 'rev-2'; }, () => { f.state.revision = 'rev-1'; }, 'PERMISSION_DENIED'],
    ['owner boundary', () => { f.state.boundary = true; }, () => { f.state.boundary = false; }, 'PERMISSION_DENIED'],
    ['account switched', () => {
      setCurrentDbClient(createDbClientForHandle({ db: f.db, drizzle: drizzle(f.db, { schema }) }), OWNER);
    }, () => { setCurrentDbClient(f.client, OWNER); }, 'PERMISSION_DENIED'],
    ['home moved away', () => homes('device-2'), () => homes(), 'TARGET_UNAVAILABLE'],
    ['window replaced', () => { f.state.window = recordingWindow({ attached: true, focusable: true }, focused); }, () => { f.state.window = first; }, 'HOST_NOT_READY'],
  ];
  for (const [label, change, restore, expected] of changes) {
    for (const body of [{ companionId: 'bot-alpha' }, { companionId: 'bot-alpha', interactionRef: interactionRef(ALPHA, 'perm-a') }]) {
      f.state.duringView = change;
      const result = await f.open(body);
      f.state.duringView = undefined;
      restore();
      assert.equal(result.ok, false, `${label}: ${JSON.stringify(result)}`);
      assert.equal((result as Extract<Result, { ok: false }>).error.code, expected, label);
    }
  }
  assert.deepEqual(focused, []);
  assert.deepEqual(await f.open({ companionId: 'bot-alpha' }), { ok: true, data: { opened: true } });
  assert.deepEqual(focused, [ALPHA]);
});

test('open goes through the original-window focus port with the current document and owner generation', async t => {
  const f = await fixture(t);
  const owner = { dataOwnerId: OWNER, ownerGeneration: 4 };
  let current = owner;
  const registration = { document: 'doc-main', owner, signal: new AbortController().signal };
  const requests: Array<Record<string, unknown>> = [];
  const focus = createHostPluginTaskFocus({
    readOwnerStamp: () => current as never,
    selectMainDocument: () => ({ id: 1, registration, send: () => true }) as never,
    platform: () => ({
      canOpenPluginWorkspace: () => true,
      async focusPluginTask(request) {
        requests.push({ ...request });
        return { assertCurrent() {} };
      },
    }),
  });
  t.after(() => focus.close());
  f.state.window = focus;

  f.state.duringView = () => { current = { dataOwnerId: OWNER, ownerGeneration: 5 }; };
  assert.equal(await f.code({ companionId: 'bot-alpha' }), 'HOST_NOT_READY');
  f.state.duringView = undefined;
  current = owner;
  assert.deepEqual(requests, []);

  assert.deepEqual(await f.open({ companionId: 'bot-alpha', interactionRef: interactionRef(ALPHA, 'perm-a') }), { ok: true, data: { opened: true } });
  assert.deepEqual(requests, [{ documentId: 'doc-main', ownerGeneration: 4, sessionId: ALPHA }]);
});
