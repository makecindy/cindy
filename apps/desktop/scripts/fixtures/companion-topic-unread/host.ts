import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asc, desc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { createBetterSqliteDatabase } from '../../../src/main/localDb/betterSqliteFactory.js';
import { listDmThreads } from '../../../src/main/localDb/botDmThreadOperationsCore.js';
import { createDbClientForHandle } from '../../../src/main/localDb/client/createDbClientForHandle.js';
import { mergeBotReadPositions, readBotProfileProjection, readBotTopicActivity, readLastReadAtMap } from '../../../src/main/localDb/ipc/botDirectoryCore.js';
import * as schema from '../../../src/main/localDb/schema.js';
import { runBotReadState } from '../../../src/main/maker-ipc/botReadStateCore.js';
import { createBotReadStateStorage } from '../../../src/main/maker-ipc/botReadStateStorage.js';
import { createBotReadStateLedger } from '../../../src/main/maker-ipc/botReadStateStoreCore.js';
import { ownerId, seedCompanions, type Seed } from './data.js';

type Push = (name: string, payload: unknown) => void;
type Role = 'user' | 'assistant';

export function createCompanionHost(scenario: string, push: Push) {
  const root = mkdtempSync(join(tmpdir(), 'cindy-ui-topic-unread-'));
  const raw = createBetterSqliteDatabase(':memory:');
  const store = drizzle(raw, { schema });
  const client = createDbClientForHandle({ db: raw, drizzle: store });
  const ledger = createBotReadStateLedger(() => root);
  const storage = createBotReadStateStorage({
    currentOwner: () => ({ dataOwnerId: ownerId, generation: 1 }),
    boundaryPending: () => false,
    ownerRoot: () => root,
    publish: event => push('bot-read-state', event),
  });
  const positions = () => ({ ownerId, positions: ledger.load(), acknowledgedPositions: ledger.loadAcknowledged() });
  ledger.onChanged(() => push('host-read-state', positions()));

  for (const table of [schema.sessions, schema.messages, schema.botSessionLinks, schema.botProfiles,
    schema.botProfileVersions, schema.botRuntimeSnapshots]) {
    const { name, columns } = getTableConfig(table);
    raw.exec(`CREATE TABLE "${name}" (${columns.map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
  }

  let sequence = 0;
  function write(sessionId: string, role: Role, text: string, createdAt: number, clientId = `m${++sequence}`) {
    const agentMeta = role === 'assistant' ? { turnCompleted: true } : null;
    store.insert(schema.messages).values({ id: clientId, clientId, sessionId, role, createdAt,
      content: JSON.stringify(role === 'user' ? { text } : text), agentMeta: agentMeta && JSON.stringify(agentMeta) }).run();
    store.update(schema.sessions).set({ updatedAt: createdAt }).where(eq(schema.sessions.id, sessionId)).run();
  }
  function open(session: { id: string; title: string; botId: string; role: 'canonical' | 'thread'; routeKey?: string; createdAt: number }) {
    store.insert(schema.sessions).values({ id: session.id, title: session.title, source: 'bot', status: 'active', agentKind: 'codex',
      createdAt: session.createdAt, updatedAt: session.createdAt }).run();
    store.insert(schema.botSessionLinks).values({ id: `link-${session.id}`, botId: session.botId, sessionId: session.id,
      role: session.role, routeKey: session.routeKey, createdAt: session.createdAt }).run();
  }
  function seed({ companions, read }: Seed) {
    for (const bot of companions) {
      const main = `${bot.id}-main`;
      store.insert(schema.botProfiles).values({ id: bot.id, displayName: bot.name, description: '', status: 'active', currentVersion: 1,
        avatar: bot.avatar, avatarColor: bot.color, canonicalSessionId: main, createdAt: 1, updatedAt: 1 }).run();
      open({ id: main, title: bot.name, botId: bot.id, role: 'canonical', createdAt: 1 });
      for (const line of bot.chat) write(main, line.role, line.text, line.at, line.id);
      for (const topic of bot.topics ?? []) {
        open({ id: topic.id, title: topic.title, botId: bot.id, role: 'thread', routeKey: `dm-thread:${main}:${topic.root}`, createdAt: topic.lines[0].at });
        for (const line of topic.lines) write(topic.id, line.role, line.text, line.at);
      }
    }
    ledger.mark(read);
    if (scenario !== 'upgrade') ledger.seed({ 'thread:topic-minutes': 1, 'thread:topic-report': 1 });
  }
  seed(seedCompanions(scenario, Date.now()));

  const owner = { client, userDataDir: '/fixture', assertCurrent() {} };
  async function profile(row: typeof schema.botProfiles.$inferSelect, readPositions: ReadonlyMap<string, number>) {
    return readBotProfileProjection(owner, row, row.canonicalSessionId, readPositions.get(row.id) ?? null, {
      isTurnRunning: () => false, readModelChain: async () => [],
      async readTopicActivity(ids) {
        const missingReadPositions = {};
        const activity = await readBotTopicActivity(store, ids, {
          readPositions, missingReadPositions, isTurnRunning: () => false, pendingItemIds: () => [], assertCurrent() {},
        });
        if (Object.keys(missingReadPositions).length) ledger.seed(missingReadPositions);
        return activity;
      },
    });
  }
  const merged = (fromRenderer: Map<string, number>) =>
    mergeBotReadPositions(fromRenderer, ledger.load(), ledger.loadAcknowledged());

  function message(row: typeof schema.messages.$inferSelect) {
    const content = JSON.parse(row.content) as string | { text: string };
    return { id: row.id, clientId: row.clientId, sessionId: row.sessionId, role: row.role,
      content: typeof content === 'string' ? content : content.text,
      agentMeta: row.agentMeta ? JSON.parse(String(row.agentMeta)) : null, createdAt: new Date(row.createdAt).toISOString() };
  }
  function session(id: string) {
    const [row] = store.select().from(schema.sessions).where(eq(schema.sessions.id, id)).all();
    if (!row) return null;
    return { id, title: row.title, createdAt: new Date(row.createdAt).toISOString(), updatedAt: new Date(row.updatedAt).toISOString(),
      userId: ownerId, source: 'bot', status: 'active', agentKind: 'codex', model: 'fixture-chat', effort: 'medium',
      permissionMode: 'auto', workingDir: '/fixture', workspaceKind: 'project', sdkSessionId: null, totalTokenUsage: 0, totalCostUsd: 0,
      contextTokens: 0, contextWindow: 200000, fastMode: false, clearedAt: null, pinnedAt: null, userSendAt: null, extraDirs: [] };
  }

  const handlers: Record<string, (...args: any[]) => unknown> = {
    'bots.list': (input: unknown) => {
      const readPositions = merged(readLastReadAtMap(input));
      return Promise.all(store.select().from(schema.botProfiles).orderBy(desc(schema.botProfiles.updatedAt)).all()
        .map(row => profile(row, readPositions)));
    },
    'bots.get': async (id: string) => {
      const [row] = store.select().from(schema.botProfiles).where(eq(schema.botProfiles.id, id)).all();
      return row ? profile(row, merged(new Map())) : null;
    },
    'bots.dmThread.list': ({ botId, rootSessionId }: { botId: string; rootSessionId: string }) => listDmThreads({
      ...owner, assertDeliveryCurrent() {}, flushAssistantSamplingMetadata: async () => {}, isTurnRunning: () => false,
    } as Parameters<typeof listDmThreads>[0], botId, rootSessionId),
    'bots.dmThread.ensure': ({ rootSessionId, rootClientId }: { rootSessionId: string; rootClientId: string }) => {
      const [link] = store.select().from(schema.botSessionLinks)
        .where(eq(schema.botSessionLinks.routeKey, `dm-thread:${rootSessionId}:${rootClientId}`)).all();
      return link ? { ok: true, sessionId: link.sessionId, created: false } : { ok: false, errorCode: 'ROOT_UNAVAILABLE', message: '' };
    },
    'readState.get': positions,
    'readState.update': (input: unknown) => { ledger.update(input); return positions(); },
    'botReadState': (input: unknown) => runBotReadState(storage, input, () => {}, () => {}),
    'sessions.get': session,
    'messages.list': (id: string) => store.select().from(schema.messages).where(eq(schema.messages.sessionId, id))
      .orderBy(asc(schema.messages.createdAt)).all().map(message),
  };

  return {
    invoke: (name: string, args: unknown[]) => handlers[name](...args),
    reply(sessionId: string, text: string) {
      write(sessionId, 'assistant', text, Date.now());
      const [row] = store.select().from(schema.messages).where(eq(schema.messages.id, `m${sequence}`)).all();
      push('messages-created', { sessionId, message: message(row) });
    },
    readPositions: () => ledger.load(),
    acknowledgedPositions: () => ledger.loadAcknowledged(),
    dispose() {
      raw.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
