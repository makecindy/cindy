import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGroupEntry } from '../agent/group-entry.ts';
import { RemoteResourceRegistry } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import {
  BOT_GROUP_CHAT_PRIMITIVE, BOT_GROUP_EXECUTION_PRIMITIVE, BOT_GROUP_READ_ONLY_PRIMITIVE,
  BOT_GROUP_REMOTE_COLLECTION_ID, BOT_GROUP_REMOTE_RESOURCE_KIND,
} from '@cindy/maker-shared/botGroupChat';

const endpoint = 'https://chat.example.test';

async function openOwner(dir: string, ownerId: string) {
  configureHostOwner({ userDataDir: dir, ownerId });
  const layout = hostRuntimeLayout();
  const handle = await openOwnerDatabase({
    userDataDir: dir, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const database = createDbClientForHandle({ db: handle.db, drizzle: handle.drizzle, dispose: async () => { handle.db.close(); } });
  setCurrentDbClient(database, ownerId);
  return database;
}

async function topicFixture(t: TestContext, rename = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-bot-group-topic-lock-'));
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  configureAppDataDir(path.join(dir, 'app-data'));
  const database = await openOwner(dir, 'owner-a');
  const selfId = randomUUID();
  const roomId = randomUUID();
  const rootId = randomUUID();
  const lockCalls: Array<{ route: string; method: string; body: unknown; actorId?: string }> = [];
  const titleCalls: Array<{ body: unknown; actorId?: string }> = [];
  const room = {
    id: roomId, kind: 'group', name: 'Topics', topic: '', description: '', avatar: null, state: 'joined', role: 'owner',
    response_mode: 'mentioned', speaking_mode: 'auto', revision: 1, archived: false, dissolved_at: null, chat_mode: 'topic',
    latest_seq: '1', created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
  };
  const member = {
    id: selfId, kind: 'human', name: 'Chris', nickname: 'Chris', displayName: 'Chris', avatar: null,
    state: 'joined', role: 'owner', ownerActorId: selfId, ownerName: 'Chris', guestAccess: 'chat', accessRevision: 1,
  };
  const root = {
    id: rootId, seq: '1', authorId: selfId, origin: 'user', deleted: false, threadRootId: null,
    author: { kind: 'human', name: 'Chris' }, title: 'Open Topic', entry_mode: 'topic',
    content: [{ type: 'text', text: 'Topic body' }], createdAt: '2026-12-01T00:00:00.000Z',
  };
  const request = async (route: string, method = 'GET', body?: unknown, actorId?: string) => {
    if (route === '/me') return { actor: { id: selfId, kind: 'human', name: 'Chris' }, deviceId: 'device-1',
      capabilities: { groupTopicMode: 1, groupTopicLock: 1, ...(rename ? { groupTopicRename: 1 } : {}) } };
    if (route === '/actors') return [{ id: selfId, kind: 'human', name: 'Chris' }];
    if (route === `/conversations/${roomId}/snapshot`) return { room, members: [member], messages: [root], cursor: '1' };
    if (route.startsWith(`/conversations/${roomId}/messages?limit=`)) return [root];
    if (route === `/conversations/${roomId}/messages/${rootId}/title` && method === 'PATCH') {
      titleCalls.push({ body, actorId });
      return {};
    }
    if (route === `/conversations/${roomId}/messages/${rootId}/lock` && method === 'PATCH') {
      lockCalls.push({ route, method, body, actorId });
      return { locked: (body as { locked?: boolean }).locked === true };
    }
    throw new Error(`Unexpected route: ${route}`);
  };
  const entry = createHostGroupEntry({
    translate: key => key,
    endpoint: () => endpoint, now: () => 1_000, captureAccess: () => () => {},
    profileHoldGeneration: () => 0, profileHeld: () => false,
    request: (route: string, _signal: AbortSignal, method?: string, body?: unknown, actorId?: string) =>
      request(route, method, body, actorId) as never,
  });
  t.after(async () => {
    entry.dispose();
    clearCurrentDbClient();
    await database.dispose();
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const registry = new RemoteResourceRegistry();
  registry.register(entry);
  const context = { controllerDeviceId: 'phone-1' };
  const phone = { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE, BOT_GROUP_READ_ONLY_PRIMITIVE, BOT_GROUP_EXECUTION_PRIMITIVE], locale: 'zh-CN' };
  const ref = { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id: roomId };
  const renameTopic = (title: string) => registry.invoke(context, {
    client: phone, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'renameTopic', resourceRef: ref,
    input: { messageId: rootId, title },
  });
  return { registry, context, phone, ref, selfId, rootId, lockCalls, titleCalls, renameTopic };
}

test('Host group resource lets a paired phone lock and unlock a topic', async t => {
  const { registry, context, phone, ref, selfId, rootId, lockCalls } = await topicFixture(t);
  const resource = await registry.get(context, { client: phone, ref });
  const data = resource.blocks?.[0]?.data as { supportsTopicLock?: boolean; supportsTopicLockManagement?: boolean; messages?: Array<{ id: string; canLock?: boolean }> } | undefined;
  assert.equal(data?.supportsTopicLock, true);
  assert.equal(data?.supportsTopicLockManagement, true);
  assert.equal(data?.messages?.find(message => message.id === rootId)?.canLock, true);

  await assert.doesNotReject(registry.invoke(context, {
    client: phone, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'lockTopic', resourceRef: ref,
    input: { messageId: rootId, locked: true },
  }));
  await assert.doesNotReject(registry.invoke(context, {
    client: phone, collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'lockTopic', resourceRef: ref,
    input: { messageId: rootId, locked: false },
  }));
  assert.equal(lockCalls.length, 2);
  assert.equal((lockCalls[0]?.body as { operationId?: unknown; locked?: unknown }).locked, true);
  assert.equal(typeof (lockCalls[0]?.body as { operationId?: unknown }).operationId, 'string');
  assert.equal((lockCalls[1]?.body as { locked?: unknown }).locked, false);
  assert.equal(lockCalls[0]?.actorId, selfId);
});

test('Host group resource advertises topic rename to a paired phone without local execution', async t => {
  const { registry, context, phone, ref, rootId } = await topicFixture(t, true);
  const resource = await registry.get(context, { client: phone, ref });
  const block = resource.blocks?.[0];
  assert.equal(block?.primitive, BOT_GROUP_READ_ONLY_PRIMITIVE);
  const data = block?.data as { supportsTopicRename?: boolean; supportsTopicRenameManagement?: boolean;
    messages: Array<{ id: string; canRenameTopic?: boolean }> };
  assert.equal(data.supportsTopicRename, true);
  assert.equal(data.messages.find(message => message.id === rootId)?.canRenameTopic, true);
  assert.equal(data.supportsTopicRenameManagement, true);
});

test('Host group resource lets a paired phone rename only the topic title without local execution', async t => {
  const { renameTopic, ref, titleCalls } = await topicFixture(t, true);
  assert.deepEqual(await renameTopic('  Final contract  '), { effects: [{ kind: 'refresh-resource', ref }] });
  await assert.rejects(renameTopic('   '), { message: 'TOPIC_TITLE_REQUIRED' });
  assert.equal(titleCalls.length, 1);
  const { operationId, ...fields } = titleCalls[0]!.body as Record<string, unknown>;
  assert.equal(typeof operationId, 'string');
  assert.deepEqual(fields, { title: 'Final contract' });
  assert.equal(titleCalls[0]!.actorId, undefined);
});

test('Host group resource hides and refuses topic rename on an older server', async t => {
  const { registry, context, phone, ref, renameTopic, titleCalls } = await topicFixture(t);
  const resource = await registry.get(context, { client: phone, ref });
  const data = resource.blocks?.[0]?.data as Record<string, unknown>;
  assert.equal(data.supportsTopicRenameManagement, undefined);
  await assert.rejects(renameTopic('Final contract'), { message: 'UNSUPPORTED_OPERATION' });
  assert.equal(titleCalls.length, 0);
});
