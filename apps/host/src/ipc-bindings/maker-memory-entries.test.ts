import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_FAMILIES,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  sharedTaskGuestPeer,
} from '@cindy/device-link';
import {
  MAKER_MEMORY_REMOTE_ACTION,
  MAKER_MEMORY_REMOTE_COLLECTION_ID,
  parseMakerMemoryRemoteEnvelope,
  type MakerMemoryRemoteDetail,
  type MakerMemoryRemoteReadResult,
} from '@cindy/maker-shared/maker-memory-remote';
import { USER_MEMORY_SCOPE_KEY, type AgentEvent, type Session } from '@cindy/maker-core';

import {
  activeOwnerScopeKey,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { RemoteResourceRegistry } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { botLearningTracker, createBotLearningTracker } from '../../../desktop/src/main/maker-ipc/botLearningTracker.js';
import { createMakerMemoryEntriesService } from '../../../desktop/src/main/maker-ipc/makerMemoryEntriesService.js';
import { createMakerMemoryRemoteProvider } from '../../../desktop/src/main/maker-ipc/makerMemoryRemoteResource.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostEventPersistence } from '../agent/event-persistence.js';
import { createHostMemoryManager } from '../agent/memory.js';
import { createHostMemoryReceipts } from '../agent/memory-receipts.js';
import { holdError } from '../agent/profile-hold.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { makerMemoryEntriesIpcBindings } from './maker-memory-entries.js';

const OWNER = 'memory-entries-owner-a';
const OTHER = 'memory-entries-owner-b';

async function setupFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-memory-entries-')));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  t.after(() => {
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
  });

  configureAppDataDir(path.join(profileDir, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profileDir,
    ownerId: OWNER,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const db = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => { opened.db.close(); },
  });
  const switchOwner = (id: string) => {
    configureHostOwner({ userDataDir: profileDir, ownerId: id });
    setCurrentDbClient(db, id);
  };
  switchOwner(OWNER);
  t.after(async () => {
    clearCurrentDbClient(db);
    await db.dispose();
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
  });

  let held = false;
  let holdGeneration = 0;
  const profileHold = () => (held ? 'HOST_PROFILE_IN_USE_BY_DESKTOP: desktop holds profile' : null);
  const manager = createHostMemoryManager({ userDataDir: profileDir, ownerId: OWNER, profileHold });
  t.after(() => manager.dispose());

  const entries = HOST_IPC_FAMILIES['maker-memory-entries'];
  const outcomes: string[] = [];
  const route = createHostIpcRoute({
    instanceId: 'memory-entries-fixture',
    entries,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: () => {
      const reason = profileHold();
      if (reason) throw holdError(reason);
    },
    bindings: makerMemoryEntriesIpcBindings({
      memoryEntries: {
        getManager: () => manager,
        profileHold,
        readOwnerStamp: getActiveDataOwnerPushStamp,
        isOwnerBoundaryPending: isAppSessionBoundaryPending,
        profileHoldGeneration: () => holdGeneration,
        assertWritable: () => {
          const reason = profileHold();
          if (reason) throw holdError(reason);
        },
      },
    }),
    log: (event) => outcomes.push(event.outcome),
  });

  async function invoke(channel: string, ...args: unknown[]) {
    const entry = entries.find((e) => e.channel === channel);
    assert.ok(entry, `missing entry ${channel}`);
    const response = await route.handle({
      channel,
      caller: 'local-api:test',
      headers: {
        [HOST_INSTANCE_HEADER]: 'memory-entries-fixture',
        [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
      },
      body: { args, owner: getActiveDataOwnerPushStamp() },
      signal: new AbortController().signal,
    });
    return response;
  }

  return {
    profileDir,
    sqlite: opened.db,
    db,
    manager,
    outcomes,
    invoke,
    routeHandle: route.handle,
    switchOwner,
    setHeld(next: boolean) {
      held = next;
      holdGeneration += 1;
    },
  };
}

