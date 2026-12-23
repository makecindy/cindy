import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import {
  commitVolatileAppSession,
  ownerScopedUserDataPath,
} from '../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import {
  clearCurrentDbClient,
  getCurrentDbClientSnapshot,
  setCurrentDbClient,
} from '../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  botProfiles,
  botProfileVersions,
  botRuntimeSnapshots,
  botSessionLinks,
  mediaBlobs,
  mediaRefs,
  messages,
  projectAliases,
  schedules,
  sessions,
} from '../../desktop/src/main/localDb/schema.ts';
import { botProfileDir } from '../../desktop/src/main/maker-ipc/botProfileFolder.ts';
import { companionHomes } from '../../desktop/src/main/companion-cloud/homes.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { createHostCompanionAssembly } from './agent/companion-assembly.ts';
import { createHostCompanionEntry } from './agent/companion-entry.ts';
import { createHostCompanionSettingsService } from './agent/companion-settings.ts';
import { createHostTeammatesControl } from './agent/teammates-control.ts';
import { publishHostEndpoint } from './control.mjs';
import { createHostServer } from './server.mjs';
import {
  describeTeammatesFailure,
  formatTeammateList,
  formatTeammateRename,
  formatTeammateSync,
  runTeammatesCommand,
} from './teammates-cli.ts';

const SEED = 20261224;
const SELF_DEVICE = 'dev-host-self-001';
const HUMAN_ACTOR = 'human-cli-1';
const ENDPOINT = 'https://chat.invalid';

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function captureIo(request?: (profile: string, action: string, input?: Record<string, unknown>) => Promise<unknown>) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
      ...(request ? { request } : {}),
    },
  };
}

