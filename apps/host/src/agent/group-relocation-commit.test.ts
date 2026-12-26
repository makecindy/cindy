import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import {
  applyAgentSwitchResumeFallbackAtomicallyWithPorts,
  applyAgentSwitchToSessionRowWithPorts,
  type AgentSwitchFallbackPorts,
} from '../../../desktop/src/main/localDb/agentSwitchRows.ts';
import { readAgentHandoffHistoryPage } from '../../../desktop/src/main/localDb/agentHandoffHistory.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { writeMessageRow } from '../../../desktop/src/main/localDb/messageWrite.ts';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { createAgentSwitchBoundaryInsert, readAgentSwitchSessionRow } from '../../../desktop/src/main/maker-ipc/agentSwitchDepsCore.ts';
import {
  performSessionAgentSwitch,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../../../desktop/src/main/maker-ipc/sessionAgentSwitchHandler.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { admitHostProfile } from './handover-admission.js';
import { createHostAgentHandoffPending } from './handoff-pending.js';
import { guardHostGroupRelocationCommit, hostGroupRelocationCommit } from './group-relocation-commit.ts';

const MODEL = 'claude-fable-5-2';
const TARGET_MODEL = 'claude-opus-5-6';
const TARGET_WINDOW = 200_000;
const noop = () => {};
const quiet = { info: noop, warn: noop };

async function openProfile() {
  const dir = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'group-relocation-commit-'));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const profile = join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global'), source = join(dir, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const layout = hostRuntimeLayout(), vecPath = process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath;
  configureSqliteVecExtPath(vecPath);
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => false);
  const ownerId = 'owner-group-relocation';
  configureAppDataDir(dir);
  configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
  const open = async () => {
    const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: vecPath });
    const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
    setCurrentDbClient(db, ownerId);
    return { db, opened };
  };
  let current = await open();
  return {
    profile,
    get db() { return current.db; },
    get raw() { return current.opened.db; },
    async restart() {
      clearCurrentDbClient();
      await current.db.dispose();
      current.opened.db.close();
      current = await open();
    },
    async close() {
      if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previous;
      commitVolatileAppSession('signed-out', null, true);
      clearCurrentDbClient();
      await current.db.dispose();
      current.opened.db.close();
      occupancy.release();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let host: Awaited<ReturnType<typeof openProfile>>;
before(async () => { host = await openProfile(); });
after(async () => { await host?.close(); });

async function seed(nativeId: string | null) {
  const id = 'relocate-' + randomUUID();
  const db = host.db.drizzle;
  await db.insert(sessions).values({ id, title: id, workingDir: host.profile, status: 'active', createdAt: 1, updatedAt: 1,
    providerId: 'anthropic', agentKind: 'cc', model: MODEL, agentDeviceId: 'old-pc', sdkSessionId: nativeId });
  await db.insert(messages).values([
    { id: randomUUID(), clientId: 'u1-' + id, sessionId: id, role: 'user', content: JSON.stringify('Rename the pear module to fruit.'), createdAt: 10 },
    { id: randomUUID(), clientId: 'a1-' + id, sessionId: id, role: 'assistant', content: JSON.stringify('Renamed pear.ts to fruit.ts.'), createdAt: 11 },
  ]);
  return id;
}

async function readRow(id: string) {
  const [row] = await host.db.drizzle.select({ agentDeviceId: sessions.agentDeviceId, sdkSessionId: sessions.sdkSessionId, model: sessions.model })
    .from(sessions).where(eq(sessions.id, id)).limit(1);
  return row;
}

async function boundaries(id: string) {
  return host.db.drizzle.select({ content: messages.content }).from(messages)
    .where(and(eq(messages.sessionId, id), eq(messages.role, 'agent_switch')));
}

function harness(options: {
  atomic?: boolean;
  afterCommit?: () => void | Promise<void>;
  relocate?: (fromDevice: string | null) => Promise<string | null>;
  bootstrap?: (sessionId: string) => Promise<void>;
  check?: () => void;
  readGeneration?: (sessionId: string, read: (sessionId: string) => number) => number;
} = {}) {
  const pending = createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot, publish: noop, log: quiet });
  const relocations: string[] = [];
  const ports: AgentSwitchFallbackPorts<null> = {
    captureOwnerScope: () => null,
    isOwnerScopeCurrent: () => true,
    broadcastSessionPatched: noop,
    rebroadcastAgentSwitchBoundary: async () => { await options.afterCommit?.(); },
    log: quiet,
  };
  const deps: MakerSessionAgentSwitchHandlerDeps = {
    getSessionRow: readAgentSwitchSessionRow,
    getLiveSession: () => undefined,
    closeSession: async () => {},
    listMessagesForHandoff: async (sessionId, afterCursor) => {
      const page = await readAgentHandoffHistoryPage(sessionId, { limit: 2000, after: afterCursor, role: 'replay', detectTruncation: true });
      return { messages: page.messages, truncated: !page.complete, overflowCursor: page.overflowCursor };
    },
    applyAgentSwitchToDb: (sessionId, patch, commit, admission) =>
      applyAgentSwitchToSessionRowWithPorts(sessionId, patch, ports, commit, admission),
    setSessionProvider: noop,
    insertBoundaryMessage: createAgentSwitchBoundaryInsert(async (sessionId, body) => writeMessageRow(host.db, sessionId, body)),
    applyResumeFallbackAtomically: (sessionId, clientId, content, admission) =>
      applyAgentSwitchResumeFallbackAtomicallyWithPorts(sessionId, clientId, content, ports, admission),
    setPendingHandoff: (sessionId, handoff, expectedGeneration, replay, opts) => pending.set(sessionId, handoff, expectedGeneration, replay, opts),
    readPendingHandoffGeneration: sessionId => options.readGeneration
      ? options.readGeneration(sessionId, id => pending.readGeneration(id))
      : pending.readGeneration(sessionId),
    peekPendingHandoff: sessionId => pending.peek(sessionId),
    relocateNativeHistory: async ({ fromDevice }) => {
      relocations.push(String(fromDevice));
      if (options.relocate) return options.relocate(fromDevice);
      throw new Error('source computer offline');
    },
    assertAgentDeviceRouteUsable: async () => undefined,
    describeAgentDevice: deviceId => deviceId ?? 'Task computer',
    bootstrapSwitchedSession: async sessionId => { await options.bootstrap?.(sessionId); },
    withCloseSuppressed: (_sessionId, fn) => fn(),
    log: quiet,
    ...(options.atomic === false ? {} : {
      groupRelocationCommit: guardHostGroupRelocationCommit(hostGroupRelocationCommit(ports, pending, (_catalog, _agent, _provider, model) =>
        model === TARGET_MODEL ? TARGET_WINDOW : null), options.check ?? noop),
    }),
  };
  return { deps, pending, relocations };
}

