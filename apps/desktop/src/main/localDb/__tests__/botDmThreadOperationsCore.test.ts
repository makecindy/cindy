import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { expect, it } from 'vitest';
import { modelGroupCandidateKey } from '../../../shared/modelGroups.js';
import { createBotModelRouteReconciler } from '../../maker-ipc/botModelRouteReconciler.js';
import { createBotRouteAppliedStore } from '../../maker-ipc/botRouteAppliedStore.js';
import { SessionModelUnavailableError } from '../../maker-ipc/sessionExecutionSelection.js';
import { bindModelGroupSession, readModelGroupSessionBinding } from '../../model-groups/sessionBindings.js';
import { configureOwnerContext, ownerScopedPath } from '../../ownerContext.js';
import { configureUserDataDir } from '../../userDataPath.js';
import { createBetterSqliteDatabase } from '../betterSqliteFactory.js';
import { ensureDmThread, listDmThreads } from '../botDmThreadOperationsCore.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current.js';
import { createDbClientForHandle } from '../client/createDbClientForHandle.js';
import * as schema from '../schema.js';
import { setSessionOpeningModelAdmission } from '../sessionOpening.js';

function fixture() {
  const raw = createBetterSqliteDatabase(':memory:');
  const store = drizzle(raw, { schema });
  for (const table of [schema.sessions, schema.messages, schema.botSessionLinks, schema.botProfiles]) {
    const { name, columns } = getTableConfig(table);
    raw.exec(`CREATE TABLE "${name}" (${columns.map(column => `"${column.name}" ${column.getSQLType()}`).join(', ')})`);
  }
  for (const id of ['original', 'unrelated']) {
    store.insert(schema.sessions).values({
      id, title: id, source: 'bot', status: 'active', createdAt: 1, updatedAt: 1, clearedAt: 10,
    }).run();
    store.insert(schema.botSessionLinks).values({
      id, botId: 'bot', sessionId: id, role: 'thread', createdAt: 1, routeKey: `dm-thread:${id}:root:msg`,
    }).run();
  }
  store.insert(schema.messages).values({ id: 'root-message', clientId: 'root:msg', sessionId: 'original',
    createdAt: 11, role: 'user', content: JSON.stringify({ text: '' }) }).run();
  const client = createDbClientForHandle({ db: raw, drizzle: store });
  return {
    client, store,
    async close() { await client.dispose(); raw.close(); },
  };
}

it('counts only visible private replies after clear and flushes only the original root', async () => {
  const f = fixture();
  try {
    const add = (createdAt: number, agentMeta: object | null, sessionId = 'original') =>
      f.store.insert(schema.messages).values({
        id: String(createdAt), clientId: String(createdAt), createdAt, sessionId, role: 'assistant',
        content: '"answer"', agentMeta: agentMeta && JSON.stringify(agentMeta),
      }).run();
    add(10, { turnCompleted: true });
    add(11, { turnCompleted: true });
    add(12, { autoResume: true, turnCompleted: true });
    add(13, { samplingAttemptPending: { runtimeId: 'open' } });
    add(14, { failedSamplingAttempt: true });
    add(15, { assistantPhase: 'commentary' });
    add(16, null);
    add(17, { turnCompleted: true }, 'unrelated');
    const flushed: string[] = [];
    const list = (running: boolean) => listDmThreads({
      client: f.client, assertCurrent() {}, assertDeliveryCurrent() {},
      async flushAssistantSamplingMetadata(id, guard) {
        expect(guard).toBeUndefined();
        flushed.push(id);
        return true;
      },
      isTurnRunning: () => running,
    }, 'bot', 'original');
    const base = { sessionId: 'original', rootSessionId: 'original', rootClientId: 'root:msg', createdAt: 1 };
    expect(await list(true)).toEqual([{ ...base, replyCount: 1, lastReplyAt: 11, lastAssistantAt: 11 }]);
    expect(await list(false)).toEqual([{ ...base, replyCount: 2, lastReplyAt: 16, lastAssistantAt: 16 }]);
    expect(flushed).toEqual(['original', 'original']);
  } finally { await f.close(); }
});

it('reopens the original lane without preparing a model, workspace or second creation notification', async () => {
  const f = fixture();
  try {
    const repaired: string[] = [];
    const unexpected = () => { throw new Error('unexpected creation'); };
    const ensure = (rootClientId: string) => ensureDmThread({
      client: f.client, userDataDir: '', assertCurrent() {}, assertDeliveryCurrent() {},
      readPrimaryRoute: unexpected, syncBotLinkedLanePermissions: unexpected, onCreated: unexpected,
      async syncBotLanePermission(id) { repaired.push(id); },
    }, { botId: 'bot', rootSessionId: 'original', rootClientId });
    expect(await ensure('root:msg')).toEqual({ ok: true, sessionId: 'original', created: false });
    expect(await ensure('missing')).toMatchObject({ ok: false, errorCode: 'ROOT_UNAVAILABLE' });
    expect(repaired).toEqual(['original']);
  } finally { await f.close(); }
});

