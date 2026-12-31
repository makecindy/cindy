import syncFs, { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { sessions, messages } from '../localDb/schema';
import * as schema from '../localDb/schema';
import { createDbClientForHandle } from '../localDb/client/createDbClientForHandle';
import { createDbClient, type DbClient } from '../localDb/client/DbClient';
import type { CurrentDbClientSnapshot } from '../localDb/client/current';
import { createDbTransportError, DB_TRANSPORT_OUTCOME_UNKNOWN } from '../localDb/client/DbTransport';
import { buildDbWorkerBundle } from '../localDb/__tests__/dbWorkerTestUtils';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CodexResumePreparationBlockedError } from '@cindy/maker-core';
import { providerShareGuestPeer, providerShareHostPeer, sharedTaskGuestPeer } from '@cindy/device-link';
import { createRemoteAgentHost } from '../remote-agent/host/runHost';
import { RemoteAgentPoller, RemoteAgentRunClient } from '../remote-agent/controller/runClient';
import { CODEX_RESUME_NOT_READY_WIRE_MESSAGE } from '@cindy/maker-shared/agent-input-projection';
import { projectSessionContextWindow } from '../../shared/sessionContextWindow';
import { computeForkSourceMessagesDigest } from '../localDb/forkRecoverySnapshot.js';
import { findPendingAgentHandoff } from '../localDb/agentHandoffPendingQueries.js';
import { readReplayHistoryPage } from '../localDb/agentHandoffHistory.js';
import { commitContextRebuildWithPorts } from '../localDb/contextRebuildPersistence.js';
import { planMessageDelete } from '../localDb/worker/opHandlers/messageDeletePlan.js';
import { UI_ACTION_TRIGGER_PREFIX } from '../../shared/interruptedTurn.js';
import { writeMessageRow } from '../localDb/messageWrite.js';
import { messageToCamel, serializeMessageContent } from '../localDb/mapper.js';
import { admitTaskAction } from '../maker-ipc/taskActionAuthorization.js';
import { configureUserDataDir } from '../userDataPath.js';
import { configureOwnerContext, ownerScopedPath } from '../ownerContext.js';
import { runDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { setSessionRouteLockImplementation } from '../localDb/sessionRouteLock.js';
import { markAppContentWindow } from '../windowFocusClassifier.js';
import { acquireSendToSessionLock, withSendToSessionLock } from '../maker-ipc/sendToSessionLock.js';
import { extractIpcError } from '../../shared/ipcError.js';
import type { ForkRequest, ForkTarget } from '@cindy/maker-shared/fork-request';
import {
  pruneSessionContextWindowBudget,
  readSessionContextWindowBudget,
  writeSessionContextWindowBudget,
} from '../maker-host/session-context-budget-store.js';

function forkedSessionIdFromTx(): string {
  const call = txCalls.find((c) => c.name === 'fork.session');
  if (!call) throw new Error('no fork.session tx call recorded');
  return (call.args as { newSession: { id: string } }).newSession.id;
}

function forkRecoveryContentFromTx(): Record<string, unknown> {
  const args = txCalls.find(call => call.name === 'fork.session')?.args as { recoveryMarker?: { content: string } };
  if (!args?.recoveryMarker) throw new Error('no atomic fork recovery marker recorded');
  return JSON.parse(args.recoveryMarker.content);
}
import { MAKER_INVOKE } from '../maker-ipc/channels.js';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PLUGIN_PROVIDER = 'acp-plugin:dsh-acp:dsh';

const { ipcHandlers, sessionCreatedMock, readBoundClaudeConfigDirMock, fromWebContentsMock } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  sessionCreatedMock: vi.fn(),
  readBoundClaudeConfigDirMock: vi.fn<(_sdkSessionId: string) => string | undefined>(),
  fromWebContentsMock: vi.fn(),
}));
vi.mock('../subscription-accounts/store.js', () => ({
  readBoundClaudeConfigDir: readBoundClaudeConfigDirMock,
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => Promise<unknown>,
    ) => {
      ipcHandlers.set(channel, handler);
    },
  },
  BrowserWindow: { fromWebContents: fromWebContentsMock, getAllWindows: () => [] },
  app: {
    getPath: (name: string) => (
      name === 'userData' || name === 'temp' ? userDataDirRef.current : `/tmp/cindy-fork-test/${name}`
    ),
  },
}));
vi.mock('../localDb/ipc/sessionCreatedBroadcast.js', () => ({
  emitSessionCreated: sessionCreatedMock,
}));

const forkSdkSessionMock = vi.fn();
const remoteInvokeMock = vi.fn();
vi.mock('../device-link/index.js', () => ({
  remoteBackgroundInvoke: (...args: unknown[]) => remoteInvokeMock(...args),
  openRemoteLink: async () => undefined,
  getRemoteLinkCloseEpoch: () => 0,
  isPeerRestarting: () => false,
  wasPeerRecentlyRestarted: () => false,
  notePeerRestartAuthorized: () => {},
  onPeerRestartRecovered: () => () => {},
}));
vi.mock('../device-link/providerShareCrossRegion.js', () => ({
  isCrossRegionProviderShareTarget: () => false,
  renewCrossRegionProviderShareLink: async () => undefined,
}));
vi.mock('../device-link/providerShareGuest.js', () => ({
  parseProviderShareAgentDeviceId: (device: string) => device.startsWith('share:') ? device.slice(6) : null,
  findReceivedShare: () => undefined,
  providerShareAccessEpoch: () => 0,
  getConfirmedReceivedShareIds: () => null,
  isReceivedShareExplicitlyLeft: () => false,
}));
vi.mock('../clientEndpointsService.js', () => ({
  getClientEndpoint: () => 'https://device-link.example.invalid',
}));
vi.mock('../maker-host/index.js', () => ({
  getMaker: () => ({
    forkSdkSession: forkSdkSessionMock,
  }),
}));

const inferProviderIdForModelMock = vi.fn();
const handoffWindow = vi.hoisted(() => ({ calls: [] as unknown[][], next: null as number | null }));
vi.mock('../maker-host/model-context-settings.js', () => ({
  resolveDesktopHandoffWindow: async (...args: unknown[]) => { handoffWindow.calls.push(args); return handoffWindow.next; },
}));
vi.mock('../maker-host/provider-route.js', () => ({
  inferProviderIdForModel: inferProviderIdForModelMock,
}));

type SelectStep = unknown[] | Error;
const selectQueue: SelectStep[] = [];
let messageDb: ReturnType<typeof drizzle> | null = null;
let snapshotClient: DbClient | null = null;
let dbSnapshot: CurrentDbClientSnapshot | null = null;
const txCalls: Array<{ name: string; args: unknown }> = [];

type SelectChain = Record<string, unknown> & {
  then: (resolve: (v: unknown) => unknown) => Promise<unknown>;
};

function makeChain(rows: unknown[]) {
  const chain = {} as SelectChain;
  const passthrough = ['from', 'where', 'orderBy', 'limit', 'leftJoin', 'groupBy'];
  for (const k of passthrough) chain[k] = vi.fn(() => chain);
  chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(rows).then(resolve);
  return chain;
}

const fakeDb = {
  select: vi.fn((projection?: Record<string, unknown>) => {
    if (messageDb && projection && Object.keys(projection).length <= 5) return messageDb.select(projection as never);
    const next = selectQueue.shift() ?? [];
    if (next instanceof Error) throw next;
    return makeChain(next);
  }),
};

const txMock = vi.fn((name: string, args: unknown) => {
  txCalls.push({ name, args });
  return Promise.resolve({});
});
const queryOneMock = vi.fn(async () => null as Record<string, unknown> | null);
const queryMock = vi.fn(async () => [] as Array<{ role: string; content: string }>);

const commitContextRebuildMock = vi.fn<typeof import('../localDb/ipc/messages.js').commitContextRebuild>(async () => ({ updatedAt: Date.now() }));
const createMessageMock = vi.fn<typeof import('../localDb/ipc/messages.js').createMessage>();
vi.mock('../localDb/ipc/messages.js', () => ({
  commitContextRebuild: commitContextRebuildMock as never,
  createMessage: createMessageMock as never,
}));

vi.mock('../localDb/client/current', async importOriginal => ({
  ...await importOriginal<typeof import('../localDb/client/current')>(),
  getCurrentDbClientSnapshot: () => dbSnapshot,
  getDbClient: () => snapshotClient ?? ({
    drizzle: fakeDb,
    tx: txMock,
    queryOne: queryOneMock,
    query: queryMock,
  }),
}));

const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalXdtUserDataDir = process.env.XDT_USER_DATA_DIR;
const tempDirs: string[] = [];
const userDataDirRef: { current: string } = { current: '' };

const { forkSessionAtMessage, createSideChat, listSideChats, forkSessionStripEncrypted } =
  await import('../maker-orchestration/fork.desktop');
const { runForkRequest, configureForkTargetAdmission } = await import('../maker-orchestration/fork-request');

beforeEach(async () => {
  readBoundClaudeConfigDirMock.mockReset();
  ipcHandlers.clear();
  sessionCreatedMock.mockClear();
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  if (originalXdtUserDataDir === undefined) delete process.env.XDT_USER_DATA_DIR;
  else process.env.XDT_USER_DATA_DIR = originalXdtUserDataDir;
  selectQueue.length = 0;
  txCalls.length = 0;
  userDataDirRef.current = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-fork-userdata-'));
  tempDirs.push(userDataDirRef.current);
  configureUserDataDir(userDataDirRef.current);
  configureOwnerContext({ read: () => ({ dataOwnerId: 'fixture-owner', generation: 1, boundaryPending: false }),
    fallbackBaseDir: () => userDataDirRef.current });
  txMock.mockClear();
  queryOneMock.mockReset();
  queryOneMock.mockResolvedValue(null);
  queryMock.mockReset();
  queryMock.mockResolvedValue([]);
  commitContextRebuildMock.mockReset();
  createMessageMock.mockReset();
  forkSdkSessionMock.mockReset();
  remoteInvokeMock.mockReset();
  inferProviderIdForModelMock.mockReset();
  inferProviderIdForModelMock.mockReturnValue(null);
  forkSdkSessionMock.mockResolvedValue({
    newSdkSessionId: 'sdk-new-session-uuid',
    uuidMap: new Map<string, string>(),
  });
});

afterEach(async () => {
  if (vi.isMockFunction(os.homedir)) vi.mocked(os.homedir).mockRestore();
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  if (originalXdtUserDataDir === undefined) delete process.env.XDT_USER_DATA_DIR;
  else process.env.XDT_USER_DATA_DIR = originalXdtUserDataDir;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function makeSourceRow(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'src-session',
    title: 'Project A',
    workingDir: '/work',
    model: 'claude-sonnet-4-6',
    providerId: 'xd',
    effort: 'high',
    permissionMode: 'ask',
    status: 'active',
    sdkSessionId: 'sdk-uuid-source',
    totalTokenUsage: 100,
    totalCostUsd: 0.5,
    contextTokens: 200,
    contextWindow: 200000,
    fastMode: false,
    codexHistoryHasProductPrompt: true,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: 1000,
    agentKind: 'cc',
    parentSessionId: null,
    forkedAtMessageId: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...over,
  };
}

function makeMessageRow(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'msg-id',
    clientId: 'client-id',
    sessionId: 'src-session',
    role: 'user',
    content: '"hello"',
    toolUseId: null,
    agentMeta: null,
    agentKind: null,
    createdAt: 1500,
    rowid: 1,
    ...over,
  };
}

async function writeClaudeJsonl(
  sdkSessionId: string,
  workingDir: string,
  lines: unknown[],
): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-claude-anchor-'));
  tempDirs.push(root);
  process.env.CLAUDE_CONFIG_DIR = root;
  return writeClaudeJsonlInConfigDir(root, sdkSessionId, workingDir, lines);
}

async function writeClaudeJsonlInConfigDir(
  configDir: string,
  sdkSessionId: string,
  workingDir: string,
  lines: unknown[],
): Promise<string> {
  const projectDir = path.join(configDir, 'projects', workingDir.replace(/[^a-zA-Z0-9]/g, '-'));
  await fs.mkdir(projectDir, { recursive: true });
  const filePath = path.join(projectDir, `${sdkSessionId}.jsonl`);
  await fs.writeFile(filePath, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return filePath;
}

async function withForkReceiptDb(
  operation: (db: ReturnType<typeof drizzle>) => Promise<void>,
  ...additionalTables: SQLiteTable[]
) {
  const sqlite = new Database(':memory:');
  configureOwnerContext({ read: () => ({ dataOwnerId: 'fixture-owner', generation: 1, boundaryPending: false }),
    fallbackBaseDir: () => userDataDirRef.current });
  try {
    for (const table of [sessions, messages, ...additionalTables]) {
      const config = getTableConfig(table);
      sqlite.exec(`CREATE TABLE "${config.name}" (${config.columns.map(column =>
        `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
    }
    const db = drizzle(sqlite, { schema });
    db.insert(sessions).values({ id: 'src-session', title: 'Fork fixture', workingDir: '/fixture-work',
      sdkSessionId: 'native-source', agentKind: 'pi', agentDeviceId: null,
      model: 'source-model', providerId: 'source-provider', createdAt: 1, updatedAt: 1 }).run();
    db.insert(messages).values([
      { id: 'q', clientId: 'q', sessionId: 'src-session', role: 'user', content: '"question"', createdAt: 100 },
      { id: 'a', clientId: 'a', sessionId: 'src-session', role: 'assistant', content: '"answer"', createdAt: 101 },
      { id: 'next', clientId: 'next', sessionId: 'src-session', role: 'user', content: '"excluded turn"', createdAt: 200 },
    ]).run();
    snapshotClient = createDbClientForHandle({ db: sqlite, drizzle: db });
    dbSnapshot = { client: snapshotClient, userId: 'fixture-owner', clientEpoch: 1 };
    configureForkTargetAdmission(async target => target);
    await operation(db);
  } finally {
    dbSnapshot = null;
    await snapshotClient?.dispose(); snapshotClient = null; sqlite.close();
    configureOwnerContext({ read: () => ({ dataOwnerId: null, generation: 0, boundaryPending: false }),
      fallbackBaseDir: () => userDataDirRef.current });
  }
}

const receiptRequest = (target?: ForkTarget): ForkRequest => ({ version: 1, action: 'create', requestId: randomUUID(),
  sourceSessionId: 'src-session', messageClientId: 'a', ...(target ? { target } : {}) });

describe('side chat IPC after rebuilding task history', () => {
  const sessionId = 'src-session';

  beforeEach(async () => {
    const { registerMakerForkIpc } = await import('../maker-ipc/fork.js');
    registerMakerForkIpc();
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');
    vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    fromWebContentsMock.mockReset();
  });

  function openSideChat(parentSessionId: string, childId: string) {
    const frame = { url: 'http://localhost:5173/', parent: null };
    const window = { isDestroyed: () => false };
    markAppContentWindow(window as unknown as Electron.BrowserWindow);
    fromWebContentsMock.mockReturnValue(window);
    return ipcHandlers.get(MAKER_INVOKE.SIDE_CHAT)!(
      { sender: { mainFrame: frame }, senderFrame: frame }, { parentSessionId, childId },
    );
  }

  async function expectFollowUpHistory(
    db: ReturnType<typeof drizzle>, parentSessionId: string, included: string[], excluded: string[] = [],
  ) {
    const childId = randomUUID();
    await expect(openSideChat(parentSessionId, childId)).resolves.toMatchObject({
      id: childId, source: 'side-chat', parentSessionId,
    });
    const rows = db.select().from(messages).where(eq(messages.sessionId, childId)).all();
    const visible = rows.filter(row => row.rewindAt === null).map(row => row.content);
    const handoff = await findPendingAgentHandoff(childId);
    for (const text of included) {
      expect(visible).toContain(JSON.stringify(text));
      expect(handoff).toContain(text);
    }
    for (const text of excluded) {
      expect(visible).not.toContain(JSON.stringify(text));
      expect(handoff).not.toContain(text);
    }
  }

  async function deleteParentMessage(db: ReturnType<typeof drizzle>, clientId: string, replyContent = 'deleted reply') {
    db.update(sessions).set({ agentKind: 'acp', providerId: PLUGIN_PROVIDER, sdkSessionId: null,
      activeTurnStartedAt: 200, lastTurnEndedAt: 220 }).where(eq(sessions.id, sessionId)).run();
    db.insert(messages).values({
      id: 'a2', clientId: 'a2', sessionId, role: 'assistant', content: JSON.stringify(replyContent), createdAt: 210,
    }).run();
    vi.setSystemTime(250);
    await expect(deleteMessage(db, sessionId, clientId)).resolves.toMatchObject({ clientIds: [clientId] });
  }

  async function deleteMessage(db: ReturnType<typeof drizzle>, sessionId: string, clientId: string) {
    const { performMessageDeletion } = await import('../maker-ipc/messageDeleteHandler.js');
    const { getMessageDeletionTarget, commitMessageDeletion } =
      await vi.importActual<typeof import('../localDb/ipc/messages.js')>('../localDb/ipc/messages.js');
    return performMessageDeletion({
      getSessionRow: async id => db.select().from(sessions).where(eq(sessions.id, id)).get() ?? null,
      getMessage: getMessageDeletionTarget,
      listMessagesForContext: readReplayHistoryPage,
      getLiveSession: () => undefined,
      hasBackgroundActivity: () => false,
      closeSession: async () => {},
      drainPersistQueue: async () => {},
      commitDeletion: commitMessageDeletion,
      setPendingHandoff: () => {},
      onCommitted: () => {},
      withCloseSuppressed: (_id, run) => run(),
      log: { info: () => {} },
    }, { sessionId, clientId });
  }

  async function rewindQuestion(editing: boolean, taskId = sessionId, clientId = 'next') {
    const { createRewindOrchestration } = await import('../maker-orchestration/rewind.js');
    const rewind = createRewindOrchestration({
      getMaker: () => ({ getSession: () => undefined, getSessionMeta: async () => null, closeSession: async () => {} }),
      resolveHandoffWindow: async () => null,
      setLastAssistantTranscriptUuid: () => {},
    });
    vi.setSystemTime(300);
    await rewind.commitRewindAtMessage(taskId, clientId, { requireLatestUser: editing, allowFileRestore: false });
  }

  it('opens a follow-up from the first ACP reply after deleting the second reply', async () => {
    await withForkReceiptDb(async db => {
      await deleteParentMessage(db, 'a2');
      await expectFollowUpHistory(db, sessionId, ['question', 'answer'], ['excluded turn', 'deleted reply']);
    }, schema.embeddingJobs, schema.mcpAppViewStates, schema.mediaRefs);
  });

  it('keeps the retained later reply when deleting the earlier reply from a side chat', async () => {
    await withForkReceiptDb(async db => {
      await deleteParentMessage(db, 'next', 'later reply');
      const childId = randomUUID();
      await expect(openSideChat(sessionId, childId)).resolves.toMatchObject({ forkedAtMessageId: 'a2' });
      const childRows = () => db.select().from(messages).where(eq(messages.sessionId, childId)).all();
      const firstReply = childRows().find(row => row.content === '"answer"')!;
      const laterReply = childRows().find(row => row.content === '"later reply"')!;
      const handoff = await findPendingAgentHandoff(childId);
      expect(handoff).toContain('later reply');
      expect(handoff).not.toContain('excluded turn');
      expect(childRows().some(row => row.content.includes('excluded turn'))).toBe(false);

      db.insert(messages).values([
        { id: 'child-question', clientId: 'child-question', sessionId: childId, role: 'user',
          content: '"child question"', createdAt: 260 },
        { id: 'child-reply', clientId: 'child-reply', sessionId: childId, role: 'assistant',
          content: '"child reply"', createdAt: 270 },
      ]).run();
      await rewindQuestion(true, childId, 'child-question');
      expect(childRows().find(row => row.id === 'child-reply')?.rewindAt).toBe(300);
      expect(childRows().find(row => row.id === firstReply.id)?.rewindAt).toBeNull();
      expect(childRows().find(row => row.id === laterReply.id)?.rewindAt).toBeNull();

      vi.setSystemTime(350);
      await expect(deleteMessage(db, childId, firstReply.clientId)).resolves.toMatchObject({
        clientIds: [firstReply.clientId],
      });
      expect(childRows().find(row => row.id === laterReply.id)).toMatchObject({ role: 'assistant', rewindAt: null });
      expect(childRows().some(row => row.content.includes('excluded turn'))).toBe(false);
      expect(db.select().from(messages).where(eq(messages.id, 'a')).get()).toMatchObject({ role: 'assistant', rewindAt: null });
    }, schema.embeddingJobs, schema.mcpAppViewStates, schema.mediaRefs);
  });

  it('forks the earlier ACP reply without the retained answer after deleting the second question', async () => {
    await withForkReceiptDb(async db => {
      await deleteParentMessage(db, 'next', 'later reply');
      const child = await forkSessionAtMessage(sessionId, 'a');
      expect(child).toMatchObject({ parentSessionId: sessionId, sdkSessionId: null });
      const rows = db.select().from(messages).where(eq(messages.sessionId, child.id))
        .orderBy(messages.createdAt, sql`rowid`).all();
      expect(rows.map(row => row.role)).toEqual(['user', 'assistant', 'context_rebuild', 'assistant']);
      expect(rows.slice(0, 2).map(row => JSON.parse(row.content))).toEqual(['question', 'answer']);
      expect(JSON.parse(rows[2].content)).toMatchObject({ reason: 'native-session-recovery', consumed: false });
      const handoff = await findPendingAgentHandoff(child.id);
      expect(handoff).toContain('question');
      expect(handoff).toContain('answer');
      expect(handoff).not.toContain('excluded turn');
      expect(handoff).not.toContain('later reply');
    }, schema.embeddingJobs, schema.mcpAppViewStates, schema.mediaRefs);
  });

  it('keeps ordinary fork database responses bounded when many later questions exist', async () => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: 'acp', providerId: PLUGIN_PROVIDER, sdkSessionId: null })
        .where(eq(sessions.id, sessionId)).run();
      db.insert(messages).values(Array.from({ length: 3000 }, (_, index) => ({
        id: `later-${index}`, clientId: `later-${index}`, sessionId, role: 'user' as const,
        content: JSON.stringify(`later question ${index}`), createdAt: 201 + index,
        agentMeta: JSON.stringify({ uuid: `later-${index}` }),
      }))).run();
      const reads: Array<{ rows: number; bytes: number }> = [];
      snapshotClient!.withMemberDatabase!(rawDb => {
        const sqlite = rawDb as unknown as {
          prepare: (...args: unknown[]) => { all: (...params: unknown[]) => unknown[] };
        };
        const prepare = sqlite.prepare.bind(sqlite);
        sqlite.prepare = (...args: unknown[]) => {
          const statement = prepare(...args);
          const all = statement.all.bind(statement);
          statement.all = (...params: unknown[]) => {
            const rows = all(...params);
            reads.push({ rows: rows.length, bytes: JSON.stringify(rows).length });
            return rows;
          };
          return statement;
        };
      });
      const child = await forkSessionAtMessage(sessionId, 'a');
      expect(child).toMatchObject({ parentSessionId: sessionId, sdkSessionId: null });
      const rows = db.select().from(messages).where(eq(messages.sessionId, child.id))
        .orderBy(messages.createdAt, sql`rowid`).all();
      expect(rows.map(row => row.role)).toEqual(['user', 'assistant', 'context_rebuild', 'assistant']);
      expect(reads.length).toBeGreaterThan(0);
      expect(Math.max(...reads.map(read => read.rows))).toBeLessThanOrEqual(4);
      expect(Math.max(...reads.map(read => read.bytes))).toBeLessThan(20_000);
    }, schema.embeddingJobs, schema.mcpAppViewStates, schema.mediaRefs);
  });

  it('rejects a historical fork when a deleted question tombstone lacks round evidence', async () => {
    await withForkReceiptDb(async db => {
      await deleteParentMessage(db, 'next', 'later reply');
      db.update(messages).set({ agentMeta: null }).where(eq(messages.role, 'message_tombstone')).run();
      await expect(forkSessionAtMessage(sessionId, 'a')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      expect(db.select().from(sessions).all()).toHaveLength(1);
    }, schema.embeddingJobs, schema.mcpAppViewStates, schema.mediaRefs);
  });

  it('rejects a side chat when a deleted question before the anchor lacks round evidence', async () => {
    await withForkReceiptDb(async db => {
      await deleteParentMessage(db, 'next', 'later reply');
      db.update(messages).set({ agentMeta: null }).where(eq(messages.id, 'next')).run();
      const hashTool = (tool: string) => createHash('sha256').update(tool).digest('hex');
      snapshotClient!.withMemberDatabase!(rawDb => {
        expect(() => planMessageDelete(rawDb, sessionId, 'a', hashTool, UI_ACTION_TRIGGER_PREFIX))
          .toThrow('Cannot establish deletion round');
      });

      await expect(openSideChat(sessionId, randomUUID())).rejects.toMatchObject({ code: 'FORK_UNSUPPORTED_HISTORY' });
      await expect(forkSessionAtMessage(sessionId, 'a2')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      expect(db.select().from(sessions).all()).toHaveLength(1);
    }, schema.embeddingJobs, schema.mcpAppViewStates, schema.mediaRefs);
  });

  it.each([
    ['head:1', { deleteEvidence: 1, messageId: 'tomb', head: 1, round: 'tomb', tool: null }],
    ['deleteEvidence:true', { deleteEvidence: true, messageId: 'tomb', head: true, round: 'tomb', tool: null }],
  ])('keeps the same-round tail when a tombstone has mismatched JSON types (%s)', async (_label, meta) => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: 'acp', providerId: PLUGIN_PROVIDER, sdkSessionId: null })
        .where(eq(sessions.id, sessionId)).run();
      db.insert(messages).values([
        { id: 'tomb', clientId: 'tomb', sessionId, role: 'message_tombstone', content: 'null',
          createdAt: 110, rewindAt: 150, agentMeta: JSON.stringify(meta) },
        { id: 'tail', clientId: 'tail', sessionId, role: 'assistant', content: JSON.stringify('same-round tail'),
          createdAt: 120 },
      ]).run();
      const child = await forkSessionAtMessage(sessionId, 'a');
      const rows = db.select().from(messages).where(eq(messages.sessionId, child.id))
        .orderBy(messages.createdAt, sql`rowid`).all();
      const visible = rows.filter(row => row.rewindAt === null).map(row => row.content);
      expect(visible).toContain(JSON.stringify('question'));
      expect(visible).toContain(JSON.stringify('answer'));
      expect(visible).toContain(JSON.stringify('same-round tail'));
      expect(visible).not.toContain(JSON.stringify('excluded turn'));
      const handoff = await findPendingAgentHandoff(child.id);
      expect(handoff).toContain('same-round tail');
      expect(handoff).not.toContain('excluded turn');
    }, schema.embeddingJobs, schema.mcpAppViewStates, schema.mediaRefs);
  });

  it('forks the earlier ACP reply after deletion and rewind with a fresh history handoff', async () => {
    await withForkReceiptDb(async db => {
      await deleteParentMessage(db, 'a2');
      await rewindQuestion(false);
      const child = await forkSessionAtMessage(sessionId, 'a');
      expect(child).toMatchObject({ parentSessionId: sessionId, sdkSessionId: null });
      const rows = db.select().from(messages).where(eq(messages.sessionId, child.id))
        .orderBy(messages.createdAt, sql`rowid`).all();
      expect(rows.map(row => row.role)).toEqual(['user', 'assistant', 'context_rebuild', 'assistant']);
      expect(rows.slice(0, 2).map(row => JSON.parse(row.content))).toEqual(['question', 'answer']);
      expect(JSON.parse(rows[2].content)).toMatchObject({ reason: 'native-session-recovery', consumed: false });
      expect(JSON.parse(rows[3].agentMeta!)).toMatchObject({ contextRebuild: { reason: 'native-session-recovery' } });
    }, schema.embeddingJobs, schema.mcpAppViewStates, schema.mediaRefs);
  });

  it.each([null, 300])('rejects a historical fork across a device move (rewindAt=%s)', async rewindAt => {
    await withForkReceiptDb(async db => {
      await deleteParentMessage(db, 'a2');
      db.update(sessions).set({ agentDeviceId: 'device-b' }).where(eq(sessions.id, sessionId)).run();
      db.insert(messages).values({
        id: 'device-move', clientId: 'device-move', sessionId, role: 'agent_switch', createdAt: 260, rewindAt,
        content: JSON.stringify({ fromAgentKind: 'acp', toAgentKind: 'acp', fromAgentDeviceId: 'device-a' }),
      }).run();
      await expect(openSideChat(sessionId, randomUUID())).rejects.toMatchObject({ code: 'FORK_UNSUPPORTED_HISTORY' });
      await expect(forkSessionAtMessage(sessionId, 'a')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      expect(db.select().from(sessions).all()).toHaveLength(1);
    }, schema.embeddingJobs, schema.mcpAppViewStates, schema.mediaRefs);
  });

  it.each([
    { stage: 'after rewind', resent: false, turnEnded: false, hasReply: false },
    { stage: 'during an edited resend', resent: true, turnEnded: false, hasReply: true },
    { stage: 'after the edited resend ended without a reply', resent: true, turnEnded: true, hasReply: false },
    { stage: 'after the new reply completed', resent: true, turnEnded: true, hasReply: true },
  ])(
    'opens a follow-up from completed ACP history after deleting a reply ($stage)',
    async ({ resent, turnEnded, hasReply }) => {
      await withForkReceiptDb(async db => {
        await deleteParentMessage(db, 'a2');
        await rewindQuestion(resent);
        if (resent) {
          db.update(sessions).set({
            activeTurnStartedAt: 400,
            ...(turnEnded ? { lastTurnEndedAt: 420 } : {}),
          }).where(eq(sessions.id, sessionId)).run();
          db.insert(messages).values({
            id: 'u3', clientId: 'u3', sessionId, role: 'user', content: '"edited question"', createdAt: 400,
          }).run();
          if (hasReply) {
            db.insert(messages).values({
              id: 'a3', clientId: 'a3', sessionId, role: 'assistant', content: '"new reply"', createdAt: 410,
            }).run();
          }
          vi.setSystemTime(425);
        }
        const included = ['question', 'answer'];
        const excluded = ['excluded turn', 'deleted reply'];
        (turnEnded && hasReply ? included : excluded).push('edited question', 'new reply');
        await expectFollowUpHistory(db, sessionId, included, excluded);
      }, schema.embeddingJobs, schema.mcpAppViewStates, schema.mediaRefs);
    },
  );

  it.each([
    { hasReply: true, hasUnansweredInput: false },
    { hasReply: true, hasUnansweredInput: true },
    { hasReply: false, hasUnansweredInput: false },
  ])('anchors ACP handoff imports to completed replies ($hasReply, $hasUnansweredInput)', async ({
    hasReply, hasUnansweredInput,
  }) => {
    const { createMessageSink, writeImportCards, runImportTx } = await import('../session-import/writer.js');
    const { buildImportHandoffMarker } = await import('../session-import/handoff.js');
    await withForkReceiptDb(async db => {
      const importedId = 'imported-session';
      db.run(sql`CREATE UNIQUE INDEX message_client ON messages(session_id, client_id)`);
      await runImportTx({
        action: 'begin', now: 200,
        session: { id: importedId, title: 'Imported conversation', workingDir: '/fixture-work',
          workspaceKind: 'project', model: 'source-model', providerId: PLUGIN_PROVIDER, effort: 'high',
          permissionMode: 'auto', status: 'active', tokensUsed: 0, userSendAt: 100, agentKind: 'acp',
          createdAt: 100, updatedAt: 101 },
        record: { source: 'gemini', sourceSessionId: 'gemini-session', fingerprint: null, version: null,
          mode: 'handoff', originalCwd: null, requestId: null },
      });
      const sink = createMessageSink({ sessionId: importedId, agentKind: null });
      await sink.push({ key: 'user', role: 'user', content: 'imported question', createdAt: 100 });
      if (hasReply) await sink.push({ key: 'assistant', role: 'assistant', content: 'imported reply', createdAt: 101 });
      if (hasUnansweredInput) {
        await sink.push({ key: 'unanswered', role: 'user', content: 'unanswered input', createdAt: 102 });
      }
      await sink.flush();
      await writeImportCards({
        sessionId: importedId, agentKind: null, firstCreatedAt: sink.firstCreatedAt, lastCreatedAt: sink.lastCreatedAt,
        meta: { source: 'gemini', sourceLabel: 'Gemini CLI', importedAt: 200, originalCwd: null, mode: 'handoff', harness: 'acp' },
      });
      const marker = await buildImportHandoffMarker({ sessionId: importedId, fromLabel: 'Gemini CLI', toHarness: 'acp' });
      await runImportTx({ action: 'commit', sessionId: importedId, now: 201, status: 'ready', mode: 'handoff', issue: null,
        unhide: true, sessionPatch: { sdkSessionId: null, onlyIfHidden: true }, marker });
      if (hasReply) {
        await expectFollowUpHistory(db, importedId, ['imported question', 'imported reply'], ['unanswered input']);
      } else {
        await expect(openSideChat(importedId, randomUUID())).rejects.toMatchObject({ code: 'NO_PRIOR_ASSISTANT' });
        expect(db.select().from(sessions).where(eq(sessions.parentSessionId, importedId)).all()).toHaveLength(0);
      }
    }, schema.sessionImports);
  });

  it('opens a follow-up immediately after automatic rotation of a companion main chat', async () => {
    const { rotateOversizedBotCanonicalSessions, DEFAULT_BOT_CANONICAL_ROTATION_POLICY } =
      await import('../localDb/ipc/botCanonicalRotationCore.js');
    const { createAgentHandoffPendingRegistry } = await import('../maker-ipc/agentHandoff.js');
    await withForkReceiptDb(async db => {
      db.delete(messages).where(eq(messages.id, 'next')).run();
      db.update(sessions).set({ source: 'bot', lastTurnEndedAt: 110 }).where(eq(sessions.id, sessionId)).run();
      db.insert(schema.botProfiles).values({
        id: 'bot', displayName: 'Companion', canonicalSessionId: sessionId, createdAt: 1, updatedAt: 1,
      }).run();
      db.insert(schema.botSessionLinks).values({
        id: 'link', botId: 'bot', sessionId, role: 'canonical', createdAt: 1,
      }).run();
      vi.setSystemTime(200);
      const rotated = await rotateOversizedBotCanonicalSessions({
        client: dbSnapshot!.client, assertCurrent: () => {}, closeSession: async () => {},
        pendingHandoff: createAgentHandoffPendingRegistry(findPendingAgentHandoff),
        policy: { ...DEFAULT_BOT_CANONICAL_ROTATION_POLICY, hardMessages: 2 },
      });
      expect(rotated).toMatchObject([{ sessionId }]);
      await expectFollowUpHistory(db, sessionId, ['question', 'answer']);
    }, schema.botProfiles, schema.botSessionLinks);
  });
});