test('maker-memory-entries Host IPC serves scopes, list, read, update, delete and enforces profile hold & owner checks', async (t) => {
  const f = await setupFixture(t);
  const userStore = await f.manager.getStore(USER_MEMORY_SCOPE_KEY, { skipDisabledCheck: true });
  const seeded = await userStore.write({
    type: 'user',
    name: 'concise-replies',
    title: 'Concise replies',
    description: 'Prefer concise replies',
    body: 'Keep answers short and direct.',
  });

  const scopesRes = await f.invoke('maker:memory-entries:scopes');
  assert.equal(scopesRes.status, 200);
  assert.equal((scopesRes.body as { result: { scopes: Array<{ scopeKey: string; count: number }> } }).result.scopes[0]?.scopeKey, USER_MEMORY_SCOPE_KEY);
  assert.equal((scopesRes.body as { result: { scopes: Array<{ scopeKey: string; count: number }> } }).result.scopes[0]?.count, 1);

  const listRes = await f.invoke('maker:memory-entries:list', USER_MEMORY_SCOPE_KEY);
  assert.equal(listRes.status, 200);
  const listed = (listRes.body as { result: Array<{ filename: string; updatedAt: string }> }).result;
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.filename, seeded.filename);

  const readRes = await f.invoke('maker:memory-entries:read', USER_MEMORY_SCOPE_KEY, seeded.filename);
  assert.equal(readRes.status, 200);
  const detail = (readRes.body as { result: { body: string; updatedAt: string } }).result;
  assert.equal(detail.body, 'Keep answers short and direct.');

  const updateRes = await f.invoke('maker:memory-entries:update', {
    scopeKey: USER_MEMORY_SCOPE_KEY,
    filename: seeded.filename,
    title: 'Concise replies v2',
    body: 'Always keep answers crisp.',
    expectedUpdatedAt: detail.updatedAt,
  });
  assert.equal(updateRes.status, 200);
  const updated = (updateRes.body as { result: { title: string; updatedAt: string } }).result;
  assert.equal(updated.title, 'Concise replies v2');

  const habit = await userStore.write({
    type: 'feedback', name: 'plain-words', title: 'Plain words', description: 'Use plain words', body: 'Use plain words.',
  });
  const habitVersion = (await userStore.read(habit.filename)).frontmatter.updatedAt;
  const choose = (filename: string, expectedUpdatedAt: string, shared: boolean) =>
    f.invoke('maker:memory-entries:set-sharing', { filename, expectedUpdatedAt, shared });
  const approved = (res: { body: unknown }) => (res.body as { result: { approved: string[] } }).result.approved;
  assert.deepEqual(approved(await f.invoke('maker:memory-entries:sharing')), []);
  assert.notEqual((await choose(seeded.filename, updated.updatedAt, true)).status, 200, 'identity entries cannot be shared');
  f.setHeld(true);
  assert.equal((await choose(habit.filename, habitVersion, true)).status, 409);
  f.setHeld(false);
  assert.deepEqual(approved(await f.invoke('maker:memory-entries:sharing')), []);
  assert.deepEqual(approved(await choose(habit.filename, habitVersion, true)), [habit.filename]);
  assert.deepEqual(approved(await f.invoke('maker:memory-entries:sharing')), [habit.filename]);
  assert.deepEqual(approved(await choose(habit.filename, habitVersion, false)), []);
  await userStore.delete(habit.filename);

  f.setHeld(true);
  assert.equal((await f.invoke('maker:memory-entries:scopes')).status, 409);
  assert.equal((await f.invoke('maker:memory-entries:list', USER_MEMORY_SCOPE_KEY)).status, 409);
  assert.equal((await f.invoke('maker:memory-entries:delete', {
    scopeKey: USER_MEMORY_SCOPE_KEY,
    filename: seeded.filename,
    expectedUpdatedAt: updated.updatedAt,
  })).status, 409);
  f.setHeld(false);

  const deleteRes = await f.invoke('maker:memory-entries:delete', {
    scopeKey: USER_MEMORY_SCOPE_KEY,
    filename: seeded.filename,
    expectedUpdatedAt: updated.updatedAt,
  });
  assert.equal(deleteRes.status, 200);

  const afterList = await f.invoke('maker:memory-entries:list', USER_MEMORY_SCOPE_KEY);
  assert.equal(afterList.status, 200);
  assert.deepEqual((afterList.body as { result: unknown[] }).result, []);
  assert.equal(f.outcomes.includes('result_mismatch'), false);

  const staleOwnerStamp = getActiveDataOwnerPushStamp();
  f.switchOwner(OTHER);
  const scopesEntry = HOST_IPC_FAMILIES['maker-memory-entries'].find((e) => e.channel === 'maker:memory-entries:scopes')!;
  const staleRes = await f.routeHandle({
    channel: 'maker:memory-entries:scopes',
    caller: 'local-api:test',
    headers: {
      [HOST_INSTANCE_HEADER]: 'memory-entries-fixture',
      [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(scopesEntry),
    },
    body: { args: [], owner: staleOwnerStamp },
    signal: new AbortController().signal,
  });
  assert.equal(staleRes.status, 409);
});

