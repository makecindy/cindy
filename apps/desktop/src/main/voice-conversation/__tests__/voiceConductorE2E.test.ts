import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { messages, sessions } from '../../localDb/schema.js';
import { tx as runInprocTx } from '../../localDb/worker/opHandlers/tx.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { CINDY_REALTIME_MODEL_ID, type RealtimeProtocol } from '../../../shared/realtimeVoice.js';
import {
  stampTrustedDesktopQueuedOrigin,
  TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT,
} from '../../maker-ipc/queuedInputOrigin.js';
import type { SessionQueueInspectionEntry } from '../../maker-ipc/sessionQueueInspection.js';
import {
  createVoiceSessionController,
  VOICE_OPEN_TASK_SQL,
  VOICE_VISIBLE_SESSIONS_SQL,
  type VoiceVisibleSessionRow,
} from '../../maker-ipc/voiceSessionController.js';

const h = vi.hoisted(() => ({
  owner: 'owner-e2e',
  boundaryPending: false,
  snapshot: {} as object,
  sqlite: null as Database.Database | null,
  windowSend: vi.fn(),
  broadcast: vi.fn(),
}));

vi.mock('../../utility-model/remoteText.js', () => ({
  probeRemoteText: vi.fn(),
  requestRemoteText: vi.fn(),
}));
vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp',
    isPackaged: false,
    getVersion: () => '0.0.0-test',
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
  },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: h.windowSend },
      },
    ],
  },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../maker-host/outbound-fetch.desktop.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../maker-host/outbound-fetch.desktop.js')>();
  return {
    ...actual,
    createOutboundHttpAgent: async () => undefined,
  };
});
vi.mock('../../session-import/legacy.js', () => ({
  adoptLegacySessionBeforeOpen: vi.fn(async () => undefined),
}));
vi.mock('../../embedders/chat-history-embedder.js', () => ({
  onMessageCreated: vi.fn(async () => undefined),
}));
vi.mock('../../git-context/prRefsStore.js', () => ({
  recomputePrRefsForSession: vi.fn(async () => undefined),
  recordPrRefsForMessage: vi.fn(async () => undefined),
}));
vi.mock('../../cindy-media/chatAttachments.js', () => ({
  commitMessageMediaRefs: vi.fn(async () => undefined),
  collectCindyMediaHashes: vi.fn(() => []),
}));
vi.mock('../../cindy-media/ledger.js', () => ({
  removeRefs: vi.fn(async () => undefined),
  removeSessionAttachmentRefIfUnreferencedByLiveMessage: vi.fn(async () => undefined),
}));
vi.mock('../../device-link/invoke-context.js', () => ({
  isDeviceLinkInvoke: vi.fn(() => false),
}));
vi.mock('../../appSessionState.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../appSessionState.js')>();
  return {
    ...actual,
    activeOwnerScopeKey: () => h.owner,
    isAppSessionBoundaryPending: () => h.boundaryPending,
  };
});
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => h.snapshot,
  getDbClient: () => (h.snapshot as { client: unknown }).client,
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerScopeKey: h.owner }),
  isDataOwnerBroadcastScopeCurrent: (scope: { ownerScopeKey?: string }) =>
    !h.boundaryPending && scope.ownerScopeKey === h.owner,
  getSafeDataOwnerPushStamp: () => undefined,
  tapWindowBroadcast: h.broadcast,
}));
import * as messageStore from '../../localDb/ipc/messages.js';
import { CompanionCallDialogue } from '../dialogue.js';
import { RealtimeVoiceSession } from '../realtimeSession.js';
import {
  setVoiceCallMemoryReader,
  setVoiceCallUserMemoryReader,
  setVoiceCallUserNameReader,
  setVoiceSessionController,
} from '../taskBridge.js';

function makeQueuedItem(
  sessionId: string,
  clientId: string,
  text: string,
  agentKind: 'codex' | 'pi' = 'codex',
): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'test-model',
    effort: '',
    permissionMode: 'default',
    workingDir: '/Users/dash/Code/Cindy',
    chatMessage: {
      clientId,
      role: 'user',
      content: text,
      createdAt: '2026-12-03T01:00:00.000Z',
    },
    createOpts: {
      sessionId,
      agentKind,
      model: 'test-model',
      workingDir: '/Users/dash/Code/Cindy',
    } as AgentInputQueuedMessage['createOpts'],
  };
}

function makeActivity(
  sessionId: string,
  overrides: Partial<SessionActivitySnapshot> = {},
): SessionActivitySnapshot {
  return {
    sessionId,
    phase: 'idle',
    currentTurnActive: false,
    startedAtMs: null,
    lastActivityAtMs: null,
    currentActionSummary: null,
    attention: false,
    workflow: null,
    turnGeneration: null,
    gracefulStopState: 'none',
    source: 'live',
    ...overrides,
  };
}