function createTopicFixture(defaultRoute = { harness: 'claude' as const, model: 'claude-sonnet-4-6', providerId: 'anthropic', effort: 'high', fastMode: false }) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-thread-model-')));
  const raw = createBetterSqliteDatabase(':memory:');
  const store = drizzle(raw, { schema });
  for (const table of [schema.sessions, schema.messages, schema.botSessionLinks, schema.botProfiles, schema.botProfileVersions]) {
    const { name, columns } = getTableConfig(table);
    raw.exec(`CREATE TABLE "${name}" (${columns.map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
  }
  const ownerId = 'owner-topic-model';
  configureUserDataDir(dir);
  configureOwnerContext({ read: () => ({ dataOwnerId: ownerId, generation: 1, boundaryPending: false }), fallbackBaseDir: () => dir });
  const ownerDir = ownerScopedPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const client = createDbClientForHandle({ db: raw, drizzle: store });
  setCurrentDbClient(client, ownerId);
  setSessionOpeningModelAdmission(async body => body);
  store.insert(schema.botProfiles).values({
    id: 'bot-1', displayName: 'Buddy', canonicalSessionId: 'main-chat', currentVersion: 1, status: 'active', createdAt: 1, updatedAt: 1,
  }).run();
  store.insert(schema.botProfileVersions).values({
    id: 'ver-1', botId: 'bot-1', version: 1, createdAt: 1,
    capabilitiesJson: JSON.stringify({ permissions: 'auto', ...defaultRoute }),
  }).run();
  store.insert(schema.sessions).values({
    id: 'main-chat', title: 'Main', source: 'bot', status: 'active', permissionMode: 'auto',
    agentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', agentDeviceId: 'remote-mac',
    effort: 'xhigh', fastMode: 'ultrafast', createdAt: 1, updatedAt: 1,
  }).run();
  store.insert(schema.botSessionLinks).values({
    id: 'bot-1:main-chat', botId: 'bot-1', sessionId: 'main-chat', profileVersion: 1, role: 'canonical', createdAt: 1,
  }).run();
  const addAnchor = (clientId: string) => store.insert(schema.messages).values({
    id: `msg-${clientId}`, clientId, sessionId: 'main-chat', role: 'user', content: JSON.stringify({ text: clientId }), createdAt: 10,
  }).run();
  addAnchor('anchor-1');
  addAnchor('anchor-2');
  const ensure = (rootClientId: string, readPrimaryRoute = async () => defaultRoute) => ensureDmThread({
    client, userDataDir: ownerDir, assertCurrent() {}, assertDeliveryCurrent() {},
    readPrimaryRoute, syncBotLanePermission: async () => {}, syncBotLinkedLanePermissions: async () => {},
  }, { botId: 'bot-1', rootSessionId: 'main-chat', rootClientId });
  const readRow = (id: string) => store.select().from(schema.sessions).where(eq(schema.sessions.id, id)).get()!;
  return {
    ownerDir, store, raw, ensure, readRow, addAnchor,
    async close() {
      clearCurrentDbClient(client);
      await client.dispose();
      raw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

it('inherits main chat model, group binding, and applied route on creation while keeping existing topics independent', async () => {
  const f = createTopicFixture();
  try {
    const groupSelection = { type: 'route' as const, id: 'smart-codex' };
    const pickedKey = modelGroupCandidateKey({ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', agentDeviceId: 'remote-mac' });
    bindModelGroupSession('main-chat', groupSelection, pickedKey, 100, { taskEffort: true, taskEffortLevel: 'xhigh' });
    const defaultChain = [{ harness: 'claude' as const, model: 'claude-sonnet-4-6', providerId: 'anthropic', effort: 'high', fastMode: false as const }];
    const buildReconciler = (appliedBySession: string[]) => createBotModelRouteReconciler({
      ownerEpoch: () => 'owner-1',
      applied: createBotRouteAppliedStore(() => f.ownerDir),
      read: async sessionId => {
        const row = f.readRow(sessionId);
        return {
          chain: defaultChain,
          hasRuntimeOverride: false,
          current: {
            agentKind: row.agentKind === 'cc' ? 'claude-code' : row.agentKind as 'codex' | 'pi' | 'acp',
            model: row.model, providerId: row.providerId, agentDeviceId: row.agentDeviceId,
            effort: row.effort, fastMode: row.fastMode,
          },
        };
      },
      apply: async sessionId => { appliedBySession.push(sessionId); },
    });
    const appliedCalls: string[] = [];
    const reconciler = buildReconciler(appliedCalls);
    await reconciler.acceptTaskChoice('main-chat');

    const first = await f.ensure('anchor-1');
    expect(first).toMatchObject({ ok: true, created: true });
    if (!first.ok) throw new Error('expected topic');
    expect(f.readRow(first.sessionId)).toMatchObject({
      agentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', agentDeviceId: 'remote-mac',
      effort: 'xhigh', fastMode: 'ultrafast', permissionMode: 'auto',
    });
    expect(readModelGroupSessionBinding(first.sessionId, { repair: false })).toMatchObject({
      selection: groupSelection, pickedKey, taskEffort: true, taskEffortLevel: 'xhigh',
    });

    await reconciler(first.sessionId);
    expect(appliedCalls).toEqual([]);

    f.store.update(schema.sessions).set({
      agentKind: 'pi', model: 'glm-5', providerId: 'xd', agentDeviceId: null, effort: 'low', fastMode: false,
    }).where(eq(schema.sessions.id, 'main-chat')).run();
    expect(f.readRow(first.sessionId)).toMatchObject({
      agentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', agentDeviceId: 'remote-mac', effort: 'xhigh', fastMode: 'ultrafast',
    });

    const second = await f.ensure('anchor-2');
    expect(second).toMatchObject({ ok: true, created: true });
    if (!second.ok) throw new Error('expected second topic');
    expect(f.readRow(second.sessionId)).toMatchObject({
      agentKind: 'pi', model: 'glm-5', providerId: 'xd', agentDeviceId: null, effort: 'low', fastMode: false,
    });
    expect(readModelGroupSessionBinding(second.sessionId, { repair: false })).toBeNull();

    f.store.update(schema.sessions).set({
      agentKind: 'cc', model: 'claude-opus-4-6', providerId: 'anthropic', agentDeviceId: null, effort: 'max', fastMode: false,
    }).where(eq(schema.sessions.id, first.sessionId)).run();
    await reconciler.acceptTaskChoice(first.sessionId);

    const restartedCalls: string[] = [];
    const restartedReconciler = buildReconciler(restartedCalls);
    await restartedReconciler(first.sessionId);
    expect(restartedCalls).toEqual([]);
    expect(f.readRow(first.sessionId)).toMatchObject({
      agentKind: 'cc', model: 'claude-opus-4-6', providerId: 'anthropic', agentDeviceId: null, effort: 'max', fastMode: false,
    });
  } finally { await f.close(); }
});

it('inherits pending manual choice and falls back to companion primary route when canonical model is unavailable', async () => {
  const f = createTopicFixture();
  try {
    f.store.update(schema.sessions).set({
      pendingModelChoice: JSON.stringify({
        schema: 1, revision: 'rev-1', kind: 'manual',
        intent: { targetAgentKind: 'pi', model: 'deepseek-v4', providerId: 'xd', targetAgentDeviceId: null, effort: 'medium' },
      }),
    }).where(eq(schema.sessions.id, 'main-chat')).run();
    const pendingTopic = await f.ensure('anchor-1');
    expect(pendingTopic).toMatchObject({ ok: true, created: true });
    if (!pendingTopic.ok) throw new Error('expected pending topic');
    expect(f.readRow(pendingTopic.sessionId)).toMatchObject({
      agentKind: 'pi', model: 'deepseek-v4', providerId: 'xd', agentDeviceId: null, effort: 'medium', fastMode: false,
    });

    f.store.update(schema.sessions).set({
      agentKind: 'pi', model: 'removed-model', providerId: 'xd', agentDeviceId: null, pendingModelChoice: null,
    }).where(eq(schema.sessions.id, 'main-chat')).run();
    setSessionOpeningModelAdmission(async body => {
      if (body.model === 'removed-model') throw new SessionModelUnavailableError('unavailable');
      return body;
    });
    const fallbackTopic = await f.ensure('anchor-2');
    expect(fallbackTopic).toMatchObject({ ok: true, created: true });
    if (!fallbackTopic.ok) throw new Error('expected fallback topic');
    expect(f.readRow(fallbackTopic.sessionId)).toMatchObject({
      agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'anthropic', effort: 'high', fastMode: false,
    });
  } finally { await f.close(); }
});

it('preserves applied route keys across concurrent topic creations on different anchors', async () => {
  const f = createTopicFixture();
  try {
    const appliedStore = createBotRouteAppliedStore(() => f.ownerDir);
    await appliedStore.set('main-chat', 'configured-default-key');
    const [first, second] = await Promise.all([f.ensure('anchor-1'), f.ensure('anchor-2')]);
    expect(first).toMatchObject({ ok: true, created: true });
    expect(second).toMatchObject({ ok: true, created: true });
    if (!first.ok || !second.ok) throw new Error('expected both topics');
    expect(await appliedStore.get(first.sessionId)).toBe('configured-default-key');
    expect(await appliedStore.get(second.sessionId)).toBe('configured-default-key');
  } finally { await f.close(); }
});