test('createHostMemoryReceipts persists botLearning and memoryReads and strips user titles in shared sessions', async (t) => {
  const f = await setupFixture(t);
  f.sqlite.exec(`
    INSERT INTO sessions(id, source, status, created_at, updated_at) VALUES ('task-private', 'desktop', 'active', 1, 1);
    INSERT INTO sessions(id, source, status, created_at, updated_at) VALUES ('task-shared', 'desktop', 'active', 1, 1);
    INSERT INTO messages(id, client_id, session_id, role, content, agent_meta, created_at)
      VALUES ('m-1', 'reply-1', 'task-private', 'assistant', 'done', '{}', 1000);
    INSERT INTO messages(id, client_id, session_id, role, content, agent_meta, created_at)
      VALUES ('m-2', 'reply-2', 'task-shared', 'assistant', 'done', '{}', 1000);
  `);

  const published: unknown[] = [];
  const history = createHostEventPersistence({
    isCurrent: () => true,
    persistMessage: async () => { throw new Error('unused'); },
    publish: (event) => published.push(event),
    onPersistenceError: () => {},
  });

  const receipts = createHostMemoryReceipts({
    isSharedSession: (id) => id === 'task-shared',
    tracker: createBotLearningTracker(),
  });

  const makeSession = (id: string) => ({
    id,
    instanceId: `inst-${id}`,
    remoteHostId: null,
    getTurnGeneration: () => 1,
  }) as unknown as Session;

  const privateSession = makeSession('task-private');
  receipts.observeTurn(privateSession, 1, history);
  const doneWrite = receipts.beginWrite({ agentKind: 'claude-code', sessionId: 'task-private', workingDir: '/repo' });
  doneWrite({ key: 'user_style.md', title: 'Reply style', action: 'created', scope: 'user' });
  const doneRead = receipts.beginRead({ agentKind: 'claude-code', sessionId: 'task-private', workingDir: '/repo' });
  doneRead({ key: 'user_style.md', title: 'Reply style', scope: 'user' });
  doneRead({ key: 'project_build.md', title: 'Build command', scope: 'project' });
  receipts.sealTurn(privateSession, { type: 'done', sessionTurnGeneration: 1 } as unknown as AgentEvent, 'reply-1');
  await history.drain();

  const row1 = f.sqlite.prepare('SELECT agent_meta FROM messages WHERE client_id = ?').get('reply-1') as { agent_meta: string };
  const meta1 = JSON.parse(row1.agent_meta) as { botLearning?: unknown[]; memoryReads?: Array<{ key: string; scope?: string }> };
  assert.equal(meta1.botLearning?.length, 1);
  assert.deepEqual(meta1.memoryReads?.map((r) => r.key), ['user_style.md', 'project_build.md']);

  const sharedSession = makeSession('task-shared');
  receipts.observeTurn(sharedSession, 1, history);
  const doneSharedRead = receipts.beginRead({ agentKind: 'claude-code', sessionId: 'task-shared', workingDir: '/repo' });
  doneSharedRead({ key: 'user_secret.md', title: 'Private pref', scope: 'user' });
  doneSharedRead({ key: 'project_other.md', title: 'Other repo' });
  doneSharedRead({ key: 'project_public.md', title: 'Current repo rule', scope: 'project' });
  receipts.sealTurn(sharedSession, { type: 'done', sessionTurnGeneration: 1 } as unknown as AgentEvent, 'reply-2');
  await history.drain();

  const row2 = f.sqlite.prepare('SELECT agent_meta FROM messages WHERE client_id = ?').get('reply-2') as { agent_meta: string };
  const meta2 = JSON.parse(row2.agent_meta) as { memoryReads?: Array<{ key: string; scope?: string }> };
  assert.deepEqual(meta2.memoryReads, [{ key: 'project_public.md', title: 'Current repo rule', scope: 'project' }]);
  assert.ok(published.length >= 2);
});