const toMini = (sessionId: string, extra: Partial<Parameters<typeof performSessionAgentSwitch>[1]> = {}) => ({
  sessionId, targetAgentKind: 'claude-code' as const, model: MODEL, providerId: 'anthropic', agentDeviceId: 'mini',
  applyNow: true, providerGroupRelocation: true, skipBootstrap: true, ...extra,
});

test('the source computer is offline: history cannot move, the task still moves and the first send carries the summary', async () => {
  const id = await seed('native-old');
  const h = harness();
  const result = await performSessionAgentSwitch(h.deps, toMini(id));
  assert.equal(result.switched, true);
  assert.deepEqual(h.relocations, ['old-pc']);
  assert.deepEqual(await readRow(id), { agentDeviceId: 'mini', sdkSessionId: null, model: MODEL });
  const written = await boundaries(id);
  assert.equal(written.length, 1);
  assert.equal(JSON.parse(written[0]!.content).nativeHistory, 'fallback');
  const summary = await h.pending.peek(id);
  assert.match(summary ?? '', /Rename the pear module to fruit/);
  await host.restart();
  const restarted = harness();
  assert.match(await restarted.pending.peek(id) ?? '', /Rename the pear module to fruit/);
});

test('a failure inside the transaction leaves the row and the boundary unchanged and the source member usable', async () => {
  const id = await seed('native-old');
  host.db.withMemberDatabase!(db => db.exec(
    `CREATE TEMP TRIGGER fail_boundary_${id.replace(/-/g, '_')} BEFORE INSERT ON messages WHEN NEW.session_id = '${id}' AND NEW.role = 'agent_switch' BEGIN SELECT RAISE(ABORT, 'boundary write failed'); END`,
  ));
  const h = harness();
  assert.equal(await h.pending.peek(id), null);
  await assert.rejects(performSessionAgentSwitch(h.deps, toMini(id)), /boundary write failed/);
  assert.deepEqual(await readRow(id), { agentDeviceId: 'old-pc', sdkSessionId: 'native-old', model: MODEL });
  assert.deepEqual(await boundaries(id), []);
  assert.equal(await h.pending.peek(id), null);
});