const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
  vi.clearAllMocks();
  h.owner = 'owner-e2e';
  h.boundaryPending = false;
  const sqlite = new Database(':memory:');
  h.sqlite = sqlite;
  const now = Date.now();
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      source TEXT NOT NULL DEFAULT 'desktop',
      workspace_kind TEXT DEFAULT 'project',
      working_dir TEXT,
      project_dir TEXT,
      summary TEXT,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER,
      orca_role TEXT,
      orca_remote_lead TEXT,
      provider_id TEXT,
      agent_kind TEXT,
      model TEXT,
      remote_host_id TEXT,
      agent_device_id TEXT,
      pinned_at INTEGER,
      snoozed_until INTEGER,
      snoozed_at INTEGER,
      hidden_at INTEGER,
      cleared_at INTEGER,
      user_send_at INTEGER,
      last_activity_at INTEGER,
      inbox_handled_at INTEGER,
      im_channel TEXT,
      im_bot_context_id TEXT,
      im_user_id TEXT,
      feishu_bot_app_id TEXT,
      feishu_open_id TEXT,
      active_turn_started_at INTEGER,
      last_turn_ended_at INTEGER,
      last_turn_inbox_policy TEXT,
      created_at INTEGER NOT NULL DEFAULT 1700000000000,
      updated_at INTEGER NOT NULL DEFAULT 1700000000000
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      agent_meta TEXT,
      agent_kind TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER,
      UNIQUE(session_id, client_id)
    );
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY,
      display_name TEXT,
      canonical_session_id TEXT,
      current_version INTEGER,
      hidden_at INTEGER,
      status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE bot_profile_versions (
      bot_id TEXT,
      version INTEGER,
      identity_source TEXT,
      capabilities_json TEXT
    );
    CREATE TABLE bot_session_links (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      archived_at INTEGER
    );
  `);

  const insertSession = sqlite.prepare(`
    INSERT INTO sessions (
      id, title, status, source, workspace_kind, working_dir, project_dir,
      summary, list_preview, snoozed_until, snoozed_at, hidden_at, cleared_at,
      user_send_at, last_activity_at, active_turn_started_at, last_turn_ended_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertSession.run(
    'bot-main',
    'Cindy',
    'active',
    'bot',
    'dialogue',
    null,
    null,
    '主伙伴对话',
    '正在整理任务进展',
    null,
    null,
    null,
    null,
    now - 10_000,
    now - 5_000,
    now - 10_000,
    now - 20_000,
    now - 100_000,
    now - 5_000,
  );
  insertSession.run(
    'task-pr-voice',
    '修复语音模式 PR #14723',
    'active',
    'desktop',
    'project',
    '/Users/dash/Code/Cindy',
    '/Users/dash/Code/Cindy',
    '等待确认是否合并移动端改动',
    '请问是否现在合并 PR？',
    null,
    null,
    null,
    now - 50_000,
    now - 30_000,
    now - 15_000,
    now - 30_000,
    now - 15_000,
    now - 80_000,
    now - 15_000,
  );
  insertSession.run(
    'task-ci-fix',
    '排查 Windows CI 单测失败',
    'active',
    'desktop',
    'project',
    '/Users/dash/Code/Cindy',
    '/Users/dash/Code/Cindy',
    '正在运行 vitest shard',
    '正在复现 Windows 路径问题',
    null,
    null,
    null,
    null,
    now - 25_000,
    now - 8_000,
    now - 25_000,
    now - 40_000,
    now - 70_000,
    now - 8_000,
  );
  insertSession.run(
    'task-snoozed',
    '下周重构日志归档',
    'active',
    'desktop',
    'project',
    '/Users/dash/Code/Cindy',
    '/Users/dash/Code/Cindy',
    '已延后到明天',
    '明天再处理',
    now + 86_400_000,
    now - 2_000,
    null,
    null,
    now - 60_000,
    now - 60_000,
    null,
    now - 55_000,
    now - 90_000,
    now - 2_000,
  );
  insertSession.run(
    'task-hidden',
    '内部隐身插件任务',
    'active',
    'plugin',
    'project',
    '/Users/dash/Code/Cindy',
    '/Users/dash/Code/Cindy',
    'secret internal',
    'secret internal',
    null,
    null,
    now - 1_000,
    null,
    now - 5_000,
    now - 5_000,
    null,
    null,
    now - 50_000,
    now - 5_000,
  );

  sqlite.prepare("UPDATE sessions SET provider_id = 'xd', agent_kind = 'codex', model = 'gpt-5' WHERE id = 'bot-main'").run();
  sqlite
    .prepare(`INSERT INTO bot_profiles (id, display_name, canonical_session_id, current_version)
              VALUES ('bot-cindy', 'Cindy', 'bot-main', 1)`)
    .run();
  sqlite
    .prepare(`INSERT INTO bot_profile_versions VALUES ('bot-cindy', 1, '你是 Cindy', '{}')`)
    .run();
  sqlite
    .prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, role) VALUES ('link-1', 'bot-cindy', 'bot-main', 'canonical')`)
    .run();

  const insertMsg = sqlite.prepare(`
    INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  insertMsg.run(
    'm-old',
    'c-old',
    'task-pr-voice',
    'user',
    '清空前的旧消息，不应出现',
    null,
    now - 60_000,
  );
  insertMsg.run(
    'm-1',
    'c-1',
    'task-pr-voice',
    'user',
    '帮我看下 PR #14723 的单测和 review 状态',
    null,
    now - 30_000,
  );
  insertMsg.run(
    'm-2',
    'c-2',
    'task-pr-voice',
    'assistant',
    '单测全绿，但还有一条关于移动端悬浮条间距的确认需要你拍板。',
    JSON.stringify({ replyToClientId: 'c-1', turnCompleted: true }),
    now - 15_000,
  );
  insertMsg.run(
    'm-hidden',
    'c-hidden',
    'task-hidden',
    'assistant',
    '机密内部内容',
    JSON.stringify({ turnCompleted: true }),
    now - 4_000,
  );

  const client = {
    drizzle: drizzle(sqlite, { schema: { messages, sessions } }),
    query: async <T,>(sql: string, params: unknown[] = []): Promise<T[]> =>
      sqlite.prepare(sql).all(...params) as T[],
    queryOne: async <T,>(sql: string, params: unknown[] = []): Promise<T | undefined> =>
      sqlite.prepare(sql).get(...params) as T | undefined,
    exec: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).run(...params),
    tx: async (name: string, args: unknown) => runInprocTx(sqlite, { name, args }),
  };
  h.snapshot = { client };

  setVoiceCallMemoryReader(async () => '伙伴记忆：专注语音与桌面体验');
  setVoiceCallUserMemoryReader(async () => '直接称呼 Dash，用简体中文');
  setVoiceCallUserNameReader(() => 'Dash');
});

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
  setVoiceSessionController(undefined);
  h.sqlite?.close();
  h.sqlite = null;
});

