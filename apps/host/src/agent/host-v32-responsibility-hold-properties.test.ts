import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { DL_SESSION_HANDOFF_CHANNEL, type InvokeResultPayload } from '@cindy/device-link';
import {
  activeOwnerScopeKey,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from './claude-auth.mjs';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { readTaskResponsibilities } from '../../../desktop/src/main/maker-ipc/botTaskResponsibility.js';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { createHostToolService } from './host-tools.js';
import type { ProfileHold } from './profile-hold.js';

function createRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => { resolve = res; });
  return { promise, resolve };
}

async function yieldEventLoop(turns: number): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>(res => setImmediate(res));
  }
}

function createTableFromSchema(sqlite: Database.Database, table: Parameters<typeof getTableColumns>[0]): void {
  const name = getTableName(table as never);
  const cols = getTableColumns(table);
  const defs = Object.values(cols).map((col: any) => {
    const sqlType = col.dataType === 'number' || col.dataType === 'boolean' ? 'INTEGER' : 'TEXT';
    const pk = col.primary ? ' PRIMARY KEY' : '';
    return `"${col.name}" ${sqlType}${pk}`;
  });
  sqlite.exec(`CREATE TABLE IF NOT EXISTS "${name}" (${defs.join(', ')})`);
}

function responsibilityFilePath(ownerRoot: string, botId: string): string {
  return path.join(botProfileDir(ownerRoot, botId), 'task-responsibility.v1.json');
}