test('exiting right after the commit still finds the summary after a restart', async () => {
  const id = await seed('native-old');
  let committed!: () => void;
  const reached = new Promise<void>(resolve => { committed = resolve; });
  const h = harness({ afterCommit: () => { committed(); return new Promise<void>(() => {}); } });
  assert.equal(await h.pending.peek(id), null);
  void performSessionAgentSwitch(h.deps, toMini(id));
  await reached;
  await host.restart();
  const restarted = harness();
  assert.deepEqual(await readRow(id), { agentDeviceId: 'mini', sdkSessionId: null, model: MODEL });
  assert.match(await restarted.pending.peek(id) ?? '', /Rename the pear module to fruit/);
});

test('a check that throws after the commit still lets the same process read the summary', async () => {
  const id = await seed('native-old');
  let stale = false;
  const h = harness({ afterCommit: () => { stale = true; } });
  assert.equal(await h.pending.peek(id), null);
  await assert.rejects(performSessionAgentSwitch(h.deps, toMini(id, {
    assertSelectionCurrent: () => { if (stale) throw new Error('selection changed after commit'); },
  })), /selection changed after commit/);
  assert.equal((await readRow(id))?.agentDeviceId, 'mini');
  assert.match(await h.pending.peek(id) ?? '', /Rename the pear module to fruit/);
});

test('a session without a native id also moves with its summary', async () => {
  const id = await seed(null);
  const h = harness();
  const result = await performSessionAgentSwitch(h.deps, toMini(id));
  assert.equal(result.switched, true);
  assert.deepEqual(h.relocations, []);
  assert.deepEqual(await readRow(id), { agentDeviceId: 'mini', sdkSessionId: null, model: MODEL });
  assert.equal((await boundaries(id)).length, 1);
  assert.match(await h.pending.peek(id) ?? '', /Rename the pear module to fruit/);
});

test('without the port the switch keeps the separate row and boundary writes', async () => {
  const id = await seed('native-old');
  host.db.withMemberDatabase!(db => db.exec(
    `CREATE TEMP TRIGGER fail_legacy_${id.replace(/-/g, '_')} BEFORE INSERT ON messages WHEN NEW.session_id = '${id}' AND NEW.role = 'agent_switch' BEGIN SELECT RAISE(ABORT, 'boundary write failed'); END`,
  ));
  const h = harness({ atomic: false });
  const result = await performSessionAgentSwitch(h.deps, toMini(id));
  assert.equal(result.switched, true);
  assert.equal((await readRow(id))?.agentDeviceId, 'mini');
  assert.deepEqual(await boundaries(id), []);
});

test('a quota move with native history does not take the probe that writes the row before its boundary', async () => {
  const id = await seed('native-old');
  const seen: number[] = [];
  const h = harness({
    relocate: async () => 'native-new',
    bootstrap: async sessionId => {
      seen.push((await boundaries(sessionId)).length);
      throw new Error('native resume failed');
    },
  });
  const result = await performSessionAgentSwitch(h.deps, toMini(id, { providerGroupSwitchReason: 'quota-rebalance', skipBootstrap: false }));
  assert.equal(result.switched, true);
  assert.equal(seen[0], 1);
  assert.deepEqual(await readRow(id), { agentDeviceId: 'mini', sdkSessionId: null, model: MODEL });
  const [boundary] = await boundaries(id);
  assert.equal(JSON.parse(boundary!.content).nativeHistory, 'fallback');
  assert.match(await h.pending.peek(id) ?? '', /Rename the pear module to fruit/);
});