test('createHostMemoryReceipts shares the global botLearningTracker so V2 teammate native file edits emit saved receipts', async (t) => {
  const f = await setupFixture(t);
  f.sqlite.exec(`
    INSERT INTO bot_profiles(id, display_name, current_version, created_at, updated_at) VALUES ('bot-1', 'Bot', 1, 1, 1);
    INSERT INTO sessions(id, source, status, created_at, updated_at) VALUES ('bot-v2-task', 'bot', 'active', 1, 1);
    INSERT INTO bot_session_links(id, bot_id, session_id, role, created_at) VALUES ('link-bot-1', 'bot-1', 'bot-v2-task', 'canonical', 1);
    INSERT INTO messages(id, client_id, session_id, role, content, agent_meta, created_at)
      VALUES ('m-bot', 'reply-bot-1', 'bot-v2-task', 'assistant', 'saved', '{}', 1000);
  `);

  const published = Promise.withResolvers<unknown>();
  const history = createHostEventPersistence({
    isCurrent: () => true,
    persistMessage: async () => { throw new Error('unused'); },
    publish: published.resolve,
    onPersistenceError: () => {},
  });

  const receipts = createHostMemoryReceipts({ isSharedSession: () => false });
  const memoryFile = '/bot/workspace/.cindy/memory/project_deploy.md';
  let observedPaths: readonly string[] = [];
  botLearningTracker.markProjectTeammate('bot-v2-task', async (writtenPaths) => {
    observedPaths = writtenPaths;
    if (!writtenPaths.includes(memoryFile)) return [];
    return [{ kind: 'memory', key: 'project_deploy.md', title: 'Deploy rules', action: 'created', scope: 'project' }];
  });
  t.after(() => botLearningTracker.markProjectTeammate('bot-v2-task'));

  const session = {
    id: 'bot-v2-task',
    instanceId: 'inst-bot-v2',
    agentKind: 'acp',
    remoteHostId: null,
    getTurnGeneration: () => 1,
  } as unknown as Session;

  receipts.observeTurn(session, 1, history);
  receipts.observeEvent(session, {
    type: 'tool_use',
    sessionTurnGeneration: 1,
    data: { toolUseId: 'tu-1', toolName: 'Write', acpKind: 'edit', input: { file_path: memoryFile } },
  } as unknown as AgentEvent, history);
  receipts.observeEvent(session, {
    type: 'tool_result_full',
    sessionTurnGeneration: 1,
    data: { toolUseId: 'tu-1', isError: false },
  } as unknown as AgentEvent, history);
  receipts.sealTurn(session, { type: 'done', sessionTurnGeneration: 1 } as unknown as AgentEvent, 'reply-bot-1');
  assert.ok(await published.promise);
  await history.drain();

  assert.deepEqual(observedPaths, [memoryFile]);
  const row = f.sqlite.prepare('SELECT agent_meta FROM messages WHERE client_id = ?').get('reply-bot-1') as { agent_meta: string };
  const meta = JSON.parse(row.agent_meta) as { botLearning?: Array<{ key: string; title: string; scope?: string }> };
  assert.deepEqual(meta.botLearning, [{ kind: 'memory', key: 'project_deploy.md', title: 'Deploy rules', action: 'created', scope: 'project' }]);
});