function readRawFileOrNull(file: string): string | null {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

test('V32-4 property(seed=202612264): captureRemoteBotTaskResponsibility stops writing task-responsibility.v1.json and emitting refresh under Desktop profileHold while preserving remote creation ack without duplicate create', async t => {
  const SEED = 202612264;
  const rng = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-v32-4-resp-hold-'));
  const ownerId = 'owner-v32-4-coexist';
  const botId = 'bot-v32-4-dispatcher';
  const dispatcherSessions = [
    'sess-v32-4-bot-canonical-0',
    'sess-v32-4-bot-thread-1',
    'sess-v32-4-bot-thread-2',
    'sess-v32-4-bot-thread-3',
  ] as const;
  const dispatcherSessionId = dispatcherSessions[0];

  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);

  const sqlite = new Database(':memory:');
  createTableFromSchema(sqlite, sessions);
  createTableFromSchema(sqlite, botProfiles);
  createTableFromSchema(sqlite, botSessionLinks);
  const dbClient = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(dbClient, ownerId);

  const now = Date.now();
  sqlite.prepare(
    'INSERT INTO bot_profiles(id,display_name,description,avatar,avatar_color,status,hidden_at,current_version,canonical_session_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  ).run(botId, 'Coexist Bot', '', '🤖', 'violet', 'active', null, 1, dispatcherSessionId, now, now);
  dispatcherSessions.forEach((sid, idx) => {
    sqlite.prepare(
      'INSERT INTO sessions(id,title,status,source,agent_kind,model,working_dir,permission_mode,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    ).run(sid, `Bot Dispatcher ${idx}`, 'active', 'bot', 'codex', 'gpt-5.4', profileDir, 'ask', now, now);
    sqlite.prepare(
      'INSERT INTO bot_session_links(id,bot_id,session_id,profile_version,role,archived_at,created_at) VALUES (?,?,?,?,?,?,?)',
    ).run(`link-v32-4-${idx}`, botId, sid, 1, idx === 0 ? 'canonical' : 'thread', null, now);
  });

  const pluginOwner = activeOwnerScopeKey();
  const toolOwnerCurrent = () => activeOwnerScopeKey() === pluginOwner && !isAppSessionBoundaryPending();

  let currentHold: ProfileHold | null = null;
  let beforeAckHook: (() => Promise<void> | void) | null = null;
  const refreshEvents: string[] = [];
  const createdOnPeer: Array<{ peer: string; sessionId: string; title: string }> = [];

  const tools = createHostToolService({
    profileDir,
    ownerId,
    owner: () => getActiveDataOwnerPushStamp(),
    current: toolOwnerCurrent,
    profileHold: () => currentHold,
    deviceId: () => 'host-self',
    getGhost: () => null,
    getSession: () => undefined,
    confirmations: { cancelPlugin: () => {}, ask: async () => true } as never,
    taskActions: {
      input: (id: string) => ({ key: `k-${id}`, ownerInput: true, boundary: 'b' }),
      getUiLocale: () => 'en',
    } as never,
    onBotResponsibilityChanged: changedBotId => {
      refreshEvents.push(changedBotId);
    },
    crossDevice: {
      canUseDeviceLink: () => true,
      listDeviceDirectory: async () => ({
        devices: [
          { deviceId: 'host-self', name: 'Host Self', platform: 'linux', online: true, isSelf: true, remoteControlEnabled: true, controlEnabled: true },
          { deviceId: 'peer-win', name: 'Peer Win', platform: 'win32', online: true, isSelf: false, remoteControlEnabled: true, controlEnabled: true },
          { deviceId: 'peer-mac', name: 'Peer Mac', platform: 'darwin', online: true, isSelf: false, remoteControlEnabled: true, controlEnabled: true },
        ] as never,
      }),
      captureAccess: () => () => {},
      invokeTool: async (peer, channel, args, request): Promise<InvokeResultPayload> => {
        request?.preSend?.();
        if (channel !== DL_SESSION_HANDOFF_CHANNEL) {
          return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unexpected channel' } };
        }
        const payload = args[0] as {
          action?: string;
          sessionId?: string;
          create?: { title?: string };
        };
        if (payload.action === 'task-action-capability') {
          return {
            ok: true,
            result: {
              taskActionVersion: 1,
              taskActionLease: 1,
              ordinaryCreateVersion: 1,
              silentDelivery: 1,
              plainRequestBody: 1,
            },
          };
        }
        if (payload.action === 'issue-task-action-lease') {
          return { ok: true, result: { ok: true, lease: { token: 'lease-v32-4', expiresAt: Date.now() + 60_000 } } };
        }
        if (payload.create && payload.sessionId) {
          const title = payload.create.title || 'Remote Task';
          createdOnPeer.push({ peer, sessionId: payload.sessionId, title });
          if (beforeAckHook) await beforeAckHook();
          return {
            ok: true,
            result: {
              ok: true,
              targetSessionId: payload.sessionId,
              agentKind: 'codex',
              wakeKind: 'created',
              targetTitle: title,
              targetLastUserSendAt: null,
            },
          };
        }
        return { ok: true, result: { ok: false, errorCode: 'NOT_FOUND', message: 'unexpected payload' } };
      },
    },
    t: key => key,
  });

  t.after(() => {
    tools.close();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const helper = tools.providers.find(p => p.name === 'cindy_helper')!;
  const callSend = async (args: Record<string, unknown>, callerSid: string = dispatcherSessionId) => {
    const hostTools = helper.toHostTools!({
      agentKind: 'codex',
      workingDir: profileDir,
      sessionId: callerSid,
      sessionInstanceId: `inst-${callerSid}`,
    });
    const res = await hostTools.call('send_to_session', args);
    const first = res.content[0];
    return JSON.parse(first && first.type === 'text' ? String(first.text ?? '{}') : '{}') as Record<string, unknown>;
  };

  const ownerRoot = ownerScopedUserDataPath();
  const respFile = responsibilityFilePath(ownerRoot, botId);

  const ackPaused = createDeferred();
  const ackRelease = createDeferred();
  beforeAckHook = async () => {
    ackPaused.resolve();
    await ackRelease.promise;
  };
  const pendingDuringAck = callSend({
    device: 'peer-win',
    title: 'Ack Window Takeover Task',
    message: 'Run remote work during ack window',
    idempotency_key: 'v32-4-ack-takeover',
  });
  await ackPaused.promise;
  assert.equal(createdOnPeer.length, 1, 'peer already accepted and created task before Desktop takeover');
  currentHold = 'Desktop active during remote ack';
  assert.equal(toolOwnerCurrent(), true, 'production toolOwnerCurrent() stays true under Desktop profileHold');
  ackRelease.resolve();
  const ackRes = await pendingDuringAck;
  beforeAckHook = null;

  const expectedAckQualifiedId = `peer-win::${createdOnPeer[0]!.sessionId}`;
  assert.equal(createdOnPeer.length, 1, 'ack-window takeover must NEVER duplicate remote creation or auto-retry');
  assert.equal(ackRes.ok, true, `ack-window takeover must preserve remote creation success: ${JSON.stringify(ackRes)}`);
  assert.equal(ackRes.target_session_id, expectedAckQualifiedId, 'ack-window takeover must preserve real target_session_id');
  assert.equal(ackRes.target_device_id, 'peer-win');
  assert.equal(ackRes.target_title, 'Ack Window Takeover Task');
  assert.equal(ackRes.responsibility_recorded, false, 'ack-window takeover must report responsibility_recorded=false');
  assert.equal(fs.existsSync(respFile), false, 'ack-window takeover must NOT create or write task-responsibility.v1.json while Desktop holds profile');
  assert.equal(refreshEvents.length, 0, 'ack-window takeover must NOT emit BOT_PROFILE_CHANGED refresh while Desktop holds profile');

  currentHold = null;
  const normalRes = await callSend({
    device: 'peer-mac',
    title: 'Normal Unheld Remote Task',
    message: 'Run normal remote work without hold',
    idempotency_key: 'v32-4-normal-once',
  });
  assert.equal(createdOnPeer.length, 2);
  const expectedNormalQualifiedId = `peer-mac::${createdOnPeer[1]!.sessionId}`;
  assert.equal(normalRes.ok, true);
  assert.equal(normalRes.target_session_id, expectedNormalQualifiedId);
  assert.equal(normalRes.responsibility_recorded, undefined, 'normal un-held path must record responsibility without responsibility_recorded=false');
  assert.deepEqual(refreshEvents, [botId], 'normal un-held path must emit exactly one responsibility refresh');
  const recordsAfterNormal = await readTaskResponsibilities(ownerRoot, botId);
  assert.equal(recordsAfterNormal[expectedNormalQualifiedId]?.responsible, true);
  assert.equal(recordsAfterNormal[expectedNormalQualifiedId]?.created, true);
  assert.equal(recordsAfterNormal[expectedAckQualifiedId], undefined);

  const lockAcquiredByDesktop = createDeferred();
  const releaseDesktopLock = createDeferred();
  const desktopLockDone = withCrossProcessLock(`${respFile}.lock`, { label: 'desktop-takeover-sim' }, async lock => {
    assert.equal(lock.held, true);
    lockAcquiredByDesktop.resolve();
    await releaseDesktopLock.promise;
    const current = JSON.parse(fs.readFileSync(respFile, 'utf8')) as { version: 1; tasks: Record<string, unknown> };
    current.tasks['desktop-owned-entry'] = { responsible: true, updatedAt: new Date().toISOString(), created: true };
    fs.writeFileSync(respFile, `${JSON.stringify(current)}\n`, 'utf8');
    currentHold = 'Desktop took over while Host waited for task-responsibility.v1.json.lock';
  });
  await lockAcquiredByDesktop.promise;

  const peerAckReturnedForLockCase = createDeferred();
  beforeAckHook = () => {
    peerAckReturnedForLockCase.resolve();
  };
  const pendingDuringLock = callSend({
    device: 'peer-win',
    title: 'Lock Wait Takeover Task',
    message: 'Run remote work while Desktop holds responsibility lock',
    idempotency_key: 'v32-4-lock-takeover',
  });
  await peerAckReturnedForLockCase.promise;
  await yieldEventLoop(6);
  releaseDesktopLock.resolve();
  await desktopLockDone;
  const diskSnapshotAfterDesktopWrite = readRawFileOrNull(respFile);
  assert.ok(diskSnapshotAfterDesktopWrite?.includes('desktop-owned-entry'));

  const lockRes = await pendingDuringLock;
  beforeAckHook = null;
  const expectedLockQualifiedId = `peer-win::${createdOnPeer[2]!.sessionId}`;
  assert.equal(createdOnPeer.length, 3, 'lock-wait takeover must NOT trigger duplicate remote create');
  assert.equal(lockRes.ok, true, `lock-wait takeover must preserve real remote ack: ${JSON.stringify(lockRes)}`);
  assert.equal(lockRes.target_session_id, expectedLockQualifiedId);
  assert.equal(lockRes.target_device_id, 'peer-win');
  assert.equal(lockRes.target_title, 'Lock Wait Takeover Task');
  assert.equal(lockRes.responsibility_recorded, false, 'lock-wait takeover must report responsibility_recorded=false');
  assert.equal(
    readRawFileOrNull(respFile),
    diskSnapshotAfterDesktopWrite,
    'lock-wait takeover must NEVER overwrite task-responsibility.v1.json after Desktop takes hold',
  );
  assert.equal(refreshEvents.length, 1, 'lock-wait takeover must NOT emit unwanted refresh');

  const phases = ['normal', 'hold-before-create', 'hold-during-ack', 'hold-during-lock'] as const;
  const peers = ['peer-win', 'peer-mac'] as const;
  for (let round = 0; round < 20; round++) {
    const phase = round < phases.length ? phases[round]! : pick(rng, phases);
    const peer = pick(rng, peers);
    const jitterTurns = Math.floor(rng() * 5);
    const title = `Rand V32-4 ${round} ${phase}`;
    const peerCountBefore: number = createdOnPeer.length;
    const refreshCountBefore: number = refreshEvents.length;
    currentHold = phase === 'hold-before-create' ? `Desktop held before round ${round}` : null;

    let releaseLock: (() => void) | null = null;
    let lockPromise: Promise<void> | null = null;
    const ackDispatched = createDeferred();
    if (phase === 'hold-during-lock') {
      const acquired = createDeferred();
      const rel = createDeferred();
      releaseLock = rel.resolve;
      lockPromise = withCrossProcessLock(`${respFile}.lock`, { label: `rand-desktop-${round}` }, async lock => {
        assert.equal(lock.held, true);
        acquired.resolve();
        await rel.promise;
        currentHold = `Desktop held during lock round ${round}`;
      });
      await acquired.promise;
    }

    beforeAckHook = async () => {
      if (jitterTurns > 0) await yieldEventLoop(jitterTurns);
      if (phase === 'hold-during-ack') {
        currentHold = `Desktop held during ack round ${round}`;
      }
      ackDispatched.resolve();
    };

    const diskBefore = readRawFileOrNull(respFile);
    const callerSid = dispatcherSessions[round % dispatcherSessions.length]!;
    const callPromise = callSend({
      device: peer,
      title,
      message: `Randomized coexistence round ${round}`,
      idempotency_key: `v32-4-rand-${SEED}-${round}`,
    }, callerSid);

    if (phase === 'hold-during-lock') {
      await ackDispatched.promise;
      await yieldEventLoop(4 + jitterTurns);
      releaseLock!();
      await lockPromise;
    }

    const res = await callPromise;
    beforeAckHook = null;

    assert.equal(createdOnPeer.length, peerCountBefore + 1, `round=${round} phase=${phase}: peer create must fire exactly once`);
    const createdEntry: { peer: string; sessionId: string; title: string } = createdOnPeer[createdOnPeer.length - 1]!;
    const qualifiedId: string = `${peer}::${createdEntry.sessionId}`;
    assert.equal(res.ok, true, `round=${round} phase=${phase}: remote create ack must stay ok=true`);
    assert.equal(res.target_session_id, qualifiedId, `round=${round} phase=${phase}: target_session_id must match real peer session`);
    assert.equal(res.target_device_id, peer);
    assert.equal(res.target_title, title);

    if (phase === 'normal') {
      assert.equal(res.responsibility_recorded, undefined, `round=${round}: normal path must succeed recording responsibility`);
      assert.equal(refreshEvents.length, refreshCountBefore + 1, `round=${round}: normal path must emit exactly 1 refresh`);
      const after = await readTaskResponsibilities(ownerRoot, botId);
      assert.equal(after[qualifiedId]?.responsible, true);
      assert.equal(after[qualifiedId]?.created, true);
    } else {
      assert.equal(res.responsibility_recorded, false, `round=${round} phase=${phase}: held path must report responsibility_recorded=false`);
      assert.equal(refreshEvents.length, refreshCountBefore, `round=${round} phase=${phase}: held path must emit 0 refreshes`);
      assert.equal(
        readRawFileOrNull(respFile),
        diskBefore,
        `round=${round} phase=${phase}: held path must leave task-responsibility.v1.json byte-identical`,
      );
    }
    currentHold = null;
  }
});