describe('recoverable fork requests', () => {
  it.each(['owners', 'owner', 'requests'])('refuses fork receipts under a linked %s directory', async level => {
    await withForkReceiptDb(async db => {
      const requests = ownerScopedPath('fork-requests');
      const owner = path.dirname(requests);
      const link = level === 'owners' ? path.dirname(owner) : level === 'owner' ? owner : requests;
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-fork-external-'));
      tempDirs.push(outside);
      const destination = path.join(outside, path.relative(link, requests));
      await fs.mkdir(destination, { recursive: true });
      await fs.mkdir(path.dirname(link), { recursive: true });
      await fs.symlink(outside, link, 'junction');
      const request = receiptRequest();
      await expect(runForkRequest({ ...request, action: 'status' })).rejects.toThrow('Invalid history directory');
      await expect(runForkRequest(request)).rejects.toThrow('Invalid history directory');
      expect(await fs.readdir(destination)).toEqual([]);
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
      expect(db.select().from(sessions).all()).toHaveLength(1);
    });
  });

  it.each(['owners', 'owner', 'requests'])('rejects a pre-existing history directory link at %s', async level => {
    await withForkReceiptDb(async () => {
      const requests = ownerScopedPath('side-chat-requests');
      const owner = path.dirname(requests);
      const link = level === 'owners' ? path.dirname(owner) : level === 'owner' ? owner : requests;
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-fork-external-'));
      tempDirs.push(outside);
      const destination = path.join(outside, path.relative(link, requests));
      await fs.mkdir(destination, { recursive: true });
      await fs.mkdir(path.dirname(link), { recursive: true });
      await fs.symlink(outside, link, 'junction');
      const result = await createSideChat('src-session', randomUUID()).catch(error => error);
      expect(await fs.readdir(destination)).toEqual([]);
      expect(result).toMatchObject({ message: 'Invalid history directory' });
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
    });
  });

  it.each(['claim', 'source'])('cleans an incomplete %s reservation and retries the mobile ID after ENOSPC', async extension => {
    await withForkReceiptDb(async db => {
      const directory = ownerScopedPath('side-chat-requests');
      const childId = randomUUID();
      const failure = Object.assign(new Error('no space for reservation'), { code: 'ENOSPC' });
      const sync = syncFs.fsyncSync;
      let injected = false;
      const fault = vi.spyOn(syncFs, 'fsyncSync').mockImplementation(fd => {
        const file = syncFs.readdirSync(directory).find(entry => entry.endsWith('.' + extension));
        if (!injected && file && syncFs.statSync(path.join(directory, file), { bigint: true }).ino === syncFs.fstatSync(fd, { bigint: true }).ino) {
          injected = true;
          throw failure;
        }
        sync(fd);
      });
      try {
        await expect(createSideChat('src-session', childId)).rejects.toBe(failure);
      } finally { fault.mockRestore(); }
      expect(injected).toBe(true);
      expect(await fs.readdir(directory)).toEqual([]);
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
      expect(db.select().from(sessions).where(eq(sessions.id, childId)).all()).toHaveLength(0);
      await expect(createSideChat('src-session', childId)).resolves.toMatchObject({ id: childId });
      expect(forkSdkSessionMock).toHaveBeenCalledTimes(1);
    });
  });

  it('retries the same mobile child after a definite local fork failure and keeps its parent binding', async () => {
    await withForkReceiptDb(async db => {
      const childId = randomUUID();
      const [source] = db.select().from(sessions).all();
      db.insert(sessions).values({ ...source, id: 'other' }).run();
      db.insert(messages).values({ id: 'other-a', sessionId: 'other', clientId: 'other-reply',
        role: 'assistant', content: '"answer"', createdAt: 101 }).run();
      forkSdkSessionMock.mockRejectedValueOnce(new Error('pi fork: session load failed: unavailable'));
      await expect(createSideChat('src-session', childId)).rejects.toThrow('session load failed');
      expect(db.select().from(sessions).where(eq(sessions.id, childId)).all()).toHaveLength(0);
      await expect(createSideChat('other', childId)).rejects.toThrow('creation request');
      expect(forkSdkSessionMock).toHaveBeenCalledTimes(1);
      await expect(createSideChat('src-session', childId)).resolves.toMatchObject({ id: childId, parentSessionId: 'src-session' });
      expect(forkSdkSessionMock).toHaveBeenCalledTimes(2);
      expect(db.select().from(sessions).where(eq(sessions.id, childId)).all()).toHaveLength(1);
    });
  });

  it.each([
    'pi get_tree failed: RPC response exceeded 16 MiB and was discarded.',
    'pi fork target unavailable (drop=3, userMessages=2)',
  ])('retries the same mobile child after a pre-write Pi fork failure (%s)', async (message) => {
    await withForkReceiptDb(async db => {
      const childId = randomUUID();
      forkSdkSessionMock.mockRejectedValueOnce(new Error(message));
      await expect(createSideChat('src-session', childId)).rejects.toThrow(message);
      expect(db.select().from(sessions).where(eq(sessions.id, childId)).all()).toHaveLength(0);
      await expect(createSideChat('src-session', childId)).resolves.toMatchObject({ id: childId, parentSessionId: 'src-session' });
      expect(forkSdkSessionMock).toHaveBeenCalledTimes(2);
    });
  });

  it.each(['pi', 'codex'] as const)(
    'counts each queued turn batch once when computing tailTurnsToDrop for %s forks',
    async (agentKind) => {
      await withForkReceiptDb(async db => {
        db.update(sessions).set({ agentKind }).where(eq(sessions.id, 'src-session')).run();
        db.delete(messages).where(eq(messages.id, 'next')).run();
        db.insert(messages).values([
          {
            id: 'b1-head',
            clientId: 'b1-head',
            sessionId: 'src-session',
            role: 'user',
            content: '"batch 1 item 1"',
            agentMeta: JSON.stringify({ queuedBatchHeadClientId: 'b1-head' }),
            createdAt: 200,
          },
          {
            id: 'b1-m2',
            clientId: 'b1-m2',
            sessionId: 'src-session',
            role: 'user',
            content: '"batch 1 item 2"',
            agentMeta: JSON.stringify({ queuedBatchHeadClientId: 'b1-head' }),
            createdAt: 201,
          },
          {
            id: 'b1-m3',
            clientId: 'b1-m3',
            sessionId: 'src-session',
            role: 'user',
            content: '"batch 1 item 3"',
            agentMeta: JSON.stringify({ queuedBatchHeadClientId: 'b1-head' }),
            createdAt: 202,
          },
          { id: 'b1-reply', clientId: 'b1-reply', sessionId: 'src-session', role: 'assistant', content: '"r1"', createdAt: 205 },
        ]).run();

        await forkSessionAtMessage('src-session', 'a');

        expect(forkSdkSessionMock).toHaveBeenCalledWith(
          agentKind,
          expect.objectContaining({ tailTurnsToDrop: 1 }),
        );
      });

      forkSdkSessionMock.mockClear();

      await withForkReceiptDb(async db => {
        db.update(sessions).set({ agentKind }).where(eq(sessions.id, 'src-session')).run();
        db.delete(messages).where(eq(messages.id, 'next')).run();
        db.insert(messages).values([
          {
            id: 'b1-head',
            clientId: 'b1-head',
            sessionId: 'src-session',
            role: 'user',
            content: '"batch 1 item 1"',
            agentMeta: JSON.stringify({ queuedBatchHeadClientId: 'b1-head' }),
            createdAt: 200,
          },
          {
            id: 'b1-m2',
            clientId: 'b1-m2',
            sessionId: 'src-session',
            role: 'user',
            content: '"batch 1 item 2"',
            agentMeta: JSON.stringify({ queuedBatchHeadClientId: 'b1-head' }),
            createdAt: 201,
          },
          { id: 'b1-reply', clientId: 'b1-reply', sessionId: 'src-session', role: 'assistant', content: '"r1"', createdAt: 205 },
          {
            id: 'b2-head',
            clientId: 'b2-head',
            sessionId: 'src-session',
            role: 'user',
            content: '"batch 2 item 1"',
            agentMeta: JSON.stringify({ queuedBatchHeadClientId: 'b2-head' }),
            createdAt: 300,
          },
          {
            id: 'b2-m2',
            clientId: 'b2-m2',
            sessionId: 'src-session',
            role: 'user',
            content: '"batch 2 item 2"',
            agentMeta: JSON.stringify({ queuedBatchHeadClientId: 'b2-head' }),
            createdAt: 301,
          },
          {
            id: 'b2-m3',
            clientId: 'b2-m3',
            sessionId: 'src-session',
            role: 'user',
            content: '"batch 2 item 3"',
            agentMeta: JSON.stringify({ queuedBatchHeadClientId: 'b2-head' }),
            createdAt: 302,
          },
          { id: 'b2-reply', clientId: 'b2-reply', sessionId: 'src-session', role: 'assistant', content: '"r2"', createdAt: 305 },
          { id: 'plain-3', clientId: 'plain-3', sessionId: 'src-session', role: 'user', content: '"single turn"', createdAt: 400 },
        ]).run();

        await forkSessionAtMessage('src-session', 'a');

        expect(forkSdkSessionMock).toHaveBeenCalledWith(
          agentKind,
          expect.objectContaining({ tailTurnsToDrop: 3 }),
        );
      });

      forkSdkSessionMock.mockClear();

      await withForkReceiptDb(async db => {
        db.update(sessions).set({ agentKind }).where(eq(sessions.id, 'src-session')).run();
        db.delete(messages).where(eq(messages.id, 'next')).run();
        db.insert(messages).values([
          { id: 'plain-1', clientId: 'plain-1', sessionId: 'src-session', role: 'user', content: '"turn 2"', createdAt: 200 },
          { id: 'plain-2', clientId: 'plain-2', sessionId: 'src-session', role: 'user', content: '"turn 3"', createdAt: 300 },
          { id: 'plain-3', clientId: 'plain-3', sessionId: 'src-session', role: 'user', content: '"turn 4"', createdAt: 400 },
        ]).run();

        await forkSessionAtMessage('src-session', 'a');

        expect(forkSdkSessionMock).toHaveBeenCalledWith(
          agentKind,
          expect.objectContaining({ tailTurnsToDrop: 3 }),
        );
      });

      forkSdkSessionMock.mockClear();

      await withForkReceiptDb(async db => {
        db.update(sessions)
          .set({ agentKind: 'cc', sdkSessionId: 'cc-current' })
          .where(eq(sessions.id, 'src-session'))
          .run();
        db.delete(messages).where(eq(messages.id, 'next')).run();
        db.insert(messages).values([
          {
            id: 'b1-head',
            clientId: 'b1-head',
            sessionId: 'src-session',
            role: 'user',
            content: '"source batch 1"',
            agentMeta: JSON.stringify({ queuedBatchHeadClientId: 'b1-head' }),
            createdAt: 200,
          },
          {
            id: 'b1-m2',
            clientId: 'b1-m2',
            sessionId: 'src-session',
            role: 'user',
            content: '"source batch 2"',
            agentMeta: JSON.stringify({ queuedBatchHeadClientId: 'b1-head' }),
            createdAt: 201,
          },
          {
            id: 'switch-1',
            clientId: 'switch-1',
            sessionId: 'src-session',
            role: 'agent_switch',
            content: JSON.stringify({
              fromAgentKind: agentKind,
              toAgentKind: 'cc',
              fromSdkSessionId: 'native-source',
              fromModel: 'source-model',
              fromProviderId: 'source-provider',
            }),
            createdAt: 250,
          },
          {
            id: 'cc-b-head',
            clientId: 'cc-b-head',
            sessionId: 'src-session',
            role: 'user',
            content: '"other engine batch 1"',
            agentMeta: JSON.stringify({ queuedBatchHeadClientId: 'cc-b-head' }),
            createdAt: 300,
          },
          {
            id: 'cc-b-m2',
            clientId: 'cc-b-m2',
            sessionId: 'src-session',
            role: 'user',
            content: '"other engine batch 2"',
            agentMeta: JSON.stringify({ queuedBatchHeadClientId: 'cc-b-head' }),
            createdAt: 301,
          },
        ]).run();

        await forkSessionAtMessage('src-session', 'a');

        expect(forkSdkSessionMock).toHaveBeenCalledWith(
          agentKind,
          expect.objectContaining({ sourceSdkSessionId: 'native-source', tailTurnsToDrop: 1 }),
        );
      });
    },
  );

  it('keeps a child reserved when a native clone may already exist', async () => {
    await withForkReceiptDb(async () => {
      const childId = randomUUID();
      forkSdkSessionMock.mockRejectedValueOnce(new Error('pi fork: forked session file path unavailable'));
      await expect(createSideChat('src-session', childId)).rejects.toThrow('file path unavailable');
      await expect(createSideChat('src-session', childId)).rejects.toThrow('creation request');
      expect(forkSdkSessionMock).toHaveBeenCalledTimes(1);
    });
  });

  it('preserves a replacement claim when a failed local request tries to release its own', async () => {
    await withForkReceiptDb(async () => {
      const childId = randomUUID();
      const directory = ownerScopedPath('side-chat-requests');
      let file = '';
      forkSdkSessionMock.mockImplementationOnce(async () => {
        file = path.join(directory, (await fs.readdir(directory)).find(name => name.endsWith('.claim'))!);
        const claim = JSON.parse(await fs.readFile(file, 'utf8'));
        await fs.writeFile(file, JSON.stringify({ ...claim, claimId: 'replacement' }));
        throw new Error('pi fork: session load failed: unavailable');
      });
      await expect(createSideChat('src-session', childId)).rejects.toThrow('reservation changed');
      expect(JSON.parse(await fs.readFile(file, 'utf8')).claimId).toBe('replacement');
      await expect(createSideChat('src-session', childId)).rejects.toThrow('creation request');
      expect(forkSdkSessionMock).toHaveBeenCalledTimes(1);
    });
  });

  it('retries the same mobile side chat after shared source lookup fails before child allocation', async () => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentDeviceId: 'share:side-chat-share' }).run();
      const childId = randomUUID();
      remoteInvokeMock.mockResolvedValueOnce({ ok: false, error: { code: 'REMOTE_AGENT_UNAVAILABLE', message: 'unavailable' } })
        .mockImplementation(async (_device, _channel, [request]) => {
          if (request.op === 'direct-locate') return { ok: true, result: { deviceId: 'executor-m' } };
          if (request.op === 'allocate') return { ok: true, result: { deviceId: 'executor-m', generation: randomUUID() } };
          if (request.op === 'caps') return { ok: true, result: {
            version: 1, agents: [{ kind: 'pi', available: true }], maxRuns: 16, uploadChunkBytes: 1024,
            maxPayloadBytes: 2048, nativeFork: true, directGuestExecution: true,
          } };
          if (request.op === 'fork') return { ok: true, result: { newSdkSessionId: 'native-child', uuidMap: [] } };
          throw new Error('Unexpected operation ' + request.op);
        });
      await expect(createSideChat('src-session', childId)).rejects.toThrow();
      expect(remoteInvokeMock.mock.calls.map(([, , [request]]) => request.op)).toEqual(['direct-locate']);
      await expect(createSideChat('src-session', childId)).resolves.toMatchObject({ id: childId, parentSessionId: 'src-session' });
      expect(remoteInvokeMock.mock.calls.filter(([, , [request]]) => request.op === 'fork')).toHaveLength(1);
    });
  });

  it('retries a failed remote capability read but retains the child after a lost remote fork reply', async () => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentDeviceId: 'device-b' }).run();
      const childId = randomUUID();
      remoteInvokeMock.mockResolvedValueOnce({ ok: true, result: { version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 2048 } })
        .mockResolvedValueOnce({ ok: true, result: { version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 2048, nativeFork: true } })
        .mockResolvedValueOnce({ ok: false, error: { code: 'TIMEOUT', message: 'unknown outcome' } });
      await expect(createSideChat('src-session', childId)).rejects.toThrow('REMOTE_AGENT_PEER_TOO_OLD');
      await expect(createSideChat('src-session', childId)).rejects.toThrow(/unknown outcome|TIMEOUT/);
      await expect(createSideChat('src-session', childId)).rejects.toThrow('creation request');
      expect(remoteInvokeMock.mock.calls.map(([, , [request]]) => request.op)).toEqual(['caps', 'caps', 'fork']);
      expect(db.select().from(sessions).where(eq(sessions.id, childId)).all()).toHaveLength(0);
    });
  });

  it('refuses a persistent child in a process-private signed-out directory', async () => {
    await withForkReceiptDb(async () => {
      const fallback = path.join(userDataDirRef.current, 'signed-out', String(process.pid));
      configureOwnerContext({ read: () => ({ dataOwnerId: null, generation: 2, boundaryPending: false }),
        fallbackBaseDir: () => fallback });
      await expect(createSideChat('src-session', randomUUID())).rejects.toThrow('owner');
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
      await expect(fs.stat(fallback)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });


  it.each([
    ['initial receipt', 'fsync'], ['temporary update', 'fsync'],
    ['initial receipt', 'writer'], ['temporary update', 'writer'],
  ] as const)('rolls back the %s when %s fails after exclusive creation', async (phase, fault) => {
    await withForkReceiptDb(async db => {
      const directory = ownerScopedPath('fork-requests');
      const request = receiptRequest();
      const failure = Object.assign(new Error('no space for fork receipt'), { code: 'ENOSPC' });
      const openSync = syncFs.openSync;
      const fsyncSync = syncFs.fsyncSync;
      let failedFd: number | undefined;
      let readsUntilRevocation = 0;
      configureOwnerContext({
        read: () => {
          const generation = readsUntilRevocation > 0 && --readsUntilRevocation === 0 ? 2 : 1;
          return { dataOwnerId: 'fixture-owner', generation, boundaryPending: false };
        },
        fallbackBaseDir: () => userDataDirRef.current,
      });
      const open = vi.spyOn(syncFs, 'openSync').mockImplementation((destination, flags, mode) => {
        const fd = openSync(destination, flags, mode);
        if (failedFd === undefined && typeof destination === 'string' && path.dirname(destination) === directory
          && typeof flags === 'number' && (flags & syncFs.constants.O_EXCL) !== 0
          && destination.endsWith(phase === 'initial receipt' ? '.json' : '.tmp')) {
          failedFd = fd;
          if (fault === 'writer') readsUntilRevocation = 2;
        }
        return fd;
      });
      let syncFailed = false;
      const sync = vi.spyOn(syncFs, 'fsyncSync').mockImplementation(fd => {
        if (fault === 'fsync' && fd === failedFd && !syncFailed) {
          syncFailed = true;
          throw failure;
        }
        fsyncSync(fd);
      });
      syncBuiltinESMExports();
      try {
        const operation = runForkRequest(request);
        if (fault === 'fsync') await expect(operation).rejects.toBe(failure);
        else await expect(operation).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      } finally {
        sync.mockRestore();
        open.mockRestore();
        syncBuiltinESMExports();
      }
      expect(failedFd).toBeDefined();
      const entries = await fs.readdir(directory);
      if (phase === 'initial receipt') expect(entries).toEqual([]);
      else {
        expect(entries).toEqual([expect.stringMatching(/^[a-f0-9]{64}\.json$/)]);
        await expect(runForkRequest({ ...request, action: 'status' })).resolves.toEqual({ state: 'failed' });
      }
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
      expect(db.select().from(sessions).all()).toHaveLength(1);
      forkSdkSessionMock.mockResolvedValueOnce({ newSdkSessionId: 'native-child', uuidMap: new Map() });
      await expect(runForkRequest(request)).resolves.toMatchObject({ state: 'complete', outcome: 'native' });
      expect(forkSdkSessionMock).toHaveBeenCalledOnce();
      expect(db.select().from(sessions).all()).toHaveLength(2);
    });
  });

  it.each(['context_rebuild', 'agent_switch'] as const)('hands visible history to a chosen supplier despite a legacy %s', async role => {
    await withForkReceiptDb(async db => {
      db.insert(messages).values({ id: 'legacy', clientId: 'legacy', sessionId: 'src-session', role,
        content: '{}', createdAt: 150 }).run();
      if (role === 'agent_switch') {
        db.insert(messages).values({ id: 'later', clientId: 'later', sessionId: 'src-session', role: 'assistant',
          content: '"reply after switching engines"', createdAt: 175 }).run();
      }
      const request = receiptRequest({ agentKind: 'codex', model: 'chosen-model', providerId: 'chosen-provider', agentDeviceId: null });
      const result = await runForkRequest(request);
      expect(result).toMatchObject({ state: 'complete', outcome: 'history-handoff', session: {
        sdkSessionId: null, model: 'chosen-model', providerId: 'chosen-provider',
      } });
      const handoff = await findPendingAgentHandoff(result.session!.id);
      expect(handoff).toContain('question');
      expect(handoff).toContain('answer');
      expect(handoff).not.toContain('excluded turn');
      expect(handoff).not.toContain('reply after switching engines');
      expect((await runForkRequest(request)).session?.id).toBe(result.session?.id);
      expect(db.select().from(sessions).all()).toHaveLength(2);
      expect(remoteInvokeMock).not.toHaveBeenCalled();
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
    });
  });
  it.each([null, 'device-d', 'share:fixture'] as const)('hands an old offline segment to the explicit target %s', async device => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentDeviceId: 'device-c' }).run();
      db.insert(messages).values({ id: 'switch', clientId: 'switch', sessionId: 'src-session', role: 'agent_switch',
        content: JSON.stringify({ fromAgentKind: 'cc', toAgentKind: 'pi', fromAgentDeviceId: 'device-b',
          fromSdkSessionId: 'native-on-offline-b', fromModel: 'old-model', fromProviderId: 'old-provider' }), createdAt: 150 }).run();
      const request = receiptRequest({ agentKind: 'codex', model: 'chosen-model', providerId: 'chosen-provider', agentDeviceId: device });
      const result = await runForkRequest(request);
      expect(result).toMatchObject({ state: 'complete', outcome: 'history-handoff', session: {
        sdkSessionId: null, agentDeviceId: device, model: 'chosen-model', providerId: 'chosen-provider', workingDir: '/fixture-work',
      } });
      const handoff = await findPendingAgentHandoff(result.session!.id);
      expect(handoff).toContain('question'); expect(handoff).toContain('answer');
      expect(handoff).not.toContain('excluded turn'); expect(handoff).not.toContain('native-on-offline-b');
      expect(db.select().from(sessions).all()).toHaveLength(2);
      expect(remoteInvokeMock).not.toHaveBeenCalled(); expect(forkSdkSessionMock).not.toHaveBeenCalled();
      const recovered = await runForkRequest({ ...request, action: 'status' });
      expect(recovered.session?.id).toBe(result.session?.id);
      expect((await runForkRequest(request)).session?.id).toBe(result.session?.id);
      await expect(runForkRequest({ ...request, target: { ...request.target!, model: 'another-model' } })).rejects.toThrow('does not match');
    });
  });

  it('resolves a lost acknowledgement and duplicate click to the single reserved child', async () => {
    await withForkReceiptDb(async db => {
      let finish!: (value: unknown) => void;
      let started!: () => void;
      const nativeStarted = new Promise<void>(resolve => { started = resolve; });
      forkSdkSessionMock.mockImplementationOnce(() => { started(); return new Promise(resolve => { finish = resolve; }); });
      const request = receiptRequest();
      const first = runForkRequest(request);
      await nativeStarted;
      await expect(runForkRequest(request)).resolves.toMatchObject({ state: 'pending' });
      await expect(runForkRequest({ ...request, action: 'status' })).resolves.toMatchObject({ state: 'pending' });
      finish({ newSdkSessionId: 'native-child', uuidMap: new Map() });
      const completed = await first;
      expect(completed).toMatchObject({ state: 'complete', outcome: 'native' });
      const found = await runForkRequest({ ...request, action: 'status' });
      expect(found.session?.id).toBe(completed.session?.id);
      expect(db.select().from(sessions).all()).toHaveLength(2);
      expect(forkSdkSessionMock).toHaveBeenCalledTimes(1);
      await expect(runDeviceLinkInvokeContext({ channel: 'maker:fork', controllerDeviceId: 'different-caller' },
        () => runForkRequest({ ...request, action: 'status' }))).resolves.toEqual({ state: 'not-sent' });
    });
  });

  it('keeps the handoff outcome when its completion receipt is lost and the child later runs', async () => {
    await withForkReceiptDb(async db => {
      const rename = fs.rename.bind(fs);
      const write = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (String(to).includes('fork-requests')) {
          const record = JSON.parse(await fs.readFile(from, 'utf8'));
          if (record.phase === 'complete') throw new Error('lost completion receipt');
        }
        await rename(from, to);
      });
      try {
        const request = receiptRequest({ agentKind: 'pi', model: 'other-model', providerId: 'other-provider', agentDeviceId: null });
        const completed = await runForkRequest(request);
        expect(completed.state).toBe('complete');
        db.update(sessions).set({ sdkSessionId: 'first-turn-native-id' }).run();
        expect(await runForkRequest({ ...request, action: 'status' })).toMatchObject({
          state: 'complete', outcome: 'history-handoff', session: { id: completed.session!.id },
        });
      } finally { write.mockRestore(); }
    });
  });

  it.each([
    ['codex', () => new CodexResumePreparationBlockedError('resume not ready'), 'CODEX_FORK_STATE_UNAVAILABLE'],
    ['pi', () => new Error('pi rpc rejected'), undefined],
  ] as const)('marks definite local %s SDK failure as failed and lets a fresh request retry natively', async (agentKind, makeError, expectedCode) => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind }).run();
      forkSdkSessionMock
        .mockRejectedValueOnce(makeError())
        .mockResolvedValueOnce({ newSdkSessionId: 'native-retried', uuidMap: new Map() });
      const first = receiptRequest();
      if (expectedCode) {
        await expect(runForkRequest(first)).rejects.toMatchObject({
          code: expectedCode,
          message: CODEX_RESUME_NOT_READY_WIRE_MESSAGE,
        });
      } else {
        await expect(runForkRequest(first)).rejects.toThrow('pi rpc rejected');
      }
      await expect(runForkRequest({ ...first, action: 'status' })).resolves.toEqual({ state: 'failed' });
      expect(db.select().from(sessions).all()).toHaveLength(1);
      const second = receiptRequest();
      const retried = await runForkRequest(second);
      expect(retried).toMatchObject({ state: 'complete', outcome: 'native', session: { sdkSessionId: 'native-retried' } });
      expect(forkSdkSessionMock).toHaveBeenCalledTimes(2);
    });
  });

  it('preserves wire-serialized IPC error codes through v1 MAKER_INVOKE.FORK IPC', async () => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: 'codex' }).run();
      const { registerMakerForkIpc } = await import('../maker-ipc/fork.js');
      registerMakerForkIpc();
      const handler = ipcHandlers.get(MAKER_INVOKE.FORK)!;
      const invokeV1Failure = async (req = receiptRequest()): Promise<Error> => {
        try {
          await runDeviceLinkInvokeContext({ channel: MAKER_INVOKE.FORK, controllerDeviceId: 'phone' },
            () => handler({}, req));
        } catch (err) {
          expect(err).toBeInstanceOf(Error);
          return err as Error;
        }
        throw new Error('Expected v1 MAKER_INVOKE.FORK to reject');
      };

      forkSdkSessionMock.mockRejectedValueOnce(new CodexResumePreparationBlockedError('resume not ready'));
      const blockedErr = await invokeV1Failure();
      expect(extractIpcError(new Error(blockedErr.message))).toEqual({
        code: 'CODEX_FORK_STATE_UNAVAILABLE',
        message: CODEX_RESUME_NOT_READY_WIRE_MESSAGE,
      });

      forkSdkSessionMock.mockRejectedValueOnce(new Error('Codex fork thread-fork failed: session is archived'));
      const genericCodexErr = await invokeV1Failure();
      expect(extractIpcError(new Error(genericCodexErr.message))).toEqual({
        code: 'CODEX_FORK_STATE_UNAVAILABLE',
        message: 'Codex fork thread-fork failed: session is archived',
      });

      db.update(sessions).set({ sdkSessionId: null }).run();
      const neverRanErr = await invokeV1Failure();
      expect(extractIpcError(new Error(neverRanErr.message))).toEqual({
        code: 'SOURCE_NEVER_RAN',
        message: 'The native history is unavailable',
      });

      db.update(sessions).set({ agentKind: 'cc', sdkSessionId: 'cc-src' }).run();
      const noAssistantErr = await invokeV1Failure({ ...receiptRequest(), messageClientId: 'q' });
      expect(extractIpcError(new Error(noAssistantErr.message))).toEqual({
        code: 'NO_PRIOR_ASSISTANT',
        message: 'The native history is unavailable',
      });
    });
  });

  it('preserves an IPC-wrapped remote offline failure through the v1 fork handler', async () => {
    const { registerMakerForkIpc } = await import('../maker-ipc/fork');
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: 'codex', agentDeviceId: 'device-b', sdkSessionId: 'remote-source' }).run();
      remoteInvokeMock.mockResolvedValue({ ok: false, error: {
        code: 'IPC_ERROR', message: '[REMOTE_AGENT_OFFLINE] execution computer is offline',
      } });
      registerMakerForkIpc();
      const handler = ipcHandlers.get(MAKER_INVOKE.FORK)!;
      const request = receiptRequest();
      const failure = await runDeviceLinkInvokeContext({ channel: MAKER_INVOKE.FORK, controllerDeviceId: 'phone' },
        () => handler({}, request)).catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(extractIpcError(new Error((failure as Error).message))).toEqual({
        code: 'PRECONDITION_FAILED',
        message: expect.stringContaining('[SHARED_TASK_RECOVERY_offline]'),
      });
      expect(await runDeviceLinkInvokeContext({ channel: MAKER_INVOKE.FORK, controllerDeviceId: 'phone' },
        () => handler({}, { ...request, action: 'status' }))).toMatchObject({ state: 'failed' });
      expect(db.select().from(sessions).all()).toHaveLength(1);
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
      const recovered = await runDeviceLinkInvokeContext({ channel: MAKER_INVOKE.FORK, controllerDeviceId: 'phone' },
        () => handler({}, { ...request, requestId: randomUUID(), target: {
          agentKind: 'pi', model: 'chosen-model', providerId: 'chosen-provider', agentDeviceId: null,
        } }));
      expect(recovered).toMatchObject({ state: 'complete', outcome: 'history-handoff', session: {
        parentSessionId: 'src-session', agentKind: 'pi', model: 'chosen-model', agentDeviceId: null,
      } });
      expect(db.select().from(sessions).all()).toHaveLength(2);
      expect(db.select().from(sessions).where(eq(sessions.id, 'src-session')).get())
        .toMatchObject({ sdkSessionId: 'remote-source', agentDeviceId: 'device-b' });
    });
  });

  it('serializes archived Codex fork with the session route lock and checks live DB state before re-archiving', async () => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: 'codex', status: 'archived', sdkSessionId: 'codex-archived-1' }).run();
      let lockEntered!: () => void;
      const lockEnteredPromise = new Promise<void>((resolve) => { lockEntered = resolve; });
      setSessionRouteLockImplementation((sessionId, fn) => {
        if (sessionId === 'src-session') lockEntered();
        return withSendToSessionLock(sessionId, fn);
      });
      try {
        let restoreCheck: (() => boolean | Promise<boolean>) | undefined;
        forkSdkSessionMock.mockImplementationOnce(async (_kind: string, opts: { shouldRestoreArchivedSource?: () => boolean | Promise<boolean> }) => {
          restoreCheck = opts.shouldRestoreArchivedSource;
          return { newSdkSessionId: 'codex-fork-child', uuidMap: new Map() };
        });

        const releaseLock = await acquireSendToSessionLock('src-session');
        let settled = false;
        const pendingFork = runForkRequest(receiptRequest()).finally(() => { settled = true; });
        await lockEnteredPromise;
        await Promise.resolve();
        expect(forkSdkSessionMock).not.toHaveBeenCalled();
        expect(settled).toBe(false);

        releaseLock();
        const completed = await pendingFork;
        expect(completed).toMatchObject({ state: 'complete', outcome: 'native', session: { status: 'active', sdkSessionId: 'codex-fork-child' } });
        expect(restoreCheck).toBeTypeOf('function');
        await expect(restoreCheck!()).resolves.toBe(true);

        db.insert(sessions).values({
          id: 'active-sibling', title: 'Active Sibling', workingDir: '/fixture-work',
          model: 'model-1', providerId: 'provider-1', status: 'active',
          agentKind: 'codex', sdkSessionId: 'codex-archived-1', createdAt: 20, updatedAt: 20,
        }).run();
        await expect(restoreCheck!()).resolves.toBe(false);

        db.update(sessions).set({ status: 'archived' }).where(eq(sessions.id, 'active-sibling')).run();
        await expect(restoreCheck!()).resolves.toBe(true);

        db.update(sessions).set({ status: 'active' }).where(eq(sessions.id, 'src-session')).run();
        await expect(restoreCheck!()).resolves.toBe(false);

        let activeRestoreCheck: (() => boolean | Promise<boolean>) | undefined;
        forkSdkSessionMock.mockImplementationOnce(async (_kind: string, opts: { shouldRestoreArchivedSource?: () => boolean | Promise<boolean> }) => {
          activeRestoreCheck = opts.shouldRestoreArchivedSource;
          return { newSdkSessionId: 'codex-fork-active-child', uuidMap: new Map() };
        });
        const releaseActiveLock = await acquireSendToSessionLock('src-session');
        try {
          const activeResult = await runForkRequest(receiptRequest());
          expect(activeResult.state).toBe('complete');
          expect(activeRestoreCheck).toBeTypeOf('function');
          await expect(activeRestoreCheck!()).resolves.toBe(false);
          db.update(sessions).set({ status: 'archived' }).where(eq(sessions.id, 'src-session')).run();
          await expect(activeRestoreCheck!()).resolves.toBe(true);
        } finally {
          releaseActiveLock();
        }

        let stripRestoreCheck: (() => boolean | Promise<boolean>) | undefined;
        forkSdkSessionMock.mockImplementationOnce(async (_kind: string, opts: { shouldRestoreArchivedSource?: () => boolean | Promise<boolean> }) => {
          stripRestoreCheck = opts.shouldRestoreArchivedSource;
          return { newSdkSessionId: 'codex-strip-child', uuidMap: new Map() };
        });
        const stripChild = await forkSessionStripEncrypted('src-session');
        expect(stripChild.sdkSessionId).toBe('codex-strip-child');
        expect(stripRestoreCheck).toBeTypeOf('function');
        await expect(stripRestoreCheck!()).resolves.toBe(true);
      } finally {
        setSessionRouteLockImplementation(null);
      }
    });
  });

  it('does not disguise non-SDK IPC or lock errors as CODEX_FORK_STATE_UNAVAILABLE', async () => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: 'codex', status: 'archived', sdkSessionId: 'codex-err-1' }).run();
      const { createIpcError } = await import('../../shared/ipc-errors.js');
      const { registerMakerForkIpc } = await import('../maker-ipc/fork.js');
      registerMakerForkIpc();
      const handler = ipcHandlers.get(MAKER_INVOKE.FORK)!;

      setSessionRouteLockImplementation(async () => {
        throw createIpcError('PERMISSION_DENIED', 'route lock denied');
      });
      try {
        let caught: unknown;
        try {
          await runDeviceLinkInvokeContext({ channel: MAKER_INVOKE.FORK, controllerDeviceId: 'phone' },
            () => handler({}, receiptRequest()));
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        expect(extractIpcError(new Error((caught as Error).message))).toEqual({
          code: 'PERMISSION_DENIED',
          message: 'route lock denied',
        });

        await expect(forkSessionStripEncrypted('src-session')).rejects.toMatchObject({
          code: 'PERMISSION_DENIED',
          message: '[PERMISSION_DENIED] route lock denied',
        });
      } finally {
        setSessionRouteLockImplementation(null);
      }

      forkSdkSessionMock.mockRejectedValueOnce(createIpcError('OWNER_CHANGED', 'owner switched during fork'));
      let sdkCaught: unknown;
      try {
        await runDeviceLinkInvokeContext({ channel: MAKER_INVOKE.FORK, controllerDeviceId: 'phone' },
          () => handler({}, receiptRequest()));
      } catch (err) {
        sdkCaught = err;
      }
      expect(sdkCaught).toBeInstanceOf(Error);
      expect(extractIpcError(new Error((sdkCaught as Error).message))).toEqual({
        code: 'OWNER_CHANGED',
        message: 'owner switched during fork',
      });
    });
  });

  it('marks explicit remote fork rejection as failed instead of permanent unknown', async () => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: 'codex', agentDeviceId: 'device-b' }).run();
      let forkCalls = 0;
      remoteInvokeMock.mockImplementation(async (_device, _channel, [request]) => {
        if (request.op === 'caps') {
          return { ok: true, result: { version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 2048, nativeFork: true } };
        }
        forkCalls += 1;
        return forkCalls === 1
          ? { ok: false, error: { code: 'REMOTE_AGENT_FORK_FAILED', message: '[REMOTE_AGENT_FORK_FAILED] native fork failed' } }
          : { ok: true, result: { newSdkSessionId: 'remote-child', uuidMap: [] } };
      });
      const first = receiptRequest();
      await expect(runForkRequest(first)).rejects.toMatchObject({ code: 'REMOTE_AGENT_FORK_FAILED' });
      await expect(runForkRequest({ ...first, action: 'status' })).resolves.toEqual({ state: 'failed' });
      const second = receiptRequest();
      await expect(runForkRequest(second)).resolves.toMatchObject({ state: 'complete', outcome: 'native', session: { sdkSessionId: 'remote-child' } });
      expect(forkCalls).toBe(2);
    });
  });

  it('keeps an unknown remote native result after a transport timeout without resending the write', async () => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: 'codex', agentDeviceId: 'device-b' }).run();
      let forkCalls = 0;
      remoteInvokeMock.mockImplementation(async (_device, _channel, [request]) => {
        if (request.op === 'caps') {
          return { ok: true, result: { version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 2048, nativeFork: true } };
        }
        forkCalls += 1;
        return { ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'remote fork reply lost' } };
      });
      const request = receiptRequest();
      await expect(runForkRequest(request)).resolves.toEqual({ state: 'unknown' });
      await expect(runForkRequest(request)).resolves.toEqual({ state: 'unknown' });
      await expect(runForkRequest({ ...request, action: 'status' })).resolves.toEqual({ state: 'unknown' });
      expect(forkCalls).toBe(1);
      expect(db.select().from(sessions).all()).toHaveLength(1);
    });
  });

  it.each(['soft', 'hard'] as const)('reports NOT_FOUND when a completed child is later %s-deleted', async mode => {
    await withForkReceiptDb(async db => {
      const request = receiptRequest({ agentKind: 'pi', model: 'other-model', providerId: 'other-provider', agentDeviceId: null });
      const completed = await runForkRequest(request);
      expect(completed.state).toBe('complete');
      if (mode === 'soft') {
        db.update(sessions).set({ status: 'deleted' }).where(eq(sessions.id, completed.session!.id)).run();
      } else {
        db.delete(sessions).where(eq(sessions.id, completed.session!.id)).run();
      }
      await expect(runForkRequest({ ...request, action: 'status' })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: '[NOT_FOUND] Fork result is unavailable',
      });
    });
  });

  it('does not replay a history-handoff transaction whose acknowledgement is unknown', async () => {
    await withForkReceiptDb(async () => {
      const tx = vi.spyOn(snapshotClient!, 'tx').mockRejectedValueOnce(
        createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'transaction reply unavailable'));
      const request = receiptRequest({ agentKind: 'pi', model: 'other-model', providerId: 'other-provider', agentDeviceId: null });
      await expect(runForkRequest(request)).resolves.toEqual({ state: 'unknown' });
      await expect(runForkRequest(request)).resolves.toEqual({ state: 'unknown' });
      expect(tx).toHaveBeenCalledTimes(1);
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
    });
  });

  it.each(['denied', 'clear', 'rewind', 'account'] as const)('does not create a child after %s invalidates preparation', async failure => {
    await withForkReceiptDb(async db => {
      configureForkTargetAdmission(async target => {
        if (failure === 'denied') throw new Error('target permission denied');
        if (failure === 'account') configureOwnerContext({ read: () => ({ dataOwnerId: 'different-owner', generation: 2, boundaryPending: false }),
          fallbackBaseDir: () => userDataDirRef.current });
        if (failure === 'clear') db.update(sessions).set({ clearedAt: 500 }).run();
        if (failure === 'rewind') db.update(messages).set({ rewindAt: 500 }).run();
        return target;
      });
      await expect(runForkRequest(receiptRequest({ agentKind: 'pi', model: 'new-model', providerId: 'new-provider', agentDeviceId: null }))).rejects.toThrow();
      expect(db.select().from(sessions).all()).toHaveLength(1);
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
    });
  });
});

