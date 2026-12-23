import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import { REMOTE_RESOURCE_PROTOCOL_VERSION } from '@cindy/device-link';
import {
  commitVolatileAppSession,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import {
  clearCurrentDbClient,
  getCurrentDbClientSnapshot,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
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
} from '../../../desktop/src/main/localDb/schema.ts';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.ts';
import { companionHomes } from '../../../desktop/src/main/companion-cloud/homes.ts';
import { findHostCliCommand } from '../cli-help.ts';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostServer } from '../server.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostCompanionAssembly } from './companion-assembly.ts';
import { createHostCompanionEntry } from './companion-entry.ts';
import { createHostCompanionSettingsService } from './companion-settings.ts';
import { createHostToolService } from './host-tools.ts';

const SEED = 20261223;
const SELF_DEVICE = 'dev-host-self-001';
const OTHER_DEVICE = '11111111-2222-4333-8444-555555555555';
const HUMAN_ACTOR = 'human-actor-1';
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

function randomDisplayName(rand: () => number, index: number): string {
  const prefixes = ['星宮', '雾', 'Nova', 'Luna', '苍月', 'Haruka', 'Sora', 'Rin'];
  const suffixes = ['星羽', 'Aria', 'Prime', 'V2', '灯', 'Nova', 'Kaze', '星'];
  const p = prefixes[Math.floor(rand() * prefixes.length)]!;
  const s = suffixes[Math.floor(rand() * suffixes.length)]!;
  return `${p} ${s} ${index}`;
}

function openTestSqlite(ownerId: string) {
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

interface CloudActorRecord {
  id: string;
  kind: string;
  externalId: string;
  name: string;
  avatar: string | null;
  avatarSource: string | null;
  homeDeviceId: string | null;
  disabled?: boolean;
}

function createFakeCloudFixture(initialActors: CloudActorRecord[]) {
  const actors = initialActors.map(actor => ({ ...actor }));
  const profilePosts: Array<{ actorId: string; body: Record<string, unknown> }> = [];
  const preferences = new Map<string, { key: string; value: unknown; revision: number }>();

  const request = async <T>(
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
      return actors.map(actor => ({ ...actor })) as T;
    }
    const profileMatch = /^\/actors\/([^/]+)\/profile$/.exec(route);
    if (profileMatch && method === 'POST') {
      const targetId = profileMatch[1]!;
      const payload = (body ?? {}) as Record<string, unknown>;
      profilePosts.push({ actorId: targetId, body: { ...payload } });
      const found = actors.find(candidate => candidate.id === targetId);
      if (!found) throw Object.assign(new Error('ACTOR_NOT_FOUND'), { status: 404 });
      found.name = typeof payload.name === 'string' ? payload.name : found.name;
      found.avatar = (payload.avatar as string | null | undefined) ?? null;
      found.avatarSource = (payload.avatarSource as string | null | undefined) ?? null;
      return { ...found } as T;
    }
    const patchMatch = /^\/actors\/([^/]+)$/.exec(route);
    if (patchMatch && method === 'PATCH') {
      const targetId = patchMatch[1]!;
      const found = actors.find(candidate => candidate.id === targetId);
      if (found && body && typeof body === 'object') {
        const patch = body as Record<string, unknown>;
        if (typeof patch.disabled === 'boolean') found.disabled = patch.disabled;
        if ('homeDeviceId' in patch) found.homeDeviceId = patch.homeDeviceId as string | null;
      }
      return { ...found } as T;
    }
    if (route.startsWith('/preferences') && method === 'GET') {
      const url = new URL(`https://chat.invalid${route}`);
      const key = url.searchParams.get('key');
      const scope = actorId ?? HUMAN_ACTOR;
      if (key) {
        const stored = preferences.get(`${scope}:${key}`);
        return (stored ? [stored] : []) as T;
      }
      return [...preferences.entries()]
        .filter(([k]) => k.startsWith(`${scope}:`))
        .map(([, v]) => v) as T;
    }
    if (route === '/preferences' && method === 'POST') {
      const payload = (body ?? {}) as { key: string; value: unknown; expectedRevision?: number };
      const scope = actorId ?? HUMAN_ACTOR;
      const existing = preferences.get(`${scope}:${payload.key}`);
      const revision = (existing?.revision ?? 0) + 1;
      preferences.set(`${scope}:${payload.key}`, { key: payload.key, value: payload.value, revision });
      return { revision } as T;
    }
    if (route === '/conversations' && method === 'POST') {
      return { id: `room-${actorId ?? 'default'}` } as T;
    }
    return [] as T;
  };

  const openSocket = async () => {
    const ws = new EventEmitter();
    Object.assign(ws, {
      OPEN: 1,
      readyState: 1,
      send() {},
      ping() {},
      terminate() {
        (ws as unknown as { readyState: number }).readyState = 0;
      },
    });
    return ws as never;
  };

  return { actors, profilePosts, request, openSocket };
}