async function bootConductor(protocol: RealtimeProtocol = 'openai-realtime', taskSessionId?: string) {
  const sqlite = h.sqlite!;
  const pendingBySession = new Map<string, AgentInputQueuedMessage[]>();
  const desktopCmd = stampTrustedDesktopQueuedOrigin(
    makeQueuedItem('bot-main', 'q-desktop-1', 'pi install npm:demo-pkg', 'pi'),
    false,
  );
  pendingBySession.set('bot-main', [desktopCmd]);

  const openedWindows: string[] = [];
  const stoppedSessions: string[] = [];
  const steeredItems: Array<{ sessionId: string; clientId: string; text: string }> = [];
  let botMainRunning = true;
  const activeTurnClientId = 'active-turn-bot-1';

  const activities = new Map<string, SessionActivitySnapshot>([
    [
      'bot-main',
      makeActivity('bot-main', {
        phase: 'running',
        currentTurnActive: true,
        currentActionSummary: '正在汇总本周 PR 进展',
      }),
    ],
    [
      'task-pr-voice',
      makeActivity('task-pr-voice', {
        phase: 'waiting_interaction',
        currentTurnActive: false,
        currentActionSummary: '等待用户确认移动端间距方案',
        attention: true,
      }),
    ],
    [
      'task-ci-fix',
      makeActivity('task-ci-fix', {
        phase: 'running',
        currentTurnActive: true,
        currentActionSummary: '正在运行 Windows 单测',
      }),
    ],
    ['task-snoozed', makeActivity('task-snoozed', { phase: 'idle' })],
  ]);

  const toInspection = (sessionId: string): SessionQueueInspectionEntry[] =>
    (pendingBySession.get(sessionId) ?? []).map((item, position) => ({
      queuedMessageId: item.clientId,
      position,
      source: 'user',
      sourceLabel: null,
      enqueuedAtMs: Date.now(),
      content: item.text,
      consuming: false,
      held: Boolean(item.held),
    }));

  const controller = createVoiceSessionController({
    getSessionActivity: async (sid) => activities.get(sid) ?? makeActivity(sid),
    getLiveSession: (sid) => {
      if (sid === 'bot-main') {
        return {
          isTurnRunning: () => botMainRunning,
          getTurnGeneration: () => 3,
          getTurnControlSnapshot: () => ({ pendingInteractionCount: 0 }),
          capabilities: { sameTurnSteer: { supported: true }, abort: { supported: true } },
          remoteHostId: null,
        };
      }
      if (sid === 'task-pr-voice') {
        return {
          isTurnRunning: () => false,
          getTurnGeneration: () => 1,
          getTurnControlSnapshot: () => ({ pendingInteractionCount: 1 }),
          capabilities: { sameTurnSteer: { supported: true }, abort: { supported: true } },
          remoteHostId: null,
        };
      }
      if (sid === 'task-ci-fix') {
        return {
          isTurnRunning: () => true,
          getTurnGeneration: () => 2,
          getTurnControlSnapshot: () => ({ pendingInteractionCount: 0 }),
          capabilities: { sameTurnSteer: { supported: true }, abort: { supported: true } },
          remoteHostId: null,
        };
      }
      return null;
    },
    ensureQueueRestored: async () => undefined,
    isQueueRestored: () => true,
    isQueuePaused: () => false,
    getPendingQueue: (sid) => pendingBySession.get(sid) ?? [],
    getQueueInspection: toInspection,
    getActiveTurnClientId: (sid) => (sid === 'bot-main' && botMainRunning ? activeTurnClientId : undefined),
    withSendToSessionLock: async (_sid, fn) => fn(),
    assertExternalInputAllowed: async () => undefined,
    buildControlInputItem: async (input) =>
      makeQueuedItem(input.targetSessionId, input.clientId, input.message),
    steerControlInput: async (sid, item) => {
      steeredItems.push({ sessionId: sid, clientId: item.clientId, text: item.text });
      await messageStore.createMessage(sid, {
        clientId: item.clientId,
        role: 'user',
        content: item.persistedContent,
      });
      return 'steered';
    },
    dispatchBotSessionMessage: async (input) => {
      const list = pendingBySession.get(input.targetSessionId) ?? [];
      list.push(makeQueuedItem(input.targetSessionId, input.clientId, input.message));
      pendingBySession.set(input.targetSessionId, list);
      return {
        ok: true,
        targetSessionId: input.targetSessionId,
        wakeKind: 'queued',
        queuedMessageId: input.clientId,
      };
    },
    stopSessionTurn: async ({ targetSessionId }) => {
      stoppedSessions.push(targetSessionId);
      if (targetSessionId === 'bot-main') botMainRunning = false;
      return { ok: true, status: 'requested' };
    },
    updateQueuedMessageText: (sid, expected, text, finalize) => {
      const list = pendingBySession.get(sid) ?? [];
      const idx = list.indexOf(expected);
      if (idx < 0) return false;
      const next = { ...expected, text, persistedContent: text };
      list[idx] = finalize ? finalize(next) : next;
      return true;
    },
    removeQueuedMessage: (sid, clientId) => {
      const list = pendingBySession.get(sid) ?? [];
      const idx = list.findIndex((item) => item.clientId === clientId);
      if (idx < 0) return false;
      list.splice(idx, 1);
      return true;
    },
    steerStoredControlMessage: async () => ({ kind: 'steered' }),
    moveStoredControlMessage: (sid, clientId, position) => {
      const list = pendingBySession.get(sid) ?? [];
      const idx = list.findIndex((item) => item.clientId === clientId);
      if (idx < 0) return null;
      const [item] = list.splice(idx, 1);
      const target = Math.max(0, Math.min(position, list.length));
      list.splice(target, 0, item);
      return target;
    },
    queryVisibleSessions: async () =>
      sqlite
        .prepare(VOICE_VISIBLE_SESSIONS_SQL)
        .all() as VoiceVisibleSessionRow[],
    getVisibleSessionTarget: async (sessionId) =>
      (sqlite
        .prepare(VOICE_OPEN_TASK_SQL)
        .get(sessionId) as { id: string; title: string | null } | undefined) ?? null,
    openSessionWindow: (sessionId) => {
      openedWindows.push(sessionId);
    },
  });
  setVoiceSessionController(controller);

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bad_addr');
  const received: Array<Record<string, unknown>> = [];
  let peer!: WebSocket;
  server.on('connection', (socket) => {
    peer = socket;
    socket.on('message', (bytes) => {
      const event = JSON.parse(bytes.toString()) as Record<string, unknown>;
      received.push(event);
      if (event.type === 'session.update') {
        socket.send(JSON.stringify({ type: 'session.updated', session: event.session }));
      }
    });
  });

  const realtimeRef: { current?: RealtimeVoiceSession } = {};
  const dialogue = new CompanionCallDialogue({
    callId: 'call-e2e',
    ...(taskSessionId ? { sessionId: taskSessionId, allowProviderShare: true } : { botId: 'bot-cindy', sessionId: 'bot-main' }),
    mode: 'realtime',
    getLocale: () => 'zh-CN',
    emit: () => {},
    nativeResult: (taskId, text) => {
      realtimeRef.current?.deliverResult(taskId, text);
    },
    nativeChatSync: (update) => {
      realtimeRef.current?.syncChatContext(update);
    },
  });
  await dialogue.start();

  const realtime = new RealtimeVoiceSession({
    callId: 'call-e2e',
    selection: {
      mode: 'realtime',
      protocol,
      providerId: 'xd',
      modelId: protocol === 'glm-realtime' ? 'glm-realtime-flash' : CINDY_REALTIME_MODEL_ID,
      voice: 'marin',
    },
    connection: () => ({
      protocol,
      url: `ws://127.0.0.1:${addr.port}`,
      headers: {},
    }),
    assertCurrent: () => {},
    reference: dialogue.nativeContext(),
    emit: () => {},
    beginTurn: (id, role) => dialogue.beginNativeTurn(id, role),
    turn: (id, role, text, complete) => dialogue.nativeTurn(id, role, text, complete),
    handoff: (id, supplement, request, delivery) =>
      dialogue.nativeHandoffWithReceipt(id, supplement, request, delivery),
    getChatState: (limit, sessionId) =>
      dialogue.getChatState(sessionId ? { sessionId, limit } : limit),
    listTasks: (input) => dialogue.listTasks(input),
    openTask: (sessionId) => dialogue.openTask(sessionId),
    stopChat: () => dialogue.stopCurrentTurn(),
    manageQueue: (input) => dialogue.manageQueue(input),
    interrupted: (id) => dialogue.nativeInterrupt(id),
  });
  realtimeRef.current = realtime;
  cleanups.push(async () => {
    realtime.stop();
    await dialogue.end();
    for (const s of server.clients) s.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await realtime.start();

  const drain = async () => {
    const pong = once(peer, 'pong');
    peer.ping();
    await pong;
  };
  const send = (payload: Record<string, unknown>) => peer.send(JSON.stringify(payload));
  const findOutput = (callId: string) => {
    const frame = received.find(
      (e) => (e.item as { call_id?: string } | undefined)?.call_id === callId,
    );
    return frame ? JSON.parse((frame.item as { output: string }).output) : undefined;
  };

  return {
    dialogue,
    realtime,
    received,
    send,
    drain,
    findOutput,
    pendingBySession,
    openedWindows,
    stoppedSessions,
    steeredItems,
  };
}

describe('Voice Conductor full-stack E2E', () => {
  it('queues realtime work in the canonical companion session when its model is on another computer', async () => {
    h.sqlite!.prepare("UPDATE sessions SET agent_device_id = 'other-device' WHERE id = 'bot-main'").run();
    const env = await bootConductor('openai-realtime');
    const request = '核对本轮测试结果';
    env.send({ type: 'input_audio_buffer.committed', item_id: 'remote-turn' });
    env.send({ type: 'response.created', response: { id: 'remote-response' } });
    env.send({
      type: 'response.function_call_arguments.done',
      call_id: 'remote-handoff',
      response_id: 'remote-response',
      name: 'handoff_task',
      arguments: JSON.stringify({ request, delivery: 'queue' }),
    });
    env.send({ type: 'response.done', response: { id: 'remote-response', status: 'completed' } });
    await vi.waitFor(() => expect(env.findOutput('remote-handoff')).toMatchObject({
      status: 'accepted', delivery: 'queued',
    }));
    expect(env.pendingBySession.get('bot-main')).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining(request) }),
    );
  });

  it('hands off a local realtime turn to a provider-share task and reads back its saved reply', async () => {
    const sessionId = 'task-pr-voice';
    h.sqlite!.prepare('UPDATE sessions SET provider_id = ?, agent_kind = ?, model = ?, agent_device_id = ? WHERE id = ?')
      .run('openai', 'codex', 'test-model', 'share:received-model', sessionId);
    const env = await bootConductor('openai-realtime', sessionId);
    const request = '核对测试结果';
    const receipt = await env.dialogue.nativeHandoffWithReceipt('shared-input', '', request, 'queue');
    expect(receipt).toMatchObject({ accepted: true, delivery: 'queued' });
    expect(env.pendingBySession.get(sessionId)).toEqual([
      expect.objectContaining({ clientId: receipt.taskId, text: expect.stringContaining(request) }),
    ]);

    const clientId = receipt.taskId!;
    await messageStore.createMessage(sessionId, { clientId, role: 'user', content: request });
    await messageStore.createMessage(sessionId, {
      clientId: 'shared-reply', role: 'assistant', content: '共享模型任务已完成核对。',
      agentMeta: { replyToClientId: clientId, turnCompleted: true },
    });
    await vi.waitFor(() =>
      expect(env.received.some(frame =>
        (frame.item as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]?.text?.includes('共享模型任务已完成核对'),
      )).toBe(true),
    );
  });

  it('preserves the originating text turn through a GLM chat read and queue action', async () => {
    const env = await bootConductor('glm-realtime');
    expect(env.realtime.sendTextTurn('检查队列，把第一条排队消息取消')).toBeTruthy();
    const responseCreates = () => env.received.filter((frame) => frame.type === 'response.create');
    await vi.waitFor(() => expect(responseCreates()).toHaveLength(1));
    env.send({ type: 'response.created', response: { id: 'glm-read' } });
    env.send({
      type: 'response.function_call_arguments.done', call_id: 'glm-read-state',
      response_id: 'glm-read', output_index: 0, name: 'get_chat_state', arguments: '{}',
    });
    env.send({ type: 'response.done', response: { id: 'glm-read', status: 'completed' } });
    await vi.waitFor(() => expect(responseCreates()).toHaveLength(2));
    env.send({ type: 'response.created', response: { id: 'glm-continue' } });
    env.send({
      type: 'response.function_call_arguments.done', call_id: 'glm-cancel-queue',
      response_id: 'glm-continue', output_index: 0, name: 'manage_queue',
      arguments: JSON.stringify({ action: 'cancel', message_id: 'q-desktop-1' }),
    });
    env.send({ type: 'response.done', response: { id: 'glm-continue', status: 'completed' } });
    await vi.waitFor(() => expect(env.pendingBySession.get('bot-main')).toEqual([]));
  });

  it('chains Inbox list_tasks -> cross-task get_chat_state -> open_task in one user utterance and enforces hidden-task security', async () => {
    const env = await bootConductor('openai-realtime');

    const sessionCfg = env.received[0].session as {
      instructions: string;
      tools: Array<{ name: string }>;
    };
    expect(sessionCfg.tools.map((t) => t.name)).toEqual([
      'handoff_task',
      'get_chat_state',
      'list_tasks',
      'open_task',
      'stop_chat',
      'manage_queue',
    ]);
    expect(sessionCfg.instructions).toContain('## 当前对话实时状态');
    expect(sessionCfg.instructions).toContain('正在汇总本周 PR 进展');
    expect(sessionCfg.instructions).toContain('id=q-desktop-1');

    env.send({ type: 'input_audio_buffer.committed', item_id: 'u-triage' });
    env.send({ type: 'response.created', response: { id: 'r-step1' } });
    env.send({
      type: 'response.function_call_arguments.done',
      call_id: 'call-inbox',
      response_id: 'r-step1',
      name: 'list_tasks',
      arguments: JSON.stringify({ view: 'inbox', limit: 10 }),
    });
    env.send({ type: 'response.done', response: { id: 'r-step1', status: 'completed' } });

    await vi.waitFor(() => expect(env.findOutput('call-inbox')).toBeDefined());
    const inboxOut = env.findOutput('call-inbox');
    expect(inboxOut.status).toBe('ok');
    expect(inboxOut.counts).toEqual({ inbox: 1, working: 2, needsAttention: 1 });
    expect(inboxOut.tasks.map((t: { id: string }) => t.id)).toEqual(['task-pr-voice']);
    expect(inboxOut.tasks.some((t: { id: string }) => t.id === 'task-hidden')).toBe(false);
    expect(inboxOut.tasks.some((t: { id: string }) => t.id === 'task-snoozed')).toBe(false);
    expect(env.received.filter((e) => e.type === 'response.create')[0]).toEqual({
      type: 'response.create',
    });

    env.send({ type: 'response.created', response: { id: 'r-step2' } });
    env.send({
      type: 'response.function_call_arguments.done',
      call_id: 'call-read-pr',
      response_id: 'r-step2',
      name: 'get_chat_state',
      arguments: JSON.stringify({ session_id: 'task-pr-voice', limit: 5 }),
    });
    env.send({ type: 'response.done', response: { id: 'r-step2', status: 'completed' } });

    await vi.waitFor(() => expect(env.findOutput('call-read-pr')).toBeDefined());
    const prState = env.findOutput('call-read-pr');
    expect(prState.status).toBe('ok');
    expect(prState.sessionId).toBe('task-pr-voice');
    expect(prState.title).toBe('修复语音模式 PR #14723');
    expect(prState.session.phase).toBe('waiting_interaction');
    expect(prState.recentMessages.map((m: { text: string }) => m.text)).toEqual([
      '帮我看下 PR #14723 的单测和 review 状态',
      '单测全绿，但还有一条关于移动端悬浮条间距的确认需要你拍板。',
    ]);
    expect(env.received.filter((e) => e.type === 'response.create')[1]).toEqual({
      type: 'response.create',
    });

    env.send({ type: 'response.created', response: { id: 'r-step3' } });
    env.send({
      type: 'response.function_call_arguments.done',
      call_id: 'call-open-pr',
      response_id: 'r-step3',
      name: 'open_task',
      arguments: JSON.stringify({ session_id: 'task-pr-voice' }),
    });
    env.send({ type: 'response.done', response: { id: 'r-step3', status: 'completed' } });

    await vi.waitFor(() => expect(env.findOutput('call-open-pr')).toBeDefined());
    expect(env.findOutput('call-open-pr')).toEqual({
      status: 'opened',
      ok: true,
      sessionId: 'task-pr-voice',
      title: '修复语音模式 PR #14723',
      callSessionUnchanged: true,
    });
    expect(env.openedWindows).toEqual(['task-pr-voice']);
    expect(env.received.filter((e) => e.type === 'response.create')[2]).toEqual({
      type: 'response.create',
      response: { tool_choice: 'none' },
    });
    env.send({ type: 'response.created', response: { id: 'r-step4-say' } });
    env.send({ type: 'response.done', response: { id: 'r-step4-say', status: 'completed' } });
    await env.drain();

    env.send({ type: 'input_audio_buffer.committed', item_id: 'u-sec' });
    env.send({ type: 'response.created', response: { id: 'r-sec1' } });
    env.send({
      type: 'response.function_call_arguments.done',
      call_id: 'call-hidden-read',
      response_id: 'r-sec1',
      name: 'get_chat_state',
      arguments: JSON.stringify({ session_id: 'task-hidden' }),
    });
    env.send({ type: 'response.done', response: { id: 'r-sec1', status: 'completed' } });
    await vi.waitFor(() => expect(env.findOutput('call-hidden-read')).toBeDefined());
    expect(env.findOutput('call-hidden-read')).toEqual({
      status: 'not_accepted',
      reason: 'NOT_FOUND',
    });
    env.send({ type: 'response.created', response: { id: 'r-sec1-done' } });
    env.send({ type: 'response.done', response: { id: 'r-sec1-done', status: 'completed' } });
    await env.drain();

    env.send({ type: 'input_audio_buffer.committed', item_id: 'u-sec2' });
    env.send({ type: 'response.created', response: { id: 'r-sec2' } });
    env.send({
      type: 'response.function_call_arguments.done',
      call_id: 'call-hidden-open',
      response_id: 'r-sec2',
      name: 'open_task',
      arguments: JSON.stringify({ session_id: 'task-hidden' }),
    });
    env.send({ type: 'response.done', response: { id: 'r-sec2', status: 'completed' } });
    await vi.waitFor(() => expect(env.findOutput('call-hidden-open')).toBeDefined());
    expect(env.findOutput('call-hidden-open')).toEqual({
      status: 'not_accepted',
      ok: false,
      sessionId: 'task-hidden',
      reason: 'NOT_FOUND',
    });
    expect(env.openedWindows).toEqual(['task-pr-voice']);
  });

  it('removes a companion from voice discovery and cross-task access when its profile is hidden', async () => {
    const sqlite = h.sqlite!;
    sqlite.exec(`
      INSERT INTO sessions (id, title, source, summary)
        VALUES ('bot-peer', 'Voice peer', 'bot', 'Companion summary');
      INSERT INTO bot_profiles (id, display_name, canonical_session_id, current_version)
        VALUES ('peer', 'Voice peer', 'bot-peer', 1);
      INSERT INTO bot_session_links (id, bot_id, session_id, role) VALUES ('peer-link', 'peer', 'bot-peer', 'canonical');
    `);
    const { dialogue, openedWindows } = await bootConductor('openai-realtime');
    const query = 'Voice peer';
    expect(await dialogue.listTasks({ query })).toMatchObject({
      totalMatching: 1,
      tasks: [{ id: 'bot-peer' }],
    });
    expect(await dialogue.getChatState({ sessionId: 'bot-peer' })).toMatchObject({ ok: true });
    expect(await dialogue.openTask('bot-peer')).toMatchObject({ ok: true });

    sqlite.prepare('UPDATE bot_profiles SET hidden_at = ? WHERE id = ?').run(Date.now(), 'peer');

    const all = await dialogue.listTasks({ limit: 20 });
    expect(all.tasks.map((task) => task.id)).not.toContain('bot-peer');
    const search = await dialogue.listTasks({ query, limit: 20 });
    expect(search).toMatchObject({ totalMatching: 0, tasks: [], queryMatched: false });
    expect(search.recentInView?.map((task) => task.id)).not.toContain('bot-peer');
    expect(await dialogue.getChatState({ sessionId: 'bot-peer' })).toMatchObject({
      ok: false, reason: 'NOT_FOUND', recentMessages: [],
    });
    expect(await dialogue.openTask('bot-peer')).toMatchObject({ ok: false, reason: 'NOT_FOUND' });
    expect(openedWindows).toEqual(['bot-peer']);
  });

  it('prunes stale passive liveChatUpdate items via conversation.item.delete and steers + manages queue end-to-end', async () => {
    const env = await bootConductor('openai-realtime');

    const listLiveChatSyncCreates = () =>
      env.received.filter((e) => {
        const item = e.item as { id?: string; content?: Array<{ text?: string }> } | undefined;
        return e.type === 'conversation.item.create' && item?.content?.[0]?.text?.includes('liveChatUpdate');
      });

    for (let i = 0; i < 42; i += 1) {
      await messageStore.createMessage('bot-main', {
        clientId: 'unfinished-' + i,
        role: 'assistant',
        content: 'Excluded unfinished assistant text',
        agentMeta: i === 41 ? { turnCompleted: false } : undefined,
      });
    }

    for (let i = 1; i <= 4; i += 1) {
      await messageStore.createMessage('bot-main', {
        clientId: `typed-msg-${i}`,
        role: 'user',
        content: `手打消息第 ${i} 条`,
      });
      await vi.waitFor(() => expect(listLiveChatSyncCreates()).toHaveLength(i));
    }
    await env.drain();

    const syncCreates = listLiveChatSyncCreates();
    const syncDeletes = env.received.filter((e) => e.type === 'conversation.item.delete');

    expect(syncCreates).toHaveLength(4);
    for (const frame of syncCreates) {
      const id = (frame.item as { id: string }).id;
      expect(id.startsWith('cs_')).toBe(true);
      expect(id.length).toBeLessThanOrEqual(32);
    }
    expect(env.received.filter((e) => e.type === 'response.create')).toHaveLength(0);
    expect(syncDeletes).toHaveLength(3);
    expect(syncDeletes.map((e) => e.item_id)).toEqual([
      (syncCreates[0].item as { id: string }).id,
      (syncCreates[1].item as { id: string }).id,
      (syncCreates[2].item as { id: string }).id,
    ]);

    env.send({ type: 'input_audio_buffer.committed', item_id: 'u-steer' });
    env.send({ type: 'response.created', response: { id: 'r-steer' } });
    env.send({
      type: 'response.function_call_arguments.done',
      call_id: 'call-steer-e2e',
      response_id: 'r-steer',
      name: 'handoff_task',
      arguments: JSON.stringify({ request: '顺便把手机端测试也跑一下', delivery: 'steer' }),
    });
    env.send({ type: 'response.done', response: { id: 'r-steer', status: 'completed' } });
    await vi.waitFor(() => expect(env.findOutput('call-steer-e2e')).toBeDefined());
    expect(env.findOutput('call-steer-e2e')).toEqual(
      expect.objectContaining({
        status: 'accepted',
        delivery: 'steered',
        activeTurnRunning: true,
        canSteer: true,
      }),
    );
    expect(env.steeredItems).toHaveLength(1);
    env.send({ type: 'response.created', response: { id: 'r-steer-ack' } });
    env.send({ type: 'response.done', response: { id: 'r-steer-ack', status: 'completed' } });
    await env.drain();

    await messageStore.createMessage('bot-main', {
      clientId: 'a-steered-final',
      role: 'assistant',
      content: '手机端测试已经顺带跑完，全部通过。',
      agentMeta: { replyToClientId: 'active-turn-bot-1', turnCompleted: true },
    });
    await vi.waitFor(() =>
      expect(
        env.received.some((e) =>
          (e.item as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]?.text?.includes(
            '手机端测试已经顺带跑完',
          ),
        ),
      ).toBe(true),
    );
    env.send({ type: 'response.created', response: { id: 'r-result-narration' } });
    env.send({
      type: 'response.function_call_arguments.done',
      call_id: 'call-inject-open',
      response_id: 'r-result-narration',
      name: 'open_task',
      arguments: JSON.stringify({ session_id: 'task-pr-voice' }),
    });
    env.send({ type: 'response.done', response: { id: 'r-result-narration', status: 'completed' } });
    await vi.waitFor(() => expect(env.findOutput('call-inject-open')).toBeDefined());
    expect(env.findOutput('call-inject-open')).toEqual({
      status: 'not_accepted',
      ok: false,
      sessionId: 'task-pr-voice',
      reason: 'NOT_ALLOWED',
    });
    expect(env.openedWindows).toEqual([]);
    env.send({ type: 'response.created', response: { id: 'r-inject-ack' } });
    env.send({ type: 'response.done', response: { id: 'r-inject-ack', status: 'completed' } });
    await env.drain();

    env.send({ type: 'input_audio_buffer.committed', item_id: 'u-q-update' });
    env.send({ type: 'response.created', response: { id: 'r-q-update' } });
    env.send({
      type: 'response.function_call_arguments.done',
      call_id: 'call-q-update',
      response_id: 'r-q-update',
      name: 'manage_queue',
      arguments: JSON.stringify({
        action: 'update',
        message_id: 'q-desktop-1',
        message: '改一下只看日志不装包',
      }),
    });
    env.send({ type: 'response.done', response: { id: 'r-q-update', status: 'completed' } });
    await vi.waitFor(() => expect(env.findOutput('call-q-update')).toBeDefined());
    expect(env.findOutput('call-q-update')).toEqual({
      status: 'ok',
      ok: true,
      action: 'update',
      message_id: 'q-desktop-1',
    });
    const updatedItem = env.pendingBySession.get('bot-main')?.[0];
    expect(
      (updatedItem as unknown as Record<string, unknown>)[TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT],
    ).toBeUndefined();
    expect(updatedItem?.autoReviewUserText).toEqual({ kind: 'agent-request' });
  });

  it('uses compact 4-tool surface on GLM while keeping OpenAI and Qwen on full 6-tool surface', async () => {
    const glm = await bootConductor('glm-realtime');
    const glmTools = (glm.received[0].session as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name,
    );
    expect(glmTools).toEqual(['handoff_task', 'get_chat_state', 'stop_chat', 'manage_queue']);

    const qwen = await bootConductor('qwen-audio-realtime');
    const qwenTools = (
      qwen.received[0].session as { tools: Array<{ function: { name: string } }> }
    ).tools.map((t) => t.function.name);
    expect(qwenTools).toEqual([
      'handoff_task',
      'get_chat_state',
      'list_tasks',
      'open_task',
      'stop_chat',
      'manage_queue',
    ]);
  });

  it('keeps tool schemas, 95-task list_tasks latency, cross-task reads, and pruned sync context tightly bounded', async () => {
    const sqlite = h.sqlite!;
    const now = Date.now();
    const insert = sqlite.prepare(`
      INSERT INTO sessions (
        id, title, status, source, workspace_kind, working_dir, project_dir,
        summary, list_preview, user_send_at, last_activity_at, created_at, updated_at
      ) VALUES (?, ?, 'active', 'desktop', 'project', '/Users/dash/Code/Cindy', '/Users/dash/Code/Cindy',
        ?, ?, ?, ?, ?, ?)
    `);
    for (let i = 0; i < 95; i += 1) {
      insert.run(
        `bulk-task-${i}`,
        i === 94 ? 'bulk-oldest-test' : `常规迭代任务 #${i} — 优化日志与测试覆盖率`,
        `已完成阶段 ${i} 的基础梳理，等待下一步指令`,
        `预览摘要 ${i}`,
        now - (i + 10) * 60_000,
        now - (i + 10) * 60_000,
        now - (i + 20) * 60_000,
        now - (i + 10) * 60_000,
      );
    }

    const env = await bootConductor('openai-realtime');
    const openaiToolsJson = JSON.stringify((env.received[0].session as { tools: unknown }).tools);

    const t0 = performance.now();
    const inbox = await env.dialogue.listTasks({ view: 'inbox', limit: 10 });
    const listMs = performance.now() - t0;
    const inboxJson = JSON.stringify(inbox);
    const oldest = await env.dialogue.listTasks({ query: 'bulk-oldest-test' });
    expect(oldest).toMatchObject({ totalMatching: 1, tasks: [{ id: 'bulk-task-94' }] });

    const t1 = performance.now();
    const crossTask = await env.dialogue.getChatState({ sessionId: 'task-pr-voice', limit: 6 });
    const readMs = performance.now() - t1;
    const crossTaskJson = JSON.stringify(crossTask);

    for (let i = 0; i < 10; i += 1) {
      env.realtime.syncChatContext({
        messages: [{ role: 'user', text: `第 ${i + 1} 轮同步测试消息内容，验证上下文回收效果。` }],
        state: null,
      });
    }
    await env.drain();
    const creates = env.received.filter(
      (e) =>
        e.type === 'conversation.item.create' &&
        (e.item as { id?: string } | undefined)?.id?.startsWith('cs_'),
    );
    const deletes = env.received.filter((e) => e.type === 'conversation.item.delete');
    const totalSyncChars = creates.reduce((acc, e) => acc + JSON.stringify(e).length, 0);
    const deletedIds = new Set(deletes.map((e) => e.item_id as string));
    const retainedSyncChars = creates
      .filter((e) => !deletedIds.has((e.item as { id: string }).id))
      .reduce((acc, e) => acc + JSON.stringify(e).length, 0);

    expect(inbox.ok).toBe(true);
    expect(inbox.tasks).toHaveLength(10);
    expect(listMs).toBeLessThan(200);
    expect(readMs).toBeLessThan(100);
    expect(openaiToolsJson.length).toBeLessThan(3_600);
    expect(inboxJson.length).toBeLessThan(3_500);
    expect(crossTaskJson.length).toBeLessThan(2_000);
    expect(creates).toHaveLength(10);
    expect(deletes).toHaveLength(9);
    expect(retainedSyncChars).toBeLessThan(totalSyncChars * 0.25);

    console.info(
      '[voice-conductor-telemetry]',
      JSON.stringify({
        openai6ToolsChars: openaiToolsJson.length,
        listTasks95RowsMs: Number(listMs.toFixed(2)),
        listTasks10ItemsChars: inboxJson.length,
        crossTaskReadMs: Number(readMs.toFixed(2)),
        crossTaskReadChars: crossTaskJson.length,
        sync10TurnsTotalChars: totalSyncChars,
        sync10TurnsRetainedChars: retainedSyncChars,
        syncPrunedCount: deletes.length,
      }),
    );
  });
});