describe('disabled Cindy Make fork boundaries', () => {
  const cases = ['cindy-make', 'cindy-make-merge'].flatMap((source) =>
    [MAKER_INVOKE.FORK, MAKER_INVOKE.FORK_STRIP_ENCRYPTED].flatMap((channel) =>
      ['orchestration', 'legacy IPC'].map((entryPoint) => ({ source, channel, entryPoint })),
    ),
  );

  it.each(cases)(
    'rejects $source through $entryPoint $channel before reading history or creating a child',
    async ({ source, channel, entryPoint }) => {
      selectQueue.push(
        [makeSourceRow({ source, agentKind: 'codex' })],
        [makeMessageRow({ clientId: 'legacy-message' })],
      );
      const args =
        channel === MAKER_INVOKE.FORK
          ? ['src-session', 'legacy-message']
          : ['src-session'];
      let operation: Promise<unknown>;
      if (entryPoint === 'legacy IPC') {
        const { registerMakerForkIpc } = await import('../maker-ipc/fork.js');
        registerMakerForkIpc();
        operation = ipcHandlers.get(channel)!({}, ...args);
      } else {
        operation =
          channel === MAKER_INVOKE.FORK
            ? forkSessionAtMessage('src-session', 'legacy-message')
            : forkSessionStripEncrypted('src-session');
      }

      await expect(operation).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(selectQueue).toHaveLength(1);
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
      expect(txMock).not.toHaveBeenCalled();
      expect(queryOneMock).not.toHaveBeenCalled();
      expect(queryMock).not.toHaveBeenCalled();
      expect(createMessageMock).not.toHaveBeenCalled();
      expect(commitContextRebuildMock).not.toHaveBeenCalled();
      expect(sessionCreatedMock).not.toHaveBeenCalled();
    },
  );
});