function insertCompanionRow(
  sqlite: Database.Database,
  userDataDir: string,
  row: {
    botId: string;
    sessionId: string;
    displayName: string;
    description: string;
    identitySource: string;
    avatar: string;
    capabilities: Record<string, unknown>;
    status?: string;
    memoryContent?: string;
  },
) {
  sqlite.prepare(
    `INSERT INTO sessions(id, source, title, status, agent_kind, created_at, updated_at)
     VALUES (?, 'bot', ?, 'active', 'pi', 100, 100)`,
  ).run(row.sessionId, row.displayName);
  sqlite.prepare(
    `INSERT INTO bot_profiles(id, display_name, description, avatar, avatar_color, status, current_version, canonical_session_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'violet', ?, 1, ?, 100, 100)`,
  ).run(row.botId, row.displayName, row.description, row.avatar, row.status ?? 'active', row.sessionId);
  sqlite.prepare(
    `INSERT INTO bot_profile_versions(id, bot_id, version, identity_source, capabilities_json, created_at)
     VALUES (?, ?, 1, ?, ?, 100)`,
  ).run(`${row.botId}:v1`, row.botId, row.identitySource, JSON.stringify(row.capabilities));
  sqlite.prepare(
    `INSERT INTO bot_session_links(id, bot_id, session_id, role, created_at)
     VALUES (?, ?, ?, 'canonical', 100)`,
  ).run(`${row.botId}:canon`, row.botId, row.sessionId);
  const dir = botProfileDir(userDataDir, row.botId);
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SOUL.md'), row.identitySource, 'utf8');
  if (row.memoryContent !== undefined) {
    fs.writeFileSync(path.join(dir, 'memory', 'note.md'), row.memoryContent, 'utf8');
  }
}