test('a move back to the task computer takes the target model context window in the same commit', async () => {
  const id = await seed('native-old');
  await host.db.drizzle.update(sessions).set({ contextWindow: 1_000_000 }).where(eq(sessions.id, id));
  const h = harness();
  const result = await performSessionAgentSwitch(h.deps, toMini(id, { model: TARGET_MODEL, agentDeviceId: null }));
  assert.equal(result.switched, true);
  const [row] = await host.db.drizzle.select({ agentDeviceId: sessions.agentDeviceId, model: sessions.model, contextWindow: sessions.contextWindow })
    .from(sessions).where(eq(sessions.id, id)).limit(1);
  assert.deepEqual(row, { agentDeviceId: null, model: TARGET_MODEL, contextWindow: TARGET_WINDOW });
  assert.equal((await boundaries(id)).length, 1);
});

test('a caller check that fails at commit time writes neither the row nor the boundary', async () => {
  const id = await seed('native-old');
  const h = harness({ check: () => { throw new Error('owner changed before commit'); } });
  await assert.rejects(performSessionAgentSwitch(h.deps, toMini(id)), /owner changed before commit/);
  assert.deepEqual(await readRow(id), { agentDeviceId: 'old-pc', sdkSessionId: 'native-old', model: MODEL });
  assert.deepEqual(await boundaries(id), []);
});

async function clearSession(id: string, pending: ReturnType<typeof harness>['pending']) {
  await host.db.drizzle.update(sessions).set({ clearedAt: Date.now(), sdkSessionId: null }).where(eq(sessions.id, id));
  pending.sealClearBoundary(id);
}

async function assertClearedWithoutOldSummary(id: string, pending: ReturnType<typeof harness>['pending']) {
  assert.deepEqual(await readRow(id), { agentDeviceId: 'old-pc', sdkSessionId: null, model: MODEL });
  assert.deepEqual(await boundaries(id), []);
  assert.doesNotMatch(await pending.peek(id) ?? '', /pear/);
  await host.restart();
  assert.doesNotMatch(await harness().pending.peek(id) ?? '', /pear/);
}

test('a clear while the account is being prepared stops the move and the old summary stays gone', async () => {
  const id = await seed('native-old');
  const h = harness();
  assert.equal(await h.pending.peek(id), null);
  await assert.rejects(performSessionAgentSwitch(h.deps, toMini(id, {
    localSubscriptionAccount: {
      changes: false,
      prepare: async () => {
        await clearSession(id, h.pending);
        return async () => {};
      },
      commit: async () => {},
    },
  })), /Session history changed during agent relocation/);
  await assertClearedWithoutOldSummary(id, h.pending);
});

test('a clear seen by the last check inside the transaction rolls back the written row and boundary and keeps the seal', async () => {
  const id = await seed('native-old');
  let readsInside = 0;
  let writtenBeforeSeal = 0;
  const h = harness({
    readGeneration: (sessionId, read) => {
      if (host.raw.inTransaction && ++readsInside === 2) {
        writtenBeforeSeal = Number((host.raw.prepare("select count(*) as n from messages where session_id = ? and role = 'agent_switch'")
          .get(sessionId) as { n: number }).n);
        h.pending.sealClearBoundary(sessionId);
      }
      return read(sessionId);
    },
  });
  assert.equal(await h.pending.peek(id), null);
  await assert.rejects(performSessionAgentSwitch(h.deps, toMini(id)), /Session history changed during agent relocation/);
  assert.equal(readsInside, 2);
  assert.equal(writtenBeforeSeal, 1);
  await host.db.drizzle.update(sessions).set({ clearedAt: Date.now(), sdkSessionId: null }).where(eq(sessions.id, id));
  await assertClearedWithoutOldSummary(id, h.pending);
});

test('a clear right after the commit keeps its seal in the same process', async () => {
  const id = await seed('native-old');
  let h!: ReturnType<typeof harness>;
  h = harness({ afterCommit: () => { h.pending.sealClearBoundary(id); } });
  assert.equal(await h.pending.peek(id), null);
  await performSessionAgentSwitch(h.deps, toMini(id)).catch(() => undefined);
  assert.equal((await boundaries(id)).length, 1);
  assert.doesNotMatch(await h.pending.peek(id) ?? '', /pear/);
});