describe('forkSessionAtMessage', () => {
  it.each([
    ['cc', 'success'], ['cc', 'context_rebuild'], ['cc', 'card'],
    ['pi', 'success'], ['acp', 'success'],
  ] as const)(
    'saves a recovery fork completely or not at all: %s / %s', async (agentKind, failure) => {
      const sqlite = new Database(':memory:');
      try {
        for (const table of [sessions, messages]) {
          const config = getTableConfig(table);
          sqlite.exec(`CREATE TABLE "${config.name}" (${config.columns.map(column =>
            `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`,
          ).join(', ')})`);
        }
        const db = drizzle(sqlite, { schema });
        db.insert(sessions).values({ id: 'src-session', title: 'Recovery', sdkSessionId: 'native-source',
          agentDeviceId: 'device-b', agentKind, model: 'claude-sonnet-4-6',
          providerId: agentKind === 'acp' ? 'acp-plugin:fixture:engine' : 'xd',
          createdAt: 1, updatedAt: 1 }).run();
        const futureTime = Date.now() + 60_000;
        db.insert(messages).values([
          { id: 'q', clientId: 'q', sessionId: 'src-session', role: 'user', content: '"question"', createdAt: futureTime },
          { id: 'a', clientId: 'a', sessionId: 'src-session', role: 'assistant', content: '"answer"',
            agentMeta: JSON.stringify({ uuid: 'missing-anchor' }), createdAt: futureTime + 1 },
          { id: 'next', clientId: 'next', sessionId: 'src-session', role: 'user', content: '"excluded future turn"', createdAt: futureTime + 2 },
        ]).run();
        if (agentKind === 'pi') db.insert(messages).values({
          id: 'rebuild', clientId: 'rebuild', sessionId: 'src-session', role: 'context_rebuild',
          content: JSON.stringify({ reason: 'context-overflow', consumed: true, handoff: 'excluded future turn' }),
          createdAt: futureTime + 3, rewindAt: futureTime + 3,
        }).run();
        snapshotClient = createDbClientForHandle({ db: sqlite, drizzle: db });
        commitContextRebuildMock.mockImplementationOnce((sessionId, handoff, meta) => commitContextRebuildWithPorts({
          now: Date.now, createId: randomUUID, tx: (name, args) => snapshotClient!.tx(name, args),
        }, sessionId, handoff, meta));
        createMessageMock.mockImplementationOnce(async (sessionId, body) => {
          const { row } = await writeMessageRow(snapshotClient!, sessionId, body);
          return messageToCamel(row);
        });
        if (failure !== 'success') {
          sqlite.exec(`CREATE TRIGGER fail_recovery BEFORE INSERT ON messages
            WHEN NEW.session_id != 'src-session' AND ${failure === 'card'
              ? "NEW.agent_meta LIKE '%contextRebuild%'" : "NEW.role = 'context_rebuild'"}
            BEGIN SELECT RAISE(ABORT, 'fixture recovery write failed'); END`);
        }
        remoteInvokeMock.mockImplementation(async (_device, _channel, [request]) => request.op === 'caps'
          ? { ok: true, result: { version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024,
              maxPayloadBytes: 2048, nativeFork: true } }
          : { ok: false, error: { code: 'REMOTE_AGENT_FORK_FAILED', message: 'native history unavailable' } });

        if (failure === 'success') {
          const child = await forkSessionAtMessage('src-session', 'a');
          expect(child).toMatchObject({ agentDeviceId: 'device-b', agentKind,
            providerId: agentKind === 'acp' ? 'acp-plugin:fixture:engine' : 'xd', sdkSessionId: null,
            contextTokens: 0, contextWindow: 0, _count: { messages: 3 } });
          const rows = sqlite.prepare('SELECT client_id, role, content, agent_meta, created_at, rewind_at FROM messages WHERE session_id = ? ORDER BY created_at, rowid')
            .all(child.id) as Array<{ client_id: string; role: string; content: string; agent_meta: string | null; created_at: number; rewind_at: number | null }>;
          expect(rows.map(row => row.role)).toEqual(['user', 'assistant', 'context_rebuild', 'assistant']);
          const marker = JSON.parse(rows[2]!.content);
          expect(marker).toMatchObject({ consumed: false,
            reason: agentKind === 'pi' ? 'context-overflow' : 'native-session-recovery', sourceAgentKind: agentKind,
            sourceUserClientId: rows[0]!.client_id });
          expect(marker.handoff).toContain('question');
          expect(marker.handoff).not.toContain('excluded future turn');
          await expect(findPendingAgentHandoff(child.id)).resolves.toBe(marker.handoff);
          const clearAt = Date.now();
          expect(rows[1]!.created_at - rows[0]!.created_at).toBe(1);
          expect(rows[1]!.created_at).toBeLessThan(rows[2]!.created_at);
          expect(rows[2]!.created_at).toBeLessThanOrEqual(clearAt);
          sqlite.prepare('UPDATE sessions SET cleared_at = ? WHERE id = ?').run(clearAt, child.id);
          await expect(findPendingAgentHandoff(child.id)).resolves.toBeNull();
          expect(sqlite.prepare('SELECT created_at FROM messages WHERE id = ?').get('q'))
            .toEqual({ created_at: futureTime });
          expect(rows[2]!.rewind_at).toBe(rows[2]!.created_at);
          expect(JSON.parse(rows[3]!.agent_meta!)).toMatchObject({ contextRebuild: { reason: marker.reason } });
        } else {
          await expect(forkSessionAtMessage('src-session', 'a')).rejects.toThrow('fixture recovery write failed');
          expect(sqlite.prepare("SELECT count(*) AS n FROM sessions WHERE id != 'src-session'").get()).toEqual({ n: 0 });
          expect(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE session_id != 'src-session'").get()).toEqual({ n: 0 });
        }
        expect(sqlite.prepare("SELECT sdk_session_id FROM sessions WHERE id = 'src-session'").get())
          .toEqual({ sdk_session_id: 'native-source' });
      } finally {
        await snapshotClient?.dispose();
        snapshotClient = null;
        sqlite.close();
      }
    },
  );
  it('omits ACP audio bytes from fork recovery handoff text', async () => {
    const sqlite = new Database(':memory:');
    try {
      for (const table of [sessions, messages]) {
        const config = getTableConfig(table);
        sqlite.exec(`CREATE TABLE "${config.name}" (${config.columns.map(column =>
          `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`,
        ).join(', ')})`);
      }
      const db = drizzle(sqlite, { schema });
      db.insert(sessions).values({ id: 'src-session', title: 'Audio', sdkSessionId: 'native-source',
        agentDeviceId: 'device-b', agentKind: 'acp', model: 'audio-model',
        providerId: 'acp-plugin:fixture:engine', createdAt: 1, updatedAt: 1 }).run();
      const audioData = 'UklGRgAAAABXQVZF';
      db.insert(messages).values([
        { id: 'q', clientId: 'q', sessionId: 'src-session', role: 'user', content: '"question"', createdAt: 1000 },
        { id: 't', clientId: 't', sessionId: 'src-session', role: 'tool_result',
          content: JSON.stringify({ fullText: JSON.stringify({ content: [
            { type: 'text', text: 'receipt 42' },
            { type: 'audio', mimeType: 'audio/wav', transcript: 'spoken receipt', data: audioData },
          ] }) }), createdAt: 1001 },
        { id: 'a', clientId: 'a', sessionId: 'src-session', role: 'assistant', content: '"answer"',
          agentMeta: JSON.stringify({ uuid: 'missing-anchor' }), createdAt: 1002 },
      ]).run();
      snapshotClient = createDbClientForHandle({ db: sqlite, drizzle: db });
      commitContextRebuildMock.mockImplementationOnce((sessionId, handoff, meta) => commitContextRebuildWithPorts({
        now: Date.now, createId: randomUUID, tx: (name, args) => snapshotClient!.tx(name, args),
      }, sessionId, handoff, meta));
      createMessageMock.mockImplementationOnce(async (sessionId, body) => {
        const { row } = await writeMessageRow(snapshotClient!, sessionId, body);
        return messageToCamel(row);
      });
      remoteInvokeMock.mockImplementation(async (_device, _channel, [request]) => request.op === 'caps'
        ? { ok: true, result: { version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024,
            maxPayloadBytes: 2048, nativeFork: true } }
        : { ok: false, error: { code: 'REMOTE_AGENT_FORK_FAILED', message: 'native history unavailable' } });
      const child = await forkSessionAtMessage('src-session', 'a');
      const markerRow = sqlite.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'context_rebuild'")
        .get(child.id) as { content: string };
      const marker = JSON.parse(markerRow.content);
      expect(marker.sourceAgentKind).toBe('acp');
      expect(marker.handoff).not.toContain(audioData);
      expect(marker.handoff).toContain('[audio omitted]');
      expect(marker.handoff).toContain('spoken receipt');
      expect(marker.handoff).toContain('receipt 42');
    } finally {
      await snapshotClient?.dispose();
      snapshotClient = null;
      sqlite.close();
    }
  });
  it.each([
    ['append', 'inproc'], ['rewind', 'inproc'], ['delete', 'inproc'], ['edit', 'inproc'], ['unchanged', 'inproc'],
    ['append', 'file'], ['append', 'inline'], ['remote-append', 'inproc'],
    ['pi-next-turn', 'inproc'], ['pi-unchanged', 'inproc'],
    ['codex-next-turn', 'inproc'], ['codex-anchored-next-turn', 'inproc'],
  ] as const)(
    'keeps the selected side-chat snapshot across native fork: %s (%s)', async (change, transport) => {
      const root = userDataDirRef.current;
      const isPi = change === 'pi-next-turn' || change === 'pi-unchanged';
      const isCodex = change === 'codex-next-turn' || change === 'codex-anchored-next-turn';
      const dbPath = transport === 'inproc' ? ':memory:' : path.join(root, 'snapshot.db');
      const sqlite = new Database(dbPath);
      try {
        const definitions: string[] = [];
        for (const table of [sessions, messages]) {
          const config = getTableConfig(table);
          const definition = `CREATE TABLE "${config.name}" (${config.columns.map(column =>
            `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`,
          ).join(', ')})`;
          definitions.push(definition);
          sqlite.exec(definition);
        }
        const db = drizzle(sqlite, { schema });
        db.insert(sessions).values({ id: 'src-session', title: 'Snapshot', sdkSessionId: 'source-sdk',
          createdAt: 1, updatedAt: 1,
          ...(isPi ? { agentKind: 'pi' } : isCodex ? { agentKind: 'codex' } : {}),
          ...(change === 'remote-append' ? { agentDeviceId: 'device-b' } : {}) }).run();
        db.insert(messages).values([
          { id: 'q', clientId: 'q', sessionId: 'src-session', role: 'user', content: '"question"', createdAt: 1000 },
          { id: 'a', clientId: 'a', sessionId: 'src-session', role: 'assistant', content: '"answer"',
            agentMeta: JSON.stringify({ uuid: 'native-anchor' }), createdAt: 1100 },
        ]).run();
        if (transport === 'inproc') {
          snapshotClient = createDbClientForHandle({ db: sqlite, drizzle: db });
        } else {
          sqlite.exec("CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO migration_meta VALUES ('schema_version', '0')");
          const drizzleDir = path.join(root, 'drizzle');
          await fs.mkdir(drizzleDir);
          await fs.writeFile(path.join(drizzleDir, '0000_init.sql'), definitions.join(';\n'));
          snapshotClient = await createDbClient({ dbPath, drizzleDir,
            betterSqliteModulePath: require.resolve('better-sqlite3'),
            ...(transport === 'inline' ? { useInlineWorker: true }
              : { workerScriptPath: await buildDbWorkerBundle(path.join(root, 'worker')) }),
          });
        }
        if (change === 'unchanged') {
          const commit = snapshotClient.tx.bind(snapshotClient);
          vi.spyOn(snapshotClient, 'tx').mockImplementationOnce(async (name, args) => {
            await commit(name, args);
            throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'committed fork reply lost');
          });
        }
        let resume!: () => void;
        let entered!: () => void;
        const waiting = new Promise<void>(resolve => { entered = resolve; });
        const gate = new Promise<void>(resolve => { resume = resolve; });
        forkSdkSessionMock.mockImplementationOnce(async () => {
          entered();
          await gate;
          return { newSdkSessionId: 'child-sdk', uuidMap: new Map([['native-anchor', 'child-anchor']]),
            usedNativeForkAnchor: change === 'codex-anchored-next-turn' };
        });
        if (change === 'remote-append') remoteInvokeMock.mockImplementation(async (_device, _channel, [request]) => {
          if (request.op === 'caps') return { ok: true, result: { version: 1, agents: [], maxRuns: 16,
            uploadChunkBytes: 1024, maxPayloadBytes: 2048, nativeFork: true } };
          entered();
          await gate;
          return { ok: true, result: { newSdkSessionId: 'child-sdk', uuidMap: [['native-anchor', 'child-anchor']] } };
        });
        const childId = change === 'unchanged' || transport === 'inline' ? '1262e2db-f2b9-408d-9523-ee4e4d781409' : undefined;
        const opening = createSideChat('src-session', childId);
        const outcome = opening.then(value => ({ value, error: null }), error => ({ value: null, error }));
        await Promise.race([waiting, opening]);
        if (childId) {
          await expect(createSideChat('src-session', childId)).rejects.toThrow('in progress');
          await expect(createSideChat('src-session', 'src-session')).rejects.toThrow('ID is unavailable');
        }
        if (change === 'pi-next-turn' || isCodex) {
          db.insert(messages).values({ id: 'next', clientId: 'next', sessionId: 'src-session',
            role: 'user', content: '"next turn"', createdAt: 1200 }).run();
        }
        if (change === 'append' || change === 'remote-append') db.insert(messages).values({ id: 'late', clientId: 'late', sessionId: 'src-session',
          role: 'assistant', content: '"late"', createdAt: 1100 }).run();
        if (change === 'rewind') sqlite.prepare("UPDATE messages SET rewind_at = 1200 WHERE id = 'a'").run();
        if (change === 'delete') sqlite.prepare("DELETE FROM messages WHERE id = 'a'").run();
        if (change === 'edit') sqlite.prepare("UPDATE messages SET content = '\"edited\"' WHERE id = 'a'").run();
        resume();
        const result = await outcome;
        if (isPi || isCodex) {
          expect(forkSdkSessionMock).toHaveBeenCalledWith(isPi ? 'pi' : 'codex', expect.objectContaining({ tailTurnsToDrop: 0 }));
        }
        if (change === 'append' || change === 'remote-append' || change === 'unchanged'
          || change === 'pi-unchanged' || change === 'codex-anchored-next-turn') {
          expect(result.error).toBeNull();
          if (childId) {
            expect(result.value?.id).toBe(childId);
            await expect(createSideChat('src-session', childId)).resolves.toMatchObject({ id: childId, source: 'side-chat' });
            expect(forkSdkSessionMock).toHaveBeenCalledTimes(1);
          }
          expect(sqlite.prepare('SELECT role, content FROM messages WHERE session_id = ? ORDER BY created_at, rowid')
            .all(result.value!.id)).toEqual([{ role: 'user', content: '"question"' }, { role: 'assistant', content: '"answer"' }]);
          if (change === 'remote-append') {
            expect(forkSdkSessionMock).not.toHaveBeenCalled();
            expect(remoteInvokeMock).toHaveBeenLastCalledWith('device-b', 'maker:remote-agent:v1', [expect.objectContaining({ op: 'fork', upToMessageId: 'native-anchor' })], { preSend: expect.any(Function) });
          } else if (!isPi && !isCodex) {
            expect(forkSdkSessionMock).toHaveBeenCalledWith('claude-code', expect.objectContaining({ upToMessageId: 'native-anchor' }));
          }
          expect(result.value!.parentSessionId).toBe('src-session');
        } else {
          expect(result.error).toBeInstanceOf(Error);
          expect(result.error.message).toMatch(/length mismatch|Source history changed/);
          expect(sqlite.prepare("SELECT count(*) AS n FROM sessions WHERE id != 'src-session'").get()).toEqual({ n: 0 });
        }
      } finally {
        await snapshotClient?.dispose();
        snapshotClient = null;
        sqlite.close();
      }
    },
  );
  it('rejects an expired caller after native fork and before creating the task', async () => {
    selectQueue.push([makeSourceRow({})], [makeMessageRow({ id: 'target-user', role: 'user', createdAt: 3000 })],
      [makeMessageRow({ id: 'assistant', role: 'assistant', createdAt: 2500, agentMeta: JSON.stringify({ uuid: 'prior' }) })]);
    let current = true;
    const decision = await admitTaskAction({ server: 'cindy_helper', tool: 'fork_session', sessionId: 'caller', args: {} },
      { key: 'approved', ownerInput: true, delegated: false, assertCurrent: async () => { if (!current) throw new Error('PERMISSION_DENIED'); } });
    if (!decision.ok || !decision.run) throw new Error('expected admission');
    forkSdkSessionMock.mockImplementationOnce(async () => { current = false; return { newSdkSessionId: 'native-fork', uuidMap: new Map() }; });
    await expect(decision.run(() => forkSessionAtMessage('src-session', 'target-user'))).rejects.toThrow('PERMISSION_DENIED');
    expect(txCalls).toEqual([]);
  });

  it('inherits the task context-window budget (preference entry, not a session column)', async () => {
    const target = makeMessageRow({ id: 'target-user', role: 'user', createdAt: 3000 });
    const priorAssistant = makeMessageRow({
      id: 'asst-1',
      role: 'assistant',
      content: '"hi back"',
      agentMeta: JSON.stringify({ uuid: 'sdk-msg-uuid-1' }),
      createdAt: 2500,
    });
    const priorUser = makeMessageRow({ id: 'user-1', role: 'user', content: '"hi"', createdAt: 2000 });
    selectQueue.push([makeSourceRow({})]);
    selectQueue.push([target]);
    selectQueue.push([priorUser, priorAssistant]);
    selectQueue.push([makeSourceRow({ title: '[Fork] Project A', sdkSessionId: 'sdk-new-session-uuid' })]);
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'sdk-new-session-uuid',
      uuidMap: new Map<string, string>(),
      initialContextTokens: 123456,
    });

    writeSessionContextWindowBudget('src-session', 300_000);
    try {
      await forkSessionAtMessage('src-session', 'target-user');
      const newSessionId = forkedSessionIdFromTx();
      expect(readSessionContextWindowBudget(newSessionId)).toBe(300_000);
      pruneSessionContextWindowBudget(newSessionId);
    } finally {
      pruneSessionContextWindowBudget('src-session');
    }
  });

  it('writes the inherited budget before the commit, and rolls it back when the transaction fails', async () => {
    const target = makeMessageRow({ id: 'target-user', role: 'user', createdAt: 3000 });
    const priorAssistant = makeMessageRow({
      id: 'asst-1',
      role: 'assistant',
      content: '"hi back"',
      agentMeta: JSON.stringify({ uuid: 'sdk-msg-uuid-1' }),
      createdAt: 2500,
    });
    const priorUser = makeMessageRow({ id: 'user-1', role: 'user', content: '"hi"', createdAt: 2000 });
    selectQueue.push([makeSourceRow({})]);
    selectQueue.push([target]);
    selectQueue.push([priorUser, priorAssistant]);

    writeSessionContextWindowBudget('src-session', 262_144);
    let budgetSeenAtCommit: number | null | undefined;
    let committedSessionId = '';
    txMock.mockImplementationOnce((name: string, args: unknown) => {
      txCalls.push({ name, args });
      committedSessionId = (args as { newSession: { id: string } }).newSession.id;
      budgetSeenAtCommit = readSessionContextWindowBudget(committedSessionId);
      return Promise.reject(new Error('tx boom'));
    });

    try {
      await expect(forkSessionAtMessage('src-session', 'target-user')).rejects.toThrow('tx boom');
      expect(budgetSeenAtCommit).toBe(262_144);
      expect(readSessionContextWindowBudget(committedSessionId)).toBeNull();
    } finally {
      txMock.mockReset();
      pruneSessionContextWindowBudget('src-session');
    }
  });

  it.each(['missing', 'different parent', 'different thread', 'read failure', 'strip committed'])(
    'reconciles a lost fork receipt: %s', async outcome => {
      const strip = outcome === 'strip committed';
      const target = makeMessageRow({ id: 'target-user', role: 'user', createdAt: 3000 });
      const prior = makeMessageRow({ id: 'assistant', role: 'assistant', createdAt: 2500,
        agentMeta: JSON.stringify({ uuid: 'prior' }) });
      selectQueue.push([makeSourceRow(strip ? { agentKind: 'codex' } : {})], strip ? [] : [target], [prior]);
      writeSessionContextWindowBudget('src-session', 262_144);
      const lost = createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'fork reply lost');
      let childId = '';
      txMock.mockImplementationOnce((_name, args) => {
        const { newSession } = args as { newSession: ReturnType<typeof makeSourceRow> };
        childId = newSession.id;
        if (outcome === 'read failure') {
          selectQueue.push(new Error('read failed'));
        } else {
          selectQueue.push(outcome === 'missing' ? [] : [makeSourceRow({
            ...newSession,
            ...(outcome === 'different parent' ? { parentSessionId: 'other' } : {}),
            ...(outcome === 'different thread' ? { sdkSessionId: 'other' } : {}),
          })]);
        }
        return Promise.reject(lost);
      });
      const fork = strip ? forkSessionStripEncrypted('src-session') : forkSessionAtMessage('src-session', 'target-user');
      if (strip) {
        const result = await fork;
        expect(result.id).toBe(childId);
        expect(result.parentSessionId).toBe('src-session');
      } else {
        await expect(fork).rejects.toBe(lost);
      }
      expect(readSessionContextWindowBudget(childId)).toBe(262_144);
      expect(txMock).toHaveBeenCalledTimes(1);
      expect(forkSdkSessionMock).toHaveBeenCalledTimes(1);
    },
  );

  it('inherits the task context-window budget on a strip-encrypted Codex fork too', async () => {
    const first = makeMessageRow({ id: 'user-1', role: 'user', createdAt: 1000 });
    const second = makeMessageRow({ id: 'asst-1', role: 'assistant', createdAt: 2000 });
    selectQueue.push([
      makeSourceRow({ agentKind: 'codex', model: 'gpt-5.5', sdkSessionId: 'codex-thread-source' }),
    ]);
    selectQueue.push([]);
    selectQueue.push([first, second]);
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        title: '[Fork·已剥离] Project A',
        sdkSessionId: 'codex-thread-new',
        parentSessionId: 'src-session',
      }),
    ]);
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'codex-thread-new',
      uuidMap: new Map<string, string>(),
    });

    writeSessionContextWindowBudget('src-session', 250_000);
    try {
      await forkSessionStripEncrypted('src-session');
      const newSessionId = forkedSessionIdFromTx();
      expect(readSessionContextWindowBudget(newSessionId)).toBe(250_000);
      pruneSessionContextWindowBudget(newSessionId);
    } finally {
      pruneSessionContextWindowBudget('src-session');
    }
  });

  it('lists archived side chats with active siblings, excluding deleted and unrelated tasks', async () => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec('CREATE TABLE sessions (id TEXT, parent_session_id TEXT, source TEXT, status TEXT, created_at INTEGER, side_chat_promoted INTEGER NOT NULL DEFAULT 0)');
      const insert = sqlite.prepare('INSERT INTO sessions (id, parent_session_id, source, status, created_at) VALUES (?, ?, ?, ?, ?)');
      for (const row of [
        ['active', 'main', 'side-chat', 'active', 20],
        ['archived', 'main', 'side-chat', 'archived', 10],
        ['deleted', 'main', 'side-chat', 'deleted', 30],
        ['other-parent', 'other', 'side-chat', 'archived', 5],
        ['ordinary', 'main', 'desktop', 'archived', 6],
        ['promoted', 'main', 'side-chat', 'active', 7],
      ]) insert.run(...row);
      sqlite.prepare("UPDATE sessions SET side_chat_promoted = 1 WHERE id = 'promoted'").run();
      messageDb = drizzle(sqlite);
      expect(await listSideChats('main')).toEqual([{ id: 'archived' }, { id: 'active' }]);
    } finally {
      messageDb = null;
      sqlite.close();
    }
  });

  it.each([3000, 2501])('excludes the entire running turn even after steers (question at %i)', async questionAt => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec(`CREATE TABLE messages (id TEXT, client_id TEXT, session_id TEXT,
        role TEXT, created_at INTEGER, rewind_at INTEGER, agent_meta TEXT)`);
      const insert = sqlite.prepare(
        'INSERT INTO messages (id, client_id, session_id, role, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, NULL)',
      );
      for (const [id, role, at] of [
        ['old-question', 'user', 2000], ['reply', 'assistant', 2500],
        ['busy-question', 'user', questionAt], ['partial', 'assistant', 3100],
        ['steer-one', 'user', 3200], ['steer-two', 'user', 3300],
      ] as const) insert.run(id, id, 'src-session', role, at);
      const source = makeSourceRow({ source: 'desktop', activeTurnStartedAt: 3001, lastTurnEndedAt: 2600 });
      selectQueue.push([source], [source], [makeMessageRow({ role: 'assistant', createdAt: 2500, agentMeta: JSON.stringify({ uuid: 'prior-uuid' }) })], [makeSourceRow({ id: 'child' })]);
      messageDb = drizzle(sqlite);
      await createSideChat('src-session');
      expect(txCalls.find(call => call.name === 'fork.session')?.args).toMatchObject({ targetCreatedAt: questionAt });
      expect(forkSdkSessionMock).toHaveBeenCalledWith('claude-code', expect.objectContaining({ upToMessageId: 'prior-uuid' }));
    } finally {
      messageDb = null;
      sqlite.close();
    }
  });
  it('opens a separate side task before the busy parent question', async () => {
    const source = makeSourceRow({ source: 'desktop', activeTurnStartedAt: 3001, lastTurnEndedAt: 2501 });
    const question = makeMessageRow({ clientId: 'busy-question', createdAt: 3000 });
    const reply = makeMessageRow({ role: 'assistant', createdAt: 2500, agentMeta: JSON.stringify({ uuid: 'prior-uuid' }) });
    selectQueue.push([source], [{ clientId: reply.clientId }], [source], [reply], [question], [reply], [makeSourceRow({ id: 'child', source: 'side-chat' })]);
    const child = await createSideChat('src-session');
    expect(child.id).toBe('child');
    const transaction = txCalls.find(call => call.name === 'fork.session')?.args as { newSession: Record<string, unknown>; targetCreatedAt: number };
    expect(transaction.targetCreatedAt).toBe(3000);
    expect(transaction.newSession).toMatchObject({ source: 'side-chat', parentSessionId: 'src-session', permissionMode: 'ask', providerId: 'xd', workingDir: '/work' });
    expect(forkSdkSessionMock).toHaveBeenCalledWith('claude-code', expect.objectContaining({ sourceSdkSessionId: 'sdk-uuid-source', upToMessageId: 'prior-uuid' }));
    expect(txCalls).toHaveLength(1);
  });

  it.each([
    ['desktop', null, false, true],
    ['desktop', null, false, false],
    ['canonical', null, false, true],
    ['canonical', null, false, false],
    ['canonical', null, true, true],
    ['thread', 'dm-thread:1', false, true],
    ['group', 'group:1', false, true],
    ['canonical', 'im:telegram:g:stale', false, true],
    ['canonical', null, false, true, { canonicalSessionId: null }],
    ['canonical', null, false, true, { hiddenAt: 2 }],
    ['canonical', null, false, true, { status: 'paused' }],
    [null, null, false, true],
  ] as const)('forks only completed history of an eligible main chat (%s, %s, %s, %s, %j)', async (role, routeKey, archived, hasReply, profileOverrides?) => {
    const sqlite = new Database(':memory:');
    try {
      for (const table of [sessions, messages, schema.botProfiles, schema.botSessionLinks]) {
        const config = getTableConfig(table);
        sqlite.exec(`CREATE TABLE "${config.name}" (${config.columns.map(column =>
          `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`,
        ).join(', ')})`);
      }
      const db = drizzle(sqlite, { schema });
      db.insert(sessions).values({
        id: 'src-session', title: 'Companion chat', source: role === 'desktop' ? 'desktop' : 'bot', agentKind: 'codex', sdkSessionId: 'source-sdk',
        activeTurnStartedAt: 3000, lastTurnEndedAt: hasReply || role === 'desktop' ? 2500 : null, createdAt: 1, updatedAt: 1,
      }).run();
      db.insert(schema.botProfiles).values({
        id: 'bot', displayName: 'Companion', canonicalSessionId: 'src-session', createdAt: 1, updatedAt: 1, ...profileOverrides,
      }).run();
      if (role && role !== 'desktop') db.insert(schema.botSessionLinks).values({
        id: 'link', botId: 'bot', sessionId: 'src-session', role, routeKey, createdAt: 1,
        archivedAt: archived ? 2 : null,
      }).run();
      const insertMessage = (id: string, role: 'user' | 'assistant', createdAt: number, agentMeta?: object) => {
        db.insert(messages).values({
          id, clientId: id, sessionId: 'src-session', role, content: JSON.stringify(id), createdAt,
          agentMeta: agentMeta ? JSON.stringify(agentMeta) : null,
        }).run();
      };
      if (hasReply) {
        insertMessage('first-question', 'user', 1000);
        insertMessage('completed-answer', 'assistant', 1500, {
          assistantPhase: 'final_answer', turnCompleted: true,
          nativeForkAnchor: { agentKind: 'codex', sdkSessionId: 'source-sdk', kind: 'turn', id: 'completed-turn' },
        });
      }
      insertMessage('interrupted-question', 'user', 2000);
      for (let i = 0; i < 17; i += 1) {
        insertMessage(`interrupted-progress-${i}`, 'assistant', 2150, {
          assistantPhase: 'commentary', samplingAttemptPending: { runtimeId: 'former-runtime' },
        });
      }
      insertMessage('steer', 'user', 2200);
      insertMessage('unconfirmed-answer', 'assistant', 2350, {
        assistantPhase: 'final_answer', samplingAttemptPending: { runtimeId: 'former-runtime' },
      });
      insertMessage('route-card', 'assistant', 2450, { pluginModelRoute: { name: 'Switched route' } });
      insertMessage('running-question', 'user', 3000);
      insertMessage('running-progress', 'assistant', 3100, { assistantPhase: 'commentary' });
      snapshotClient = createDbClientForHandle({ db: sqlite, drizzle: db });
      forkSdkSessionMock.mockImplementationOnce(async (_kind, options) => {
        if (!options.lastTurnId && !options.forkAtTimestampMs) {
          throw new CodexResumePreparationBlockedError('Codex fork requires an unambiguous native anchor or event timestamp');
        }
        return { newSdkSessionId: 'child-sdk', uuidMap: new Map(), usedNativeForkAnchor: true };
      });

      if ((role !== 'canonical' && role !== 'desktop') || archived || routeKey || profileOverrides) {
        await expect(createSideChat('src-session')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
        expect(forkSdkSessionMock).not.toHaveBeenCalled();
        return;
      }
      if (!hasReply) {
        await expect(createSideChat('src-session')).rejects.toMatchObject({ code: 'NO_PRIOR_ASSISTANT' });
        expect(forkSdkSessionMock).not.toHaveBeenCalled();
        return;
      }
      const child = await createSideChat('src-session');
      expect(db.select().from(sessions).where(eq(sessions.id, 'src-session')).get()).toMatchObject({
        status: 'active', activeTurnStartedAt: 3000, lastTurnEndedAt: 2500,
      });
      expect(forkSdkSessionMock).toHaveBeenCalledExactlyOnceWith('codex', expect.objectContaining({
        lastTurnId: 'completed-turn', sourceSdkSessionId: 'source-sdk',
      }));
      expect(sqlite.prepare('SELECT role, content FROM messages WHERE session_id = ? ORDER BY created_at, rowid')
        .all(child.id)).toEqual([
        { role: 'user', content: '"first-question"' }, { role: 'assistant', content: '"completed-answer"' },
      ]);
    } finally {
      await snapshotClient?.dispose();
      snapshotClient = null;
      sqlite.close();
    }
  });

  it('keeps a side chat creation boundary at wall-clock time with future history', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    try {
      const source = makeSourceRow({ source: 'desktop' });
      const reply = makeMessageRow({ role: 'assistant', createdAt: 70_000, agentMeta: JSON.stringify({ uuid: 'future-reply' }) });
      selectQueue.push([source], [{ clientId: reply.clientId }], [source], [reply], [], [reply], [makeSourceRow({ id: 'child', source: 'side-chat' })]);
      await createSideChat('src-session');
      expect(txCalls.find(call => call.name === 'fork.session')?.args).toMatchObject({
        newSession: { createdAt: 10_000, updatedAt: 10_000, userSendAt: 10_000 },
      });
    } finally { clock.mockRestore(); }
  });

  it.each([{ status: 'deleted' }, { status: 'archived' }, { source: 'side-chat' }, { source: 'review' }])('rejects unavailable or nested side-chat sources: %j', async overrides => {
    selectQueue.push([makeSourceRow(overrides)]);
    await expect(createSideChat('src-session')).rejects.toMatchObject({
      code: 'status' in overrides ? 'SOURCE_NOT_FOUND' : 'UNSUPPORTED_HISTORY',
    });
    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    expect(txCalls).toHaveLength(0);
  });

  it('leaves an empty parent untouched when there is no completed reply', async () => {
    selectQueue.push([makeSourceRow()], []);
    await expect(createSideChat('src-session')).rejects.toMatchObject({ code: 'NO_PRIOR_ASSISTANT' });
    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    expect(txCalls).toHaveLength(0);
  });
  it.each([
    { marker: 200000, projectedWindow: 200000 },
    { marker: null, projectedWindow: 272000 },
    { marker: 100000, projectedWindow: 272000 },
  ])('fork preserves only proven runtime context (marker=$marker)', async ({ marker, projectedWindow }) => {
    const target = makeMessageRow({ id: 'target-user', role: 'user', createdAt: 3000 });
    const priorAssistant = makeMessageRow({
      id: 'asst-1',
      role: 'assistant',
      content: '"hi back"',
      agentMeta: JSON.stringify({ uuid: 'sdk-msg-uuid-1' }),
      createdAt: 2500,
    });
    const priorUser = makeMessageRow({
      id: 'user-1',
      role: 'user',
      content: '"hi"',
      createdAt: 2000,
    });

    selectQueue.push([makeSourceRow({ contextWindowRuntime: marker })]);
    selectQueue.push([target]);
    selectQueue.push([priorUser, priorAssistant]);
    selectQueue.push([
      makeSourceRow({
        id: 'expected-new-id',
        title: '[Fork] Project A',
        sdkSessionId: 'sdk-new-session-uuid',
        parentSessionId: 'src-session',
        forkedAtMessageId: 'target-user',
        totalTokenUsage: 0,
        totalCostUsd: 0,
        contextTokens: 123456,
        contextWindow: 200000,
      }),
    ]);
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'sdk-new-session-uuid',
      uuidMap: new Map<string, string>(),
      initialContextTokens: 123456,
    });

    const result = await forkSessionAtMessage('src-session', 'target-user');

    expect(forkSdkSessionMock).toHaveBeenCalledWith('claude-code', {
      sourceSdkSessionId: 'sdk-uuid-source',
      model: 'claude-sonnet-4-6',
      providerId: 'xd',
      upToMessageId: 'sdk-msg-uuid-1',
      title: '[Fork] Project A',
      workingDir: '/work',
      remoteHostId: null,
    });

    const txCall = txCalls.find((c) => c.name === 'fork.session');
    expect(txCall).toBeDefined();
    const txArgs = txCall!.args as {
      targetCreatedAt: number;
      newSession: Record<string, unknown>;
      newMessageIds: Array<{ id: string; clientId: string }>;
    };
    expect(txArgs.targetCreatedAt).toBe(3000);
    const sv = txArgs.newSession;
    expect(sv.parentSessionId).toBe('src-session');
    expect(sv.forkedAtMessageId).toBe('target-user');
    expect(sv.sdkSessionId).toBe('sdk-new-session-uuid');
    expect(sv.providerId).toBe('xd');
    expect(sv.id).toMatch(UUID_V4_RE);
    expect(sv.title).toBe('[Fork] Project A');
    expect(sv.totalTokenUsage).toBe(0);
    expect(sv.totalCostUsd).toBe(0);
    expect(sv.contextTokens).toBe(123456);
    expect(sv.contextWindow).toBe(200000);
    expect(sv.contextWindowRuntime).toBe(marker === 200000 ? 200000 : null);
    const projected = projectSessionContextWindow({
      contextWindow: sv.contextWindow as number,
      contextWindowRuntime: sv.contextWindowRuntime as number | null,
    }, () => 272000);
    expect(projected.contextWindow).toBe(projectedWindow);
    expect(sv.clearedAt).toBeNull();
    expect(sv.pinnedAt).toBeNull();
    expect(typeof sv.userSendAt).toBe('number');

    expect(txArgs.newMessageIds).toHaveLength(2);
    expect(txArgs.newMessageIds[0].id).not.toBe('user-1');
    expect(txArgs.newMessageIds[0].clientId).not.toBe('client-id');

    expect(result.title).toBe('[Fork] Project A');
    expect(result.parentSessionId).toBe('src-session');
  });

  it('codex path: rolls back target and later user turns, copies only prior messages', async () => {
    const target = makeMessageRow({ id: 'target-user', role: 'user', createdAt: 3000 });
    const priorUser = makeMessageRow({
      id: 'user-1',
      role: 'user',
      content: '"hi"',
      createdAt: 2000,
    });
    const priorAssistant = makeMessageRow({
      id: 'asst-1',
      role: 'assistant',
      content: '"hi back"',
      createdAt: 2500,
    });

    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        model: 'gpt-5.4',
        sdkSessionId: 'codex-thread-source',
        codexHistoryHasProductPrompt: false,
      }),
    ]);
    selectQueue.push([target]);
    selectQueue.push([priorUser, priorAssistant]);
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        sdkSessionId: 'codex-thread-new',
        parentSessionId: 'src-session',
        forkedAtMessageId: 'target-user',
      }),
    ]);

    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'codex-thread-new',
      uuidMap: new Map<string, string>(),
    });
    queryMock.mockResolvedValue([
      { role: 'user', content: '"later"' },
      { role: 'user', content: '"target"' },
    ]);

    const result = await forkSessionAtMessage('src-session', 'target-user');

    expect(forkSdkSessionMock).toHaveBeenCalledWith('codex', {
      sourceSdkSessionId: 'codex-thread-source',
      model: 'gpt-5.4',
      providerId: 'xd',
      upToMessageId: undefined,
      tailTurnsToDrop: 2,
      forkAtTimestampMs: 2500,
      title: '[Fork] Project A',
      workingDir: '/work',
      remoteHostId: null,
      shouldRestoreArchivedSource: expect.any(Function),
    });

    const txCall = txCalls.find((c) => c.name === 'fork.session');
    expect(txCall).toBeDefined();
    const txArgs = txCall!.args as {
      newSession: Record<string, unknown>;
      newMessageIds: Array<{ id: string; clientId: string }>;
    };
    const sv = txArgs.newSession;
    expect(sv.agentKind).toBe('codex');
    expect(sv.forkedAtMessageId).toBe('target-user');
    expect(sv.sdkSessionId).toBe('codex-thread-new');
    expect(sv.codexHistoryHasProductPrompt).toBe(false);

    expect(txArgs.newMessageIds).toHaveLength(2);

    expect(result.parentSessionId).toBe('src-session');
  });

  it('codex path: uses the latest native turn anchor across mixed old and new history', async () => {
    const target = makeMessageRow({ id: 'target-user', role: 'user', createdAt: 3000 });
    const legacyUser = makeMessageRow({
      id: 'legacy-user',
      role: 'user',
      agentKind: 'codex',
      createdAt: 1000,
    });
    const legacyAssistant = makeMessageRow({
      id: 'legacy-assistant',
      role: 'assistant',
      agentKind: 'codex',
      agentMeta: JSON.stringify({ turnCompleted: true }),
      createdAt: 1500,
    });
    const priorUser = makeMessageRow({
      id: 'user-1',
      role: 'user',
      content: '"hi"',
      agentKind: 'codex',
      createdAt: 2000,
    });
    const priorAssistant = makeMessageRow({
      id: 'asst-1',
      role: 'assistant',
      content: '"hi back"',
      agentKind: 'codex',
      agentMeta: JSON.stringify({
        turnCompleted: true,
        nativeForkAnchor: {
          agentKind: 'codex',
          sdkSessionId: 'codex-thread-source',
          kind: 'turn',
          id: 'turn-at-boundary',
        },
      }),
      createdAt: 2500,
    });

    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        model: 'gpt-5.4',
        sdkSessionId: 'codex-thread-source',
      }),
    ]);
    selectQueue.push([target]);
    selectQueue.push([legacyUser, legacyAssistant, priorUser, priorAssistant]);
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        sdkSessionId: 'codex-thread-child',
        parentSessionId: 'src-session',
      }),
    ]);
    queryMock.mockResolvedValue([
      { role: 'user', content: '"later"' },
      { role: 'user', content: '"target"' },
    ]);
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'codex-thread-child',
      uuidMap: new Map<string, string>(),
      usedNativeForkAnchor: true,
    });

    await forkSessionAtMessage('src-session', 'target-user');

    expect(forkSdkSessionMock).toHaveBeenCalledWith('codex', {
      sourceSdkSessionId: 'codex-thread-source',
      model: 'gpt-5.4',
      providerId: 'xd',
      upToMessageId: undefined,
      lastTurnId: 'turn-at-boundary',
      tailTurnsToDrop: 2,
      title: '[Fork] Project A',
      workingDir: '/work',
      remoteHostId: null,
      shouldRestoreArchivedSource: expect.any(Function),
    });
    const txArgs = txCalls.find((call) => call.name === 'fork.session')!.args as {
      nativeForkAnchorSessionMap: Array<[string, string]>;
    };
    expect(txArgs.nativeForkAnchorSessionMap).toEqual([
      ['codex-thread-source', 'codex-thread-child'],
    ]);
  });

  it('codex path: supplies event time for native lookup when the latest copied turn has no anchor', async () => {
    const target = makeMessageRow({ id: 'target-user', role: 'user', createdAt: 3000 });
    const priorUser = makeMessageRow({ id: 'user-1', role: 'user', createdAt: 2000 });
    const olderAnchoredAssistant = makeMessageRow({
      id: 'asst-old-anchor',
      role: 'assistant',
      agentKind: 'codex',
      agentMeta: JSON.stringify({
        turnCompleted: true,
        nativeForkAnchor: {
          agentKind: 'codex',
          sdkSessionId: 'legacy-codex-thread',
          kind: 'turn',
          id: 'older-turn',
        },
      }),
      createdAt: 2250,
    });
    const priorAssistant = makeMessageRow({
      id: 'asst-1',
      role: 'assistant',
      agentKind: 'codex',
      agentMeta: JSON.stringify({ turnCompleted: true }),
      createdAt: 2500,
    });

    selectQueue.push([
      makeSourceRow({ agentKind: 'codex', sdkSessionId: 'legacy-codex-thread' }),
    ]);
    selectQueue.push([target]);
    selectQueue.push([priorUser, olderAnchoredAssistant, priorAssistant,
      makeMessageRow({ id: 'failed-error', role: 'error', createdAt: 2600 }),
    ]);
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        sdkSessionId: 'legacy-codex-child',
        parentSessionId: 'src-session',
      }),
    ]);
    queryMock.mockResolvedValue([{ role: 'user', content: '"target"' }]);
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'legacy-codex-child',
      uuidMap: new Map<string, string>(),
    });

    await forkSessionAtMessage('src-session', 'target-user');

    expect(forkSdkSessionMock).toHaveBeenCalledWith(
      'codex',
      expect.not.objectContaining({ lastTurnId: expect.anything() }),
    );
    expect(forkSdkSessionMock).toHaveBeenCalledWith(
      'codex', expect.objectContaining({ forkAtTimestampMs: 2500 }),
    );
    const txArgs = txCalls.find((call) => call.name === 'fork.session')!.args as {
      nativeForkAnchorSessionMap?: Array<[string, string]>;
    };
    expect(txArgs.nativeForkAnchorSessionMap).toBeUndefined();
  });

  it('codex path: does not reuse an older anchor after a tool-only turn', async () => {
    const priorUser = makeMessageRow({
      id: 'anchored-user',
      role: 'user',
      agentKind: 'codex',
      createdAt: 1750,
    });
    const priorAssistant = makeMessageRow({
      id: 'anchored-assistant',
      role: 'assistant',
      agentKind: 'codex',
      agentMeta: JSON.stringify({
        turnCompleted: true,
        nativeForkAnchor: {
          agentKind: 'codex',
          sdkSessionId: 'codex-thread-source',
          kind: 'turn',
          id: 'older-turn',
        },
      }),
      createdAt: 2000,
    });
    const toolOnlyUser = makeMessageRow({
      id: 'tool-only-user',
      role: 'user',
      agentKind: 'codex',
      createdAt: 2500,
    });
    const toolResult = makeMessageRow({
      id: 'tool-result',
      role: 'tool_result',
      agentKind: 'codex',
      createdAt: 2750,
    });
    const target = makeMessageRow({ id: 'target-user', role: 'user', createdAt: 3000 });

    selectQueue.push([
      makeSourceRow({ agentKind: 'codex', sdkSessionId: 'codex-thread-source' }),
    ]);
    selectQueue.push([target]);
    selectQueue.push([priorUser, priorAssistant, toolOnlyUser, toolResult]);
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        sdkSessionId: 'codex-thread-child',
        parentSessionId: 'src-session',
      }),
    ]);
    queryMock.mockResolvedValue([{ role: 'user', content: '"target"' }]);
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'codex-thread-child',
      uuidMap: new Map<string, string>(),
    });

    await forkSessionAtMessage('src-session', 'target-user');

    expect(forkSdkSessionMock).toHaveBeenCalledWith(
      'codex',
      expect.not.objectContaining({ lastTurnId: expect.anything() }),
    );
  });

  it('pi path: creates a new SDK session but leaves business-session activation to first-send lazy-create', async () => {
    const target = makeMessageRow({ id: 'target-user', role: 'user', createdAt: 3000 });
    const priorUser = makeMessageRow({
      id: 'user-1',
      role: 'user',
      content: '"hi"',
      createdAt: 2000,
    });
    const priorAssistant = makeMessageRow({
      id: 'asst-1',
      role: 'assistant',
      content: '"hi back"',
      createdAt: 2500,
    });

    selectQueue.push([makeSourceRow({
      agentKind: 'pi',
      model: 'chatgpt/gpt-5.5',
      providerId: 'openai',
      sdkSessionId: 'pi-session-source',
    })]);
    selectQueue.push([target]);
    selectQueue.push([priorUser, priorAssistant]);
    selectQueue.push([makeSourceRow({
      agentKind: 'pi',
      model: 'chatgpt/gpt-5.5',
      providerId: 'openai',
      sdkSessionId: 'pi-session-forked',
      parentSessionId: 'src-session',
      forkedAtMessageId: 'target-user',
    })]);
    queryMock.mockResolvedValue([
      { role: 'user', content: '"later"' },
      { role: 'user', content: '"target"' },
    ]);
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'pi-session-forked',
      uuidMap: new Map<string, string>(),
    });

    const result = await forkSessionAtMessage('src-session', 'target-user');

    expect(forkSdkSessionMock).toHaveBeenCalledOnce();
    expect(forkSdkSessionMock).toHaveBeenCalledWith('pi', {
      sourceSdkSessionId: 'pi-session-source',
      model: 'chatgpt/gpt-5.5',
      providerId: 'openai',
      upToMessageId: undefined,
      tailTurnsToDrop: 2,
      title: '[Fork] Project A',
      workingDir: '/work',
      remoteHostId: null,
    });
    const txArgs = txCalls.find((call) => call.name === 'fork.session')?.args as {
      newSession: Record<string, unknown>;
    };
    expect(txArgs.newSession).toMatchObject({
      agentKind: 'pi',
      model: 'chatgpt/gpt-5.5',
      providerId: 'openai',
      sdkSessionId: 'pi-session-forked',
      parentSessionId: 'src-session',
      forkedAtMessageId: 'target-user',
    });
    expect(result.parentSessionId).toBe('src-session');
  });

  it('codex path: maps preparation or thread/fork failures to a diagnosable error', async () => {
    const target = makeMessageRow({ id: 'target-user', role: 'user', createdAt: 3000 });
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        sdkSessionId: 'imported-codex-thread',
      }),
    ]);
    selectQueue.push([target]);
    queryMock.mockResolvedValue([{ role: 'user', content: '"target"' }]);
    forkSdkSessionMock.mockRejectedValueOnce(new Error('thread not found in current Codex home'));

    await expect(forkSessionAtMessage('src-session', 'target-user')).rejects.toMatchObject({
      code: 'CODEX_FORK_STATE_UNAVAILABLE',
      message: 'thread not found in current Codex home',
    });
    expect(txCalls).toHaveLength(0);
  });

  it.each(['user', 'assistant', 'first-user', 'recovered'] as const)(
    'codex history recovery forks only the selected prefix atomically: %s', async (kind) => {
      const futureTime = Date.now() + 60_000;
      const source = makeSourceRow({ agentKind: 'codex', model: 'gpt-5.5', sdkSessionId: 'damaged-thread', clearedAt: 500 });
      const target = makeMessageRow({ clientId: 'target', role: kind === 'assistant' || kind === 'recovered' ? 'assistant' : 'user', createdAt: futureTime, rowid: 20, content: '"target content"' });
      const prior = makeMessageRow({ clientId: 'source-user', role: 'user', createdAt: futureTime - 1, content: '"keep prefix"' });
      const rows = kind === 'first-user' ? [] : target.role === 'assistant' ? [prior, target] : [prior];
      selectQueue.push([source], [target]);
      if (target.role === 'assistant') selectQueue.push([makeMessageRow({ role: 'user', createdAt: futureTime, rowid: 30, content: '"future content"' })]);
      selectQueue.push(rows, [makeSourceRow({ agentKind: 'codex', sdkSessionId: null })]);
      if (kind === 'recovered') {
        queryOneMock.mockResolvedValueOnce({ id: 'recovery', created_at: futureTime + 1, rowid: 40,
          content: JSON.stringify({ reason: 'native-session-recovery', consumed: true, sourceAgentKind: 'codex', sourceModel: 'gpt-5.5', sourceProviderId: 'xd', handoff: 'old handoff with future content' }) });
      } else {
        forkSdkSessionMock.mockRejectedValueOnce(new Error('failed to prepare paginated fork: thread-store internal error: thread history projection for damaged-thread expected ordinal 259, got 258'));
      }

      const result = await forkSessionAtMessage('src-session', 'target');
      expect(txCalls).toHaveLength(1);
      const args = txCalls[0]!.args as {
        sourceClearedAt: number; targetCreatedAt: number; targetRowid: number;
        newSession: Record<string, unknown>; nativeForkAnchorSessionMap?: unknown;
        newMessageIds: Array<{ clientId: string }>; recoveryMarker: { createdAt: number; content: string; sourceMessagesDigest: string };
      };
      expect(args.sourceClearedAt).toBe(500);
      expect(args.targetCreatedAt).toBe(futureTime);
      expect(args.targetRowid).toBe(target.role === 'assistant' ? 30 : 20);
      expect(args.newSession).toMatchObject({ sdkSessionId: null, contextTokens: 0, contextWindow: 0,
        totalTokenUsage: 0, totalCostUsd: 0, parentSessionId: 'src-session', forkedAtMessageId: 'target' });
      expect(args.nativeForkAnchorSessionMap).toBeUndefined();
      expect(args.recoveryMarker.sourceMessagesDigest).toBe(computeForkSourceMessagesDigest(rows.map((row) => ({
        client_id: row.clientId, role: row.role, content: row.content, tool_use_id: row.toolUseId,
        agent_meta: row.agentMeta, agent_kind: row.agentKind, created_at: row.createdAt,
      }))));
      const marker = JSON.parse(args.recoveryMarker.content);
      expect(marker).toMatchObject({ reason: 'native-session-recovery', consumed: false,
        sourceAgentKind: 'codex', sourceModel: 'gpt-5.5', sourceProviderId: 'xd',
        sourceUserClientId: args.newMessageIds[0]?.clientId ?? null });
      expect(args.recoveryMarker.createdAt).toBe(args.newSession.createdAt);
      expect(args.recoveryMarker.createdAt).toBeLessThanOrEqual(Date.now());
      expect(marker.handoff).not.toContain('future content');
      if (rows.length) expect(marker.handoff).toContain('keep prefix');
      if (target.role === 'user') expect(marker.handoff).not.toContain('target content');
      else expect(marker.handoff).toContain('target content');
      expect(result._count?.messages).toBe(rows.length + 1);
      expect(commitContextRebuildMock).not.toHaveBeenCalled();
      expect(createMessageMock).not.toHaveBeenCalled();
      if (kind === 'recovered') expect(forkSdkSessionMock).not.toHaveBeenCalled();
      expect(source.sdkSessionId).toBe('damaged-thread');
    },
  );

  it.each(['401 Unauthorized', 'thread/fork timed out after 30000ms', 'cancelled', 'ENOSPC: no space left on device'])(
    'does not recover unrelated fork errors: %s', async (message) => {
      selectQueue.push([makeSourceRow({ agentKind: 'codex' })], [makeMessageRow({ clientId: 'target' })],
        [makeMessageRow({ role: 'assistant', content: '"history"' })]);
      forkSdkSessionMock.mockRejectedValueOnce(new Error(message));
      await expect(forkSessionAtMessage('src-session', 'target')).rejects.toMatchObject({ code: 'CODEX_FORK_STATE_UNAVAILABLE' });
      expect(txCalls).toHaveLength(0);
    },
  );

  it('codex path: projects a blocked resume preparation without exposing diagnostics', async () => {
    const target = makeMessageRow({ id: 'target-user', role: 'user', createdAt: 3000 });
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        sdkSessionId: 'imported-codex-thread',
      }),
    ]);
    selectQueue.push([target]);
    queryMock.mockResolvedValue([{ role: 'user', content: '"target"' }]);
    forkSdkSessionMock.mockRejectedValueOnce(
      new CodexResumePreparationBlockedError('live writer at /private/codex/rollout.jsonl'),
    );

    await expect(forkSessionAtMessage('src-session', 'target-user')).rejects.toMatchObject({
      code: 'CODEX_FORK_STATE_UNAVAILABLE',
      message: CODEX_RESUME_NOT_READY_WIRE_MESSAGE,
    });
    expect(txCalls).toHaveLength(0);
  });

  it.each([false, true])('strip encrypted fork copies history and recovers indexed history atomically: %s', async (recover) => {
    const source = makeSourceRow({
      agentKind: 'codex',
      model: 'gpt-5.5',
      sdkSessionId: 'codex-thread-source',
    });
    const first = makeMessageRow({ id: 'user-1', role: 'user', createdAt: 1000 });
    const second = makeMessageRow({ id: 'asst-1', role: 'assistant', createdAt: 2000 });

    selectQueue.push([source]);
    selectQueue.push([]);
    selectQueue.push([first, second]);
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        title: '[Fork·已剥离] Project A',
        sdkSessionId: recover ? null : 'codex-thread-new',
        parentSessionId: 'src-session',
        forkedAtMessageId: null,
      }),
    ]);

    if (recover) forkSdkSessionMock.mockRejectedValue(Object.assign(new Error('indexed history'), { code: 'CODEX_HISTORY_RECOVERY_REQUIRED' }));
    else forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'codex-thread-new',
      uuidMap: new Map<string, string>(),
    });

    const result = await forkSessionStripEncrypted('src-session');

    expect(forkSdkSessionMock).toHaveBeenCalledWith('codex', {
      sourceSdkSessionId: 'codex-thread-source',
      model: 'gpt-5.5',
      providerId: 'xd',
      upToMessageId: undefined,
      title: '[Fork·已剥离] Project A',
      workingDir: '/work',
      stripEncryptedReasoning: true,
      remoteHostId: null,
      shouldRestoreArchivedSource: expect.any(Function),
    });

    const txCall = txCalls.find((c) => c.name === 'fork.session');
    expect(txCall).toBeDefined();
    const txArgs = txCall!.args as {
      recoveryMarker?: { content: string; sourceMessagesDigest: string };
      targetCreatedAt: number;
      newSession: Record<string, unknown>;
      newMessageIds: Array<{ id: string; clientId: string }>;
    };
    expect(txArgs.targetCreatedAt).toBe(2001);
    expect(txArgs.newSession.id).toMatch(UUID_V4_RE);
    expect(txArgs.newSession.title).toBe('[Fork·已剥离] Project A');
    expect(txArgs.newSession.parentSessionId).toBe('src-session');
    expect(txArgs.newSession.forkedAtMessageId).toBeNull();
    expect(txArgs.newSession.providerId).toBe('xd');
    expect(txArgs.newMessageIds).toHaveLength(2);
    expect(txArgs.newSession.sdkSessionId).toBe(recover ? null : 'codex-thread-new');
    if (recover) {
      expect(txArgs.recoveryMarker!.sourceMessagesDigest).toBe(computeForkSourceMessagesDigest([first, second].map((row) => ({
        client_id: row.clientId, role: row.role, content: row.content, tool_use_id: row.toolUseId,
        agent_meta: row.agentMeta, agent_kind: row.agentKind, created_at: row.createdAt,
      }))));
      expect(JSON.parse(txArgs.recoveryMarker!.content)).toMatchObject({
        reason: 'native-session-recovery', consumed: false, sourceSdkSessionId: 'codex-thread-source',
        handoff: expect.stringContaining('[User]\nhello'),
      });
    } else expect(txArgs.recoveryMarker).toBeUndefined();
    expect(result.parentSessionId).toBe('src-session');
  });

  it('reuses an existing strip-fork child instead of forking twice', async () => {
    const source = makeSourceRow({
      agentKind: 'codex',
      model: 'gpt-5.5',
      sdkSessionId: 'codex-thread-source',
    });
    const existing = makeSourceRow({
      id: 'already-stripped',
      agentKind: 'codex',
      title: '[Fork·已剥离] Project A',
      sdkSessionId: 'codex-thread-stripped',
      parentSessionId: 'src-session',
      forkedAtMessageId: null,
      status: 'active',
    });
    selectQueue.push([source]);
    selectQueue.push([existing]);
    selectQueue.push([]);
    selectQueue.push([]);

    const result = await forkSessionStripEncrypted('src-session');

    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    expect(txCalls).toHaveLength(0);
    expect(result.id).toBe('already-stripped');
    expect(result.parentSessionId).toBe('src-session');
  });

  it('does not reuse a strip-fork child after the source history has advanced', async () => {
    const source = makeSourceRow({
      agentKind: 'codex',
      model: 'gpt-5.5',
      sdkSessionId: 'codex-thread-source',
    });
    const existing = makeSourceRow({
      id: 'already-stripped',
      agentKind: 'codex',
      title: '[Fork·已剥离] Project A',
      sdkSessionId: 'codex-thread-stripped',
      parentSessionId: 'src-session',
      forkedAtMessageId: null,
      status: 'active',
      createdAt: 1500,
    });
    const later = makeMessageRow({ id: 'user-2', role: 'user', createdAt: 3000 });
    selectQueue.push([source]);
    selectQueue.push([existing]);
    selectQueue.push([later]);
    selectQueue.push([makeMessageRow({ id: 'copied-old', role: 'user', createdAt: 1000 })]);
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        title: '[Fork·已剥离] Project A',
        sdkSessionId: 'codex-thread-new',
        parentSessionId: 'src-session',
        forkedAtMessageId: null,
      }),
    ]);
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'codex-thread-new',
      uuidMap: new Map<string, string>(),
    });

    const result = await forkSessionStripEncrypted('src-session');

    expect(forkSdkSessionMock).toHaveBeenCalled();
    expect(result.parentSessionId).toBe('src-session');
  });

  it('reuses the newest strip-fork child that still covers source history', async () => {
    const source = makeSourceRow({
      agentKind: 'codex',
      model: 'gpt-5.5',
      sdkSessionId: 'codex-thread-source',
    });
    const older = makeSourceRow({
      id: 'strip-old',
      agentKind: 'codex',
      title: '[Fork·已剥离] Project A',
      sdkSessionId: 'codex-thread-old',
      parentSessionId: 'src-session',
      forkedAtMessageId: null,
      status: 'active',
      createdAt: 1000,
    });
    const newer = makeSourceRow({
      id: 'strip-new',
      agentKind: 'codex',
      title: '[Fork·已剥离] Project A',
      sdkSessionId: 'codex-thread-new',
      parentSessionId: 'src-session',
      forkedAtMessageId: null,
      status: 'active',
      createdAt: 4000,
    });
    selectQueue.push([source]);
    selectQueue.push([older, newer]);
    selectQueue.push([makeMessageRow({ id: 'user-2', role: 'user', createdAt: 3000 })]);
    selectQueue.push([makeMessageRow({ id: 'copied', role: 'user', createdAt: 3000 })]);

    const result = await forkSessionStripEncrypted('src-session');

    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    expect(result.id).toBe('strip-new');
  });

  it('remaps agentMeta uuid via maker uuidMap so chained fork (B → C) keeps valid uuids', async () => {
    await writeClaudeJsonl('sdk-uuid-source', '/work', [
      {
        type: 'assistant',
        uuid: 'old-asst-uuid',
        parentUuid: 'old-user-uuid',
        sessionId: 'sdk-uuid-source',
        message: { id: 'old-asst-request', content: [{ type: 'text', text: 'hi back' }] },
      },
    ]);
    const target = makeMessageRow({ id: 'target-user', role: 'user', createdAt: 3000 });
    const priorUser = makeMessageRow({
      id: 'user-1',
      role: 'user',
      content: '"hi"',
      agentMeta: JSON.stringify({ uuid: 'old-user-uuid' }),
      createdAt: 2000,
    });
    const priorAssistant = makeMessageRow({
      id: 'asst-1',
      role: 'assistant',
      content: '"hi back"',
      agentMeta: JSON.stringify({ uuid: 'old-asst-uuid', parentUuid: 'old-user-uuid' }),
      createdAt: 2500,
    });

    selectQueue.push([makeSourceRow()]);
    selectQueue.push([target]);
    selectQueue.push([priorUser, priorAssistant]);

    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'sdk-new-session-uuid',
      uuidMap: new Map<string, string>([
        ['old-user-uuid', 'new-user-uuid'],
        ['old-asst-uuid', 'new-asst-uuid'],
      ]),
    });

    selectQueue.push([makeSourceRow({ sdkSessionId: 'sdk-new-session-uuid' })]);

    await forkSessionAtMessage('src-session', 'target-user');

    const txCall = txCalls.find((c) => c.name === 'fork.session');
    expect(txCall).toBeDefined();
    const txArgs = txCall!.args as {
      uuidMap: Array<[string, string]>;
      newMessageIds: Array<{ id: string; clientId: string }>;
    };
    expect(txArgs.uuidMap).toEqual([
      ['old-user-uuid', 'new-user-uuid'],
      ['old-asst-uuid', 'new-asst-uuid'],
    ]);
    expect(txArgs.newMessageIds).toHaveLength(2);
  });

  it.each(['ready', 'old-peer', 'timeout'])('forks on the provider device without a local fallback: %s', async (mode) => {
    selectQueue.push([makeSourceRow({ agentDeviceId: 'device-b', providerId: 'shared-provider' })]);
    selectQueue.push([makeMessageRow({ clientId: 'target-user', createdAt: 3000 })]);
    selectQueue.push([makeMessageRow({ role: 'assistant', agentMeta: JSON.stringify({ uuid: 'old-anchor' }) })]);
    selectQueue.push([makeSourceRow({ id: 'child', agentDeviceId: 'device-b' })]);
    remoteInvokeMock.mockImplementation(async (_device, _channel, [request]) => {
      if (request.op === 'caps') return { ok: true, result: {
        version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 2048,
        ...(mode !== 'old-peer' ? { nativeFork: true } : {}),
      } };
      if (mode === 'timeout') return { ok: false, error: { code: 'TIMEOUT', message: 'unknown outcome' } };
      return { ok: true, result: { newSdkSessionId: 'native-child', uuidMap: [['old-anchor', 'new-anchor']] } };
    });
    if (mode === 'ready') {
      await forkSessionAtMessage('src-session', 'target-user');
      const args = txCalls[0].args as { newSession: Record<string, unknown>; uuidMap: unknown };
      expect(args.newSession).toMatchObject({ agentDeviceId: 'device-b', providerId: 'shared-provider', sdkSessionId: 'native-child' });
      expect(args.uuidMap).toEqual([['old-anchor', 'new-anchor']]);
      expect(remoteInvokeMock).toHaveBeenLastCalledWith('device-b', 'maker:remote-agent:v1', [
        expect.objectContaining({ op: 'fork', sourceSessionId: 'src-session', newSessionId: args.newSession.id, upToMessageId: 'old-anchor' }),
      ]);
    } else {
      await expect(forkSessionAtMessage('src-session', 'target-user')).rejects.toThrow(
        mode === 'old-peer' ? 'REMOTE_AGENT_PEER_TOO_OLD' : /unknown outcome|TIMEOUT|UNREACHABLE/,
      );
      expect(txCalls).toHaveLength(0);
    }
    expect(remoteInvokeMock).toHaveBeenCalledTimes(mode === 'old-peer' ? 1 : 2);
    expect(forkSdkSessionMock).not.toHaveBeenCalled();
  });

  it.each(['ready', 'fork-failed', 'wrong-executor', 'wrong-child', 'member-denied'] as const)(
    'pins shared native fork to M and preserves the source authorization: %s', async mode => {
      const owner = 'share:history-share';
      const executor = providerShareHostPeer('history-share', 'executor-m');
      const sourceGeneration = '11111111-1111-4111-8111-111111111111';
      const childGeneration = '22222222-2222-4222-8222-222222222222';
      selectQueue.push([makeSourceRow({ agentDeviceId: owner, sdkSessionId: 'native-on-m' })]);
      selectQueue.push([makeMessageRow({ clientId: 'target-user', createdAt: 3000 })]);
      selectQueue.push([makeMessageRow({ role: 'assistant', agentMeta: JSON.stringify({ uuid: 'old-anchor' }) })]);
      selectQueue.push([makeSourceRow({ agentDeviceId: owner, sdkSessionId: 'native-child-on-m' })]);
      const authorizedTasks = new Set<string>();
      remoteInvokeMock.mockImplementation(async (device, _channel, [request]) => {
        if (device === owner && request.op === 'direct-locate') {
          return mode === 'member-denied'
            ? { ok: false, error: { code: 'REMOTE_AGENT_UNAVAILABLE', message: 'member denied' } }
            : { ok: true, result: { deviceId: 'executor-m' } };
        }
        if (device === owner && request.op === 'allocate') {
          expect(request.preferredExecutorDeviceId).toBe('executor-m');
          authorizedTasks.add(request.sessionId);
          return { ok: true, result: { deviceId: mode === 'wrong-executor' || (mode === 'wrong-child' && request.sessionId !== 'src-session')
            ? 'executor-other' : 'executor-m',
            generation: request.sessionId === 'src-session' ? sourceGeneration : childGeneration } };
        }
        if (device === owner && request.op === 'direct-release') {
          expect(request.sessionId).not.toBe('src-session');
          expect(request.generation).toBe(childGeneration);
          authorizedTasks.delete(request.sessionId);
          return { ok: true, result: {} };
        }
        if (request.op === 'caps') return { ok: true, result: {
          version: 1, agents: [{ kind: 'claude-code', available: true }], maxRuns: 16,
          uploadChunkBytes: 1024, maxPayloadBytes: 2048, nativeFork: true, directGuestExecution: true,
        } };
        if (request.op === 'fork') {
          if (device !== executor) return { ok: false, error: { code: 'REMOTE_AGENT_INVALID', message: 'O does not own this native source' } };
          expect(authorizedTasks.has(request.sourceSessionId)).toBe(true);
          expect(authorizedTasks.has(request.newSessionId)).toBe(true);
          expect(request.sourceSdkSessionId).toBe('native-on-m');
          return mode === 'fork-failed'
            ? { ok: false, error: { code: 'REMOTE_AGENT_FORK_FAILED', message: 'native fork failed' } }
            : { ok: true, result: { newSdkSessionId: 'native-child-on-m', uuidMap: [] } };
        }
        throw new Error(`unexpected history request ${device}/${request.op}`);
      });
      if (mode === 'ready') {
        await forkSessionAtMessage('src-session', 'target-user');
        const args = txCalls[0].args as { newSession: Record<string, unknown> };
        expect(args.newSession).toMatchObject({ agentDeviceId: owner, sdkSessionId: 'native-child-on-m' });
        expect(authorizedTasks.has(String(args.newSession.id))).toBe(true);
      } else if (mode === 'fork-failed') {
        await forkSessionAtMessage('src-session', 'target-user');
        const args = txCalls[0].args as { newSession: Record<string, unknown> };
        expect(args.newSession).toMatchObject({ agentDeviceId: owner, sdkSessionId: null });
        expect(forkRecoveryContentFromTx()).toMatchObject({ reason: 'native-session-recovery', sourceAgentKind: 'cc' });
        expect([...authorizedTasks]).toEqual(['src-session']);
      } else {
        await expect(forkSessionAtMessage('src-session', 'target-user')).rejects.toThrow();
        expect(txCalls).toHaveLength(0);
        if (mode === 'wrong-child') expect([...authorizedTasks]).toEqual(['src-session']);
      }
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
      const forks = remoteInvokeMock.mock.calls.filter(([, , [request]]) => request.op === 'fork');
      expect(forks).toHaveLength(mode === 'ready' || mode === 'fork-failed' ? 1 : 0);
      expect(forks.every(([device]) => device === executor)).toBe(true);
      expect(remoteInvokeMock.mock.calls.filter(([device]) => device === owner)
        .some(([, , [request]]) => 'sourceSdkSessionId' in request)).toBe(false);
    },
  );

  it('hands a remote Claude fork over from chat history when the anchor is gone from the native conversation', async () => {
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-f-'));
    tempDirs.push(fixtureRoot);
    const nativeFork = vi.fn(async () => {
      throw new Error('Message pre-compact-reply not found in session native-after-compact');
    });
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async () => { throw new Error('not used'); },
      forkHosted: nativeFork,
      controllerTrust: () => 'owner', isControllerAuthorized: () => true,
      captureOwner: () => 'owner', isOwnerCurrent: () => true,
      runsRoot: fixtureRoot,
    });
    try {
      const reply = makeMessageRow({ id: 'reply', clientId: 'reply-cid', role: 'assistant', createdAt: 2500,
        agentMeta: JSON.stringify({ uuid: 'pre-compact-reply', sdkSessionId: 'native-before-compact' }) });
      selectQueue.push([makeSourceRow({ agentDeviceId: 'device-b', sdkSessionId: 'native-after-compact' })]);
      selectQueue.push([reply]);
      selectQueue.push([]);
      selectQueue.push([makeMessageRow({ id: 'user-1', role: 'user', createdAt: 2000 }), reply]);
      selectQueue.push([makeSourceRow({ id: 'child', agentDeviceId: 'device-b', sdkSessionId: null })]);
      remoteInvokeMock.mockImplementation(async (_device, _channel, [request]) =>
        host.handle('controller-a', JSON.parse(JSON.stringify(request))).then(
          result => ({ ok: true, result }),
          (error: Error) => ({ ok: false, error: { code: 'IPC_ERROR', message: error.message } }),
        ));

      await forkSessionAtMessage('src-session', 'reply-cid');

      expect(nativeFork).toHaveBeenCalledWith('claude-code', expect.objectContaining({
        sourceSdkSessionId: 'native-after-compact', upToMessageId: 'pre-compact-reply',
      }));
      const args = txCalls[0].args as { newSession: Record<string, unknown>; newMessageIds: unknown[] };
      expect(args.newSession).toMatchObject({ agentDeviceId: 'device-b', agentKind: 'cc', sdkSessionId: null });
      expect(args.newMessageIds).toHaveLength(2);
      expect(forkRecoveryContentFromTx()).toMatchObject({ reason: 'native-session-recovery', sourceAgentKind: 'cc' });
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
  });

  it.each(['remote', 'local', 'remote-fork-failed', 'remote-moved-twice', 'remote-moved-twice-fork-failed'] as const)(
    'keeps the earlier conversation when forking from the first user after the history moved between computers: %s', async (mode) => {
      const agentDeviceId = mode === 'local' ? null : 'device-b';
      const movedTwice = mode === 'remote-moved-twice' || mode === 'remote-moved-twice-fork-failed';
      const forkFailed = mode === 'remote-fork-failed' || mode === 'remote-moved-twice-fork-failed';
      const notice = 'Your native conversation history was restored on another computer.';
      const question = makeMessageRow({ id: 'question', clientId: 'question-client', role: 'user', createdAt: 1000, rowid: 1,
        content: 'Remember the code word amber.' });
      const reply = makeMessageRow({ id: 'reply', clientId: 'reply-client', role: 'assistant', createdAt: 2000, rowid: 2,
        content: 'Noted.', agentMeta: JSON.stringify({ uuid: 'reply-before-move', sdkSessionId: 'native-before-move' }) });
      const move = makeMessageRow({ id: 'move', clientId: 'move-client', role: 'agent_switch', createdAt: 2500, rowid: 3,
        content: JSON.stringify({ fromAgentKind: 'cc', toAgentKind: 'cc', fromModel: 'claude-sonnet-4-6',
          fromSdkSessionId: 'native-before-move', handoff: notice, resumed: true, nativeHistory: 'restored', consumed: true }) });
      selectQueue.push([makeSourceRow({ agentDeviceId, sdkSessionId: 'native-after-move' })]);
      selectQueue.push([makeMessageRow({ clientId: 'unsent-client', role: 'user', createdAt: 3000, rowid: 4 })]);
      const movedAgain = !movedTwice ? [] : [
        makeMessageRow({ id: 'refused', clientId: 'refused-client', role: 'user', createdAt: 2600, rowid: 4,
          content: 'Which code word did I give you?' }),
        makeMessageRow({ id: 'model-card', clientId: 'model-change:refused-client', role: 'assistant', createdAt: 2610, rowid: 4,
          content: '', agentMeta: JSON.stringify({ modelChange: { toModel: 'claude-sonnet-4-6' } }) }),
        makeMessageRow({ id: 'refusal', clientId: 'refusal-client', role: 'error', createdAt: 2650, rowid: 4,
          content: JSON.stringify({ message: 'Nothing was sent', reason: 'claude-session-login-mismatch' }) }),
        makeMessageRow({ ...move, id: 'move-again', clientId: 'move-again-client', createdAt: 2700, rowid: 5,
          content: JSON.stringify({ ...JSON.parse(move.content), fromSdkSessionId: 'native-between-moves', fromAgentDeviceId: 'device-c' }) }),
      ];
      selectQueue.push([question, reply, move, ...movedAgain]);
      selectQueue.push([makeSourceRow({ id: 'child', agentDeviceId })]);
      const child = { newSdkSessionId: 'native-child', uuidMap: [['reply-before-move', 'reply-in-child']] as Array<[string, string]> };
      forkSdkSessionMock.mockResolvedValue({ ...child, uuidMap: new Map(child.uuidMap) });
      remoteInvokeMock.mockImplementation(async (_device, _channel, [request]) => {
        if (request.op === 'caps') return { ok: true, result: {
          version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 2048, nativeFork: true,
        } };
        return forkFailed
          ? { ok: false, error: { code: 'REMOTE_AGENT_FORK_FAILED', message: 'native fork failed' } }
          : { ok: true, result: child };
      });

      await forkSessionAtMessage('src-session', 'unsent-client');

      const anchored = expect.objectContaining({ sourceSdkSessionId: 'native-after-move', upToMessageId: 'reply-before-move' });
      if (mode === 'local') expect(forkSdkSessionMock).toHaveBeenCalledWith('claude-code', anchored);
      else expect(remoteInvokeMock).toHaveBeenLastCalledWith('device-b', 'maker:remote-agent:v1', [anchored]);
      const args = txCalls[0].args as {
        newSession: Record<string, unknown>; resetHandoffBoundaryClientId: string | null; recoveryMarker?: unknown;
      };
      if (forkFailed) {
        expect(args.newSession).toMatchObject({ agentDeviceId, sdkSessionId: null });
        expect(args.resetHandoffBoundaryClientId).toBeNull();
        const { handoff } = forkRecoveryContentFromTx();
        expect(handoff).toContain('Remember the code word amber.');
        expect(handoff).toContain('Noted.');
        expect(handoff).not.toContain(notice);
        expect(handoff).not.toContain('Which code word did I give you?');
      } else {
        expect(args.newSession).toMatchObject({ agentDeviceId, sdkSessionId: 'native-child' });
        expect(args.resetHandoffBoundaryClientId).toBe(movedTwice ? 'move-again-client' : 'move-client');
        expect(args.recoveryMarker).toBeUndefined();
      }
    },
  );

  it.each(['legacy-null', 'REMOTE_AGENT_INVALID', 'REMOTE_AGENT_PEER_TOO_OLD', 'malformed'])(
    'falls back to O only for an explicit legacy history response: %s', async mode => {
      const owner = 'share:legacy-share';
      selectQueue.push([makeSourceRow({ agentDeviceId: owner })]);
      selectQueue.push([makeMessageRow({ clientId: 'target-user', createdAt: 3000 })]);
      selectQueue.push([makeMessageRow({ role: 'assistant', agentMeta: JSON.stringify({ uuid: 'old-anchor' }) })]);
      selectQueue.push([makeSourceRow({ agentDeviceId: owner })]);
      remoteInvokeMock.mockImplementation(async (device, _channel, [request]) => {
        expect(device).toBe(owner);
        if (request.op === 'direct-locate') return mode === 'legacy-null' || mode === 'malformed'
          ? { ok: true, result: mode === 'legacy-null' ? null : {} }
          : { ok: false, error: { code: 'IPC_ERROR', message: `[${mode}] unsupported operation` } };
        if (request.op === 'caps') return { ok: true, result: { version: 1, agents: [],
          maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 2048, nativeFork: true } };
        expect(request.op).toBe('fork');
        return { ok: true, result: { newSdkSessionId: 'legacy-child', uuidMap: [] } };
      });
      if (mode === 'malformed') {
        await expect(forkSessionAtMessage('src-session', 'target-user')).rejects.toThrow('invalid shared task location');
        expect(remoteInvokeMock).toHaveBeenCalledTimes(1);
        expect(txCalls).toHaveLength(0);
      } else {
        await forkSessionAtMessage('src-session', 'target-user');
        expect((txCalls[0].args as { newSession: Record<string, unknown> }).newSession)
          .toMatchObject({ agentDeviceId: owner, sdkSessionId: 'legacy-child' });
      }
    },
  );

  it('forks M-owned native history through orchestration while O and another guest reject it', async () => {
    const ownerRoute = 'share:history-share';
    const target = providerShareHostPeer('history-share', 'executor-m');
    const authorizedTasks = new Set(['src-session']);
    const nativeFork = vi.fn(async () => ({ newSdkSessionId: 'native-child-on-m', uuidMap: new Map<string, string>() }));
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-f-'));
    tempDirs.push(fixtureRoot);
    const createHost = (name: string) => createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async input => {
        let finish!: () => void;
        const closed = new Promise<void>(resolve => { finish = resolve; });
        return { id: 'native-source-on-m', agentKind: input.kind, model: input.options.model,
          async send() {}, async steer() {}, async abort() {}, async close() { finish(); },
          events: () => ({ async *[Symbol.asyncIterator]() { await closed; } }),
          getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
          setInteractionResolver() {},
        };
      },
      forkHosted: nativeFork,
      controllerTrust: () => 'guest', isControllerAuthorized: () => true,
      providerAccess: { resolve: async (_kind, _model, _provider, _controller, task) => authorizedTasks.has(task!) ? 'provider' : null,
        isAllowed: (_provider, _controller, _model, task) => authorizedTasks.has(task!) },
      bindGuestProviderRoute: async () => ({ providerId: 'provider', routeToken: 'fixture', modelIds: ['claude-sonnet-4-6'], release() {} }),
      captureOwner: () => 'owner', isOwnerCurrent: () => true,
      runsRoot: path.join(fixtureRoot, name),
    });
    const executor = createHost('m');
    const owner = createHost('o');
    const poller = new RemoteAgentPoller(async ([request]) => executor.handle('guest-a', request));
    const client = new RemoteAgentRunClient(randomUUID(), poller, {
      onEvent() {}, onState() {}, onWs() {}, onClosed() {}, onRequest: async () => ({ type: 'callback', value: undefined }),
    }, randomUUID);
    try {
      await client.open('claude-code', { sessionId: 'src-session', virtualWorkspace: true,
        options: { model: 'claude-sonnet-4-6' }, workspace: { workingDir: '/fixture', platform: 'linux', shell: 'sh' },
        projectFiles: [], ancestorFiles: [], personal: { files: [] }, mcpServers: [],
      });
      await client.close('close', 'navigation');
      selectQueue.push([makeSourceRow({ agentDeviceId: ownerRoute, sdkSessionId: 'native-source-on-m' })]);
      selectQueue.push([makeMessageRow({ clientId: 'target-user', createdAt: 3000 })]);
      selectQueue.push([makeMessageRow({ role: 'assistant', agentMeta: JSON.stringify({ uuid: 'old-anchor' }) })]);
      selectQueue.push([makeSourceRow({ agentDeviceId: ownerRoute, sdkSessionId: 'native-child-on-m' })]);
      remoteInvokeMock.mockImplementation(async (device, _channel, [request]) => {
        if (device === ownerRoute && request.op === 'direct-locate') return { ok: true, result: { deviceId: 'executor-m' } };
        if (device === ownerRoute && request.op === 'allocate') {
          authorizedTasks.add(request.sessionId);
          return { ok: true, result: { deviceId: 'executor-m', generation: randomUUID() } };
        }
        const host = device === target ? executor : owner;
        const result = await host.handle('guest-a', JSON.parse(JSON.stringify(request)));
        return { ok: true, result: request.op === 'caps' ? { ...result as object, directGuestExecution: true } : result };
      });
      await forkSessionAtMessage('src-session', 'target-user');
      const request = remoteInvokeMock.mock.calls.find(([, , [request]]) => request.op === 'fork')![2][0];
      expect(nativeFork).toHaveBeenCalledTimes(1);
      expect((txCalls[0].args as { newSession: Record<string, unknown> }).newSession)
        .toMatchObject({ agentDeviceId: ownerRoute, sdkSessionId: 'native-child-on-m' });
      await expect(owner.handle('guest-a', request)).rejects.toThrow('REMOTE_AGENT_INVALID');
      await expect(executor.handle('guest-b', request)).rejects.toThrow('REMOTE_AGENT_INVALID');
      expect(nativeFork).toHaveBeenCalledTimes(1);
    } finally {
      await client.close('close', 'navigation');
      await executor.purgeControllers(() => true);
      await owner.purgeControllers(() => true);
      await executor.dispose();
      await owner.dispose();
    }
  });

  it.each([
    ['old-device', 'current-device'],
    [null, 'current-device'],
    ['old-device', null],
  ])('forks the historical device %s after moving to %s', async (fromAgentDeviceId, currentDevice) => {
    selectQueue.push([makeSourceRow({ agentKind: 'codex', agentDeviceId: currentDevice })]);
    selectQueue.push([makeMessageRow({ clientId: 'target-user', createdAt: 3000, rowid: 30 })]);
    selectQueue.push([]);
    selectQueue.push([makeSourceRow({ agentKind: 'codex', agentDeviceId: fromAgentDeviceId })]);
    queryOneMock.mockResolvedValueOnce(null).mockResolvedValueOnce({
      content: JSON.stringify({ fromAgentKind: 'codex', fromAgentDeviceId, fromProviderId: 'openai',
        fromModel: 'gpt-5.4', fromSdkSessionId: 'historical-native' }),
      created_at: 4000, rowid: 40,
    });
    remoteInvokeMock.mockImplementation(async (_device, _channel, [request]) => ({
      ok: true, result: request.op === 'caps'
        ? { version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 2048, nativeFork: true }
        : { newSdkSessionId: 'native-child', uuidMap: [] },
    }));
    await forkSessionAtMessage('src-session', 'target-user');
    if (fromAgentDeviceId) {
      expect(remoteInvokeMock).toHaveBeenLastCalledWith(fromAgentDeviceId, 'maker:remote-agent:v1', [
        expect.objectContaining({ op: 'fork', sourceSdkSessionId: 'historical-native' }),
      ]);
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
    } else {
      expect(forkSdkSessionMock).toHaveBeenCalledWith('codex', expect.objectContaining({ sourceSdkSessionId: 'historical-native' }));
      expect(remoteInvokeMock).not.toHaveBeenCalled();
    }
    expect((txCalls[0].args as { newSession: Record<string, unknown> }).newSession.agentDeviceId).toBe(fromAgentDeviceId);
  });

  it('refuses the encrypted-content fork for a Codex task whose agent runs on another computer', async () => {
    selectQueue.push([makeSourceRow({ agentKind: 'codex', agentDeviceId: 'device-b' })]);

    await expect(forkSessionStripEncrypted('src-session')).rejects.toMatchObject({
      code: 'REMOTE_NOT_SUPPORTED',
    });
    expect(forkSdkSessionMock).not.toHaveBeenCalled();
  });

  it('throws SOURCE_NEVER_RAN when source.sdkSessionId is null; maker not invoked', async () => {
    selectQueue.push([makeSourceRow({ sdkSessionId: null })]);
    selectQueue.push([makeMessageRow({ clientId: 'any-msg' })]);

    await expect(forkSessionAtMessage('src-session', 'any-msg')).rejects.toMatchObject({
      code: 'SOURCE_NEVER_RAN',
    });

    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    expect(txCalls).toHaveLength(0);
  });

  it('rejects a historical target invalidated by context rebuild', async () => {
    const target = makeMessageRow({
      id: 'stale-history',
      clientId: 'stale-history-client',
      role: 'assistant',
      createdAt: 2500,
      rowid: 20,
    });
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        sdkSessionId: 'current-codex-thread',
      }),
    ]);
    selectQueue.push([target]);
    queryOneMock.mockResolvedValueOnce({ id: 'later-context-rebuild' });

    await expect(forkSessionAtMessage('src-session', 'stale-history-client')).rejects.toMatchObject(
      { code: 'UNSUPPORTED_HISTORY' },
    );

    expect(queryOneMock).toHaveBeenCalledWith(expect.stringContaining("role = 'context_rebuild'"), [
      'src-session',
      2500,
      2500,
      20,
    ]);
    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    expect(txCalls).toHaveLength(0);
  });

  it('forks overflow-rebuilt history as a fresh native session with handoff', async () => {
    const target = makeMessageRow({
      id: 'stale-history',
      clientId: 'stale-history-client',
      role: 'assistant',
      createdAt: 2500,
      rowid: 20,
    });
    const priorUser = makeMessageRow({
      id: 'user-1',
      clientId: 'user-1-client',
      role: 'user',
      createdAt: 2000,
      rowid: 10,
    });
    selectQueue.push([
      makeSourceRow({
        agentKind: 'pi',
        sdkSessionId: 'fresh-after-rebuild',
      }),
    ]);
    selectQueue.push([target]);
    selectQueue.push([]);
    selectQueue.push([priorUser, target]);
    selectQueue.push([
      makeSourceRow({
        id: 'forked-id',
        title: '[Fork] Project A',
        agentKind: 'pi',
        sdkSessionId: null,
        parentSessionId: 'src-session',
      }),
    ]);
    queryOneMock.mockResolvedValueOnce({
      id: 'later-overflow-rebuild',
      content: JSON.stringify({
        reason: 'context-overflow',
        handoff: 'hidden',
        consumed: true,
      }),
    });

    await forkSessionAtMessage('src-session', 'stale-history-client');

    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    expect(txCalls.some((call) => call.name === 'fork.session')).toBe(true);
    expect(forkRecoveryContentFromTx()).toMatchObject({
      handoff: expect.stringContaining("exceeded the model's context window"),
      reason: 'context-overflow',
      sourceAgentKind: 'pi',
      sourceModel: 'claude-sonnet-4-6',
      sourceProviderId: 'xd',
    });
  });

  it('sizes the fork handoff with the window resolved for the source route', async () => {
    const forkWithWindow = async (window: number | null) => {
      const rows = Array.from({ length: 6 }, (_, index) => makeMessageRow({
        id: `row-${index}`, clientId: `row-${index}-client`, role: index % 2 ? 'assistant' : 'user',
        content: JSON.stringify(`turn ${index} `.repeat(3000)), createdAt: 2000 + index, rowid: 10 + index,
      }));
      const target = rows[rows.length - 1];
      selectQueue.push([makeSourceRow({ agentKind: 'pi', sdkSessionId: 'fresh-after-rebuild' })]);
      selectQueue.push([target]);
      selectQueue.push([]);
      selectQueue.push(rows);
      selectQueue.push([makeSourceRow({
        id: 'forked-id', title: '[Fork] Project A', agentKind: 'pi', sdkSessionId: null, parentSessionId: 'src-session',
      })]);
      queryOneMock.mockResolvedValueOnce({
        id: 'later-overflow-rebuild',
        content: JSON.stringify({ reason: 'context-overflow', handoff: 'hidden', consumed: true }),
      });
      txCalls.length = 0;
      handoffWindow.calls = [];
      handoffWindow.next = window;
      try {
        await forkSessionAtMessage('src-session', target.clientId);
      } finally {
        handoffWindow.next = null;
      }
      return String(forkRecoveryContentFromTx().handoff);
    };

    const unsized = await forkWithWindow(null);
    const sized = await forkWithWindow(8_000);

    expect(handoffWindow.calls).toEqual([['src-session', expect.objectContaining({
      agentKind: 'pi', model: 'claude-sonnet-4-6', providerId: 'xd', agentDeviceId: null,
    })]]);
    expect(sized.length).toBeLessThan(unsized.length);
  });

  it.each([
    {
      name: 'a task running on a plugin engine',
      source: { agentKind: 'acp', providerId: PLUGIN_PROVIDER, model: 'deepseek-v4-pro', sdkSessionId: 'acp-native' },
      exit: null,
    },
    {
      name: 'a plugin engine segment the task later left',
      source: { agentKind: 'cc', sdkSessionId: 'claude-now' },
      exit: {
        fromAgentKind: 'acp', toAgentKind: 'cc', fromModel: 'deepseek-v4-pro', fromProviderId: PLUGIN_PROVIDER,
        fromSdkSessionId: 'acp-native', fromAgentDeviceId: null, handoff: 'switch handoff',
      },
    },
  ])('forks $name on that engine from Cindy\'s record', async ({ source, exit }) => {
    const priorUser = makeMessageRow({ id: 'u1', clientId: 'u1-client', role: 'user', createdAt: 2000, rowid: 10, agentKind: 'acp' });
    const result = makeMessageRow({
      id: 'r1', clientId: 'r1-client', role: 'tool_result', createdAt: 2100, rowid: 11, agentKind: 'acp',
      content: JSON.stringify({ content: [{ type: 'audio', mimeType: 'audio/wav', transcript: 'spoken receipt', data: 'UklGRgAAAABXQVZF' }] }),
    });
    const target = makeMessageRow({
      id: 'a1', clientId: 'a1-client', role: 'assistant', content: '"done"', createdAt: 2500, rowid: 20, agentKind: 'acp',
    });
    selectQueue.push(
      [makeSourceRow(source)],
      [target],
      [],
      [priorUser, result, target],
      [makeSourceRow({ id: 'forked-id', agentKind: 'acp', sdkSessionId: null, parentSessionId: 'src-session' })],
    );
    queryOneMock.mockResolvedValueOnce(null);
    if (exit) queryOneMock.mockResolvedValueOnce({ content: JSON.stringify(exit), created_at: 4000, rowid: 40 });

    await forkSessionAtMessage('src-session', 'a1-client');

    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    expect(remoteInvokeMock).not.toHaveBeenCalled();
    const txArgs = txCalls.find((call) => call.name === 'fork.session')!.args as { newSession: Record<string, unknown> };
    expect(txArgs.newSession).toMatchObject({
      agentKind: 'acp', providerId: PLUGIN_PROVIDER, model: 'deepseek-v4-pro', sdkSessionId: null,
      parentSessionId: 'src-session', fastMode: false,
    });
    const recovery = forkRecoveryContentFromTx();
    expect(recovery.handoff).toContain('[audio omitted]');
    expect(recovery.handoff).toContain('spoken receipt');
    expect(recovery.handoff).not.toContain('UklGRgAAAABXQVZF');
    expect(recovery).toMatchObject({
      handoff: expect.stringContaining('could not be safely transferred'),
      reason: 'native-session-recovery',
      sourceAgentKind: 'acp',
      sourceModel: 'deepseek-v4-pro',
      sourceProviderId: PLUGIN_PROVIDER,
    });
  });

  it('forks a plugin engine task before its first message without queuing a handoff', async () => {
    const first = makeMessageRow({ id: 'u1', clientId: 'u1-client', role: 'user', createdAt: 2000, rowid: 10 });
    selectQueue.push(
      [makeSourceRow({ agentKind: 'acp', providerId: PLUGIN_PROVIDER, model: 'deepseek-v4-pro', sdkSessionId: null })],
      [first],
      [],
      [makeSourceRow({ id: 'forked-id', agentKind: 'acp', sdkSessionId: null, parentSessionId: 'src-session' })],
    );

    const child = await forkSessionAtMessage('src-session', 'u1-client');

    expect(txCalls.find((call) => call.name === 'fork.session')?.args).toMatchObject({
      newSession: { agentKind: 'acp', providerId: PLUGIN_PROVIDER, sdkSessionId: null },
    });
    expect(child._count?.messages).toBe(0);
    expect(commitContextRebuildMock).not.toHaveBeenCalled();
    expect(createMessageMock).not.toHaveBeenCalled();
  });

  it.each(['device-b', 'share:share-1'])('forks and opens a side chat for a plugin engine task running on %s', async (agentDeviceId) => {
    const source = makeSourceRow({
      source: 'desktop',
      agentKind: 'acp',
      agentDeviceId,
      providerId: PLUGIN_PROVIDER,
      model: 'gemini-4-neon',
      sdkSessionId: 'acp-native',
      lastTurnEndedAt: 2600,
    });
    const question = makeMessageRow({ id: 'u1', clientId: 'u1-client', role: 'user', createdAt: 2000, rowid: 10 });
    const reply = makeMessageRow({ id: 'a1', clientId: 'a1-client', role: 'assistant', createdAt: 2500, rowid: 20 });
    selectQueue.push(
      [source],
      [{ clientId: 'a1-client' }],
      [source],
      [reply],
      [],
      [question, reply],
      [makeSourceRow({ id: 'child', source: 'side-chat', agentKind: 'acp', agentDeviceId, providerId: PLUGIN_PROVIDER, sdkSessionId: null })],
    );

    const child = await createSideChat('src-session');

    expect(child.id).toBe('child');
    expect(txCalls.find((call) => call.name === 'fork.session')?.args).toMatchObject({
      newSession: {
        source: 'side-chat',
        agentKind: 'acp',
        agentDeviceId,
        providerId: PLUGIN_PROVIDER,
        model: 'gemini-4-neon',
        sdkSessionId: null,
      },
    });
    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    expect(remoteInvokeMock).not.toHaveBeenCalled();
    expect(forkRecoveryContentFromTx()).toMatchObject({ sourceAgentKind: 'acp', consumed: false });
  });

  it.each([
    { name: 'missing engine providerId', providerId: null, agentDeviceId: null },
    { name: 'shared-task peer device', providerId: PLUGIN_PROVIDER, agentDeviceId: sharedTaskGuestPeer('task-1', 'member-1', 'device-b') },
    { name: 'provider-share peer device', providerId: PLUGIN_PROVIDER, agentDeviceId: providerShareGuestPeer('share-1', 'member-1', 'device-b') },
    { name: 'whitespace device', providerId: PLUGIN_PROVIDER, agentDeviceId: '   ' },
  ])('refuses to fork a plugin engine task with $name', async ({ providerId, agentDeviceId }) => {
    selectQueue.push(
      [makeSourceRow({ agentKind: 'acp', agentDeviceId, providerId, sdkSessionId: 'acp-native' })],
      [makeMessageRow({ id: 'a1', clientId: 'a1-client', role: 'assistant', createdAt: 2500, rowid: 20 })],
    );

    await expect(forkSessionAtMessage('src-session', 'a1-client')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
    expect(txCalls).toHaveLength(0);
    expect(commitContextRebuildMock).not.toHaveBeenCalled();
  });

  it.each(['cc', 'acp'] as const)('rejects an ACP branch when a rewind hides a switch from %s', async fromAgentKind => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: 'acp', providerId: PLUGIN_PROVIDER }).where(eq(sessions.id, 'src-session')).run();
      db.update(messages).set({ agentKind: fromAgentKind }).where(eq(messages.id, 'a')).run();
      db.insert(messages).values({
        id: 'switch', clientId: 'switch', sessionId: 'src-session', role: 'agent_switch', createdAt: 250,
        content: JSON.stringify({
          fromAgentKind, fromProviderId: fromAgentKind === 'acp' ? 'acp-plugin:previous:previous' : null,
          toAgentKind: 'acp', toProviderId: PLUGIN_PROVIDER,
        }),
      }).run();
      await snapshotClient!.tx('rewind.commit', {
        sessionId: 'src-session', targetCreatedAt: 200, targetMessageId: 'next', targetClientId: 'next', now: 300,
        nativeContextReset: {
          markerId: 'rewind', markerClientId: 'context-rebuild:rewind',
          markerContent: JSON.stringify({ reason: 'message-rewind', sourceAgentKind: 'acp', handoff: 'question', consumed: false }),
        },
      });
      expect(db.select().from(messages).where(eq(messages.id, 'switch')).get()?.rewindAt).toBe(300);
      const childId = randomUUID();
      await expect(createSideChat('src-session', childId)).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      await expect(forkSessionAtMessage('src-session', 'a')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      expect(db.select().from(sessions).all()).toHaveLength(1);
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
      expect(remoteInvokeMock).not.toHaveBeenCalled();
    });
  });

  const rewindWithMarker = (
    now: number, targetCreatedAt: number, targetMessageId: string, id: string, marker: Record<string, unknown> = {},
  ) =>
    snapshotClient!.tx('rewind.commit', {
      sessionId: 'src-session', targetCreatedAt, targetMessageId, targetClientId: targetMessageId, now,
      nativeContextReset: {
        markerId: id, markerClientId: `context-rebuild:${id}`,
        markerContent: JSON.stringify({ reason: 'message-rewind', sourceAgentKind: 'acp', handoff: 'question', consumed: false, ...marker }),
      },
    });

  it.each(['cc', 'codex', 'pi'] as const)('rejects a %s branch when a rewind hides a switch from another engine', async currentAgentKind => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({
        agentKind: currentAgentKind,
        providerId: 'current-provider',
        model: 'current-model',
        sdkSessionId: 'current-native',
      }).where(eq(sessions.id, 'src-session')).run();
      db.update(messages).set({ agentKind: 'acp' }).where(eq(messages.id, 'a')).run();
      db.insert(messages).values({
        id: 'hidden-switch', clientId: 'hidden-switch', sessionId: 'src-session', role: 'agent_switch', createdAt: 250,
        content: JSON.stringify({
          fromAgentKind: 'acp', fromModel: 'deepseek-v4-pro', fromProviderId: PLUGIN_PROVIDER,
          toAgentKind: currentAgentKind, toProviderId: 'current-provider', toModel: 'current-model',
        }),
      }).run();
      await rewindWithMarker(300, 200, 'next', 'rewind', {
        sourceAgentKind: currentAgentKind, sourceModel: 'current-model', sourceProviderId: 'current-provider',
      });
      expect(db.select().from(messages).where(eq(messages.id, 'hidden-switch')).get()?.rewindAt).toBe(300);
      await expect(createSideChat('src-session', randomUUID())).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      await expect(forkSessionAtMessage('src-session', 'a')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      expect(db.select().from(sessions).all()).toHaveLength(1);
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
      expect(remoteInvokeMock).not.toHaveBeenCalled();
    });
  });

  it.each(['acp', 'codex'] as const)(
    'still applies the ACP rewind checks when a live engine switch follows the rewind (current agentKind=%s)',
    async currentAgentKind => {
      await withForkReceiptDb(async db => {
        db.update(sessions).set({
          agentKind: currentAgentKind,
          providerId: currentAgentKind === 'acp' ? PLUGIN_PROVIDER : 'source-provider',
        }).where(eq(sessions.id, 'src-session')).run();
        await rewindWithMarker(300, 200, 'next', 'rewind', { handoff: undefined, sourceModel: 'acp-model', sourceProviderId: PLUGIN_PROVIDER });
        db.insert(messages).values({
          id: 'later-switch', clientId: 'later-switch', sessionId: 'src-session', role: 'agent_switch', createdAt: 400,
          content: JSON.stringify({ fromAgentKind: 'acp', fromModel: 'acp-model', fromProviderId: PLUGIN_PROVIDER, toAgentKind: 'codex', toProviderId: null }),
        }).run();
        await expect(forkSessionAtMessage('src-session', 'a')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
        await expect(createSideChat('src-session', randomUUID())).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
        expect(db.select().from(sessions).all()).toHaveLength(1);
        expect(remoteInvokeMock).not.toHaveBeenCalled();
      });
    },
  );

  it('rejects a branch when a rewind hides a switch from ACP to another engine', async () => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: 'cc', providerId: 'source-provider' }).where(eq(sessions.id, 'src-session')).run();
      db.update(messages).set({ agentKind: 'acp' }).where(eq(messages.id, 'a')).run();
      db.insert(messages).values({
        id: 'hidden-switch', clientId: 'hidden-switch', sessionId: 'src-session', role: 'agent_switch', createdAt: 250,
        content: JSON.stringify({
          fromAgentKind: 'acp', fromProviderId: PLUGIN_PROVIDER, toAgentKind: 'cc', toProviderId: 'source-provider',
        }),
      }).run();
      await rewindWithMarker(300, 200, 'next', 'rewind', {
        sourceAgentKind: 'cc', sourceModel: 'cc-model', sourceProviderId: 'source-provider', handoff: undefined,
      });
      expect(db.select().from(messages).where(eq(messages.id, 'hidden-switch')).get()?.rewindAt).toBe(300);
      await expect(forkSessionAtMessage('src-session', 'a')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      await expect(createSideChat('src-session', randomUUID())).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      expect(db.select().from(sessions).all()).toHaveLength(1);
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
      expect(remoteInvokeMock).not.toHaveBeenCalled();
    });
  });

  it.each([
    { from: 'pi', to: 'cc' },
    { from: 'cc', to: 'pi' },
    { from: 'codex', to: 'cc' },
  ] as const)('rejects a rewind that hides a switch between non-ACP engines ($from → $to)', async ({ from, to }) => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: to, providerId: 'source-provider' }).where(eq(sessions.id, 'src-session')).run();
      db.update(messages).set({ agentKind: from }).where(eq(messages.id, 'a')).run();
      db.insert(messages).values({
        id: 'hidden-switch', clientId: 'hidden-switch', sessionId: 'src-session', role: 'agent_switch', createdAt: 250,
        content: JSON.stringify({ fromAgentKind: from, toAgentKind: to, toProviderId: 'source-provider' }),
      }).run();
      await rewindWithMarker(300, 200, 'next', 'rewind', {
        sourceAgentKind: to, sourceModel: `${to}-model`, sourceProviderId: 'source-provider', handoff: undefined,
      });
      expect(db.select().from(messages).where(eq(messages.id, 'hidden-switch')).get()?.rewindAt).toBe(300);
      await expect(forkSessionAtMessage('src-session', 'a')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      await expect(createSideChat('src-session', randomUUID())).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      expect(db.select().from(sessions).all()).toHaveLength(1);
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
      expect(remoteInvokeMock).not.toHaveBeenCalled();
    });
  });

  it('rejects a non-ACP branch when a non-rewind context_rebuild precedes a rewind that hides a switch', async () => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: 'cc', providerId: 'source-provider' }).where(eq(sessions.id, 'src-session')).run();
      db.insert(messages).values([
        {
          id: 'overflow', clientId: 'context-rebuild:overflow', sessionId: 'src-session', role: 'context_rebuild',
          createdAt: 150, rewindAt: null,
          content: JSON.stringify({ reason: 'context-overflow', sourceAgentKind: 'cc', handoff: 'old', consumed: true }),
        },
        {
          id: 'hidden-switch', clientId: 'hidden-switch', sessionId: 'src-session', role: 'agent_switch',
          createdAt: 250, rewindAt: null,
          content: JSON.stringify({ fromAgentKind: 'pi', toAgentKind: 'cc', toProviderId: 'source-provider' }),
        },
      ]).run();
      await rewindWithMarker(300, 200, 'next', 'rewind', {
        sourceAgentKind: 'cc', sourceModel: 'cc-model', sourceProviderId: 'source-provider', handoff: undefined,
      });
      expect(db.select().from(messages).where(eq(messages.id, 'hidden-switch')).get()?.rewindAt).toBe(300);
      await expect(forkSessionAtMessage('src-session', 'a')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      await expect(createSideChat('src-session', randomUUID())).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      expect(db.select().from(sessions).all()).toHaveLength(1);
      expect(remoteInvokeMock).not.toHaveBeenCalled();
    });
  });

  it('rejects an ACP branch when a non-rewind context_rebuild precedes a rewind that hides a device switch', async () => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({
        agentKind: 'acp', agentDeviceId: 'device-b', providerId: PLUGIN_PROVIDER,
      }).where(eq(sessions.id, 'src-session')).run();
      db.insert(messages).values([
        {
          id: 'overflow', clientId: 'context-rebuild:overflow', sessionId: 'src-session', role: 'context_rebuild',
          createdAt: 150, rewindAt: null,
          content: JSON.stringify({ reason: 'context-overflow', sourceAgentKind: 'acp', handoff: 'old', consumed: true }),
        },
        {
          id: 'hidden-relocate', clientId: 'hidden-relocate', sessionId: 'src-session', role: 'agent_switch',
          createdAt: 250, rewindAt: null,
          content: JSON.stringify({
            fromAgentKind: 'acp', fromAgentDeviceId: 'share:share-1', fromProviderId: PLUGIN_PROVIDER,
            toAgentKind: 'acp', toAgentDeviceId: 'device-b', toProviderId: PLUGIN_PROVIDER,
          }),
        },
      ]).run();
      await rewindWithMarker(300, 200, 'next', 'rewind', { sourceModel: 'acp-model', sourceProviderId: PLUGIN_PROVIDER });
      expect(db.select().from(messages).where(eq(messages.id, 'hidden-relocate')).get()?.rewindAt).toBe(300);
      await expect(forkSessionAtMessage('src-session', 'a')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      await expect(createSideChat('src-session', randomUUID())).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      expect(db.select().from(sessions).all()).toHaveLength(1);
      expect(remoteInvokeMock).not.toHaveBeenCalled();
    });
  });

  it('rejects a remote ACP branch when a rewind hides a device relocation switch', async () => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({
        agentKind: 'acp', agentDeviceId: 'device-b', providerId: PLUGIN_PROVIDER,
      }).where(eq(sessions.id, 'src-session')).run();
      db.insert(messages).values({
        id: 'hidden-relocate', clientId: 'hidden-relocate', sessionId: 'src-session', role: 'agent_switch',
        createdAt: 250, rewindAt: null,
        content: JSON.stringify({
          fromAgentKind: 'acp', fromAgentDeviceId: 'share:share-1', fromProviderId: PLUGIN_PROVIDER,
          toAgentKind: 'acp', toAgentDeviceId: 'device-b', toProviderId: PLUGIN_PROVIDER,
        }),
      }).run();
      await rewindWithMarker(300, 200, 'next', 'rewind', { sourceModel: 'acp-model', sourceProviderId: PLUGIN_PROVIDER });
      expect(db.select().from(messages).where(eq(messages.id, 'hidden-relocate')).get()?.rewindAt).toBe(300);
      await expect(forkSessionAtMessage('src-session', 'a')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      await expect(createSideChat('src-session', randomUUID())).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      expect(db.select().from(sessions).all()).toHaveLength(1);
    });
  });

  it('rejects when an ACP rewind hid a switch and the task later switched to another engine', async () => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: 'codex', providerId: 'source-provider' }).where(eq(sessions.id, 'src-session')).run();
      db.insert(messages).values({
        id: 'hidden-switch', clientId: 'hidden-switch', sessionId: 'src-session', role: 'agent_switch', createdAt: 250,
        content: JSON.stringify({ fromAgentKind: 'cc', toAgentKind: 'acp', toProviderId: PLUGIN_PROVIDER }),
      }).run();
      await rewindWithMarker(300, 200, 'next', 'rewind', { sourceModel: 'acp-model', sourceProviderId: PLUGIN_PROVIDER });
      db.insert(messages).values({
        id: 'later-switch', clientId: 'later-switch', sessionId: 'src-session', role: 'agent_switch', createdAt: 400,
        content: JSON.stringify({ fromAgentKind: 'acp', fromModel: 'acp-model', fromProviderId: PLUGIN_PROVIDER, toAgentKind: 'codex', toProviderId: 'source-provider' }),
      }).run();
      await expect(forkSessionAtMessage('src-session', 'a')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      expect(db.select().from(sessions).all()).toHaveLength(1);
    });
  });

  it.each([
    { name: 'the engine runs on another computer', source: { agentDeviceId: 'remote-device' }, laterSwitchHidden: false },
    { name: 'the rewind also hid a later switch', source: {}, laterSwitchHidden: true },
  ])('branches from the engine before a live switch even when $name', async ({ source, laterSwitchHidden }) => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: 'acp', providerId: PLUGIN_PROVIDER, ...source }).where(eq(sessions.id, 'src-session')).run();
      const toPlugin = { toAgentKind: 'acp', toProviderId: PLUGIN_PROVIDER };
      const recordSwitch = (id: string, createdAt: number, from: Record<string, unknown>) => db.insert(messages).values({
        id, clientId: id, sessionId: 'src-session', role: 'agent_switch', createdAt, content: JSON.stringify({ ...from, ...toPlugin }),
      }).run();
      recordSwitch('live-switch', 150, { fromAgentKind: 'cc', fromModel: 'cc-model', fromProviderId: 'cc-provider' });
      if (laterSwitchHidden) recordSwitch('hidden-switch', 250, { fromAgentKind: 'codex' });
      await rewindWithMarker(300, 200, 'next', 'rewind');
      const fork = await forkSessionAtMessage('src-session', 'a');
      expect(fork).toMatchObject({ agentKind: 'cc', model: 'cc-model', providerId: 'cc-provider' });
    });
  });

  it('ignores switches hidden by a later rewind when branching before the first ACP rewind', async () => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: 'acp', providerId: PLUGIN_PROVIDER }).where(eq(sessions.id, 'src-session')).run();
      await rewindWithMarker(300, 200, 'next', 'rewind-1');
      db.insert(messages).values([
        { id: 'next-2', clientId: 'next-2', sessionId: 'src-session', role: 'user', content: '"second turn"', createdAt: 400 },
        {
          id: 'later-hidden-switch', clientId: 'later-hidden-switch', sessionId: 'src-session', role: 'agent_switch', createdAt: 450,
          content: JSON.stringify({ fromAgentKind: 'cc', toAgentKind: 'acp', toProviderId: PLUGIN_PROVIDER }),
        },
      ]).run();
      await rewindWithMarker(500, 400, 'next-2', 'rewind-2');
      expect(db.select().from(messages).where(eq(messages.id, 'later-hidden-switch')).get()?.rewindAt).toBe(500);
      const fork = await forkSessionAtMessage('src-session', 'a');
      expect(fork).toMatchObject({ agentKind: 'acp', providerId: PLUGIN_PROVIDER, sdkSessionId: null });
    });
  });

  it.each([
    { engine: 'acp', providerId: PLUGIN_PROVIDER, recorded: { sourceAgentKind: 'acp' }, consumed: false, rebuilt: false },
    { engine: 'acp', providerId: PLUGIN_PROVIDER, recorded: { sourceAgentKind: 'acp' }, consumed: true, rebuilt: false },
    { engine: 'pi', providerId: 'source-provider', recorded: {}, consumed: false, rebuilt: false },
    { engine: 'pi', providerId: 'source-provider', recorded: {}, consumed: false, rebuilt: true },
  ] as const)('branches a rewound $engine task from the visible prefix only (consumed: $consumed, rebuilt before: $rebuilt)', async ({
    engine, providerId, recorded, consumed, rebuilt,
  }) => {
    await withForkReceiptDb(async db => {
      db.update(sessions).set({ agentKind: engine, providerId }).where(eq(sessions.id, 'src-session')).run();
      if (rebuilt) {
        db.insert(messages).values({
          id: 'overflow', clientId: 'context-rebuild:overflow', sessionId: 'src-session', role: 'context_rebuild',
          createdAt: 150, rewindAt: 150, content: JSON.stringify({ reason: 'context-overflow', handoff: 'old', consumed: true }),
        }).run();
      }
      await snapshotClient!.tx('rewind.commit', {
        sessionId: 'src-session', targetCreatedAt: 200, targetMessageId: 'next', targetClientId: 'next', now: 300,
        nativeContextReset: {
          markerId: 'rewind', markerClientId: 'context-rebuild:rewind',
          markerContent: JSON.stringify({ reason: 'message-rewind', ...recorded, handoff: 'stale replay', consumed }),
        },
      });
      db.insert(messages).values({
        id: 'late', clientId: 'late', sessionId: 'src-session', role: 'thinking', createdAt: 300, content: '"late output"',
      }).run();

      const sideChat = await createSideChat('src-session', randomUUID());
      expect(sideChat).toMatchObject({ source: 'side-chat', agentKind: engine, providerId, sdkSessionId: null });
      const fork = await forkSessionAtMessage('src-session', 'a');
      expect(fork).toMatchObject({ agentKind: engine, providerId, sdkSessionId: null });
      const crossEngine = await runForkRequest(receiptRequest({
        agentKind: 'codex', model: 'chosen-model', providerId: 'chosen-provider', agentDeviceId: null,
      }));
      const reason = rebuilt ? 'context-overflow' : 'native-session-recovery';
      for (const [childId, expected] of [
        [sideChat.id, { sourceAgentKind: engine, reason }],
        [fork.id, { sourceAgentKind: engine, reason }],
        [crossEngine.session!.id, { sourceAgentKind: 'codex', reason: 'native-session-recovery' }],
      ] as const) {
        const rows = db.select().from(messages).where(eq(messages.sessionId, childId)).orderBy(messages.createdAt, sql`rowid`).all();
        expect(rows.map(row => row.role)).toEqual(['user', 'assistant', 'context_rebuild', 'assistant']);
        expect(rows.slice(0, 2).map(row => row.content)).toEqual(['"question"', '"answer"']);
        expect(rows[3]!.clientId).toBe(`${rows[2]!.clientId}:card`);
        const marker = JSON.parse(rows[2]!.content);
        expect(marker).toMatchObject({ ...expected, consumed: false });
        expect(marker.handoff).toContain('answer');
        expect(marker.handoff).not.toContain('stale replay');
        expect(marker.handoff).not.toContain('excluded turn');
        expect(marker.handoff).not.toContain('late output');
      }
      expect(forkSdkSessionMock).not.toHaveBeenCalled();
      expect(remoteInvokeMock).not.toHaveBeenCalled();
    });
  });

  it.each([
    { name: 'missing source engine', engine: undefined },
    { name: 'different source engine', engine: 'codex' },
    { name: 'later switch', engine: 'acp', switched: true },
    { name: 'inconsistent marker timestamp', engine: 'acp', discarded: true },
    { name: 'shared-task peer device', engine: 'acp', device: sharedTaskGuestPeer('task-1', 'member-1', 'device-b') },
    { name: 'provider-share peer device', engine: 'acp', device: providerShareGuestPeer('share-1', 'member-1', 'device-b') },
    { name: 'whitespace device', engine: 'acp', device: '   ' },
  ])('rejects an ambiguous or invalid-device ACP side chat rewind: $name', async ({ engine, switched, discarded, device }) => {
    const source = makeSourceRow({
      source: 'desktop', agentKind: 'acp', agentDeviceId: device, providerId: PLUGIN_PROVIDER, lastTurnEndedAt: 2600,
    });
    const reply = makeMessageRow({ role: 'assistant', clientId: 'r', createdAt: 2500, rowid: 20 });
    selectQueue.push([source], [{ clientId: 'r' }], [source], [reply]);
    queryOneMock.mockResolvedValueOnce({
      created_at: 2800, rowid: 21, rewind_at: discarded ? 3000 : 2800,
      content: JSON.stringify({ reason: 'message-rewind', sourceAgentKind: engine, handoff: 'old', consumed: false }),
    });
    if (switched) queryOneMock.mockResolvedValueOnce({ created_at: 3000, rowid: 22, content: '{}' });

    await expect(createSideChat('src-session')).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
    expect(txCalls).toHaveLength(0);
    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    expect(remoteInvokeMock).not.toHaveBeenCalled();
  });

  it('opens a side chat of a plugin engine task on the same engine', async () => {
    const source = makeSourceRow({
      source: 'desktop', agentKind: 'acp', providerId: PLUGIN_PROVIDER, model: 'deepseek-v4-pro', lastTurnEndedAt: 2600,
    });
    const question = makeMessageRow({ clientId: 'q-client', createdAt: 2000, rowid: 10 });
    const reply = makeMessageRow({ role: 'assistant', clientId: 'r-client', createdAt: 2500, rowid: 20 });
    selectQueue.push(
      [source], [{ clientId: 'r-client' }], [source], [reply], [], [question, reply],
      [makeSourceRow({ id: 'child', source: 'side-chat', agentKind: 'acp', sdkSessionId: null })],
    );

    const child = await createSideChat('src-session');

    expect(child.id).toBe('child');
    expect(txCalls.find((call) => call.name === 'fork.session')?.args).toMatchObject({
      newSession: { source: 'side-chat', agentKind: 'acp', providerId: PLUGIN_PROVIDER, sdkSessionId: null },
    });
    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    expect(forkRecoveryContentFromTx()).toMatchObject({ sourceAgentKind: 'acp', consumed: false });
  });

  it.each([
    { agentDeviceId: null, inFlight: false },
    { agentDeviceId: null, inFlight: true },
    { agentDeviceId: 'share:share-1', inFlight: false },
    { agentDeviceId: 'share:share-1', inFlight: true },
    { agentDeviceId: 'device-b', inFlight: false },
    { agentDeviceId: 'device-b', inFlight: true },
  ])(
    'opens a side chat and fork for a plugin engine task after message-rewind without leaking rewound history (agentDeviceId=$agentDeviceId, inFlight=$inFlight)',
    async ({ agentDeviceId, inFlight }) => {
      const sqlite = new Database(':memory:');
      try {
        for (const table of [sessions, messages]) {
          const config = getTableConfig(table);
          sqlite.exec(`CREATE TABLE "${config.name}" (${config.columns.map(column =>
            `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`,
          ).join(', ')})`);
        }
        const db = drizzle(sqlite, { schema });
        db.insert(sessions).values({
          id: 'src-session',
          title: 'Plugin task',
          source: 'desktop',
          agentKind: 'acp',
          agentDeviceId,
          providerId: PLUGIN_PROVIDER,
          model: 'deepseek-v4-pro',
          sdkSessionId: null,
          activeTurnStartedAt: inFlight ? 3000 : 2000,
          lastTurnEndedAt: 2600,
          createdAt: 1,
          updatedAt: 1,
        }).run();
        const insertRow = (
          id: string,
          role: 'user' | 'assistant' | 'context_rebuild',
          content: string,
          createdAt: number,
          rewindAt: number | null = null,
        ) => {
          db.insert(messages).values({
            id,
            clientId: id,
            sessionId: 'src-session',
            role,
            content,
            agentKind: role === 'context_rebuild' ? null : 'acp',
            createdAt,
            rewindAt,
          }).run();
        };
        insertRow('u1', 'user', '"first question"', 1000);
        insertRow('a1', 'assistant', '"first answer"', 1500);
        insertRow('u2', 'user', '"rewound question"', 2000, 2700);
        insertRow('a2', 'assistant', '"rewound answer"', 2500, 2700);
        insertRow(
          'rewind-marker',
          'context_rebuild',
          JSON.stringify({ handoff: 'kept history', consumed: false, reason: 'message-rewind', sourceAgentKind: 'acp' }),
          2700,
          2700,
        );
        if (inFlight) {
          insertRow('u2-edited', 'user', '"edited question"', 3000);
          insertRow('a2-partial', 'assistant', '"partial edited answer"', 3100);
        }
        snapshotClient = createDbClientForHandle({ db: sqlite, drizzle: db });

        const child = await createSideChat('src-session');
        const forked = await forkSessionAtMessage('src-session', 'a1');

        expect(forkSdkSessionMock).not.toHaveBeenCalled();
        expect(remoteInvokeMock).not.toHaveBeenCalled();
        for (const [created, expectedSource] of [[child, 'side-chat'], [forked, 'desktop']] as const) {
          expect(created).toMatchObject({
            source: expectedSource,
            parentSessionId: 'src-session',
            agentKind: 'acp',
            agentDeviceId,
            providerId: PLUGIN_PROVIDER,
            model: 'deepseek-v4-pro',
            sdkSessionId: null,
          });
          const childRows = sqlite
            .prepare('SELECT role, content FROM messages WHERE session_id = ? ORDER BY created_at, rowid')
            .all(created.id) as Array<{ role: string; content: string }>;
          expect(childRows.map(row => row.role)).toEqual(['user', 'assistant', 'context_rebuild', 'assistant']);
          expect(childRows.slice(0, 2)).toEqual([
            { role: 'user', content: '"first question"' },
            { role: 'assistant', content: '"first answer"' },
          ]);
          const childMarker = JSON.parse(childRows[2]!.content) as Record<string, unknown>;
          expect(childMarker).toMatchObject({
            reason: 'native-session-recovery',
            consumed: false,
            sourceAgentKind: 'acp',
            sourceModel: 'deepseek-v4-pro',
            sourceProviderId: PLUGIN_PROVIDER,
          });
          expect(String(childMarker.handoff)).not.toContain('rewound question');
          expect(String(childMarker.handoff)).not.toContain('edited question');
        }
      } finally {
        await snapshotClient?.dispose();
        snapshotClient = null;
        sqlite.close();
      }
    },
  );

  it.each([null, 'share:share-1', 'device-b'] as const)(
    'recovers pre-rewind plugin engine route across a later agent switch and excludes the post-rewind switch row in SQLite (fromAgentDeviceId=%s)',
    async fromAgentDeviceId => {
      const sqlite = new Database(':memory:');
      try {
        for (const table of [sessions, messages]) {
          const config = getTableConfig(table);
          sqlite.exec(`CREATE TABLE "${config.name}" (${config.columns.map(column =>
            `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`,
          ).join(', ')})`);
        }
        const db = drizzle(sqlite, { schema });
        db.insert(sessions).values({
          id: 'src-session',
          title: 'Switched plugin task',
          source: 'desktop',
          agentKind: 'cc',
          providerId: 'xd',
          model: 'claude-sonnet-4-6',
          sdkSessionId: 'claude-now',
          lastTurnEndedAt: 1500,
          createdAt: 1,
          updatedAt: 1,
        }).run();
        db.insert(messages).values([
          { id: 'u1', clientId: 'u1', sessionId: 'src-session', role: 'user', content: '"first question"', agentKind: 'acp', createdAt: 1000, rewindAt: null },
          { id: 'a1', clientId: 'a1', sessionId: 'src-session', role: 'assistant', content: '"first answer"', agentKind: 'acp', createdAt: 1500, rewindAt: null },
          { id: 'u2', clientId: 'u2', sessionId: 'src-session', role: 'user', content: '"rewound question"', agentKind: 'acp', createdAt: 2000, rewindAt: 2700 },
          { id: 'a2', clientId: 'a2', sessionId: 'src-session', role: 'assistant', content: '"rewound answer"', agentKind: 'acp', createdAt: 2500, rewindAt: 2700 },
          {
            id: 'rewind-marker',
            clientId: 'rewind-marker',
            sessionId: 'src-session',
            role: 'context_rebuild',
            content: JSON.stringify({ handoff: 'kept', consumed: true, reason: 'message-rewind', sourceAgentKind: 'acp' }),
            agentKind: null,
            createdAt: 2700,
            rewindAt: 2700,
          },
          { id: 'late', clientId: 'late', sessionId: 'src-session', role: 'thinking', content: '"late output"', agentKind: 'acp', createdAt: 2700, rewindAt: null },
          {
            id: 'switch-1',
            clientId: 'switch-1',
            sessionId: 'src-session',
            role: 'agent_switch',
            content: JSON.stringify({
              fromAgentKind: 'acp',
              toAgentKind: 'cc',
              fromModel: 'deepseek-v4-pro',
              fromProviderId: PLUGIN_PROVIDER,
              fromSdkSessionId: null,
              fromAgentDeviceId,
            }),
            agentKind: null,
            createdAt: 3000,
            rewindAt: null,
          },
        ]).run();
        snapshotClient = createDbClientForHandle({ db: sqlite, drizzle: db });

        const forked = await forkSessionAtMessage('src-session', 'a1');

        expect(forkSdkSessionMock).not.toHaveBeenCalled();
        expect(forked).toMatchObject({
          parentSessionId: 'src-session',
          agentKind: 'acp',
          agentDeviceId: fromAgentDeviceId,
          providerId: PLUGIN_PROVIDER,
          model: 'deepseek-v4-pro',
          sdkSessionId: null,
        });
        const forkedRows = sqlite
          .prepare('SELECT role, content FROM messages WHERE session_id = ? ORDER BY created_at, rowid')
          .all(forked.id) as Array<{ role: string; content: string }>;
        expect(forkedRows.map(row => row.role)).toEqual(['user', 'assistant', 'context_rebuild', 'assistant']);
        expect(forkedRows.some(row => row.role === 'agent_switch')).toBe(false);
      } finally {
        await snapshotClient?.dispose();
        snapshotClient = null;
        sqlite.close();
      }
    },
  );

  it('rejects side chat with NO_PRIOR_ASSISTANT when rewinding removed the only completed reply', async () => {
    const sqlite = new Database(':memory:');
    try {
      for (const table of [sessions, messages]) {
        const config = getTableConfig(table);
        sqlite.exec(`CREATE TABLE "${config.name}" (${config.columns.map(column =>
          `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`,
        ).join(', ')})`);
      }
      const db = drizzle(sqlite, { schema });
      db.insert(sessions).values({
        id: 'src-session',
        title: 'Plugin task',
        source: 'desktop',
        agentKind: 'acp',
        providerId: PLUGIN_PROVIDER,
        model: 'deepseek-v4-pro',
        sdkSessionId: null,
        activeTurnStartedAt: 2000,
        lastTurnEndedAt: 1500,
        createdAt: 1,
        updatedAt: 1,
      }).run();
      db.insert(messages).values([
        { id: 'u1', clientId: 'u1', sessionId: 'src-session', role: 'user', content: '"q1"', createdAt: 1000, rewindAt: 1800 },
        { id: 'a1', clientId: 'a1', sessionId: 'src-session', role: 'assistant', content: '"a1"', createdAt: 1500, rewindAt: 1800 },
        {
          id: 'rewind-marker',
          clientId: 'rewind-marker',
          sessionId: 'src-session',
          role: 'context_rebuild',
          content: JSON.stringify({ handoff: '', consumed: false, reason: 'message-rewind', sourceAgentKind: 'acp' }),
          createdAt: 1800,
          rewindAt: 1800,
        },
        { id: 'u1-edited', clientId: 'u1-edited', sessionId: 'src-session', role: 'user', content: '"q1 edited"', createdAt: 2000, rewindAt: null },
      ]).run();
      snapshotClient = createDbClientForHandle({ db: sqlite, drizzle: db });

      await expect(createSideChat('src-session')).rejects.toMatchObject({ code: 'NO_PRIOR_ASSISTANT' });
      expect(sqlite.prepare('SELECT count(*) FROM sessions').pluck().get()).toBe(1);
    } finally {
      await snapshotClient?.dispose();
      snapshotClient = null;
      sqlite.close();
    }
  });

  it('keeps stable read_report references for long Orca worker reports in recovery fork handoffs', async () => {
    const longReport = `${'排查细节。'.repeat(250)}结论：已修复。`;
    const source = makeSourceRow({
      source: 'desktop', agentKind: 'acp', providerId: PLUGIN_PROVIDER, model: 'deepseek-v4-pro', lastTurnEndedAt: 2600,
    });
    const reportRow = makeMessageRow({
      id: 'm-rep',
      clientId: 'report-orig-1',
      role: 'user',
      content: JSON.stringify({ orcaSource: 'worker', content: longReport }),
      agentMeta: JSON.stringify({
        origin: { kind: 'orca', senderLabel: 'Backend', senderSessionId: 'ws-1', displayText: longReport, reportSummary: '已修复', reportOutcome: 'completed' },
      }),
      createdAt: 2000,
      rowid: 10,
    });
    const forkedReportRow = makeMessageRow({
      id: 'm-rep-2',
      clientId: 'forked-client-2',
      role: 'user',
      content: JSON.stringify({ orcaSource: 'worker', content: longReport }),
      agentMeta: JSON.stringify({
        orcaReportId: 'report-orig-2',
        origin: { kind: 'orca', senderLabel: 'Frontend', senderSessionId: 'ws-2', displayText: longReport, reportSummary: '已验证', reportOutcome: 'completed' },
      }),
      createdAt: 2200,
      rowid: 15,
    });
    const reply = makeMessageRow({ role: 'assistant', clientId: 'r-client', createdAt: 2500, rowid: 20 });
    selectQueue.push(
      [source], [{ clientId: 'r-client' }], [source], [reply], [], [reportRow, forkedReportRow, reply],
      [makeSourceRow({ id: 'child', source: 'side-chat', agentKind: 'acp', sdkSessionId: null })],
    );

    await createSideChat('src-session');

    const recovery = forkRecoveryContentFromTx();
    expect(String(recovery.handoff)).toContain('read_report(report_id: "report-orig-1")');
    expect(String(recovery.handoff)).toContain('read_report(report_id: "report-orig-2")');
    expect(String(recovery.handoff)).not.toContain('forked-client-2');
    expect(String(recovery.handoff)).not.toContain('排查细节。排查细节。排查细节。');
  });

  it.each([
    ['device-b', 'device-c', 'device-b'],
    [null, 'device-c', null],
    ['device-b', null, 'device-b'],
    [undefined, 'device-c', 'device-c'],
  ])('uses the rebuild boundary engine and historical device %s after moving to %s', async (historicalDevice, currentDevice, expectedDevice) => {
    const target = makeMessageRow({
      id: 'historical-claude-assistant',
      clientId: 'historical-claude-assistant-client',
      role: 'assistant',
      agentKind: 'cc',
      createdAt: 2500,
      rowid: 20,
    });
    const priorUser = makeMessageRow({
      id: 'historical-claude-user',
      clientId: 'historical-claude-user-client',
      role: 'user',
      agentKind: 'cc',
      createdAt: 2000,
      rowid: 10,
    });
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        agentDeviceId: currentDevice,
        model: 'gpt-5.6',
        sdkSessionId: 'current-codex-thread',
      }),
    ]);
    selectQueue.push([target]);
    selectQueue.push([]);
    selectQueue.push([priorUser, target]);
    selectQueue.push([
      makeSourceRow({
        id: 'forked-id',
        title: '[Fork] Project A',
        agentKind: 'cc',
        model: 'claude-sonnet-4-6',
        sdkSessionId: null,
        parentSessionId: 'src-session',
      }),
    ]);
    queryOneMock
      .mockResolvedValueOnce({
        id: 'context-rebuild-boundary',
        content: JSON.stringify({
          reason: 'context-overflow',
          sourceAgentKind: 'cc',
          sourceModel: 'claude-sonnet-4-6',
          sourceProviderId: null,
        }),
        created_at: 3000,
        rowid: 30,
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          fromAgentKind: 'cc',
          ...(historicalDevice !== undefined ? { fromAgentDeviceId: historicalDevice } : {}),
          toAgentKind: 'codex',
          fromModel: 'claude-sonnet-4-6',
          fromSdkSessionId: null,
        }),
        created_at: 4000,
        rowid: 40,
      });

    await forkSessionAtMessage('src-session', 'historical-claude-assistant-client');

    const txArgs = txCalls.find((call) => call.name === 'fork.session')!.args as {
      newSession: Record<string, unknown>;
    };
    expect(txArgs.newSession.agentKind).toBe('cc');
    expect(txArgs.newSession.model).toBe('claude-sonnet-4-6');
    expect(txArgs.newSession.agentDeviceId).toBe(expectedDevice);
    expect(txArgs.newSession.sdkSessionId).toBeNull();
    expect(remoteInvokeMock).not.toHaveBeenCalled();
    expect(forkSdkSessionMock).not.toHaveBeenCalled();
  });
  it('rebuilds a historical fork when the engine boundary has no parked native session id', async () => {
    const target = makeMessageRow({
      id: 'historical-assistant',
      clientId: 'historical-assistant-client',
      role: 'assistant',
      createdAt: 2500,
      rowid: 20,
    });
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        sdkSessionId: 'current-codex-thread',
      }),
    ]);
    selectQueue.push([target]);
    selectQueue.push([]);
    selectQueue.push([
      makeMessageRow({ role: 'user', createdAt: 2000 }),
      target,
    ]);
    selectQueue.push([
      makeSourceRow({
        id: 'forked-id',
        agentKind: 'cc',
        model: 'claude-sonnet-4-6',
        sdkSessionId: null,
        parentSessionId: 'src-session',
      }),
    ]);
    queryOneMock.mockResolvedValueOnce(null).mockResolvedValueOnce({
      content: JSON.stringify({
        fromAgentKind: 'cc',
        toAgentKind: 'codex',
        fromModel: 'claude-sonnet-4-6',
        fromSdkSessionId: null,
      }),
      created_at: 2800,
      rowid: 30,
    }).mockResolvedValueOnce({
      content: JSON.stringify({
        fromAgentKind: 'codex',
        toAgentKind: 'cc',
        toProviderId: 'historical-cc-provider',
      }),
      created_at: 2000,
      rowid: 10,
    });

    await forkSessionAtMessage('src-session', 'historical-assistant-client');

    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    const txArgs = txCalls.find((call) => call.name === 'fork.session')!.args as {
      newSession: Record<string, unknown>;
    };
    expect(txArgs.newSession.agentKind).toBe('cc');
    expect(txArgs.newSession.providerId).toBe('historical-cc-provider');
    expect(txArgs.newSession.sdkSessionId).toBeNull();
    expect(forkRecoveryContentFromTx()).toMatchObject({ sourceAgentKind: 'cc', consumed: false });
  });

  it.each([
    { route: 'current Codex thread', agentKind: 'codex', model: 'gpt-5.4', providerId: 'xd', expectedMarker: null },
    { route: 'different engine', agentKind: 'pi', model: 'claude-sonnet-4-6', providerId: null, expectedMarker: null },
    { route: 'different model', agentKind: 'cc', model: 'claude-opus-4-6', providerId: null, expectedMarker: null },
    { route: 'different provider', agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: 'xd', expectedMarker: null },
    { route: 'same route', agentKind: 'cc', model: 'claude-sonnet-4-6', providerId: null, expectedMarker: 1000000 },
  ])('forks historical Claude history with $route window provenance', async ({ agentKind, model, providerId, expectedMarker }) => {
    const target = makeMessageRow({
      id: 'historical-assistant',
      clientId: 'historical-assistant-cid',
      role: 'assistant',
      agentMeta: JSON.stringify({ uuid: 'historical-claude-uuid' }),
      agentKind: 'cc',
      createdAt: 2500,
      rowid: 20,
    });
    const priorUser = makeMessageRow({
      id: 'historical-user',
      role: 'user',
      agentKind: 'cc',
      createdAt: 2000,
      rowid: 10,
    });
    selectQueue.push([
      makeSourceRow({
        agentKind,
        model,
        providerId,
        contextWindow: 1000000,
        contextWindowRuntime: 1000000,
        sdkSessionId: 'current-codex-thread',
      }),
    ]);
    selectQueue.push([target]);
    selectQueue.push([]);
    selectQueue.push([priorUser, target]);
    selectQueue.push([
      makeSourceRow({
        agentKind: 'cc',
        model: 'claude-sonnet-4-6',
        sdkSessionId: 'forked-historical-claude',
        parentSessionId: 'src-session',
      }),
    ]);
    queryOneMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        content: JSON.stringify({
          fromAgentKind: 'cc',
          toAgentKind: 'codex',
          fromModel: 'claude-sonnet-4-6',
          fromProviderId: null,
          fromSdkSessionId: 'parked-claude-session',
          handoff: 'handoff',
        }),
        created_at: 2800,
        rowid: 30,
      });
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'forked-historical-claude',
      uuidMap: new Map<string, string>(),
    });

    await forkSessionAtMessage('src-session', 'historical-assistant-cid');

    expect(forkSdkSessionMock).toHaveBeenCalledWith('claude-code', {
      sourceSdkSessionId: 'parked-claude-session',
      model: 'claude-sonnet-4-6',
      providerId: null,
      upToMessageId: 'historical-claude-uuid',
      title: '[Fork] Project A',
      workingDir: '/work',
      remoteHostId: null,
    });
    const txArgs = txCalls.find((call) => call.name === 'fork.session')!.args as {
      targetCreatedAt: number;
      targetRowid: number;
      detachAgentSwitchSessions: boolean;
      newSession: Record<string, unknown>;
    };
    expect(txArgs.targetCreatedAt).toBe(2800);
    expect(txArgs.targetRowid).toBe(30);
    expect(txArgs.detachAgentSwitchSessions).toBe(true);
    expect(txArgs.newSession.agentKind).toBe('cc');
    expect(txArgs.newSession.model).toBe('claude-sonnet-4-6');
    expect(txArgs.newSession.providerId).toBeNull();
    expect(txArgs.newSession.contextWindowRuntime).toBe(expectedMarker);
    const projected = projectSessionContextWindow({
      contextWindow: txArgs.newSession.contextWindow as number,
      contextWindowRuntime: txArgs.newSession.contextWindowRuntime as number | null,
    }, () => 200000);
    expect(projected.contextWindow).toBe(expectedMarker ?? 200000);
  });

  it.each([false, true])('restores the provider snapshot from a new historical switch boundary (recovery=%s)', async (recovery) => {
    const target = makeMessageRow({
      id: 'historical-codex-assistant',
      clientId: 'historical-codex-assistant-client',
      role: 'assistant',
      agentKind: 'codex',
      createdAt: 2500,
      rowid: 20,
    });
    const priorUser = makeMessageRow({
      id: 'historical-codex-user',
      role: 'user',
      agentKind: 'codex',
      createdAt: 2000,
      rowid: 10,
    });
    selectQueue.push([
      makeSourceRow({ agentKind: 'pi', model: 'pi-model', sdkSessionId: 'current-pi-session' }),
    ]);
    selectQueue.push([target]);
    selectQueue.push([]);
    selectQueue.push([priorUser, target]);
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        model: 'google/gemini-3.7-flash',
        providerId: 'xd',
        sdkSessionId: 'forked-codex-session',
        parentSessionId: 'src-session',
      }),
    ]);
    queryOneMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        content: JSON.stringify({
          fromAgentKind: 'codex',
          toAgentKind: 'pi',
          fromModel: 'google/gemini-3.7-flash',
          fromProviderId: 'xd',
          fromSdkSessionId: 'parked-codex-session',
        }),
        created_at: 2800,
        rowid: 30,
      });
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'forked-codex-session',
      uuidMap: new Map<string, string>(),
    });
    if (recovery) forkSdkSessionMock.mockRejectedValueOnce(new Error('thread history projection for parked-codex-session expected ordinal 259, got 258'));

    await forkSessionAtMessage('src-session', 'historical-codex-assistant-client');

    expect(forkSdkSessionMock).toHaveBeenCalledWith(
      'codex',
      expect.objectContaining({
        sourceSdkSessionId: 'parked-codex-session',
        model: 'google/gemini-3.7-flash',
        providerId: 'xd',
      }),
    );
    expect(inferProviderIdForModelMock).not.toHaveBeenCalled();
    if (recovery) {
      const args = txCalls[0]!.args as { recoveryMarker: { content: string }; newSession: Record<string, unknown> };
      expect(JSON.parse(args.recoveryMarker.content)).toMatchObject({
        sourceAgentKind: 'codex', sourceModel: 'google/gemini-3.7-flash', sourceProviderId: 'xd', sourceSdkSessionId: 'parked-codex-session',
      });
      expect(args.newSession).toMatchObject({ agentKind: 'codex', model: 'google/gemini-3.7-flash', providerId: 'xd', sdkSessionId: null });
    }
  });

  it('restores provider from the nearest new entry boundary when the exit boundary is old', async () => {
    const target = makeMessageRow({
      id: 'mixed-codex-assistant',
      clientId: 'mixed-codex-assistant-client',
      role: 'assistant',
      agentKind: 'codex',
      createdAt: 2500,
      rowid: 20,
    });
    const priorUser = makeMessageRow({
      id: 'mixed-codex-user',
      role: 'user',
      agentKind: 'codex',
      createdAt: 2400,
      rowid: 15,
    });
    selectQueue.push([
      makeSourceRow({ agentKind: 'pi', model: 'pi-model', sdkSessionId: 'current-pi-session' }),
    ]);
    selectQueue.push([target]);
    selectQueue.push([]);
    selectQueue.push([priorUser, target]);
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        model: 'google/gemini-3.7-flash',
        providerId: 'xd',
        sdkSessionId: 'forked-codex-session',
        parentSessionId: 'src-session',
      }),
    ]);
    queryOneMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        content: JSON.stringify({
          fromAgentKind: 'codex',
          toAgentKind: 'pi',
          fromModel: 'google/gemini-3.7-flash',
          fromSdkSessionId: 'parked-codex-session',
        }),
        created_at: 2800,
        rowid: 30,
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          fromAgentKind: 'cc',
          toAgentKind: 'codex',
          fromModel: 'claude-sonnet-4-6',
          toModel: 'google/gemini-3.7-flash',
          toProviderId: 'xd',
          fromSdkSessionId: 'parked-claude-session',
        }),
      });
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'forked-codex-session',
      uuidMap: new Map<string, string>(),
    });

    await forkSessionAtMessage('src-session', 'mixed-codex-assistant-client');

    expect(forkSdkSessionMock).toHaveBeenCalledWith(
      'codex',
      expect.objectContaining({ providerId: 'xd' }),
    );
    expect(inferProviderIdForModelMock).not.toHaveBeenCalled();
  });

  it('infers a unique Codex provider for fully legacy switch boundaries', async () => {
    const target = makeMessageRow({
      id: 'legacy-codex-assistant',
      clientId: 'legacy-codex-assistant-client',
      role: 'assistant',
      agentKind: 'codex',
      createdAt: 2500,
      rowid: 20,
    });
    const priorUser = makeMessageRow({
      id: 'legacy-codex-user',
      role: 'user',
      agentKind: 'codex',
      createdAt: 2000,
      rowid: 10,
    });
    selectQueue.push([
      makeSourceRow({ agentKind: 'pi', model: 'pi-model', sdkSessionId: 'current-pi-session' }),
    ]);
    selectQueue.push([target]);
    selectQueue.push([]);
    selectQueue.push([priorUser, target]);
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        model: 'google/gemini-3.7-flash',
        providerId: 'xd',
        sdkSessionId: 'forked-codex-session',
        parentSessionId: 'src-session',
      }),
    ]);
    queryOneMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        content: JSON.stringify({
          fromAgentKind: 'codex',
          toAgentKind: 'pi',
          fromModel: 'google/gemini-3.7-flash',
          fromSdkSessionId: 'parked-codex-session',
        }),
        created_at: 2800,
        rowid: 30,
      })
      .mockResolvedValueOnce(null);
    inferProviderIdForModelMock.mockReturnValue('xd');
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'forked-codex-session',
      uuidMap: new Map<string, string>(),
    });

    await forkSessionAtMessage('src-session', 'legacy-codex-assistant-client');

    expect(inferProviderIdForModelMock).toHaveBeenCalledWith(
      'google/gemini-3.7-flash',
      'codex',
    );
    expect(forkSdkSessionMock).toHaveBeenCalledWith(
      'codex',
      expect.objectContaining({ providerId: 'xd' }),
    );
  });

  it.each([false, true])('preserves the handoff when forking from the first user after a switch (compacted=%s)', async (compacted) => {
    const originalUser = makeMessageRow({
      id: 'original-user', clientId: 'original-user-client', role: 'user', createdAt: 1000, rowid: 1,
      content: 'Keep the original implementation constraint.',
    });
    const boundary = makeMessageRow({
      id: 'switch-boundary',
      clientId: 'switch-boundary-client',
      role: 'agent_switch',
      content: JSON.stringify({
        fromAgentKind: 'codex',
        toAgentKind: 'cc',
        fromModel: 'gpt-5.4',
        toModel: 'claude-sonnet-4-6',
        fromSdkSessionId: 'parked-codex',
        handoff: compacted ? 'shortened preview' : 'full handoff',
        ...(compacted ? { handoffChars: 5000 } : {}),
        consumed: true,
      }),
      createdAt: 2500,
      rowid: 10,
    });
    const target = makeMessageRow({
      id: 'first-claude-user',
      clientId: 'first-claude-user-client',
      role: 'user',
      agentKind: 'cc',
      content: 'Do not include this anchor in the replay.',
      createdAt: 3000,
      rowid: 20,
    });
    selectQueue.push([makeSourceRow({ sdkSessionId: 'fresh-claude-session' })]);
    selectQueue.push([target]);
    selectQueue.push([originalUser, boundary]);
    selectQueue.push([
      makeSourceRow({
        sdkSessionId: null,
        parentSessionId: 'src-session',
        forkedAtMessageId: 'first-claude-user-client',
      }),
    ]);

    await forkSessionAtMessage('src-session', 'first-claude-user-client');

    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    const txArgs = txCalls.find((call) => call.name === 'fork.session')!.args as {
      resetHandoffBoundaryClientId: string | null;
      newSession: Record<string, unknown>;
    };
    expect(txArgs.resetHandoffBoundaryClientId).toBe(compacted ? null : 'switch-boundary-client');
    expect(txArgs.newSession.sdkSessionId).toBeNull();
    expect(txArgs.newSession.agentKind).toBe('cc');
    if (compacted) {
      const recovery = forkRecoveryContentFromTx();
      expect(recovery).toMatchObject({ consumed: false, reason: 'native-session-recovery' });
      expect(recovery.handoff).toContain(originalUser.content);
      expect(recovery.handoff).not.toContain(target.content);
      expect(recovery.handoff).not.toContain('shortened preview');
    }
  });

  it('does not reuse an older Codex turn anchor for the first user after an engine switch', async () => {
    const oldCodexAssistant = makeMessageRow({
      id: 'old-codex-assistant',
      clientId: 'old-codex-assistant-client',
      role: 'assistant',
      agentKind: 'codex',
      agentMeta: JSON.stringify({
        turnCompleted: true,
        nativeForkAnchor: {
          agentKind: 'codex',
          sdkSessionId: 'parked-codex-thread',
          kind: 'turn',
          id: 'old-codex-turn',
        },
      }),
      createdAt: 2000,
      rowid: 10,
    });
    const boundary = makeMessageRow({
      id: 'switch-to-codex',
      clientId: 'switch-to-codex-client',
      role: 'agent_switch',
      content: JSON.stringify({
        fromAgentKind: 'cc',
        toAgentKind: 'codex',
        fromModel: 'claude-sonnet-4-6',
        fromSdkSessionId: 'parked-claude-session',
        handoff: 'full handoff',
        consumed: true,
      }),
      createdAt: 2500,
      rowid: 20,
    });
    const target = makeMessageRow({
      id: 'first-codex-user',
      clientId: 'first-codex-user-client',
      role: 'user',
      agentKind: 'codex',
      createdAt: 3000,
      rowid: 30,
    });

    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        model: 'gpt-5.4',
        sdkSessionId: 'fresh-codex-thread',
      }),
    ]);
    selectQueue.push([target]);
    selectQueue.push([oldCodexAssistant, boundary]);
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        sdkSessionId: 'forked-codex-thread',
        parentSessionId: 'src-session',
      }),
    ]);
    queryMock.mockResolvedValue([]);
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'forked-codex-thread',
      uuidMap: new Map<string, string>(),
    });

    await forkSessionAtMessage('src-session', 'first-codex-user-client');

    expect(forkSdkSessionMock).toHaveBeenCalledWith('codex', {
      sourceSdkSessionId: 'fresh-codex-thread',
      model: 'gpt-5.4',
      providerId: 'xd',
      upToMessageId: undefined,
      tailTurnsToDrop: 0,
      title: '[Fork] Project A',
      workingDir: '/work',
      remoteHostId: null,
      shouldRestoreArchivedSource: expect.any(Function),
    });
    const txArgs = txCalls.find((call) => call.name === 'fork.session')!.args as {
      resetHandoffBoundaryClientId: string | null;
      nativeForkAnchorSessionMap?: Array<[string, string]>;
    };
    expect(txArgs.resetHandoffBoundaryClientId).toBe('switch-to-codex-client');
    expect(txArgs.nativeForkAnchorSessionMap).toBeUndefined();
  });

  it.each([
    { label: 'first user turn', compactContent: null, syntheticNotice: false },
    { label: 'legacy compact command', compactContent: JSON.stringify('/compact'), syntheticNotice: false },
    { label: 'structured compact command with a synthetic notice', compactContent: JSON.stringify({ text: '/compact', images: [], files: [], slashCommandRanges: [{ start: 0, end: 8 }] }), syntheticNotice: true },
  ])('rebuilds a fresh Codex fork from the selected prefix: $label', async ({ compactContent, syntheticNotice }) => {
    const priorUser = makeMessageRow({
      id: 'prior-user', clientId: 'prior-user-client', role: 'user', createdAt: 1000, rowid: 1,
      content: 'Preserve the original task requirement.',
    });
    const boundary = makeMessageRow({
      id: 'codex-switch', clientId: 'codex-switch-client', role: 'agent_switch', createdAt: 2000, rowid: 2,
      content: JSON.stringify({
        fromAgentKind: 'cc', toAgentKind: 'codex', fromSdkSessionId: 'claude-source', resumed: false,
        handoff: 'Stored handoff preview', ...(compactContent ? { handoffChars: 5000 } : {}), consumed: true,
      }),
    });
    const compactUser = makeMessageRow({
      id: 'compact-user', clientId: 'compact-user-client', role: 'user', createdAt: 2500, rowid: 3,
      content: compactContent ?? '', agentKind: 'codex',
    });
    const target = makeMessageRow({
      id: 'codex-question', clientId: 'codex-question-client', role: 'user', createdAt: 3000, rowid: 5,
      content: 'Never replay the selected question.', agentKind: 'codex',
    });
    const source = makeSourceRow({ agentKind: 'codex', model: 'gpt-5.4', sdkSessionId: 'fresh-codex-thread' });
    const notice = makeMessageRow({
      id: 'notice', clientId: 'notice-client', role: 'assistant', agentKind: 'codex', createdAt: 2800, rowid: 4,
      agentMeta: JSON.stringify({ systemCardType: 'notice' }),
    });
    selectQueue.push([source], [target], [priorUser, boundary, ...(compactContent ? [compactUser] : []), ...(syntheticNotice ? [notice] : [])], [
      makeSourceRow({ agentKind: 'codex', sdkSessionId: null, parentSessionId: 'src-session' }),
    ]);

    await forkSessionAtMessage('src-session', target.clientId);

    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    const txArgs = txCalls.find(call => call.name === 'fork.session')!.args;
    expect(txArgs).toMatchObject({
      targetCreatedAt: target.createdAt,
      targetRowid: target.rowid,
      resetHandoffBoundaryClientId: null,
      newSession: { sdkSessionId: null, agentKind: 'codex' },
    });
    const recovery = forkRecoveryContentFromTx();
    expect(recovery).toMatchObject({ consumed: false, reason: 'native-session-recovery' });
    expect(recovery).not.toHaveProperty('sourceSdkSessionId');
    expect(recovery.handoff).toContain(priorUser.content);
    expect(recovery.handoff).not.toContain(target.content);
    expect(recovery.handoff).not.toContain('Stored handoff preview');
  });

  it.each([
    { role: 'user', native: false, rewindAt: 1200 },
    { role: 'message_tombstone', native: false, rewindAt: 1200 },
    { role: 'user', native: true, rewindAt: 1200 },
    { role: 'message_tombstone', native: true, rewindAt: 1200 },
  ])('excludes refused fragments after a removed $role anchor (native=$native)', async ({ role, native, rewindAt }) => {
    const sqlite = new Database(':memory:');
    try {
      const sdkSessionId = 'fresh-codex-thread';
      sqlite.exec('CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, created_at INTEGER, rewind_at INTEGER)');
      const insert = sqlite.prepare('INSERT INTO messages (rowid, session_id, client_id, role, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?)');
      insert.run(3, 'src-session', 'removed', role, 1100, rewindAt);
      insert.run(7, 'other-session', 'removed', 'user', 1500, null);
      const history = [
        { role: 'user', content: 'Earlier question', rowid: 1, createdAt: 1100 },
        { role: 'assistant', content: 'Earlier reply', rowid: 2, createdAt: 1100 },
        { role: 'assistant', content: 'Refused output', rowid: 4, createdAt: 1100 },
        { role: 'tool_use', content: JSON.stringify({ toolName: 'Read', input: { path: 'refused-file' } }), rowid: 5, createdAt: 1100 },
        { role: 'agent_switch', rowid: 6, createdAt: 1100, content: JSON.stringify({
          fromAgentKind: 'cc', toAgentKind: 'codex', resumed: false, fromSdkSessionId: 'claude-source',
          refusedTurnClientId: 'removed', handoff: 'Preview', handoffChars: 5000, consumed: true,
        }) },
        ...(native ? [
          { role: 'user', agentKind: 'codex', content: '/compact', rowid: 8, createdAt: 1500 },
          { role: 'assistant', agentKind: 'codex', content: 'Compact reply', rowid: 9, createdAt: 1600, agentMeta: JSON.stringify({
            turnCompleted: true, nativeForkAnchor: { agentKind: 'codex', kind: 'turn', sdkSessionId, id: 'compact-turn' },
          }) },
        ] : []),
      ].map(row => makeMessageRow({ id: 'id-' + row.rowid, clientId: 'row-' + row.rowid, ...row }));
      insert.run(10, 'src-session', 'target', 'user', 2000, null);
      selectQueue.push([makeSourceRow({ agentKind: 'codex', sdkSessionId })], history,
        [makeSourceRow({ agentKind: 'codex', sdkSessionId: native ? 'child-thread' : null, parentSessionId: 'src-session' })]);
      if (native) forkSdkSessionMock.mockResolvedValueOnce({ newSdkSessionId: 'child-thread', uuidMap: new Map(), usedNativeForkAnchor: true });
      messageDb = drizzle(sqlite);
      await forkSessionAtMessage('src-session', 'target');
      const tx = txCalls.find(call => call.name === 'fork.session')!.args as { resetHandoff?: { handoff: string } };
      const handoff = native ? tx.resetHandoff?.handoff : forkRecoveryContentFromTx().handoff;
      expect(handoff).toContain('Earlier question');
      expect(handoff).toContain('Earlier reply');
      expect(handoff).not.toMatch(/refused/i);
    } finally {
      messageDb = null;
      sqlite.close();
    }
  });

  it.each([false, true])('excludes refused fragments using embedded refusedTurnStart from a forked child (native=%s)', async native => {
    const sqlite = new Database(':memory:');
    try {
      const sdkSessionId = 'fresh-codex-thread';
      sqlite.exec('CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, created_at INTEGER, rewind_at INTEGER)');
      sqlite.prepare('INSERT INTO messages (rowid, session_id, client_id, role, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(10, 'src-session', 'target', 'user', 2000, null);
      const history = [
        { role: 'user', content: 'Earlier question', rowid: 1, createdAt: 1100 },
        { role: 'assistant', content: 'Earlier reply', rowid: 2, createdAt: 1100 },
        { role: 'assistant', content: 'Refused output', rowid: 4, createdAt: 1100 },
        { role: 'tool_use', content: JSON.stringify({ toolName: 'Read', input: { path: 'refused-file' } }), rowid: 5, createdAt: 1100 },
        { role: 'agent_switch', rowid: 6, createdAt: 1100, content: JSON.stringify({
          fromAgentKind: 'cc', toAgentKind: 'codex', resumed: false, fromSdkSessionId: 'claude-source',
          refusedTurnClientId: 'forked-refusal:row-6',
          refusedTurnStart: { createdAt: 1100, afterClientId: 'row-2' },
          handoff: 'Preview', handoffChars: 5000, consumed: true,
        }) },
        ...(native ? [
          { role: 'user', agentKind: 'codex', content: '/compact', rowid: 8, createdAt: 1500 },
          { role: 'assistant', agentKind: 'codex', content: 'Compact reply', rowid: 9, createdAt: 1600, agentMeta: JSON.stringify({
            turnCompleted: true, nativeForkAnchor: { agentKind: 'codex', kind: 'turn', sdkSessionId, id: 'compact-turn' },
          }) },
        ] : []),
      ].map(row => makeMessageRow({ id: 'id-' + row.rowid, clientId: 'row-' + row.rowid, ...row }));
      selectQueue.push([makeSourceRow({ agentKind: 'codex', sdkSessionId })], history,
        [makeSourceRow({ agentKind: 'codex', sdkSessionId: native ? 'child-thread' : null, parentSessionId: 'src-session' })]);
      if (native) forkSdkSessionMock.mockResolvedValueOnce({ newSdkSessionId: 'child-thread', uuidMap: new Map(), usedNativeForkAnchor: true });
      messageDb = drizzle(sqlite);
      await forkSessionAtMessage('src-session', 'target');
      const tx = txCalls.find(call => call.name === 'fork.session')!.args as { resetHandoff?: { handoff: string } };
      const handoff = native ? tx.resetHandoff?.handoff : forkRecoveryContentFromTx().handoff;
      expect(handoff).toContain('Earlier question');
      expect(handoff).toContain('Earlier reply');
      expect(handoff).not.toMatch(/refused/i);
    } finally {
      messageDb = null;
      sqlite.close();
    }
  });

  it.each([false, true])('rebuilds only safe pre-switch messages with literal user data (native=%s)', async native => {
    const sdkSessionId = 'fresh-codex-thread';
    const literal = '{"text":"verbatim","images":[],"files":[]}';
    const history = [
      { role: 'user', clientId: 'first-request', content: '1' },
      { role: 'assistant', content: 'Earlier rejected answer' },
      { role: 'agent_switch', content: JSON.stringify({ refusedTurnClientId: 'first-request', handoff: 'Old preview' }) },
      { role: 'assistant', content: 'Retain the retry result' },
      { role: 'user', content: '{"ok":true}' },
      { role: 'user', content: '[1,2]' },
      { role: 'user', content: literal, agentMeta: JSON.stringify({ autoReviewUserText: literal }) },
      { role: 'user', clientId: 'retry-request', content: JSON.stringify({ text: 'Keep this request', images: [], files: [] }) },
      { role: 'assistant', content: 'Rejected partial answer' },
      { role: 'tool_use', content: JSON.stringify({ toolName: 'Bash', input: { command: 'rejected-command' } }) },
      { role: 'tool_result', content: 'Rejected tool output' },
      { role: 'agent_switch', content: JSON.stringify({
        fromAgentKind: 'cc', toAgentKind: 'codex', resumed: false, fromSdkSessionId: 'claude-source',
        refusedTurnClientId: 'retry-request', handoff: 'Trimmed preview', handoffChars: 5000, consumed: true,
      }) },
      ...(native ? [
        { role: 'user', agentKind: 'codex', content: '/compact' },
        { role: 'assistant', agentKind: 'codex', content: 'Native result', agentMeta: JSON.stringify({
          turnCompleted: true, nativeForkAnchor: { agentKind: 'codex', kind: 'turn', sdkSessionId, id: 'compact-turn' },
        }) },
      ] : []),
    ].map((row, i) => makeMessageRow({ id: `id-${i}`, clientId: `row-${i}`, createdAt: 1000 + i, rowid: i + 1, ...row }));
    const target = makeMessageRow({ role: 'user', agentKind: 'codex', content: 'Selected question', createdAt: 2000, rowid: 20 });
    selectQueue.push([makeSourceRow({ agentKind: 'codex', sdkSessionId })], [target], history, [
      makeSourceRow({ agentKind: 'codex', sdkSessionId: native ? 'child-thread' : null, parentSessionId: 'src-session' }),
    ]);
    if (native) forkSdkSessionMock.mockResolvedValueOnce({ newSdkSessionId: 'child-thread', uuidMap: new Map(), usedNativeForkAnchor: true });

    await forkSessionAtMessage('src-session', target.clientId);

    const tx = txCalls.find(call => call.name === 'fork.session')!.args as { resetHandoff?: { handoff: string } };
    const handoff = native ? tx.resetHandoff?.handoff : forkRecoveryContentFromTx().handoff;
    expect(handoff).toContain('[User]\n1\n');
    expect(handoff).toContain('{"ok":true}');
    expect(handoff).toContain('[1,2]');
    expect(handoff).toContain(literal);
    expect(handoff).toContain('[User]\nKeep this request');
    expect(handoff).toContain('Retain the retry result');
    expect(handoff).not.toMatch(/rejected|old preview|trimmed preview|native result|selected question/i);
  });

  it.each(['recovery', 'switch-fallback', 'switch-native'] as const)(
    'replays serialized user inputs with verbatim JSON and scoped file references (%s)',
    async (mode) => {
      const agentKind = mode === 'recovery' ? 'cc' : 'codex';
      const sdkSessionId = mode === 'recovery' ? 'claude-source' : 'fresh-codex-thread';
      const serializedInputs = [
        '1.10',
        '1234567890123456789',
        '"hello"',
        '{"text":"literal","extra":1}',
        '{"text":"only text"}',
      ];
      const verbatimEnvelope = '{"text":"verbatim","images":[],"files":[]}';
      const verbatimTextOnly = '{"text":"verbatim only"}';
      const history = [
        ...serializedInputs.map((text) => ({
          role: 'user',
          content: serializeMessageContent('user', text),
          agentMeta: JSON.stringify({ delivery: 'turn', autoReviewUserText: text }),
        })),
        {
          role: 'user',
          content: serializeMessageContent('user', verbatimEnvelope),
          agentMeta: JSON.stringify({ delivery: 'turn', autoReviewUserText: verbatimEnvelope }),
        },
        {
          role: 'user',
          content: verbatimTextOnly,
          agentMeta: JSON.stringify({ delivery: 'turn', autoReviewUserText: verbatimTextOnly }),
        },
        {
          role: 'user',
          content: serializeMessageContent('user', {
            text: 'Review these files',
            images: [],
            files: [
              { name: 'spec.pdf', url: 'xdt-image://src-session/spec.pdf' },
              { name: 'notes.txt', path: '/cache/cc-agent/images/src-session/notes.txt' },
              { name: 'other.pdf', url: 'xdt-image://other-session/other.pdf' },
            ],
          }),
        },
        { role: 'assistant', content: 'Acknowledged literal payloads' },
        ...(mode === 'recovery'
          ? []
          : [
              {
                role: 'agent_switch',
                content: JSON.stringify({
                  fromAgentKind: 'cc',
                  toAgentKind: 'codex',
                  resumed: false,
                  fromSdkSessionId: 'claude-source',
                  handoff: 'Trimmed preview',
                  handoffChars: 5000,
                  consumed: true,
                }),
              },
              ...(mode === 'switch-native'
                ? [
                    { role: 'user', agentKind: 'codex', content: '/compact' },
                    {
                      role: 'assistant',
                      agentKind: 'codex',
                      content: 'Native result',
                      agentMeta: JSON.stringify({
                        turnCompleted: true,
                        nativeForkAnchor: { agentKind: 'codex', kind: 'turn', sdkSessionId, id: 'compact-turn' },
                      }),
                    },
                  ]
                : []),
            ]),
      ].map((row, i) => makeMessageRow({ id: `ser-${i}`, clientId: `ser-${i}`, createdAt: 1000 + i, rowid: i + 1, ...row }));
      const target = makeMessageRow({ role: 'user', agentKind, content: 'Next question', createdAt: 2000, rowid: 20 });
      selectQueue.push([makeSourceRow({ agentKind, sdkSessionId })], [target], history, [
        makeSourceRow({
          agentKind,
          sdkSessionId: mode === 'switch-native' ? 'child-thread' : null,
          parentSessionId: 'src-session',
        }),
      ]);
      if (mode === 'switch-native') {
        forkSdkSessionMock.mockResolvedValueOnce({
          newSdkSessionId: 'child-thread',
          uuidMap: new Map(),
          usedNativeForkAnchor: true,
        });
      }

      await forkSessionAtMessage('src-session', target.clientId);

      const tx = txCalls.find((call) => call.name === 'fork.session')!.args as { resetHandoff?: { handoff: string } };
      const handoff = mode === 'switch-native' ? tx.resetHandoff?.handoff : forkRecoveryContentFromTx().handoff;
      expect(handoff).toContain('file spec.pdf · xdt-image://src-session/spec.pdf');
      expect(handoff).toContain('file notes.txt · xdt-image://src-session/notes.txt');
      expect(handoff).not.toContain('xdt-image://other-session/');
      expect(handoff).toContain(`"session_ids":["${forkedSessionIdFromTx()}"]`);
      expect(handoff).not.toContain('/cache/');
      expect(handoff).toContain('[User]\n1.10\n');
      expect(handoff).toContain('[User]\n1234567890123456789\n');
      expect(handoff).toContain('[User]\n"hello"\n');
      expect(handoff).toContain('[User]\n{"text":"literal","extra":1}\n');
      expect(handoff).toContain('[User]\n{"text":"only text"}\n');
      expect(handoff).toContain(`[User]\n${verbatimEnvelope}\n`);
      expect(handoff).toContain(`[User]\n${verbatimTextOnly}\n`);
      expect(handoff).not.toContain('{"text":"1.10"}');
      expect(handoff).not.toContain('\\"hello\\"');
      expect(handoff).not.toContain('\\"only text\\"');
    },
  );

  it.each(['recovery', 'switch-fallback', 'switch-native'] as const)(
    'retains verified ancestor file references across repeated forks (%s)',
    async (mode) => {
      const agentKind = mode === 'recovery' ? 'cc' : 'codex';
      const sdkSessionId = mode === 'recovery' ? 'claude-source' : 'child-codex-thread';
      const history = [
        {
          role: 'user',
          content: serializeMessageContent('user', {
            text: 'Check inherited attachments',
            images: [],
            files: [
              { name: 'spec.pdf', url: 'xdt-image://root-session/spec.pdf' },
              { name: 'notes.txt', path: '/cache/cc-agent/images/root-session/notes.txt' },
              { name: 'mid.pdf', url: 'xdt-image://mid-session/mid.pdf' },
              { name: 'current.pdf', url: 'xdt-image://src-session/current.pdf' },
              { name: 'other.pdf', url: 'xdt-image://other-session/other.pdf' },
            ],
          }),
        },
        { role: 'assistant', content: 'Reviewed inherited files' },
        ...(mode === 'recovery'
          ? []
          : [
              {
                role: 'agent_switch',
                content: JSON.stringify({
                  fromAgentKind: 'cc',
                  toAgentKind: 'codex',
                  resumed: false,
                  fromSdkSessionId: null,
                  handoff: 'Trimmed preview',
                  handoffChars: 5000,
                  consumed: true,
                }),
              },
              ...(mode === 'switch-native'
                ? [
                    { role: 'user', agentKind: 'codex', content: '/compact' },
                    {
                      role: 'assistant',
                      agentKind: 'codex',
                      content: 'Native result',
                      agentMeta: JSON.stringify({
                        turnCompleted: true,
                        nativeForkAnchor: { agentKind: 'codex', kind: 'turn', sdkSessionId, id: 'compact-turn' },
                      }),
                    },
                  ]
                : []),
            ]),
      ].map((row, i) => makeMessageRow({ id: `anc-${i}`, clientId: `anc-${i}`, createdAt: 1000 + i, rowid: i + 1, ...row }));
      const target = makeMessageRow({ role: 'user', agentKind, content: 'Second fork question', createdAt: 2000, rowid: 20 });
      selectQueue.push(
        [makeSourceRow({ id: 'src-session', parentSessionId: 'mid-session', createdAt: 1500, agentKind, sdkSessionId })],
        [target],
        history,
        [{ id: 'mid-session', parentSessionId: 'root-session', createdAt: 1200, clearedAt: null }],
        [{ id: 'root-session', parentSessionId: null, createdAt: 900, clearedAt: null }],
        [
          makeSourceRow({
            agentKind,
            sdkSessionId: mode === 'switch-native' ? 'grandchild-thread' : null,
            parentSessionId: 'src-session',
          }),
        ],
      );
      if (mode === 'switch-native') {
        forkSdkSessionMock.mockResolvedValueOnce({
          newSdkSessionId: 'grandchild-thread',
          uuidMap: new Map(),
          usedNativeForkAnchor: true,
        });
      }

      await forkSessionAtMessage('src-session', target.clientId);

      const tx = txCalls.find((call) => call.name === 'fork.session')!.args as { resetHandoff?: { handoff: string } };
      const handoff = mode === 'switch-native' ? tx.resetHandoff?.handoff : forkRecoveryContentFromTx().handoff;
      expect(handoff).toContain('file spec.pdf · xdt-image://root-session/spec.pdf');
      expect(handoff).toContain('file notes.txt · xdt-image://root-session/notes.txt');
      expect(handoff).toContain('file mid.pdf · xdt-image://mid-session/mid.pdf');
      expect(handoff).toContain('file current.pdf · xdt-image://src-session/current.pdf');
      expect(handoff).not.toContain('xdt-image://other-session/');
      expect(handoff).toContain(`"session_ids":["${forkedSessionIdFromTx()}"]`);
      expect(handoff).not.toContain('/cache/');
    },
  );

  it('stops attachment ancestry at an intermediate session cleared before the fork', async () => {
    const history = [
      {
        role: 'user',
        content: serializeMessageContent('user', {
          text: 'Check cleared boundary',
          images: [],
          files: [
            { name: 'stale-root.pdf', url: 'xdt-image://root-session/stale-root.pdf' },
            { name: 'mid.pdf', url: 'xdt-image://mid-session/mid.pdf' },
          ],
        }),
      },
      { role: 'assistant', content: 'Ack' },
    ].map((row, i) => makeMessageRow({ id: `clr-${i}`, clientId: `clr-${i}`, createdAt: 1400 + i, rowid: i + 1, ...row }));
    const target = makeMessageRow({ role: 'user', agentKind: 'cc', content: 'Next', createdAt: 2000, rowid: 10 });
    selectQueue.push(
      [makeSourceRow({ id: 'src-session', parentSessionId: 'mid-session', createdAt: 1500, agentKind: 'cc', sdkSessionId: 'claude-source' })],
      [target],
      history,
      [{ id: 'mid-session', parentSessionId: 'root-session', createdAt: 1200, clearedAt: 1300 }],
      [makeSourceRow({ agentKind: 'cc', sdkSessionId: null, parentSessionId: 'src-session' })],
    );

    await forkSessionAtMessage('src-session', target.clientId);

    const handoff = String(forkRecoveryContentFromTx().handoff);
    expect(handoff).toContain('file mid.pdf · xdt-image://mid-session/mid.pdf');
    expect(handoff).not.toContain('xdt-image://root-session/');
  });

  it('retains ancestor file references when forkSessionStripEncrypted falls back to history recovery', async () => {
    const history = [
      makeMessageRow({
        id: 'strip-u1',
        clientId: 'strip-u1',
        role: 'user',
        agentKind: 'codex',
        createdAt: 1000,
        rowid: 1,
        content: serializeMessageContent('user', {
          text: 'Inspect root file',
          images: [],
          files: [
            { name: 'spec.pdf', url: 'xdt-image://root-session/spec.pdf' },
            { name: 'other.pdf', url: 'xdt-image://other-session/other.pdf' },
          ],
        }),
      }),
      makeMessageRow({
        id: 'strip-a1',
        clientId: 'strip-a1',
        role: 'assistant',
        agentKind: 'codex',
        createdAt: 1001,
        rowid: 2,
        content: 'Done',
      }),
    ];
    selectQueue.push(
      [makeSourceRow({ id: 'src-session', parentSessionId: 'root-session', createdAt: 1500, agentKind: 'codex', sdkSessionId: 'codex-thread' })],
      [],
      history,
      [{ id: 'root-session', parentSessionId: null, createdAt: 900, clearedAt: null }],
      [makeSourceRow({ agentKind: 'codex', sdkSessionId: null, parentSessionId: 'src-session' })],
    );
    forkSdkSessionMock.mockRejectedValueOnce(
      Object.assign(new Error('indexed history'), { code: 'CODEX_HISTORY_RECOVERY_REQUIRED' }),
    );

    await forkSessionStripEncrypted('src-session');

    const handoff = String(forkRecoveryContentFromTx().handoff);
    expect(handoff).toContain('file spec.pdf · xdt-image://root-session/spec.pdf');
    expect(handoff).not.toContain('xdt-image://other-session/');
    expect(handoff).toContain(`"session_ids":["${forkedSessionIdFromTx()}"]`);
  });

  it.each([
    { compacted: false, refork: false, eventRole: 'assistant', completed: true },
    { compacted: true, refork: false, eventRole: 'assistant', completed: true },
    { compacted: false, refork: true, eventRole: 'assistant', completed: true },
    { compacted: true, refork: true, eventRole: 'assistant', completed: true },
    { compacted: false, refork: false, eventRole: 'assistant', completed: false },
    { compacted: true, refork: true, eventRole: 'assistant', completed: false },
    { compacted: true, refork: false, eventRole: 'tool_use', completed: false },
    { compacted: true, refork: false, eventRole: 'tool_result', completed: false },
    { compacted: true, refork: false, eventRole: 'thinking', completed: false },
  ])('keeps the native compact turn and restores the pre-switch handoff ($compacted, refork=$refork, $eventRole, completed=$completed)', async ({ compacted, refork, eventRole, completed }) => {
    const sdkSessionId = 'fresh-codex-thread';
    const prior = makeMessageRow({
      id: 'prior', clientId: 'prior-client', role: 'user', createdAt: 500, rowid: 1,
      content: 'Retain the earlier Claude context.',
    });
    const boundary = makeMessageRow({
      id: 'switch', clientId: 'switch-client', role: 'agent_switch', createdAt: 1000, rowid: 2,
      content: JSON.stringify({
        fromAgentKind: 'cc', toAgentKind: 'codex', fromSdkSessionId: refork ? null : 'claude-source', resumed: false,
        handoff: 'Previous discussion', consumed: true, ...(compacted ? { handoffChars: 5000 } : {}),
      }),
    });
    const compactUser = makeMessageRow({
      id: 'compact', clientId: 'compact-client', role: 'user', agentKind: 'codex', createdAt: 2000, rowid: 3,
      content: JSON.stringify({ text: '/compact', images: [], files: [], slashCommandRanges: [{ start: 0, end: 8 }] }),
    });
    const compactReply = makeMessageRow({
      id: 'compact-reply', clientId: 'compact-reply-client', role: eventRole, agentKind: 'codex', createdAt: 2500, rowid: 4,
      content: 'Compact skill result',
      agentMeta: JSON.stringify({
        turnCompleted: completed,
        ...(completed ? { nativeForkAnchor: { agentKind: 'codex', kind: 'turn', sdkSessionId, id: 'compact-skill-turn' } } : {}),
      }),
    });
    const target = makeMessageRow({
      id: 'question', clientId: 'question-client', role: 'user', agentKind: 'codex', createdAt: 3000, rowid: 5,
    });
    const source = makeSourceRow({ agentKind: 'codex', model: 'gpt-5.4', sdkSessionId });
    selectQueue.push([source], [refork ? compactReply : target]);
    if (refork) selectQueue.push([target]);
    selectQueue.push([prior, boundary, compactUser, compactReply], [
      makeSourceRow({ agentKind: 'codex', sdkSessionId: 'child-codex-thread', parentSessionId: 'src-session' }),
    ]);
    forkSdkSessionMock.mockResolvedValueOnce({
      newSdkSessionId: 'child-codex-thread', uuidMap: new Map(), usedNativeForkAnchor: true,
    });

    await forkSessionAtMessage('src-session', refork ? compactReply.clientId : target.clientId);

    expect(forkSdkSessionMock).toHaveBeenCalledExactlyOnceWith('codex', expect.objectContaining({
      sourceSdkSessionId: sdkSessionId,
      ...(completed ? { lastTurnId: 'compact-skill-turn' } : { forkAtTimestampMs: compactReply.createdAt }),
    }));
    const transaction = txCalls.find(call => call.name === 'fork.session')!.args;
    expect(transaction).toMatchObject({
      targetRowid: target.rowid, newSession: { sdkSessionId: 'child-codex-thread' },
      resetHandoffBoundaryClientId: 'switch-client',
    });
    expect(transaction).toHaveProperty('recoveryMarker', undefined);
    if (compacted) {
      const { handoff } = (transaction as { resetHandoff: { handoff: string } }).resetHandoff;
      expect(handoff).toContain(prior.content);
      expect(handoff).not.toContain(compactReply.content);
      expect(handoff).not.toContain('Previous discussion');
    } else {
      expect(transaction).not.toHaveProperty('resetHandoff');
    }
  });

  it('counts rollback turns only from the parked Codex thread across later resumes', async () => {
    const target = makeMessageRow({
      id: 'historical-codex-assistant',
      clientId: 'historical-codex-assistant-cid',
      role: 'assistant',
      agentKind: 'codex',
      agentMeta: JSON.stringify({
        turnCompleted: true,
        nativeForkAnchor: {
          agentKind: 'codex',
          sdkSessionId: 'parked-codex-thread',
          kind: 'turn',
          id: 'historical-codex-turn',
        },
      }),
      createdAt: 2500,
      rowid: 20,
    });
    const nextCodexUser = makeMessageRow({
      id: 'next-codex-user',
      role: 'user',
      agentKind: 'codex',
      createdAt: 2600,
      rowid: 25,
    });
    const priorUser = makeMessageRow({
      id: 'prior-codex-user',
      role: 'user',
      agentKind: 'codex',
      createdAt: 2000,
      rowid: 10,
    });
    const parkedCodexBoundary = {
      fromAgentKind: 'codex',
      toAgentKind: 'cc',
      fromModel: 'gpt-5.4',
      fromSdkSessionId: 'parked-codex-thread',
      handoff: 'handoff',
    };
    selectQueue.push([
      makeSourceRow({
        agentKind: 'cc',
        sdkSessionId: 'current-claude-session',
      }),
    ]);
    selectQueue.push([target]);
    selectQueue.push([nextCodexUser]);
    selectQueue.push([priorUser, target]);
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        model: 'gpt-5.4',
        sdkSessionId: 'forked-codex-thread',
        parentSessionId: 'src-session',
      }),
    ]);
    queryOneMock.mockResolvedValueOnce(null).mockResolvedValueOnce({
      content: JSON.stringify(parkedCodexBoundary),
      created_at: 2800,
      rowid: 30,
    });
    queryMock.mockResolvedValue([
      { role: 'user', content: '"current Claude"' },
      { role: 'agent_switch', content: JSON.stringify(parkedCodexBoundary) },
      { role: 'user', content: '"resumed Codex"' },
      {
        role: 'agent_switch',
        content: JSON.stringify({
          fromAgentKind: 'cc',
          toAgentKind: 'codex',
          fromModel: 'claude-sonnet-4-6',
          fromSdkSessionId: 'current-claude-session',
        }),
      },
      { role: 'user', content: '"middle Claude"' },
      { role: 'agent_switch', content: JSON.stringify(parkedCodexBoundary) },
      { role: 'user', content: '"next Codex"' },
    ]);
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'forked-codex-thread',
      uuidMap: new Map<string, string>(),
      usedNativeForkAnchor: true,
    });

    await forkSessionAtMessage('src-session', 'historical-codex-assistant-cid');

    expect(forkSdkSessionMock).toHaveBeenCalledWith('codex', {
      sourceSdkSessionId: 'parked-codex-thread',
      model: 'gpt-5.4',
      providerId: null,
      upToMessageId: undefined,
      lastTurnId: 'historical-codex-turn',
      tailTurnsToDrop: 2,
      title: '[Fork] Project A',
      workingDir: '/work',
      remoteHostId: null,
      shouldRestoreArchivedSource: expect.any(Function),
    });
    expect(inferProviderIdForModelMock).toHaveBeenCalledWith('gpt-5.4', 'codex');
    const txArgs = txCalls.find((call) => call.name === 'fork.session')!.args as {
      newSession: Record<string, unknown>;
      nativeForkAnchorSessionMap: Array<[string, string]>;
    };
    expect(txArgs.newSession.agentKind).toBe('codex');
    expect(txArgs.newSession.model).toBe('gpt-5.4');
    expect(txArgs.nativeForkAnchorSessionMap).toEqual([
      ['parked-codex-thread', 'forked-codex-thread'],
    ]);
  });

  it('assistant target (claude): copies through end of the turn, anchors at the turn-final assistant', async () => {
    const target = makeMessageRow({
      id: 'asst-mid',
      clientId: 'asst-mid-cid',
      role: 'assistant',
      agentMeta: JSON.stringify({ uuid: 'uuid-a1' }),
      createdAt: 2500,
    });
    const turnFinalAssistant = makeMessageRow({
      id: 'asst-final',
      role: 'assistant',
      agentMeta: JSON.stringify({ uuid: 'uuid-a2' }),
      createdAt: 2600,
    });
    const nextUser = makeMessageRow({ id: 'user-next', role: 'user', createdAt: 3000 });
    const priorUser = makeMessageRow({ id: 'user-1', role: 'user', createdAt: 2000 });

    selectQueue.push([makeSourceRow()]);
    selectQueue.push([target]);
    selectQueue.push([nextUser]);
    selectQueue.push([priorUser, target, turnFinalAssistant]);
    selectQueue.push([
      makeSourceRow({
        sdkSessionId: 'sdk-new-session-uuid',
        parentSessionId: 'src-session',
        forkedAtMessageId: 'asst-mid-cid',
      }),
    ]);

    await forkSessionAtMessage('src-session', 'asst-mid-cid');

    expect(forkSdkSessionMock).toHaveBeenCalledWith('claude-code', {
      sourceSdkSessionId: 'sdk-uuid-source',
      model: 'claude-sonnet-4-6',
      providerId: 'xd',
      upToMessageId: 'uuid-a2',
      title: '[Fork] Project A',
      workingDir: '/work',
      remoteHostId: null,
    });

    const txCall = txCalls.find((c) => c.name === 'fork.session');
    expect(txCall).toBeDefined();
    const txArgs = txCall!.args as {
      targetCreatedAt: number;
      newSession: Record<string, unknown>;
      newMessageIds: Array<{ id: string; clientId: string }>;
    };
    expect(txArgs.targetCreatedAt).toBe(3000);
    expect(txArgs.newMessageIds).toHaveLength(3);
    expect(txArgs.newSession.forkedAtMessageId).toBe('asst-mid-cid');
    const uuidV7Re = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    for (let i = 0; i < txArgs.newMessageIds.length; i += 1) {
      expect(txArgs.newMessageIds[i]!.id).toMatch(uuidV7Re);
      expect(txArgs.newMessageIds[i]!.clientId).toMatch(uuidV7Re);
      if (i > 0) {
        expect(txArgs.newMessageIds[i - 1]!.id < txArgs.newMessageIds[i]!.id).toBe(true);
        expect(txArgs.newMessageIds[i - 1]!.clientId < txArgs.newMessageIds[i]!.clientId).toBe(true);
      }
    }
  });

  it.each([false, true])('assistant target (claude): resolves synthetic block uuid through JSONL request id (secondary=%s)', async (secondary) => {
    const jsonlPath = await writeClaudeJsonl('sdk-uuid-source', '/work', [
      {
        type: 'assistant',
        uuid: '4652fd61-a4df-411a-87e7-cdc0b311cc39',
        parentUuid: 'preceding-user-record',
        sessionId: 'sdk-uuid-source',
        message: { id: 'msg_real', content: [{ type: 'text', text: 'hi' }] },
      },
    ]);
    await fs.appendFile(jsonlPath, '{not-json\n');
    if (secondary) {
      const configDir = process.env.CLAUDE_CONFIG_DIR!;
      readBoundClaudeConfigDirMock.mockImplementation((id) => id === 'sdk-uuid-source' ? configDir : undefined);
      delete process.env.CLAUDE_CONFIG_DIR;
      delete process.env.XDT_USER_DATA_DIR;
      vi.spyOn(os, 'homedir').mockReturnValue(userDataDirRef.current);
    }
    const providerId = secondary ? 'anthropic' : 'xd';
    const target = makeMessageRow({
      id: 'asst-synthetic',
      clientId: 'asst-synthetic-cid',
      role: 'assistant',
      agentMeta: JSON.stringify({
        uuid: '4652fd61-a4df-411a-87e7-000000000001',
        requestId: 'msg_real',
        parentUuid: 'preceding-user-record',
      }),
      createdAt: 2500,
    });
    const priorUser = makeMessageRow({ id: 'user-1', role: 'user', createdAt: 2000 });
    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'sdk-new-session-uuid',
      uuidMap: new Map([['4652fd61-a4df-411a-87e7-cdc0b311cc39', 'new-real-assistant-uuid']]),
    });

    selectQueue.push([makeSourceRow({ providerId })]);
    selectQueue.push([target]);
    selectQueue.push([]);
    selectQueue.push([priorUser, target]);
    selectQueue.push([makeSourceRow({ sdkSessionId: 'sdk-new-session-uuid' })]);

    await forkSessionAtMessage('src-session', 'asst-synthetic-cid');

    expect(forkSdkSessionMock).toHaveBeenCalledWith('claude-code', {
      sourceSdkSessionId: 'sdk-uuid-source',
      model: 'claude-sonnet-4-6',
      providerId,
      upToMessageId: '4652fd61-a4df-411a-87e7-cdc0b311cc39',
      title: '[Fork] Project A',
      workingDir: '/work',
      remoteHostId: null,
    });
    const txCall = txCalls.find((c) => c.name === 'fork.session');
    expect(txCall).toBeDefined();
    expect((txCall!.args as { uuidMap: Array<[string, string]> }).uuidMap).toEqual(
      expect.arrayContaining([
        ['4652fd61-a4df-411a-87e7-cdc0b311cc39', 'new-real-assistant-uuid'],
        ['4652fd61-a4df-411a-87e7-000000000001', 'new-real-assistant-uuid'],
      ]),
    );
    expect(
      (txCall!.args as { legacyTranscriptParentUuids: string[] }).legacyTranscriptParentUuids,
    ).toContain('4652fd61-a4df-411a-87e7-000000000001');
  });

  it('assistant target (claude): hands over from chat history when the current transcript lacks the reply', async () => {
    await writeClaudeJsonl('sdk-uuid-source', '/work', [{
      type: 'assistant', uuid: 'post-compact-reply', sessionId: 'sdk-uuid-source',
      message: { id: 'msg_post_compact', content: [{ type: 'text', text: 'later' }] },
    }]);
    const reply = makeMessageRow({ id: 'reply', clientId: 'reply-cid', role: 'assistant', createdAt: 2500,
      agentMeta: JSON.stringify({ uuid: 'pre-compact-reply', requestId: 'msg_pre_compact' }) });
    selectQueue.push([makeSourceRow()]);
    selectQueue.push([reply]);
    selectQueue.push([]);
    selectQueue.push([makeMessageRow({ id: 'user-1', role: 'user', createdAt: 2000 }), reply]);
    selectQueue.push([makeSourceRow({ sdkSessionId: null })]);

    await forkSessionAtMessage('src-session', 'reply-cid');

    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    const args = txCalls[0].args as { newSession: Record<string, unknown> };
    expect(args.newSession).toMatchObject({ agentKind: 'cc', sdkSessionId: null });
    expect(forkRecoveryContentFromTx()).toMatchObject({ reason: 'native-session-recovery', sourceAgentKind: 'cc' });
  });

  it('assistant target (claude): repairs legacy imported parentUuid using the transcript index', async () => {
    await writeClaudeJsonl('sdk-uuid-source', '/work', [
      {
        type: 'assistant',
        uuid: 'legacy-subagent-assistant-uuid',
        parent_uuid: 'legacy-subagent-transcript-parent',
        parent_tool_use_id: 'toolu_real_parent',
        sessionId: 'sdk-uuid-source',
        message: { id: 'msg_legacy_subagent', content: [{ type: 'text', text: 'subagent' }] },
      },
      {
        type: 'assistant',
        uuid: 'real-imported-assistant-uuid',
        parentUuid: 'preceding-user-record',
        sessionId: 'sdk-uuid-source',
        message: { id: 'msg_imported_real', content: [{ type: 'text', text: 'hi' }] },
      },
    ]);
    const target = makeMessageRow({
      id: 'asst-imported',
      clientId: 'asst-imported-cid',
      role: 'assistant',
      agentMeta: JSON.stringify({
        uuid: 'real-imported-assistant-uuid',
        parentUuid: 'preceding-user-record',
        requestId: 'msg_imported_real',
      }),
      createdAt: 2500,
    });
    const priorUser = makeMessageRow({ id: 'user-1', role: 'user', createdAt: 2000 });
    const legacySubagent = makeMessageRow({
      id: 'legacy-subagent',
      role: 'assistant',
      agentMeta: JSON.stringify({
        uuid: 'legacy-subagent-assistant-uuid',
        parentUuid: 'legacy-subagent-transcript-parent',
      }),
      createdAt: 2250,
    });

    selectQueue.push([makeSourceRow()]);
    selectQueue.push([target]);
    selectQueue.push([]);
    selectQueue.push([priorUser, legacySubagent, target]);
    selectQueue.push([makeSourceRow({ sdkSessionId: 'sdk-new-session-uuid' })]);

    await forkSessionAtMessage('src-session', 'asst-imported-cid');

    expect(forkSdkSessionMock).toHaveBeenCalledWith('claude-code', {
      sourceSdkSessionId: 'sdk-uuid-source',
      model: 'claude-sonnet-4-6',
      providerId: 'xd',
      upToMessageId: 'real-imported-assistant-uuid',
      title: '[Fork] Project A',
      workingDir: '/work',
      remoteHostId: null,
    });
    const txCall = txCalls.find((call) => call.name === 'fork.session');
    expect(txCall?.args).toMatchObject({
      legacyTranscriptParentUuids: [
        'legacy-subagent-assistant-uuid',
        'real-imported-assistant-uuid',
      ],
    });
  });

  it('claude path: falls back to the legacy dev XDT_USER_DATA_DIR/claude-home when ~/.claude lacks the JSONL', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-user-data-'));
    tempDirs.push(userDataDir);
    const emptyHome = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-empty-home-'));
    tempDirs.push(emptyHome);
    vi.spyOn(os, 'homedir').mockReturnValue(emptyHome);
    delete process.env.CLAUDE_CONFIG_DIR;
    process.env.XDT_USER_DATA_DIR = userDataDir;
    await writeClaudeJsonlInConfigDir(
      path.join(userDataDir, 'claude-home'),
      'sdk-uuid-source',
      '/work',
      [
        {
          type: 'assistant',
          uuid: 'isolated-real-assistant-uuid',
          sessionId: 'sdk-uuid-source',
          message: { id: 'msg_isolated_real', content: [{ type: 'text', text: 'hi' }] },
        },
      ],
    );
    const target = makeMessageRow({
      id: 'asst-isolated',
      clientId: 'asst-isolated-cid',
      role: 'assistant',
      agentMeta: JSON.stringify({
        uuid: '4652fd61-a4df-411a-87e7-000000000003',
        requestId: 'msg_isolated_real',
      }),
      createdAt: 2500,
    });
    const priorUser = makeMessageRow({ id: 'user-1', role: 'user', createdAt: 2000 });

    selectQueue.push([makeSourceRow()]);
    selectQueue.push([target]);
    selectQueue.push([]);
    selectQueue.push([priorUser, target]);
    selectQueue.push([makeSourceRow({ sdkSessionId: 'sdk-new-session-uuid' })]);

    await forkSessionAtMessage('src-session', 'asst-isolated-cid');

    expect(forkSdkSessionMock).toHaveBeenCalledWith('claude-code', {
      sourceSdkSessionId: 'sdk-uuid-source',
      model: 'claude-sonnet-4-6',
      providerId: 'xd',
      upToMessageId: 'isolated-real-assistant-uuid',
      title: '[Fork] Project A',
      workingDir: '/work',
      remoteHostId: null,
    });
  });

  it('user target (claude): skips sourceToolAssistantUUID-only tool assistant anchors', async () => {
    await writeClaudeJsonl('sdk-uuid-source', '/work', [
      {
        type: 'assistant',
        uuid: 'top-level-assistant-uuid',
        sessionId: 'sdk-uuid-source',
        message: { id: 'msg_top_level', content: [{ type: 'text', text: 'hi' }] },
      },
      {
        type: 'assistant',
        uuid: 'tool-assistant-uuid',
        sourceToolAssistantUUID: 'top-level-assistant-uuid',
        sessionId: 'sdk-uuid-source',
        message: { id: 'msg_tool_assistant', content: [{ type: 'text', text: 'tool' }] },
      },
    ]);
    const target = makeMessageRow({ id: 'target-user', role: 'user', createdAt: 3000 });
    const priorUser = makeMessageRow({ id: 'user-1', role: 'user', createdAt: 2000 });
    const topAssistant = makeMessageRow({
      id: 'asst-top',
      clientId: 'asst-top-cid',
      role: 'assistant',
      agentMeta: JSON.stringify({ uuid: 'top-level-assistant-uuid', requestId: 'msg_top_level' }),
      createdAt: 2300,
    });
    const toolAssistant = makeMessageRow({
      id: 'asst-tool',
      clientId: 'asst-tool-cid',
      role: 'assistant',
      agentMeta: JSON.stringify({
        uuid: '4652fd61-a4df-411a-87e7-000000000002',
        requestId: 'msg_tool_assistant',
        parentUuid: 'top-level-assistant-uuid',
      }),
      createdAt: 2500,
    });

    selectQueue.push([makeSourceRow()]);
    selectQueue.push([target]);
    selectQueue.push([priorUser, topAssistant, toolAssistant]);
    selectQueue.push([makeSourceRow({ sdkSessionId: 'sdk-new-session-uuid' })]);

    await forkSessionAtMessage('src-session', 'client-id');

    expect(forkSdkSessionMock).toHaveBeenCalledWith('claude-code', {
      sourceSdkSessionId: 'sdk-uuid-source',
      model: 'claude-sonnet-4-6',
      providerId: 'xd',
      upToMessageId: 'top-level-assistant-uuid',
      title: '[Fork] Project A',
      workingDir: '/work',
      remoteHostId: null,
    });
    const txCall = txCalls.find((call) => call.name === 'fork.session');
    expect(
      (txCall?.args as { legacyTranscriptParentUuids?: string[] }).legacyTranscriptParentUuids ??
        [],
    ).not.toContain('4652fd61-a4df-411a-87e7-000000000002');
  });

  it('assistant target at session tail (claude): no next user → copies everything', async () => {
    const target = makeMessageRow({
      id: 'asst-last',
      clientId: 'asst-last-cid',
      role: 'assistant',
      agentMeta: JSON.stringify({ uuid: 'uuid-last' }),
      createdAt: 2500,
    });
    const priorUser = makeMessageRow({ id: 'user-1', role: 'user', createdAt: 2000 });

    selectQueue.push([makeSourceRow()]);
    selectQueue.push([target]);
    selectQueue.push([]);
    selectQueue.push([priorUser, target]);
    selectQueue.push([makeSourceRow({ sdkSessionId: 'sdk-new-session-uuid' })]);

    await forkSessionAtMessage('src-session', 'asst-last-cid');

    expect(forkSdkSessionMock).toHaveBeenCalledWith('claude-code', {
      sourceSdkSessionId: 'sdk-uuid-source',
      model: 'claude-sonnet-4-6',
      providerId: 'xd',
      upToMessageId: 'uuid-last',
      title: '[Fork] Project A',
      workingDir: '/work',
      remoteHostId: null,
    });
    const txCall = txCalls.find((c) => c.name === 'fork.session');
    const txArgs = txCall!.args as { targetCreatedAt: number; targetRowid: number };
    expect(txArgs.targetCreatedAt).toBe(2500);
    expect(txArgs.targetRowid).toBe(2);
  });

  it("assistant target (codex): drops only user turns after the reply's turn", async () => {
    const target = makeMessageRow({
      id: 'asst-codex',
      clientId: 'asst-codex-cid',
      role: 'assistant',
      createdAt: 2500,
    });
    const nextUser = makeMessageRow({ id: 'user-next', role: 'user', createdAt: 3000 });
    const priorUser = makeMessageRow({ id: 'user-1', role: 'user', createdAt: 2000 });

    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        sdkSessionId: 'codex-thread-source',
      }),
    ]);
    selectQueue.push([target]);
    selectQueue.push([nextUser]);
    selectQueue.push([priorUser, target]);
    selectQueue.push([
      makeSourceRow({
        agentKind: 'codex',
        sdkSessionId: 'codex-thread-new',
      }),
    ]);

    forkSdkSessionMock.mockResolvedValue({
      newSdkSessionId: 'codex-thread-new',
      uuidMap: new Map<string, string>(),
    });
    queryMock.mockResolvedValue([{ role: 'user', content: '"next"' }]);

    await forkSessionAtMessage('src-session', 'asst-codex-cid');

    expect(forkSdkSessionMock).toHaveBeenCalledWith('codex', {
      sourceSdkSessionId: 'codex-thread-source',
      model: 'claude-sonnet-4-6',
      providerId: 'xd',
      upToMessageId: undefined,
      tailTurnsToDrop: 1,
      forkAtTimestampMs: 2500,
      title: '[Fork] Project A',
      workingDir: '/work',
      remoteHostId: null,
      shouldRestoreArchivedSource: expect.any(Function),
    });
  });

  it('rejects tool_use target with NOT_USER_MESSAGE; maker not invoked', async () => {
    const target = makeMessageRow({ id: 'tool-1', role: 'tool_use', createdAt: 2500 });

    selectQueue.push([makeSourceRow()]);
    selectQueue.push([target]);

    await expect(forkSessionAtMessage('src-session', 'tool-1')).rejects.toMatchObject({
      code: 'NOT_USER_MESSAGE',
    });

    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    expect(txCalls).toHaveLength(0);
  });

  it('throws NO_PRIOR_ASSISTANT when target user msg has no preceding assistant with uuid', async () => {
    const target = makeMessageRow({ id: 'first-user', role: 'user', createdAt: 1500 });

    selectQueue.push([makeSourceRow()]);
    selectQueue.push([target]);
    selectQueue.push([]);

    await expect(forkSessionAtMessage('src-session', 'first-user')).rejects.toMatchObject({
      code: 'NO_PRIOR_ASSISTANT',
    });

    expect(forkSdkSessionMock).not.toHaveBeenCalled();
    expect(txCalls).toHaveLength(0);
  });
});