test('property(seed=20261223): renaming a companion on headless Host publishes new name to cloud and sidebar without changing avatar hash, persona, model or memory', async t => {
  const rand = createRng(SEED);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-rename-sync-'));
  const ownerId = 'owner-rename-sync';
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const { sqlite, db } = openTestSqlite(ownerId);
  const snapshot = getCurrentDbClientSnapshot()!;

  const botCount = 6;
  const initialActors: CloudActorRecord[] = [];
  const seeds: Array<{
    botId: string;
    actorId: string;
    oldName: string;
    newName: string;
    persona: string;
    description: string;
    avatar: string;
    cloudAvatar: string | null;
    avatarSource: string | null;
    memoryContent: string;
    modelRoute: { harness: 'pi'; model: string; providerId: string; effort: 'medium'; fastMode: false };
    keepCloudAvatar: boolean;
  }> = [];

  for (let i = 0; i < botCount; i++) {
    const botId = `bot_prop_rename_${i}`;
    const actorId = `actor_prop_rename_${i}`;
    const oldName = `OldName ${i}`;
    const newName = randomDisplayName(rand, i);
    const persona = `Custom persona for ${botId} #${Math.floor(rand() * 10000)}`;
    const description = `Description ${i}`;
    const memoryContent = `Persistent memory for ${botId} :: ${Math.floor(rand() * 100000)}`;
    const modelRoute = { harness: 'pi' as const, model: `model-${i}`, providerId: 'deepseek', effort: 'medium' as const, fastMode: false as const };
    const mode = i % 3;
    const localBlobUrl = `cindy-media://blobs/${String(i).repeat(64).slice(0, 64)}.png`;
    const localBlobHash = createHash('sha256').update(localBlobUrl).digest('hex');
    const avatar = mode === 0 ? localBlobUrl : mode === 1 ? '🤖' : '🦊';
    const keepCloudAvatar = mode === 1;
    const cloudAvatar = mode === 0
      ? `https://cdn.example.test/avatar-${i}.png`
      : mode === 1
        ? `https://cdn.example.test/fallback-${i}.png`
        : '🦊';
    const avatarSource = mode === 0 ? localBlobHash : mode === 1 ? `legacy-hash-${i}` : null;

    insertCompanionRow(sqlite, ownerDir, {
      botId,
      sessionId: `sess_${botId}`,
      displayName: oldName,
      description,
      identitySource: persona,
      avatar,
      memoryContent,
      capabilities: {
        projectMode: false,
        memory: true,
        modelChainOverride: [modelRoute],
        ...(keepCloudAvatar ? { cloudAvatarFallback: true } : {}),
      },
    });
    initialActors.push({
      id: actorId,
      kind: 'bot',
      externalId: botId,
      name: oldName,
      avatar: cloudAvatar,
      avatarSource,
      homeDeviceId: SELF_DEVICE,
      disabled: false,
    });
    seeds.push({
      botId,
      actorId,
      oldName,
      newName,
      persona,
      description,
      avatar,
      cloudAvatar,
      avatarSource,
      memoryContent,
      modelRoute,
      keepCloudAvatar,
    });
  }

  const cloud = createFakeCloudFixture(initialActors);
  let avatarUploads = 0;
  let rosterChangeCount = 0;

  const entry = createHostCompanionEntry({
    selfDeviceId: () => SELF_DEVICE,
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    request: (route, signal) => cloud.request(route, signal),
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
    request: (_scope, route, signal, method, body, actorId) => cloud.request(route, signal, method, body, actorId),
    token: () => 'fixture-token',
    refreshToken: async () => {},
    openSocket: cloud.openSocket,
    local: () => ({
      profileDir,
      readEffectiveBotModelChain: async config =>
        Array.isArray(config.modelChainOverride) ? (config.modelChainOverride as typeof seeds[number]['modelRoute'][]) : [seeds[0]!.modelRoute],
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
        return 'https://cdn.example.test/unexpected-reupload.png';
      },
    },
    supportsProjectAutomation: () => false,
    changed: () => {
      rosterChangeCount += 1;
    },
    accountPreferenceChanged: () => {},
    peerInboxChanged: () => {},
    accountChangesResumed: () => {},
    log: { info: () => {}, warn: () => {} },
  });

  const settingsService = createHostCompanionSettingsService({
    profileDir,
    readEffectiveBotModelChain: async config =>
      Array.isArray(config.modelChainOverride) ? (config.modelChainOverride as typeof seeds[number]['modelRoute'][]) : [seeds[0]!.modelRoute],
    validateTaskModel: async () => true,
    closeSession: async () => {},
    onChanged: id => {
      entry.invalidate();
      assembly.notifyLocalChange(id);
    },
    onProjectAliasesChanged: () => {},
    log: { info: () => {}, warn: () => {} },
    isBotVisible: async () => true,
    isTurnRunning: () => false,
    isProfileHeld: () => false,
    defaultModelChain: async () => [seeds[0]!.modelRoute],
    setDefaultModelChain: async chain => chain,
  });

  t.after(() => {
    assembly.stop();
    entry.dispose();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  assembly.refresh();
  await waitUntil(
    () => seeds.every(seed => assembly.runtime()?.canRun(seed.botId) === true),
    'Host companion runtime did not become runnable',
  );

  for (const seed of seeds) {
    const beforePosts = cloud.profilePosts.length;
    const beforeRoster = rosterChangeCount;

    await settingsService.updateProfile({ id: seed.botId, name: seed.newName });

    await waitUntil(
      () => cloud.actors.find(a => a.id === seed.actorId)?.name === seed.newName,
      `seed=${SEED} bot=${seed.botId}: cloud actor name did not update to ${seed.newName} without flush/restart`,
    );

    const postsForBot = cloud.profilePosts.slice(beforePosts).filter(post => post.actorId === seed.actorId);
    assert.ok(postsForBot.length >= 1, `seed=${SEED} bot=${seed.botId}: expected POST /actors/:id/profile`);
    const latestPost = postsForBot.at(-1)!.body;
    assert.equal(latestPost.name, seed.newName);
    assert.equal(latestPost.avatar ?? null, seed.cloudAvatar);
    assert.equal(latestPost.avatarSource ?? null, seed.avatarSource);
    assert.equal(avatarUploads, 0, `seed=${SEED} bot=${seed.botId}: rename must not re-upload avatar`);
    assert.ok(rosterChangeCount > beforeRoster, `seed=${SEED} bot=${seed.botId}: sidebar roster change must be published`);

    const snapshotActor = companionHomes.snapshot().actors.find(a => a.externalId === seed.botId);
    assert.equal(snapshotActor?.name, seed.newName, `seed=${SEED} bot=${seed.botId}: companionHomes snapshot name must match`);

    const listed = await entry.list(
      { controllerDeviceId: 'desktop-1' },
      { collectionId: 'teammates', client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['markdown', 'form', 'action'] } },
    );
    const item = listed.items.find(candidate => candidate.ref.id === seed.botId);
    assert.equal(item?.display.title, seed.newName, `seed=${SEED} bot=${seed.botId}: companionEntry list must show new name`);

    const [storedProfile] = await db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, seed.botId)).limit(1);
    const [storedVersion] = await db.drizzle.select().from(botProfileVersions)
      .where(eq(botProfileVersions.botId, seed.botId))
      .all()
      .filter(v => v.version === storedProfile!.currentVersion);
    assert.equal(storedProfile?.displayName, seed.newName);
    assert.equal(storedProfile?.description, seed.description);
    assert.equal(storedProfile?.avatar, seed.avatar);
    assert.equal(storedVersion?.identitySource, seed.persona);
    assert.deepEqual(JSON.parse(storedVersion!.capabilitiesJson).modelChainOverride, [seed.modelRoute]);
    assert.equal(JSON.parse(storedVersion!.capabilitiesJson).memory, true);
    assert.equal(
      fs.readFileSync(path.join(botProfileDir(ownerDir, seed.botId), 'memory', 'note.md'), 'utf8'),
      seed.memoryContent,
    );
  }
});