test('Host maker-memory remote resource serves own-account read/update/delete and enforces profile hold, owner, and shared-task guards', async (t) => {
  const f = await setupFixture(t);
  const userStore = await f.manager.getStore(USER_MEMORY_SCOPE_KEY, { skipDisabledCheck: true });
  const seeded = await userStore.write({
    type: 'feedback',
    name: 'host-remote',
    title: 'Host Remote Memory',
    description: 'Editable over Device Link',
    body: 'Initial host memory body.',
  });

  const registry = new RemoteResourceRegistry();
  let held = false;
  let ownerChanged = false;
  let writeChecks = 0;
  const provider = createMakerMemoryRemoteProvider((context, write) => {
    const ownerScope = activeOwnerScopeKey();
    const db = getCurrentDbClientSnapshot();
    const assertCurrent = () => {
      if (held) throw holdError('HOST_PROFILE_IN_USE_BY_DESKTOP: held');
      if (write) context.assertWrite?.();
      if (
        ownerChanged
        || isAppSessionBoundaryPending()
        || activeOwnerScopeKey() !== ownerScope
        || db !== getCurrentDbClientSnapshot()
      ) {
        throwIpcError('OWNER_CHANGED', 'Active memory entries account changed');
      }
    };
    assertCurrent();
    return createMakerMemoryEntriesService({
      getManager: () => {
        assertCurrent();
        return f.manager;
      },
      resolveTaskScopeKey: async () => null,
      captureOwner: () => ({ assertCurrent }),
    });
  });
  registry.register(provider);

  const client = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] };
  const assertWrite = () => {
    writeChecks += 1;
  };

  const readRes = await registry.invoke(
    { controllerDeviceId: 'own-macbook' },
    {
      client,
      collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
      actionId: MAKER_MEMORY_REMOTE_ACTION.READ,
      input: { scope: 'user', filename: seeded.filename },
    },
  );
  const readEnv = parseMakerMemoryRemoteEnvelope<MakerMemoryRemoteReadResult>(readRes.result);
  assert.equal(readEnv?.ok, true);
  if (!readEnv?.ok) throw new Error('expected ok');
  assert.equal(readEnv.value.detail.body, 'Initial host memory body.');

  const updateRes = await registry.invoke(
    { controllerDeviceId: 'own-macbook', assertWrite },
    {
      client,
      collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
      actionId: MAKER_MEMORY_REMOTE_ACTION.UPDATE,
      input: {
        scopeKey: USER_MEMORY_SCOPE_KEY,
        filename: seeded.filename,
        title: 'Host Remote Memory v2',
        body: 'Updated over Device Link.',
        expectedUpdatedAt: readEnv.value.detail.updatedAt,
      },
    },
  );
  const updateEnv = parseMakerMemoryRemoteEnvelope<MakerMemoryRemoteDetail>(updateRes.result);
  assert.equal(updateEnv?.ok, true);
  if (!updateEnv?.ok) throw new Error('expected ok');
  assert.equal(updateEnv.value.title, 'Host Remote Memory v2');
  assert.ok(writeChecks >= 2);

  held = true;
  const heldRes = await registry.invoke(
    { controllerDeviceId: 'own-macbook' },
    {
      client,
      collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
      actionId: MAKER_MEMORY_REMOTE_ACTION.READ,
      input: { scope: 'user', filename: seeded.filename },
    },
  );
  assert.equal(parseMakerMemoryRemoteEnvelope(heldRes.result)?.ok, false);
  held = false;

  ownerChanged = true;
  const ownerRes = await registry.invoke(
    { controllerDeviceId: 'own-macbook' },
    {
      client,
      collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
      actionId: MAKER_MEMORY_REMOTE_ACTION.READ,
      input: { scope: 'user', filename: seeded.filename },
    },
  );
  const ownerEnv = parseMakerMemoryRemoteEnvelope(ownerRes.result);
  assert.equal(ownerEnv?.ok, false);
  if (!ownerEnv || ownerEnv.ok) throw new Error('expected error envelope');
  assert.equal(ownerEnv.code, 'OWNER_CHANGED');
  ownerChanged = false;

  const guestPeer = sharedTaskGuestPeer('shared-task-host', 'guest-1', 'b'.repeat(64));
  await assert.rejects(
    registry.invoke(
      { controllerDeviceId: guestPeer },
      {
        client,
        collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
        actionId: MAKER_MEMORY_REMOTE_ACTION.READ,
        input: { scope: 'user', filename: seeded.filename },
      },
    ),
    { code: 'UNSUPPORTED_CAPABILITY' },
  );

  const deleteRes = await registry.invoke(
    { controllerDeviceId: 'own-macbook', assertWrite },
    {
      client,
      collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
      actionId: MAKER_MEMORY_REMOTE_ACTION.DELETE,
      input: {
        scopeKey: USER_MEMORY_SCOPE_KEY,
        filename: seeded.filename,
        expectedUpdatedAt: updateEnv.value.updatedAt,
      },
    },
  );
  assert.deepEqual(parseMakerMemoryRemoteEnvelope(deleteRes.result), { ok: true, value: { deleted: true } });
});