describe('isCodexNativeThreadStart (#4994)', () => {
  const user = (createdAt: number) => ({ role: 'user', content: '', agentMeta: null, createdAt });
  const agentSwitch = (
    createdAt: number,
    fromAgentKind: 'cc' | 'codex' | 'acp',
    fromSdkSessionId: string | null,
  ) => ({
    role: 'agent_switch',
    content: JSON.stringify({ fromAgentKind, toAgentKind: fromAgentKind === 'codex' ? 'cc' : 'codex', fromSdkSessionId }),
    agentMeta: null,
    createdAt,
  });
  const contextRebuild = (createdAt: number) => ({ role: 'context_rebuild', content: '{}', agentMeta: null, createdAt });

  it('treats an empty timeline as the thread start', async () => {
    const { isCodexNativeThreadStart } = await import('../maker-orchestration/fork');
    expect(isCodexNativeThreadStart([], 'thread-x')).toBe(true);
  });

  it('rejects when the current thread already has an earlier user turn', async () => {
    const { isCodexNativeThreadStart } = await import('../maker-orchestration/fork');
    expect(isCodexNativeThreadStart([user(1000)], 'thread-x')).toBe(false);
  });

  it('ignores turns of the engine the session switched away from', async () => {
    const { isCodexNativeThreadStart } = await import('../maker-orchestration/fork');
    expect(isCodexNativeThreadStart([user(1000), agentSwitch(2000, 'cc', 'claude-sdk')], 'thread-x')).toBe(true);
  });

  it('counts earlier turns of a resumed parked thread across switch boundaries', async () => {
    const { isCodexNativeThreadStart } = await import('../maker-orchestration/fork');
    expect(isCodexNativeThreadStart([
      user(1000),
      agentSwitch(2000, 'codex', 'thread-x'),
      user(3000),
      agentSwitch(4000, 'cc', 'claude-sdk'),
    ], 'thread-x')).toBe(false);
  });

  it('ignores turns before a context rebuild', async () => {
    const { isCodexNativeThreadStart } = await import('../maker-orchestration/fork');
    expect(isCodexNativeThreadStart([user(1000), contextRebuild(2000)], 'thread-x')).toBe(true);
  });

  it('does not let a pre-rebuild switch restore the current thread', async () => {
    const { isCodexNativeThreadStart } = await import('../maker-orchestration/fork');
    expect(isCodexNativeThreadStart([
      user(1000),
      agentSwitch(2000, 'codex', 'thread-x'),
      user(3000),
      agentSwitch(4000, 'cc', 'claude-sdk'),
      contextRebuild(5000),
    ], 'thread-x')).toBe(true);
  });

  it('withholds thread start when a switch boundary is unparseable', async () => {
    const { isCodexNativeThreadStart } = await import('../maker-orchestration/fork');
    expect(isCodexNativeThreadStart([
      user(1000),
      { role: 'agent_switch', content: '{not-json', agentMeta: null, createdAt: 2000 },
    ], 'thread-x')).toBe(false);
  });

  it('withholds thread start when a switch boundary has no fromSdkSessionId', async () => {
    const { isCodexNativeThreadStart } = await import('../maker-orchestration/fork');
    expect(isCodexNativeThreadStart([
      user(1000),
      agentSwitch(2000, 'cc', null),
    ], 'thread-x')).toBe(false);
  });

  it('allows a pre-first-turn switch with null fromSdkSessionId when no user turn precedes it', async () => {
    const { isCodexNativeThreadStart } = await import('../maker-orchestration/fork');
    expect(isCodexNativeThreadStart([
      agentSwitch(1000, 'acp', null),
    ], 'thread-x')).toBe(true);
    expect(isCodexNativeThreadStart([
      user(1000),
      agentSwitch(2000, 'cc', 'claude-sdk'),
      agentSwitch(3000, 'acp', null),
    ], 'thread-x')).toBe(true);
    expect(isCodexNativeThreadStart([
      user(1000),
      contextRebuild(2000),
      agentSwitch(3000, 'acp', null),
    ], 'thread-x')).toBe(true);
  });

  it('still rejects an unparseable switch boundary even with no preceding user row', async () => {
    const { isCodexNativeThreadStart } = await import('../maker-orchestration/fork');
    expect(isCodexNativeThreadStart([
      { role: 'agent_switch', content: '{not-json', agentMeta: null, createdAt: 1000 },
    ], 'thread-x')).toBe(false);
  });

  it('still detects a resumed parked thread across an idle switch with null fromSdkSessionId', async () => {
    const { isCodexNativeThreadStart } = await import('../maker-orchestration/fork');
    expect(isCodexNativeThreadStart([
      user(1000),
      agentSwitch(2000, 'codex', 'thread-x'),
      agentSwitch(3000, 'acp', null),
    ], 'thread-x')).toBe(false);
  });
});