test('property(seed=20261223): existing local-vs-cloud name drift reconciles automatically on refresh while local-only, shadowed, and paused bots stay untouched', async t => {
  const rand = createRng(SEED + 1);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-drift-reconcile-'));
  const ownerId = 'owner-drift-reconcile';
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const { sqlite, db } = openTestSqlite(ownerId);
  const snapshot = getCurrentDbClientSnapshot()!;

  const cases = [
    { botId: 'bot_fixture_alpha', localName: '星羽', cloudName: '旧云端名', home: SELF_DEVICE, cloudSync: true, status: 'active', expectSync: true },
    { botId: 'bot_drift_active_2', localName: randomDisplayName(rand, 2), cloudName: 'Stale Two', home: SELF_DEVICE, cloudSync: true, status: 'active', expectSync: true },
    { botId: 'bot_drift_local_only', localName: randomDisplayName(rand, 3), cloudName: 'Local Only Cloud', home: SELF_DEVICE, cloudSync: false, status: 'active', expectSync: false },
    { botId: 'bot_drift_other_home', localName: randomDisplayName(rand, 4), cloudName: 'Other Home Cloud', home: OTHER_DEVICE, cloudSync: true, status: 'active', expectSync: false },
    { botId: 'bot_drift_paused', localName: randomDisplayName(rand, 5), cloudName: 'Paused Cloud', home: SELF_DEVICE, cloudSync: true, status: 'paused', expectSync: false },
  ] as const;

  const initialActors: CloudActorRecord[] = [];
  const expectedHashes = new Map<string, string>();
  for (let i = 0; i < cases.length; i++) {
    const item = cases[i]!;
    const blobUrl = `cindy-media://blobs/${String(i + 1).repeat(64).slice(0, 64)}.png`;
    const hash = createHash('sha256').update(blobUrl).digest('hex');
    expectedHashes.set(item.botId, hash);
    insertCompanionRow(sqlite, ownerDir, {
      botId: item.botId,
      sessionId: `sess_${item.botId}`,
      displayName: item.localName,
      description: `desc ${item.botId}`,
      identitySource: `persona ${item.botId}`,
      avatar: blobUrl,
      status: item.status,
      capabilities: {
        projectMode: false,
        memory: true,
        ...(item.cloudSync ? {} : { cloudSync: false }),
      },
    });
    initialActors.push({
      id: `actor_${item.botId}`,
      kind: 'bot',
      externalId: item.botId,
      name: item.cloudName,
      avatar: `https://cdn.example.test/${item.botId}.png`,
      avatarSource: hash,
      homeDeviceId: item.home,
      disabled: false,
    });
  }

  const cloud = createFakeCloudFixture(initialActors);
  let avatarUploads = 0;

  const entry = createHostCompanionEntry({
    selfDeviceId: () => SELF_DEVICE,
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    request: (route, signal) => cloud.request(route, signal),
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
    request: (_scope, route, signal, method, body, actorId) => cloud.request(route, signal, method, body, actorId),
    token: () => 'fixture-token',
    refreshToken: async () => {},
    openSocket: cloud.openSocket,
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

  t.after(() => {
    assembly.stop();
    entry.dispose();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  assembly.refresh();

  await waitUntil(
    () => cases.filter(c => c.expectSync).every(c => cloud.actors.find(a => a.externalId === c.botId)?.name === c.localName),
    'Existing local-vs-cloud displayName drift did not automatically sync on headless Host refresh',
  );

  for (const item of cases) {
    const actor = cloud.actors.find(a => a.externalId === item.botId)!;
    if (item.expectSync) {
      assert.equal(actor.name, item.localName);
      assert.equal(actor.avatarSource, expectedHashes.get(item.botId));
      assert.equal(actor.avatar, `https://cdn.example.test/${item.botId}.png`);
    } else {
      assert.equal(actor.name, item.cloudName, `bot=${item.botId} must NOT push profile changes to cloud`);
      assert.equal(
        cloud.profilePosts.filter(post => post.actorId === actor.id).length,
        0,
        `bot=${item.botId} must emit zero /actors/:id/profile requests`,
      );
    }
  }
  assert.equal(avatarUploads, 0, 'reconciling displayName drift must not re-upload unchanged avatars');
});

test('property(seed=20261223): headless Host exposes authenticated teammates CLI and loopback /control/teammates entry without requiring a native window', async t => {
  assert.ok(
    findHostCliCommand('teammates'),
    'cindy-host CLI must register a user-usable teammates command',
  );

  const token = 'headless-teammate-token';
  const instanceId = 'host-inst-rename-1';
  let held = false;
  const controlCalls: Array<Record<string, unknown>> = [];

  const server = createHostServer({
    token,
    instanceId,
    probe: () => ({ status: 'ok' }),
    isOwnerReady: () => true,
    profileHold: () => (held ? { reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP', message: 'Desktop holds profile' } : null),
    profileHoldGeneration: () => 0,
    teammatesControl: async (body: Record<string, unknown>, scope: { assertWritable(): void }) => {
      controlCalls.push(body);
      if (body.action === 'rename' || body.action === 'sync') scope.assertWritable();
      return { ok: true, action: body.action, id: body.teammateId ?? null, name: body.name ?? null, cloudSynced: true };
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };

  const post = (pathname: string, body: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const encoded = JSON.stringify(body);
      const req = httpRequest(
        `http://127.0.0.1:${port}${pathname}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(encoded)),
            ...headers,
          },
        },
        res => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { raw += chunk; });
          res.on('end', () => {
            resolve({
              status: res.statusCode ?? 0,
              body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
            });
          });
        },
      );
      req.on('error', reject);
      req.end(encoded);
    });

  const unauth = await post('/control/teammates', { action: 'list' }, { 'x-cindy-host-instance': instanceId });
  assert.equal(unauth.status, 401);

  const wrongInstance = await post(
    '/control/teammates',
    { action: 'list' },
    { authorization: `Bearer ${token}`, 'x-cindy-host-instance': 'wrong-instance' },
  );
  assert.equal(wrongInstance.status, 409);

  const csrf = await post(
    '/control/teammates',
    { action: 'list' },
    { authorization: `Bearer ${token}`, 'x-cindy-host-instance': instanceId, origin: 'https://evil.example' },
  );
  assert.equal(csrf.status, 403);

  const listed = await post(
    '/control/teammates',
    { action: 'list' },
    { authorization: `Bearer ${token}`, 'x-cindy-host-instance': instanceId },
  );
  assert.equal(listed.status, 200);
  assert.equal(listed.body.ok, true);

  const renamed = await post(
    '/control/teammates',
    { action: 'rename', teammateId: 'bot_fixture_alpha', name: '星羽' },
    { authorization: `Bearer ${token}`, 'x-cindy-host-instance': instanceId },
  );
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.name, '星羽');
  assert.equal(renamed.body.cloudSynced, true);

  held = true;
  const heldRename = await post(
    '/control/teammates',
    { action: 'rename', teammateId: 'bot_fixture_alpha', name: 'Blocked' },
    { authorization: `Bearer ${token}`, 'x-cindy-host-instance': instanceId },
  );
  assert.equal(heldRename.status, 409);
  held = false;
});

test('property(seed=20261223): headless host-tools exposes manage_teammate_profile for authorized local rename without altering untouched fields', async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-mcp-rename-'));
  const ownerId = 'owner-mcp-rename';
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const { sqlite, db } = openTestSqlite(ownerId);

  const botId = 'bot_fixture_alpha';
  const blobUrl = `cindy-media://blobs/${'c'.repeat(64)}.png`;
  const persona = 'Original Nova persona';
  insertCompanionRow(sqlite, ownerDir, {
    botId,
    sessionId: 'canon-nova',
    displayName: '旧云端名',
    description: 'My teammate',
    identitySource: persona,
    avatar: blobUrl,
    capabilities: { projectMode: false, memory: true },
  });
  sqlite.prepare(
    `INSERT INTO sessions(id, source, title, status, agent_kind, created_at, updated_at)
     VALUES ('ordinary-task', 'user', 'Task', 'active', 'pi', 100, 100)`,
  ).run();

  const syncedCalls: Array<{ botId: string; preserveCloudAvatar?: boolean }> = [];
  const settings = createHostCompanionSettingsService({
    profileDir,
    readEffectiveBotModelChain: async () => [{ harness: 'pi', model: 'deepseek-r1', providerId: 'deepseek', effort: 'medium', fastMode: false }],
    validateTaskModel: async () => true,
    closeSession: async () => {},
    onChanged: () => {},
    onProjectAliasesChanged: () => {},
    log: { info: () => {}, warn: () => {} },
    isBotVisible: async () => true,
    isTurnRunning: () => false,
    isProfileHeld: () => false,
    defaultModelChain: async () => [{ harness: 'pi', model: 'deepseek-r1', providerId: 'deepseek', effort: 'medium', fastMode: false }],
    setDefaultModelChain: async chain => chain,
  });

  let isOwnerInput = true;
  const makeStubSession = (instanceId: string) => ({
    instanceId,
    getCurrentTurnOrigin: () => undefined,
    onStatusChange: () => () => {},
    runHostInteraction: async () => ({
      kind: 'permission' as const,
      behavior: 'allow' as const,
    }),
  });
  const confirmations = createHostConfirmations({ current: () => true });
  const tools = createHostToolService({
    profileDir,
    ownerId,
    owner: () => ({ dataOwnerId: ownerId, ownerGeneration: 1 }),
    current: () => true,
    getGhost: () => null,
    getSession: id => (
      id === 'ordinary-task'
        ? (makeStubSession('inst-1') as never)
        : id === 'canon-nova'
          ? (makeStubSession('inst-bot') as never)
          : undefined
    ),
    confirmations,
    t: key => key,
    taskActions: {
      input: () => ({
        key: 'owner-input-1',
        ownerInput: isOwnerInput,
        boundary: 'input',
      }),
    },
    teammateProfile: {
      readProfile: id => settings.readProfile(id),
      updateProfile: (input, version, guard) => settings.updateProfile(input, version, guard),
      readEffectiveModelChain: async () => [{ harness: 'pi', model: 'deepseek-r1', providerId: 'deepseek', effort: 'medium', fastMode: false }],
      cloudSnapshot: () => ({
        enabled: true,
        selfDeviceId: SELF_DEVICE,
        humanActorId: HUMAN_ACTOR,
        actors: [{ id: 'actor-1', externalId: botId, name: '旧云端名', avatar: 'https://cdn.example.test/a.png', homeDeviceId: SELF_DEVICE }],
        demotedBotIds: [],
      }),
      isShadowed: () => false,
      isLocalOnly: () => false,
      syncCloudProfile: async (id, opts) => {
        syncedCalls.push({ botId: id, preserveCloudAvatar: opts?.preserveCloudAvatar });
        return { synced: true as const, name: '星羽', avatar: 'https://cdn.example.test/a.png', avatarSource: null };
      },
    },
  });

  t.after(() => {
    tools.close();
    confirmations.close();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const helperProvider = tools.providers.find(provider => provider.name === 'cindy_helper');
  assert.ok(helperProvider?.toHostTools, 'cindy_helper provider must expose toHostTools');
  const runtime = helperProvider.toHostTools({
    agentKind: 'pi',
    workingDir: ownerDir,
    sessionId: 'ordinary-task',
    sessionInstanceId: 'inst-1',
  });
  t.after(() => runtime.close());
  const readResult = await runtime.call('manage_teammate_profile', {
    teammate_id: botId,
    operation: { action: 'get' },
  });
  const readPayload = JSON.parse((readResult.content[0] as { text: string }).text) as Record<string, unknown>;
  assert.equal(readPayload.ok, true, `manage_teammate_profile get must succeed on headless Host: ${JSON.stringify(readPayload)}`);
  assert.equal((readPayload.profile as { name?: string }).name, '旧云端名');

  const updateResult = await runtime.call('manage_teammate_profile', {
    teammate_id: botId,
    operation: { action: 'update', expected_version: 1, name: '星羽' },
  });
  const updatePayload = JSON.parse((updateResult.content[0] as { text: string }).text) as Record<string, unknown>;
  assert.equal(updatePayload.ok, true, `manage_teammate_profile update must succeed: ${JSON.stringify(updatePayload)}`);
  assert.equal(syncedCalls.length, 1);
  assert.deepEqual(syncedCalls[0], { botId, preserveCloudAvatar: true });

  const [stored] = await db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
  assert.equal(stored?.displayName, '星羽');
  assert.equal(stored?.avatar, blobUrl);

  isOwnerInput = false;
  const botRuntime = helperProvider.toHostTools({
    agentKind: 'pi',
    workingDir: ownerDir,
    sessionId: 'canon-nova',
    sessionInstanceId: 'inst-bot',
  });
  t.after(() => botRuntime.close());
  const deniedResult = await botRuntime.call('manage_teammate_profile', {
    teammate_id: botId,
    operation: { action: 'update', expected_version: 2, name: 'Should Not Apply' },
  });
  const deniedPayload = JSON.parse((deniedResult.content[0] as { text: string }).text) as Record<string, unknown>;
  assert.equal(deniedPayload.ok, false);
  const [afterDenied] = await db.drizzle.select().from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
  assert.equal(afterDenied?.displayName, '星羽');
});