function openSqlite(ownerId: string) {
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [
    sessions,
    messages,
    botProfiles,
    botProfileVersions,
    botRuntimeSnapshots,
    botSessionLinks,
    mediaBlobs,
    mediaRefs,
    projectAliases,
    schedules,
  ]) {
    sqlite.exec(
      `CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`)
        .join(',')})`,
    );
  }
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, ownerId);
  return { sqlite, db };
}

async function waitUntil(check: () => boolean, reason: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(reason);
    await nextTurn();
  }
}

test('teammates CLI validates arguments, flags, and formatting', async () => {
  const badAction = captureIo();
  assert.equal(await runTeammatesCommand('/unused', ['delete', 'bot_1'], badAction.io), 2);
  assert.match(badAction.err.join('\n'), /Unknown teammates action/);

  const badArity = captureIo();
  assert.equal(await runTeammatesCommand('/unused', ['rename', 'bot_1'], badArity.io), 2);

  const emptyName = captureIo();
  assert.equal(await runTeammatesCommand('/unused', ['rename', 'bot_1', '   '], emptyName.io), 2);
  assert.match(emptyName.err.join('\n'), /Display name cannot be empty/);

  const unknownFlag = captureIo();
  assert.equal(await runTeammatesCommand('/unused', ['list', '--unknown'], unknownFlag.io), 2);

  const calls: Array<{ action: string; input?: Record<string, unknown> }> = [];
  const dashName = captureIo(async (_profile, action, input) => {
    calls.push({ action, input });
    return { ok: true, id: input?.teammateId, name: input?.name, cloudSynced: true };
  });
  assert.equal(await runTeammatesCommand('/unused', ['rename', '--', 'bot_1', '-Nova-'], dashName.io), 0);
  assert.deepEqual(calls[0], { action: 'rename', input: { teammateId: 'bot_1', name: '-Nova-' } });
  assert.match(dashName.out.join('\n'), /Renamed bot_1 to "-Nova-" and synced to cloud/);

  const listText = formatTeammateList({
    teammates: [
      { id: 'bot_1', name: '星羽', cloudName: '旧云端名', status: 'active', isHomeHere: true, localOnly: false, shadowed: false, nameDrift: true },
      { id: 'bot_2', name: 'Local', cloudName: null, status: 'active', isHomeHere: false, localOnly: true, shadowed: false, nameDrift: false },
    ],
  });
  assert.match(listText, /bot_1/);
  assert.match(listText, /drift/);
  assert.match(listText, /local-only/);

  assert.match(formatTeammateRename({ id: 'bot_1', name: 'A', cloudSynced: false, cloudSyncReason: 'offline' }), /offline/);
  assert.match(formatTeammateSync({ id: 'bot_1', name: 'A', nameOnly: true, cloudSynced: true }), /name only/);
  assert.match(describeTeammatesFailure(new Error('Start Cindy Host first using the same data directory'), 'rename'), /not running/);
  assert.match(describeTeammatesFailure(new Error('Host control request failed (404): NOT_FOUND'), 'rename'), /not found/);
  assert.match(describeTeammatesFailure(new Error('Host control request failed (409): PRECONDITION_FAILED'), 'rename'), /could not modify/);
});

test('property(seed=20261224): end-to-end teammates CLI rename and sync over loopback /control/teammates updates cloud without touching avatar hash or restarting', async t => {
  const rand = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-teammates-cli-'));
  const ownerId = 'owner-teammates-cli';
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const { sqlite, db } = openSqlite(ownerId);
  const snapshot = getCurrentDbClientSnapshot()!;

  const botId = 'bot_fixture_alpha';
  const blobUrl = `cindy-media://blobs/${'9'.repeat(64)}.png`;
  const avatarHash = createHash('sha256').update(blobUrl).digest('hex');
  const persona = 'Keep persona untouched';
  const memoryNote = 'Keep memory untouched';

  sqlite.prepare(
    `INSERT INTO sessions(id, source, title, status, agent_kind, created_at, updated_at)
     VALUES ('sess_alpha', 'bot', '星羽', 'active', 'pi', 100, 100)`,
  ).run();
  sqlite.prepare(
    `INSERT INTO bot_profiles(id, display_name, description, avatar, avatar_color, status, current_version, canonical_session_id, created_at, updated_at)
     VALUES (?, '星羽', 'Companion', ?, 'violet', 'active', 1, 'sess_alpha', 100, 100)`,
  ).run(botId, blobUrl);
  sqlite.prepare(
    `INSERT INTO bot_profile_versions(id, bot_id, version, identity_source, capabilities_json, created_at)
     VALUES ('v1', ?, 1, ?, ?, 100)`,
  ).run(botId, persona, JSON.stringify({ projectMode: false, memory: true }));
  sqlite.prepare(
    `INSERT INTO bot_session_links(id, bot_id, session_id, role, created_at)
     VALUES ('link1', ?, 'sess_alpha', 'canonical', 100)`,
  ).run(botId);
  const dir = botProfileDir(ownerDir, botId);
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SOUL.md'), persona, 'utf8');
  fs.writeFileSync(path.join(dir, 'memory', 'note.md'), memoryNote, 'utf8');

  const cloudActors: Array<{
    id: string;
    kind: string;
    externalId: string;
    name: string;
    avatar: string | null;
    avatarSource: string | null;
    homeDeviceId: string | null;
    disabled: boolean;
  }> = [{
    id: 'actor_nova',
    kind: 'bot',
    externalId: botId,
    name: '旧云端名',
    avatar: 'https://cdn.example.test/nova.png',
    avatarSource: avatarHash,
    homeDeviceId: SELF_DEVICE,
    disabled: false,
  }];
  const preferences = new Map<string, { key: string; value: unknown; revision: number }>();
  let avatarUploads = 0;

  const cloudRequest = async <T>(
    route: string,
    _signal: AbortSignal,
    method = 'GET',
    body?: unknown,
    actorId?: string,
  ): Promise<T> => {
    if (route === '/me') {
      return {
        actor: { id: HUMAN_ACTOR },
        deviceId: SELF_DEVICE,
        capabilities: { companionHome: true, directRoomClaim: true, companionStore: 1 },
      } as T;
    }
    if (route === '/actors' && method === 'GET') {
      return cloudActors.map(actor => ({ ...actor })) as T;
    }
    if (route === '/actors/actor_nova/profile' && method === 'POST') {
      const payload = (body ?? {}) as Record<string, unknown>;
      cloudActors[0]!.name = String(payload.name ?? cloudActors[0]!.name);
      cloudActors[0]!.avatar = (payload.avatar as string | null | undefined) ?? null;
      cloudActors[0]!.avatarSource = (payload.avatarSource as string | null | undefined) ?? null;
      return { ...cloudActors[0] } as T;
    }
    if (route.startsWith('/preferences') && method === 'GET') {
      const url = new URL(`https://chat.invalid${route}`);
      const key = url.searchParams.get('key');
      const scope = actorId ?? HUMAN_ACTOR;
      if (key) {
        const found = preferences.get(`${scope}:${key}`);
        return (found ? [found] : []) as T;
      }
      return [] as T;
    }
    if (route === '/preferences' && method === 'POST') {
      const payload = (body ?? {}) as { key: string; value: unknown };
      const scope = actorId ?? HUMAN_ACTOR;
      const rev = (preferences.get(`${scope}:${payload.key}`)?.revision ?? 0) + 1;
      preferences.set(`${scope}:${payload.key}`, { key: payload.key, value: payload.value, revision: rev });
      return { revision: rev } as T;
    }
    if (route === '/conversations' && method === 'POST') {
      return { id: 'room-nova' } as T;
    }
    return [] as T;
  };

  const entry = createHostCompanionEntry({
    selfDeviceId: () => SELF_DEVICE,
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    request: (route, signal) => cloudRequest(route, signal),
  });

  const assembly = createHostCompanionAssembly({
    facts: () => ({
      owner: ownerId,
      realm: 'global',
      endpoint: ENDPOINT,
      device: SELF_DEVICE,
      snapshot,
      remoteIdentityReady: true,
      authenticated: true,
      authClosed: false,
      graphReady: true,
      runtimeReady: true,
      boundaryPending: false,
    }),
    input: {
      enqueueCompanion: async () => ({ ok: true as const }),
      stopCompanion: async () => {},
      isTurnRunning: () => false,
      isTurnRecovering: () => false,
      hasPendingQueuedWork: () => false,
      rebuildCompanionContext: async () => 'done' as const,
      closeRuntime: async () => {},
      withTaskInputSuspended: async (_ids, work) => work(),
      wakeSession: () => {},
      profileHoldGeneration: () => 0,
      isHeldForDesktop: () => false,
    },
    entry,
    request: (_scope, route, signal, method, body, actorId) => cloudRequest(route, signal, method, body, actorId),
    token: () => 'cli-token',
    refreshToken: async () => {},
    openSocket: async () => {
      const ws = new EventEmitter();
      Object.assign(ws, { OPEN: 1, readyState: 1, send() {}, ping() {}, terminate() {} });
      return ws as never;
    },
    local: () => ({
      profileDir,
      readEffectiveBotModelChain: async () => [{ harness: 'pi', model: 'deepseek-r1', providerId: 'deepseek', effort: 'medium', fastMode: false }],
      validateTaskModel: async () => true,
      listMcpServers: async () => [],
      projectIo: {
        hasRetiredReviewCheck: async () => false,
        projectDir: async () => null,
        prepareProject: async () => '',
        readRules: async () => null,
        writeRules: async () => {},
        readCarryover: async () => null,
        writeCarryover: async () => {},
        snapshot: async () => {},
        automations: async () => [],
        upsertAutomation: async () => {},
        removeAutomation: async () => {},
        setAutomationPaused: async () => {},
      },
      deleteProjectSchedules: async () => 0,
      onRetiredTasksChanged: () => {},
      memory: () => null,
      remoteControlEnabled: () => true,
      onSessionCreated: () => {},
      onProjectAliasesChanged: () => {},
      insertHistory: async () => {},
    }),
    coordination: {
      listDevices: async () => [],
      receiveVersion: async () => 1,
      homeLink: { version: async () => 1, targets: async () => [] },
      uploadAvatar: async () => {
        avatarUploads += 1;
        return 'https://cdn.example.test/unexpected.png';
      },
    },
    supportsProjectAutomation: () => false,
    changed: () => {},
    accountPreferenceChanged: () => {},
    peerInboxChanged: () => {},
    accountChangesResumed: () => {},
    log: { info: () => {}, warn: () => {} },
  });

  const settings = createHostCompanionSettingsService({
    profileDir,
    readEffectiveBotModelChain: async () => [{ harness: 'pi', model: 'deepseek-r1', providerId: 'deepseek', effort: 'medium', fastMode: false }],
    validateTaskModel: async () => true,
    closeSession: async () => {},
    onChanged: (id, change) => {
      entry.invalidate();
      assembly.notifyLocalChange(id, change?.nameOnly ? { preserveCloudAvatar: true } : undefined);
    },
    syncCloudProfile: (id, opts) => assembly.syncProfileNow(id, opts),
    onProjectAliasesChanged: () => {},
    log: { info: () => {}, warn: () => {} },
    isBotVisible: async () => true,
    isTurnRunning: () => false,
    isProfileHeld: () => false,
    defaultModelChain: async () => [{ harness: 'pi', model: 'deepseek-r1', providerId: 'deepseek', effort: 'medium', fastMode: false }],
    setDefaultModelChain: async chain => chain,
  });

  const teammatesControl = createHostTeammatesControl({
    updateProfile: (input, version, guard, opts) => settings.updateProfile(input, version, guard, opts),
    syncCloudProfile: (id, opts) => assembly.syncProfileNow(id, opts),
    isShadowed: id => assembly.runtime()?.shadowCheck()?.(id) ?? false,
    isLocalOnly: id => assembly.runtime()?.isLocalOnly(id) === true,
    invalidateEntry: () => entry.invalidate(),
    publishProfileChanged: () => {},
  });

  const apiToken = 'loopback-cli-token';
  const instanceId = 'host-cli-inst-1';
  fs.writeFileSync(path.join(profileDir, 'host-api-token'), apiToken, { mode: 0o600 });

  const server = createHostServer({
    token: apiToken,
    instanceId,
    probe: () => ({ status: 'ok' }),
    isOwnerReady: () => true,
    profileHold: () => null,
    profileHoldGeneration: () => 0,
    teammatesControl,
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const removeEndpoint = publishHostEndpoint(profileDir, `http://127.0.0.1:${port}`, instanceId);

  t.after(() => {
    removeEndpoint();
    server.close();
    assembly.stop();
    entry.dispose();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  assembly.refresh();
  await waitUntil(() => assembly.runtime()?.canRun(botId) === true, 'runtime did not become runnable');
  await waitUntil(() => cloudActors[0]!.name === '星羽', 'initial drift did not auto-sync');

  const idempotent = captureIo();
  assert.equal(await runTeammatesCommand(profileDir, ['rename', botId, '星羽', '--json'], idempotent.io), 0);
  const idempotentBody = JSON.parse(idempotent.out.join('\n')) as Record<string, unknown>;
  assert.equal(idempotentBody.localUpdated, false);
  assert.equal(idempotentBody.version, 1);
  assert.equal(idempotentBody.cloudSynced, true);
  assert.equal(idempotentBody.cloudName, '星羽');
  assert.equal(idempotentBody.avatarSource, avatarHash);

  const labels = ['星羽改', 'Nova Horizon', '苍月星羽', 'Luna Star'];
  for (let i = 0; i < 4; i++) {
    const nextName = `${labels[Math.floor(rand() * labels.length)]!} #${i}`;
    const res = captureIo();
    assert.equal(await runTeammatesCommand(profileDir, ['rename', botId, nextName, '--json'], res.io), 0);
    const body = JSON.parse(res.out.join('\n')) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.localUpdated, true);
    assert.equal(body.name, nextName);
    assert.equal(body.cloudSynced, true);
    assert.equal(body.cloudName, nextName);
    assert.equal(body.avatarSource, avatarHash);
    assert.equal(cloudActors[0]!.name, nextName);
    assert.equal(cloudActors[0]!.avatar, 'https://cdn.example.test/nova.png');
    assert.equal(cloudActors[0]!.avatarSource, avatarHash);
    assert.equal(companionHomes.snapshot().actors[0]?.name, nextName);
  }

  const synced = captureIo();
  assert.equal(await runTeammatesCommand(profileDir, ['sync', botId, '--name-only', '--json'], synced.io), 0);
  const syncBody = JSON.parse(synced.out.join('\n')) as Record<string, unknown>;
  assert.equal(syncBody.cloudSynced, true);
  assert.equal(syncBody.avatarSource, avatarHash);

  const listed = captureIo();
  assert.equal(await runTeammatesCommand(profileDir, ['list', '--json'], listed.io), 0);
  const listBody = JSON.parse(listed.out.join('\n')) as { teammates: Array<Record<string, unknown>> };
  assert.equal(listBody.teammates.length, 1);
  assert.equal(listBody.teammates[0]!.nameDrift, false);

  const [stored] = await db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
  assert.equal(stored?.avatar, blobUrl);
  assert.equal(fs.readFileSync(path.join(dir, 'SOUL.md'), 'utf8'), persona);
  assert.equal(fs.readFileSync(path.join(dir, 'memory', 'note.md'), 'utf8'), memoryNote);
  assert.equal(avatarUploads, 0);
});