describe('Codex native boundary helpers skip synthetic assistant cards', () => {
  const realAnchorMeta = JSON.stringify({
    turnCompleted: true,
    nativeForkAnchor: {
      agentKind: 'codex',
      kind: 'turn',
      sdkSessionId: 'thread-x',
      id: 'turn-1',
    },
  });

  it.each([
    ['pluginModelRoute', '', { pluginModelRoute: { pluginName: '专家', outcome: 'routed', modelName: 'Auto' } }],
    ['contextRebuild', '', { contextRebuild: { reason: 'context-overflow' } }],
    ['modelChange', '', { modelChange: { fromModel: 'gpt-5', toModel: 'gpt-5.4' } }],
    ['mcpApp', '', { mcpApp: true }],
    ['systemCardType', '', { systemCardType: 'context' }],
    ['goalNotice', '', { goalNotice: 'usage-resumed' }],
    ['goalCompletion', '', { goalCompletion: { turnsUsed: 1 } }],
    ['cindyMakeCompletion', '', { cindyMakeCompletion: { reportedAt: 1 } }],
    ['reviewRun', '', { reviewRun: { status: 'completed' } }],
    ['scheduleSkip', '', { scheduleSkip: { reason: 'idle' } }],
    ['voiceCall', '', { voiceCall: { version: 1 } }],
    ['botCollaboration', '', { botCollaboration: { v: 1, role: 'interjection' } }],
    ['botDirectMessage', '', { botDirectMessage: { v: 1 } }],
    ['botAuthorization', '', { botAuthorization: { requestId: 'req-1' } }],
    ['botStarterOptions', '', { botStarterOptions: [{ label: 'Start' }] }],
    ['sessionImport', '', { sessionImport: { phase: 'end' } }],
    ['__cindyMakeCard', JSON.stringify({ __cindyMakeCard: { kind: 'doctor' } }), null],
  ])('ignores %s synthetic assistant card before turn 1 and after a real turn', async (_label, content, cardMeta) => {
    const { resolveCodexTurnAnchor, resolveCodexForkEventTimestamp } = await import('../maker-orchestration/fork');
    const syntheticCard = {
      role: 'assistant',
      content,
      agentMeta: cardMeta ? JSON.stringify(cardMeta) : null,
      createdAt: 1500,
    };

    expect(resolveCodexTurnAnchor([syntheticCard], 'thread-x')).toBeUndefined();
    expect(resolveCodexForkEventTimestamp([syntheticCard])).toBeUndefined();

    const rowsAfterTurn = [
      { role: 'user', content: '"q1"', agentMeta: null, createdAt: 1000 },
      { role: 'assistant', content: 'a1', agentMeta: realAnchorMeta, createdAt: 1200 },
      syntheticCard,
    ];
    expect(resolveCodexTurnAnchor(rowsAfterTurn, 'thread-x')).toBe('turn-1');
    expect(resolveCodexForkEventTimestamp(rowsAfterTurn)).toBe(1200);

    const rowsAfterNewerUser = [
      { role: 'user', content: '"q1"', agentMeta: null, createdAt: 1000 },
      { role: 'assistant', content: 'a1', agentMeta: realAnchorMeta, createdAt: 1200 },
      { role: 'user', content: '"q2"', agentMeta: null, createdAt: 1400 },
      syntheticCard,
    ];
    expect(resolveCodexTurnAnchor(rowsAfterNewerUser, 'thread-x')).toBeUndefined();
    expect(resolveCodexForkEventTimestamp(rowsAfterNewerUser)).toBeUndefined();
  });

  it('does not treat explicit null or false synthetic-card flags as synthetic rows', async () => {
    const { resolveCodexTurnAnchor, resolveCodexForkEventTimestamp } = await import('../maker-orchestration/fork');
    const realRowWithFalsyFlags = {
      role: 'assistant',
      content: 'legacy reply without anchor',
      agentMeta: JSON.stringify({ pluginModelRoute: null, mcpApp: false }),
      createdAt: 1500,
    };
    expect(resolveCodexForkEventTimestamp([realRowWithFalsyFlags])).toBe(1500);
    expect(
      resolveCodexTurnAnchor(
        [
          { role: 'user', content: '"q1"', agentMeta: null, createdAt: 1000 },
          { role: 'assistant', content: 'a1', agentMeta: realAnchorMeta, createdAt: 1200 },
          realRowWithFalsyFlags,
        ],
        'thread-x',
      ),
    ).toBeUndefined();
  });

  it('createMonotonicUuidV7 stays strictly monotonic and RFC 9562 v7 across 12-bit counter rollover and clock rollback', async () => {
    const { createMonotonicUuidV7 } = await import('../maker-orchestration/fork');
    const uuidV7Re = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const baseMs = Date.now() + 60_000;
    const seen = new Set<string>();
    let prev = '';
    for (let i = 0; i < 5_000; i += 1) {
      const id = createMonotonicUuidV7(i === 4_500 ? baseMs - 10_000 : baseMs);
      expect(id).toMatch(uuidV7Re);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
      if (prev) expect(prev < id).toBe(true);
      prev = id;
    }
  });
});
