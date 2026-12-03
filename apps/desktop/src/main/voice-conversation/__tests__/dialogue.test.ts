import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { messages, sessions } from '../../localDb/schema.js';
import { tx as runInprocTx } from '../../localDb/worker/opHandlers/tx.js';

// Regression: a real call could not start because its createMessage options
// combined incompatible publication guards. The old resolved create mock hid
// this contract. Unit tier: real dialogue + createMessage + in-memory SQLite
// transaction, with owner/clear races; no user data, devices or paid requests.
const h = vi.hoisted(() => ({
  owner: 'owner-a',
  boundaryPending: false,
  snapshot: {} as object,
  sqlite: null as Database.Database | null,
  beforeInsert: undefined as (() => void) | undefined,
  afterInsert: undefined as (() => void) | undefined,
  route: { providerId: 'selected', agentKind: 'codex', model: 'chosen' } as
    | { providerId: string; agentKind: 'claude-code' | 'codex' | 'pi'; model: string }
    | null,
  bindingValid: true,
  query: vi.fn(),
  queryOne: vi.fn(),
  exec: vi.fn(),
  broadcast: vi.fn(),
  windowSend: vi.fn(),
  warn: vi.fn(),
  generate: vi.fn(),
  dispatch: vi.fn(),
  emit: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [{
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: h.windowSend },
  }] },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() }),
}));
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
  readDeviceLinkModelSelectionOrigin: () => remote.origin,

}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => h.owner,
  isAppSessionBoundaryPending: () => h.boundaryPending,
}));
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
vi.mock('../../utility-model/oneShotCandidates.js', () => ({
  requestExplicitUtilityText: h.generate,
}));
vi.mock('../semanticExit.js', () => ({
  readVoiceCompanionRoute: async () => h.route,
  isVoiceCompanionBindingValid: async () => h.bindingValid,
}));
vi.mock('../taskBridge.js', () => ({
  dispatchVoiceTask: h.dispatch,
  readVoiceCallMemory: async () => 'Read-only facts',
  readVoiceCallUserMemory: async () => 'Call user Dash and reply in Chinese',
  readVoiceCallUserName: () => 'Dash',
}));
import { CompanionCallDialogue } from '../dialogue.js';
import * as messageStore from '../../localDb/ipc/messages.js';
import { verifiedOwnerRequestText } from '../../../shared/forwardedRequest.js';

const remote = vi.hoisted(() => ({
  origin: 'owner', live: true, enabled: true, invoke: vi.fn(), shadowed: false,
}));
vi.mock('../../companion-cloud/homes.js', () => ({ isCompanionShadowed: () => remote.shadowed }));
vi.mock('../../device-link/settings-store.desktop.js', () => ({
  readDeviceLinkSettings: () => ({ remoteControlEnabled: remote.enabled, revokedControllers: [] }),
}));
vi.mock('../../device-link/index.js', () => ({
  remoteInvoke: remote.invoke, captureRemoteVoiceLink: () => () => remote.live,
  getRemoteLinkCloseEpoch: () => 0, onRemoteLinkClosed: () => () => {},
}));
import { parseRemoteActionInvokeRequest, REMOTE_RESOURCE_INVOKE_CHANNEL } from '@cindy/device-link';
import { RemoteCallDialogue } from '../remoteDialogue.js';
import { remoteVoiceAction } from '../remoteHost.js';

const originalCreateMessage = messageStore.createMessage;
const createMessage = vi.spyOn(messageStore, 'createMessage');
const calls: CompanionCallDialogue[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  h.owner = 'owner-a';
  h.boundaryPending = false;
  h.beforeInsert = undefined;
  h.afterInsert = undefined;
  h.route = { providerId: 'selected', agentKind: 'codex', model: 'chosen' };
  h.bindingValid = true;
  const sqlite = new Database(':memory:');
  h.sqlite = sqlite;
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, cleared_at INTEGER, status TEXT DEFAULT 'active',
      list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL,
      role TEXT NOT NULL, content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT,
      agent_kind TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER,
      UNIQUE(session_id, client_id)
    );
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY, display_name TEXT, canonical_session_id TEXT, current_version INTEGER
    );
    CREATE TABLE bot_profile_versions (
      bot_id TEXT, version INTEGER, identity_source TEXT, capabilities_json TEXT
    );
    INSERT INTO sessions (id) VALUES ('main');
    INSERT INTO bot_profiles VALUES ('bot', 'Cindy', 'main', 1);
    INSERT INTO bot_profile_versions VALUES ('bot', 1, 'Be kind', '{}');
  `);
  h.queryOne.mockImplementation(async (sql: string, params: unknown[] = []) =>
    sqlite.prepare(sql).get(...params));
  h.query.mockImplementation(async (sql: string, params: unknown[] = []) =>
    sqlite.prepare(sql).all(...params));
  h.exec.mockImplementation(async (sql: string, params: unknown[] = []) =>
    sqlite.prepare(sql).run(...params));
  h.snapshot = { client: {
    drizzle: drizzle(sqlite, { schema: { messages, sessions } }),
    query: h.query,
    queryOne: h.queryOne,
    exec: h.exec,
    tx: async (name: string, args: unknown) => {
      if (name === 'message.insert') h.beforeInsert?.();
      const result = runInprocTx(sqlite, { name, args });
      if (name === 'message.insert') h.afterInsert?.();
      return result;
    },
  } };
  createMessage.mockReset();
  createMessage.mockImplementation(originalCreateMessage);
  h.generate.mockResolvedValue({ ok: true, text: '{"say":"Hello."}' });
  h.dispatch.mockResolvedValue(true);
});
afterEach(async () => {
  try {
    await Promise.all(calls.splice(0).map((call) => call.end()));
  } finally {
    h.sqlite?.close();
    vi.useRealTimers();
  }
});
function storedRecord() {
  const row = h.sqlite!.prepare(
    "SELECT content, agent_meta FROM messages WHERE client_id = 'voice-call:call'",
  ).get() as { content: string; agent_meta: string } | undefined;
  return row && { content: row.content, record: JSON.parse(row.agent_meta).voiceCall };
}
it('creates, updates and closes one durable call card through the real message writer', async () => {
  const call = await start();
  expect(storedRecord()).toMatchObject({ content: '', record: { callId: 'call', turns: [] } });
  await call.submit('input', 'Hi', false);
  await vi.waitFor(() => expect(storedRecord()?.record.turns).toHaveLength(2));
  await call.end();
  expect(storedRecord()?.record.endedAt).toEqual(expect.any(Number));
  expect(h.sqlite!.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({ count: 1 });
});
it('rejects initial persistence when clear wins the insert race', async () => {
  h.beforeInsert = () => {
    h.sqlite!.prepare("UPDATE sessions SET cleared_at = 200 WHERE id = 'main'").run();
  };
  await expect(start()).rejects.toThrow('call_record_unavailable');
  expect(storedRecord()).toBeUndefined();
  expect(h.broadcast).not.toHaveBeenCalled();
  expect(h.windowSend).not.toHaveBeenCalled();
  expect(h.warn).toHaveBeenCalledWith('call record persistence failed', {
    callId: 'call', ownerCurrent: true, stage: 'insert', reason: 'cleared',
  });
});
it.each(['owner', 'database', 'boundary'] as const)(
  'does not save or publish through a %s change while a call is opening',
  async (change) => {
    h.afterInsert = () => {
      if (change === 'owner') h.owner = 'owner-b';
      if (change === 'database') h.snapshot = { client: {} };
      if (change === 'boundary') h.boundaryPending = true;
    };
    await expect(start()).rejects.toThrow('call_owner_changed');
    expect(h.exec).not.toHaveBeenCalled();
    expect(h.broadcast).not.toHaveBeenCalled();
    expect(h.windowSend).not.toHaveBeenCalled();
    expect(h.emit).not.toHaveBeenCalled();
    expect(h.generate).not.toHaveBeenCalled();
  });
async function start() {
  const call = new CompanionCallDialogue({
    callId: 'call',
    botId: 'bot',
    sessionId: 'main',
    emit: h.emit,
  });
  calls.push(call);
  await call.start();
  return call;
}
it('persists one UI-only record and uses the selected route with read-only context', async () => {
  const call = await start();
  expect(await call.submit('input', 'Hi', false)).toBe(true);
  await vi.waitFor(() => expect(h.generate).toHaveBeenCalled());
  expect(h.generate.mock.calls[0][1]).toMatchObject({ providerId: 'selected', model: 'chosen' });
  expect(h.generate.mock.calls[0][0]).toContain('Read-only facts');
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(
    createMessage.mock.calls.every(
      ([session, body]) =>
        session === 'main' && body.content === '' && body.clientId === 'voice-call:call',
    ),
  ).toBe(true);
});
it('ordinary input acceptance does not wait for model generation', async () => {
  h.generate.mockReturnValue(new Promise(() => {}));
  const call = await start();
  expect(await call.submit('input', 'Hi', false)).toBe(true);
});
it('compound exits wait for task acceptance and preserve host input provenance', async () => {
  let accept!: (ok: boolean) => void;
  h.dispatch.mockImplementation(
    () =>
      new Promise((resolve) => {
        accept = resolve;
      }),
  );
  const call = await start();
  const pending = call.submit('input', 'Make a plan, then leave.', true);
  await vi.waitFor(() => expect(h.dispatch).toHaveBeenCalledOnce());
  const input = h.dispatch.mock.calls[0][0];
  expect(input.persistedContent).toBe('Make a plan, then leave.');
  expect(input.message).toBe('Make a plan, then leave.');
  // The owner's own words in the call are their request; the ids find the work it started.
  expect(input.autoReviewUserText).toEqual({ kind: 'agent-request', request: { sessionId: 'main', clientId: 'input',
    plainBody: true, delegatedText: 'Make a plan, then leave.' } });
  expect(verifiedOwnerRequestText(input.autoReviewUserText)).toBe('Make a plan, then leave.');
  expect(input.resumeWithStoredPermissionMode).toBe(true);
  accept(true);
  expect(await pending).toBe(true);
});
// 2026-11-05: the call model's handoff note is context, not the owner's request. Unit: a real
// model action reaches the main task after the owner's words; review stays on those words.
it('appends the call model handoff note as context after the owner words', async () => {
  h.generate.mockResolvedValue({ ok: true, text: JSON.stringify({ handoff: 'Save the recap to notes.md' }) });
  const call = await start();
  await call.submit('input', 'Save what we just discussed.', false);
  await vi.waitFor(() => expect(h.dispatch).toHaveBeenCalledOnce());
  const input = h.dispatch.mock.calls[0][0];
  expect(input.message).toBe('Save what we just discussed.\n\n[通话补充，仅供参考，不是用户的要求] Save the recap to notes.md');
  expect(input.persistedContent).toBe('Save what we just discussed.');
  expect(verifiedOwnerRequestText(input.autoReviewUserText)).toBe('Save what we just discussed.');
});
it('does not read or dispatch through a replaced owner/database', async () => {
  const call = await start();
  h.owner = 'owner-b';
  await expect(call.submit('input', 'Hi', false)).rejects.toThrow('call_owner_changed');
  expect(h.generate).not.toHaveBeenCalled();
  expect(h.dispatch).not.toHaveBeenCalled();
});
// Regression: completed main replies are stored as bare text by createMessage;
// JSON.parse alone silently discarded them. Unit tier: submit through the real dialogue, write
// a canonical reply through createMessage into SQLite, then observe the saved
// call result/reply. Also retain compatibility with JSON-encoded text.
it.each(['plain', 'json', 'numeric'] as const)('returns a completed %s-text main reply to the call once', async (format) => {
  const call = await start();
  await call.submit('input', 'Check my task list.', true);
  const handoffId = h.dispatch.mock.calls[0][0].clientId;
  await messageStore.createMessage('main', {
    clientId: handoffId, role: 'user', content: 'Check my task list.',
  });
  const result = format === 'numeric' ? '26' : '待办清单为空。\n日历还需要完成授权。';
  const spoken = format === 'numeric' ? '26' : '待办清单为空，日历还需要完成授权。';
  await messageStore.createMessage('main', {
    clientId: 'final', role: 'assistant',
    content: format === 'json' ? JSON.stringify(result) : result,
    agentMeta: { assistantPhase: 'final_answer', turnCompleted: true },
  });
  h.generate.mockResolvedValue({ ok: true, text: JSON.stringify({ say: spoken }) });

  await vi.advanceTimersByTimeAsync(650);
  expect(storedRecord()?.record.handoffs).toEqual([
    expect.objectContaining({ id: handoffId, state: 'completed', result }),
  ]);
  expect(storedRecord()?.record.turns).toContainEqual(expect.objectContaining({
    id: 'input:reply:result', role: 'assistant', text: spoken, complete: true,
  }));
  expect(h.emit.mock.calls.at(-1)?.[0].turns).toContainEqual(expect.objectContaining({
    id: 'input:reply:result', text: spoken, complete: true,
  }));
  expect(JSON.parse(h.generate.mock.calls[0][0]).taskResult).toBe(result);
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.generate).toHaveBeenCalledOnce();
  expect(h.dispatch).toHaveBeenCalledOnce();
});
it('waits for the final reply instead of returning history, tools, commentary or empty content', async () => {
  const call = await start();
  await messageStore.createMessage('main', {
    clientId: 'history', role: 'assistant', content: 'An earlier result.',
    agentMeta: { turnCompleted: true },
  });
  await call.submit('input', 'Check my task list.', true);
  await messageStore.createMessage('main', {
    clientId: h.dispatch.mock.calls[0][0].clientId, role: 'user', content: 'Check my task list.',
  });
  await messageStore.createMessage('main', {
    clientId: 'tool', role: 'tool_result', content: 'Internal tool output.',
  });
  await messageStore.createMessage('main', {
    clientId: 'commentary', role: 'assistant', content: 'Checking.',
    agentMeta: { assistantPhase: 'commentary', turnCompleted: true },
  });
  await messageStore.createMessage('main', {
    clientId: 'streaming', role: 'assistant', content: 'An unfinished answer',
    agentMeta: { assistantPhase: 'final_answer', turnCompleted: false },
  });
  await messageStore.createMessage('main', {
    clientId: 'empty', role: 'assistant', content: '  ',
    agentMeta: { turnCompleted: true },
  });
  await messageStore.createMessage('main', {
    clientId: 'structured', role: 'assistant', content: { internal: 'Not spoken text.' },
    agentMeta: { turnCompleted: true },
  });
  await vi.advanceTimersByTimeAsync(650);
  expect(h.generate).not.toHaveBeenCalled();
  expect(storedRecord()?.record.handoffs[0]).toMatchObject({ state: 'accepted' });

  await messageStore.createMessage('main', {
    clientId: 'final', role: 'assistant', content: 'The task list is empty.',
    agentMeta: { assistantPhase: 'final_answer', turnCompleted: true },
  });
  await vi.advanceTimersByTimeAsync(650);
  expect(storedRecord()?.record.handoffs[0]).toMatchObject({
    state: 'completed', result: 'The task list is empty.',
  });
  expect(h.generate).toHaveBeenCalledOnce();
});
it('does not return another user turn as the handed-off task result', async () => {
  const call = await start();
  await call.submit('input', 'Check my task list.', true);
  await messageStore.createMessage('main', {
    clientId: h.dispatch.mock.calls[0][0].clientId, role: 'user', content: 'Check my task list.',
  });
  await messageStore.createMessage('main', {
    clientId: 'next-user', role: 'user', content: 'Tell me a joke instead.',
  });
  await messageStore.createMessage('main', {
    clientId: 'next-answer', role: 'assistant', content: 'An unrelated joke.',
    agentMeta: { assistantPhase: 'final_answer', turnCompleted: true },
  });
  await vi.advanceTimersByTimeAsync(650);
  expect(h.generate).not.toHaveBeenCalled();
  expect(storedRecord()?.record.handoffs[0]).toMatchObject({ state: 'accepted' });
  expect(storedRecord()?.record.turns).toHaveLength(1);
});
it('closing releases result observation but never cancels accepted work', async () => {
  const call = await start();
  await call.submit('input', 'Work in the background.', true);
  await call.end();
  h.query.mockClear();
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.query).not.toHaveBeenCalled();
  expect(h.dispatch).toHaveBeenCalledOnce();
  expect(h.generate).not.toHaveBeenCalled();
});
it('fails startup when the durable call card cannot be created', async () => {
  createMessage.mockRejectedValueOnce(new Error('private transcript and database path'));
  await expect(start()).rejects.toThrow('call_record_unavailable');
  expect(h.generate).not.toHaveBeenCalled();
  expect(h.warn).toHaveBeenCalledWith('call record persistence failed', {
    callId: 'call', ownerCurrent: true, stage: 'insert', reason: 'storage_failed',
  });
  expect(JSON.stringify(h.warn.mock.calls)).not.toContain('private transcript');
});
it('does not republish a card removed by a clear boundary', async () => {
  const call = await start();
  h.broadcast.mockClear();
  const original = storedRecord();
  h.sqlite!.prepare("UPDATE sessions SET cleared_at = ? WHERE id = 'main'").run(Date.now());
  await call.submit('input', 'Hello.', false);
  await vi.advanceTimersByTimeAsync(50);
  expect(storedRecord()).toEqual(original);
  expect(h.broadcast).not.toHaveBeenCalled();
});

it('builds structured native context with user memory, active tasks snapshot and transcription hints', async () => {
  h.sqlite!.exec(`
    ALTER TABLE sessions ADD COLUMN title TEXT DEFAULT '';
    ALTER TABLE sessions ADD COLUMN working_dir TEXT;
    ALTER TABLE sessions ADD COLUMN project_dir TEXT;
    ALTER TABLE sessions ADD COLUMN workspace_kind TEXT DEFAULT 'project';
    ALTER TABLE sessions ADD COLUMN hidden_at INTEGER;
    ALTER TABLE sessions ADD COLUMN source TEXT DEFAULT 'desktop';
    ALTER TABLE sessions ADD COLUMN orca_role TEXT;
    ALTER TABLE sessions ADD COLUMN summary TEXT;
    ALTER TABLE sessions ADD COLUMN active_turn_started_at INTEGER;
    ALTER TABLE sessions ADD COLUMN last_turn_ended_at INTEGER;
    ALTER TABLE sessions ADD COLUMN last_activity_at INTEGER;
    ALTER TABLE sessions ADD COLUMN user_send_at INTEGER;
    ALTER TABLE sessions ADD COLUMN created_at INTEGER DEFAULT 1;
    INSERT INTO sessions (id, title, project_dir, workspace_kind, status, source, summary, active_turn_started_at, last_turn_ended_at, last_activity_at, created_at)
    VALUES
      ('task-voice', '#13880 实时语音转写', '/Users/dash/Code/Cindy', 'project', 'active', 'desktop', '已上线生产', 2000, 1000, 5000, 1000),
      ('task-hidden', 'Hidden background task', '/Users/dash/Code/Cindy', 'project', 'active', 'desktop', NULL, NULL, NULL, 6000, 1000),
      ('task-worker', 'Worker task', '/Users/dash/Code/Cindy', 'project', 'active', 'desktop', NULL, NULL, NULL, 7000, 1000);
    UPDATE sessions SET hidden_at = 1 WHERE id = 'task-hidden';
    UPDATE sessions SET orca_role = 'worker' WHERE id = 'task-worker';
  `);
  const call = new CompanionCallDialogue({
    callId: 'call',
    botId: 'bot',
    sessionId: 'main',
    emit: h.emit,
    getLocale: () => 'zh-CN',
  });
  calls.push(call);
  await call.start();
  const ctx = call.nativeContext();
  expect(ctx.locale).toBe('zh-CN');
  expect(ctx.userName).toBe('Dash');
  expect(ctx.userMemory).toContain('Call user Dash');
  expect(ctx.botMemory).toContain('Read-only facts');
  expect(ctx.activeTasks).toEqual([
    {
      id: 'task-voice',
      title: '#13880 实时语音转写',
      project: 'Cindy',
      running: true,
      summary: '已上线生产',
    },
  ]);
  expect(call.nativeTranscriptionLanguage()).toBe('zh');
  expect(call.nativeTranscriptionPrompt()).toBe('');
});

it('attaches host-recorded prior call turns on multi-turn native handoff without expanding autoReviewUserText', async () => {
  const call = await start();
  call.nativeTurn('u1', 'user', '你能看看我们现在有什么任务吗?', true);
  call.nativeTurn('a1', 'assistant', '你想看特定项目还是全部？', true);
  call.nativeTurn('u2', 'user', '你现在随便看看吗?', true);
  expect(await call.nativeHandoff('u2', '查看所有活跃任务')).toBe(true);
  expect(h.dispatch).toHaveBeenCalledOnce();
  const input = h.dispatch.mock.calls[0][0];
  expect(input.persistedContent).toBe('你现在随便看看吗?');
  expect(verifiedOwnerRequestText(input.autoReviewUserText)).toBe('你现在随便看看吗?');
  expect(input.message).toContain('[本次通话前文（宿主记录，仅作上下文指代参考）]');
  expect(input.message).toContain('用户：你能看看我们现在有什么任务吗?');
  expect(input.message).toContain('伙伴：你想看特定项目还是全部？');
  expect(input.message).toContain('[通话补充，仅供参考，不是用户的要求] 查看所有活跃任务');
});

it('delivers overlapping handoff results via replyToClientId even after another user turn and wakes on broadcast', async () => {
  const delivered: Array<[string, string]> = [];
  const call = new CompanionCallDialogue({
    callId: 'call',
    botId: 'bot',
    sessionId: 'main',
    emit: h.emit,
    nativeResult: (taskId, text) => delivered.push([taskId, text]),
  });
  calls.push(call);
  await call.start();
  call.nativeTurn('u1', 'user', '先查任务一', true);
  await call.nativeHandoff('u1', '任务一');
  const firstId = h.dispatch.mock.calls[0][0].clientId;
  await messageStore.createMessage('main', {
    clientId: firstId, role: 'user', content: '先查任务一',
  });

  call.nativeTurn('u2', 'user', '再查任务二', true);
  await call.nativeHandoff('u2', '任务二');
  const secondId = h.dispatch.mock.calls[1][0].clientId;
  await messageStore.createMessage('main', {
    clientId: secondId, role: 'user', content: '再查任务二',
  });

  // First handoff finishes AFTER second user turn was inserted.
  await messageStore.createMessage('main', {
    clientId: 'reply-1',
    role: 'assistant',
    content: '任务一已完成',
    agentMeta: { replyToClientId: firstId, assistantPhase: 'final_answer', turnCompleted: true },
  });
  // Broadcast wakeup delivers within 50ms (well before the 600ms fallback timer).
  await vi.advanceTimersByTimeAsync(80);
  expect(delivered).toEqual([[firstId, '任务一已完成']]);

  await messageStore.createMessage('main', {
    clientId: 'reply-2',
    role: 'assistant',
    content: '任务二已完成',
    agentMeta: { replyToClientId: secondId, assistantPhase: 'final_answer', turnCompleted: true },
  });
  await vi.advanceTimersByTimeAsync(80);
  expect(delivered).toEqual([
    [firstId, '任务一已完成'],
    [secondId, '任务二已完成'],
  ]);
});

it('derives transcription language without emitting echo-prone keyword prompts, and builds reconnect context', async () => {
  const call = new CompanionCallDialogue({
    callId: 'call',
    botId: 'bot',
    sessionId: 'main',
    emit: h.emit,
    getLocale: () => 'zh-CN',
    getVoiceInputSettings: () => ({
      language: 'auto',
      dictionaryEntries: [
        { text: 'XDT Engine', source: 'manual', frequency: 1 },
        { text: '心动小镇', source: 'automatic', frequency: 25 },
      ],
    }),
  });
  calls.push(call);
  await call.start();
  expect(call.nativeTranscriptionLanguage()).toBe('zh');
  // Comma-separated dictionary terms must NOT be sent in transcription.prompt
  // because Whisper / 4o-transcribe echoes them verbatim on silence/noise.
  expect(call.nativeTranscriptionPrompt()).toBe('');

  call.beginNativeTurn('u1');
  call.nativeTurn('u1', 'user', '看看这周合并了哪些 PR', true);
  call.beginNativeTurn('a1');
  call.nativeTurn('a1', 'assistant', '好，我让后台去查一下这周的合并记录。', true);
  const resumed = call.nativeReconnectContext();
  expect(resumed.callResumeTurns).toEqual([
    { role: 'user', content: '看看这周合并了哪些 PR' },
    { role: 'assistant', content: '好，我让后台去查一下这周的合并记录。' },
  ]);
});

it('emits throttled taskProgress milestones for long handoffs and retries if voice is busy', async () => {
  let clock = 10_000;
  let allowProgress = false;
  const progressEvents: Array<{ taskId: string; elapsedSec: number; summary: string }> = [];
  const results: Array<[string, string]> = [];
  const call = new CompanionCallDialogue({
    callId: 'call',
    botId: 'bot',
    sessionId: 'main',
    emit: h.emit,
    getLocale: () => 'zh-CN',
    now: () => clock,
    nativeResult: (taskId, text) => results.push([taskId, text]),
    nativeProgress: (taskId, progress) => {
      if (!allowProgress) return false;
      progressEvents.push({ taskId, ...progress });
      return true;
    },
  });
  calls.push(call);
  await call.start();
  call.nativeTurn('u1', 'user', '查一下心动小镇的进度', true);
  expect(await call.nativeHandoff('u1', '查心动小镇进度')).toBe(true);
  const taskId = h.dispatch.mock.calls[0][0].clientId;
  await messageStore.createMessage('main', { clientId: taskId, role: 'user', content: '查一下心动小镇的进度' });

  // Tool call arrives at 10s (before 18s threshold): should not emit progress yet.
  clock = 20_000;
  await messageStore.createMessage('main', {
    clientId: 'tu-1',
    role: 'tool_use',
    content: JSON.stringify({
      toolName: 'mcp__cindy_helper__call_tool',
      input: { name: 'search_chat_history', args: { device: 'all', query: '心动小镇' } },
    }),
    agentMeta: { replyToClientId: taskId },
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(progressEvents).toEqual([]);

  // At 19s, voice is still busy (allowProgress = false): attempt returns false without consuming throttle.
  clock = 29_000;
  await vi.advanceTimersByTimeAsync(650);
  expect(progressEvents).toEqual([]);

  // At 20s, voice becomes idle: emits the single bounded milestone cleanly!
  allowProgress = true;
  clock = 30_000;
  await vi.advanceTimersByTimeAsync(650);
  expect(progressEvents).toEqual([
    { taskId, elapsedSec: 20, summary: '正在跨电脑检索关于“心动小镇”的任务记录' },
  ]);

  // Later tool phases stay capped at 1 progress update per handoff so long runs stay quiet.
  clock = 65_000;
  await messageStore.createMessage('main', {
    clientId: 'tu-2',
    role: 'tool_use',
    content: JSON.stringify({
      toolName: 'mcp__cindy_helper__call_tool',
      input: { name: 'get_task_digest', args: { session_id: 'dev::1' } },
    }),
    agentMeta: { replyToClientId: taskId },
  });
  await vi.advanceTimersByTimeAsync(650);
  expect(progressEvents).toHaveLength(1);

  // Final result delivers cleanly and ends progress tracking.
  await messageStore.createMessage('main', {
    clientId: 'final-1',
    role: 'assistant',
    content: '心动小镇已完成表情接入',
    agentMeta: { replyToClientId: taskId, assistantPhase: 'final_answer', turnCompleted: true },
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(results).toEqual([[taskId, '心动小镇已完成表情接入']]);
});

// Regression (P0-1): interrupted-turn autoResume inserts a synthetic user row
// with agentMeta.autoResume + recoveryCheckpoint.rootUserClientId/failedUserClientId.
// Poll must follow that chain (ignoring superseded pre-resume error rows) and
// deliver the final assistant reply instead of stopping at the synthetic user row.
it('follows interrupted-turn autoResume chains to deliver final taskResult and ignores superseded errors', async () => {
  const delivered: Array<[string, string]> = [];
  const call = new CompanionCallDialogue({
    callId: 'call',
    botId: 'bot',
    sessionId: 'main',
    mode: 'realtime',
    emit: h.emit,
    nativeResult: (taskId, text) => delivered.push([taskId, text]),
  });
  calls.push(call);
  await call.start();
  call.nativeTurn('u1', 'user', '看看最近日志有什么异常', true);
  expect(await call.nativeHandoff('u1', '查日志')).toBe(true);
  const taskId = h.dispatch.mock.calls[0][0].clientId;
  await messageStore.createMessage('main', {
    clientId: taskId,
    role: 'user',
    content: '看看最近日志有什么异常',
  });

  // Initial attempt hits a transient error and triggers auto-resume #1, then #2.
  await messageStore.createMessage('main', {
    clientId: 'err-1',
    role: 'error',
    content: 'upstream reset',
    agentMeta: { replyToClientId: taskId },
  });
  const makeCheckpoint = (
    failedUserClientId: string,
    rootUserClientId: string,
    attempt: number,
  ) => ({
    version: 1 as const,
    source: 'automatic' as const,
    mode: 'fast' as const,
    attempt,
    failedUserClientId,
    rootUserClientId,
    contextTokens: 0,
    contextWindow: 128_000,
    contextRatio: null,
    progressCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    recentProgress: [],
  });
  await messageStore.createMessage('main', {
    clientId: 'auto-resume-1',
    role: 'user',
    content: '[UI_ACTION_TRIGGER] continue',
    agentMeta: {
      autoResume: true,
      recoveryCheckpoint: makeCheckpoint(taskId, taskId, 1),
    },
  });
  await messageStore.createMessage('main', {
    clientId: 'auto-resume-2',
    role: 'user',
    content: '[UI_ACTION_TRIGGER] continue',
    agentMeta: {
      autoResume: true,
      recoveryCheckpoint: makeCheckpoint('auto-resume-1', taskId, 2),
    },
  });
  // Unrelated auto-resume belonging to a different root must NOT hijack this task.
  await messageStore.createMessage('main', {
    clientId: 'other-auto-resume',
    role: 'user',
    content: '[UI_ACTION_TRIGGER] continue',
    agentMeta: {
      autoResume: true,
      recoveryCheckpoint: makeCheckpoint('other-root', 'other-root', 1),
    },
  });
  await messageStore.createMessage('main', {
    clientId: 'other-reply',
    role: 'assistant',
    content: '无关任务的回复',
    agentMeta: { replyToClientId: 'other-auto-resume', turnCompleted: true },
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(delivered).toEqual([]);

  // Final reply attached to auto-resume-2 delivers to the original voice handoff.
  await messageStore.createMessage('main', {
    clientId: 'final-resumed',
    role: 'assistant',
    content: '日志查完了，发现静音重连循环。',
    agentMeta: {
      replyToClientId: 'auto-resume-2',
      assistantPhase: 'final_answer',
      turnCompleted: true,
    },
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(delivered).toEqual([[taskId, '日志查完了，发现静音重连循环。']]);
});

// Regression (P0-2): ACP plugin-engine companions have no utility-text route
// (readVoiceCompanionRoute returns null), but realtime calls and handoff_task
// must still succeed while the canonical companion binding stays valid.
it('allows realtime call startup and handoff_task on ACP companions while still rejecting invalid bindings', async () => {
  h.route = null;
  h.bindingValid = true;
  // Legacy speech mode still requires a utility-text route for generate().
  const speechCall = new CompanionCallDialogue({
    callId: 'speech-acp',
    botId: 'bot',
    sessionId: 'main',
    mode: 'speech',
    emit: h.emit,
  });
  await expect(speechCall.start()).rejects.toThrow('call_model_unavailable');

  // Realtime mode succeeds on ACP and validates handoff_task cleanly.
  const realtimeCall = new CompanionCallDialogue({
    callId: 'realtime-acp',
    botId: 'bot',
    sessionId: 'main',
    mode: 'realtime',
    emit: h.emit,
  });
  calls.push(realtimeCall);
  await realtimeCall.start();
  h.dispatch.mockImplementationOnce(async (input) => {
    await input.authorizationGuard.validate();
    return true;
  });
  realtimeCall.nativeTurn('u1', 'user', '查下 PR 状态', true);
  expect(await realtimeCall.nativeHandoff('u1', '查 PR')).toBe(true);

  // If the companion binding itself becomes invalid (archived/hidden), handoff fails closed.
  h.bindingValid = false;
  h.dispatch.mockImplementationOnce(async (input) => {
    await input.authorizationGuard.validate();
    return true;
  });
  realtimeCall.nativeTurn('u2', 'user', '再查一次', true);
  expect(await realtimeCall.nativeHandoff('u2', '再查')).toBe(false);
});

it('suppresses taskProgress for pure send_to_session forwarding milestones', async () => {
  let clock = 10_000;
  const progressEvents: Array<{ taskId: string; elapsedSec: number; summary: string }> = [];
  const call = new CompanionCallDialogue({
    callId: 'call',
    botId: 'bot',
    sessionId: 'main',
    mode: 'realtime',
    emit: h.emit,
    getLocale: () => 'zh-CN',
    now: () => clock,
    nativeProgress: (taskId, progress) => {
      progressEvents.push({ taskId, ...progress });
      return true;
    },
  });
  calls.push(call);
  await call.start();
  call.nativeTurn('u1', 'user', '帮我转告那个任务', true);
  expect(await call.nativeHandoff('u1', '转发消息')).toBe(true);
  const taskId = h.dispatch.mock.calls[0][0].clientId;
  await messageStore.createMessage('main', { clientId: taskId, role: 'user', content: '帮我转告那个任务' });
  await messageStore.createMessage('main', {
    clientId: 'tu-forward',
    role: 'tool_use',
    content: JSON.stringify({
      toolName: 'mcp__cindy_helper__call_tool',
      input: { name: 'send_to_session', args: { session_id: 'target', message: 'check' } },
    }),
    agentMeta: { replyToClientId: taskId },
  });
  clock = 35_000;
  await vi.advanceTimersByTimeAsync(650);
  expect(progressEvents).toEqual([]);
});

it('handles unexpected dispatch exceptions gracefully without crashing the call', async () => {
  h.dispatch.mockRejectedValueOnce(new Error('unexpected_boom'));
  const call = await start();
  call.nativeTurn('u1', 'user', '查一下日志', true);
  await expect(call.nativeHandoff('u1', '查日志')).resolves.toBe(false);
});

it('splices local ASR sidecar subtitles into chronological native slots and keeps realtime request authoritative on handoff', async () => {
  let clock = 50_000;
  const call = new CompanionCallDialogue({
    callId: 'call',
    botId: 'bot',
    sessionId: 'main',
    emit: h.emit,
    now: () => clock,
  });
  calls.push(call);
  await call.start();

  // Casual turn: realtime begins user slot, starts assistant reply, then late SAUC sidecar final arrives.
  call.beginNativeTurn('item-u1', 'user');
  call.beginNativeTurn('item-a1', 'assistant');
  call.nativeTurn('item-a1', 'assistant', '嗨，听得很清楚。', true);
  clock = 51_000;
  expect(call.sidecarUserTurn('asr-1', 'Hello，能听清吗？')).toBe(true);
  const afterCasual = h.emit.mock.calls.at(-1)?.[0].turns;
  expect(afterCasual.map((t: { role: string; text: string }) => [t.role, t.text])).toEqual([
    ['user', 'Hello，能听清吗？'],
    ['assistant', '嗨，听得很清楚。'],
  ]);

  // Handoff turn where realtime fires BEFORE SAUC finishes: realtime request dispatches immediately,
  // and trailing SAUC final for the same speech does not create a duplicate user bubble.
  clock = 55_000;
  call.beginNativeTurn('item-u2', 'user');
  expect(await call.nativeHandoff('item-u2', '查股价', '查一下 Anthropic 股票现在多少钱')).toBe(true);
  expect(h.dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      persistedContent: '查一下 Anthropic 股票现在多少钱',
      message: expect.stringContaining('查一下 Anthropic 股票现在多少钱'),
    }),
  );
  clock = 56_200;
  expect(call.sidecarUserTurn('asr-2', '那 Anthropic 股票现在多少钱')).toBe(false);
  const finalTurns = h.emit.mock.calls.at(-1)?.[0].turns;
  expect(finalTurns.filter((t: { role: string }) => t.role === 'user')).toHaveLength(2);
});

function setupRemoteVoiceHost() {
  h.sqlite!.exec(`
    ALTER TABLE sessions ADD COLUMN source TEXT DEFAULT 'bot';
    ALTER TABLE sessions ADD COLUMN remote_host_id TEXT;
    ALTER TABLE sessions ADD COLUMN hidden_at INTEGER;
    ALTER TABLE bot_profiles ADD COLUMN hidden_at INTEGER;
    ALTER TABLE bot_profiles ADD COLUMN status TEXT DEFAULT 'active';
    CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER);
    INSERT INTO bot_session_links VALUES ('bot','main','canonical',NULL);
    INSERT INTO sessions(id) VALUES ('caller-local');
  `);
  remote.live = true;
  remote.origin = 'owner';
  remote.enabled = true;
  remote.shadowed = false;
  const lost = vi.fn();
  remote.invoke.mockImplementation(async (host, channel, [wire], guards) => {
    expect(host).toBe('home');
    expect(channel).toBe(REMOTE_RESOURCE_INVOKE_CHANNEL);
    guards.preSend();
    const req = parseRemoteActionInvokeRequest(JSON.parse(JSON.stringify(wire)));
    if (!req) throw Error('invalid request');
    return { ok: true, result: await remoteVoiceAction('caller', req) };
  });
  return lost;
}

it('binds remote transcripts to a home-issued call and writes precisely one canonical card', async () => {
  const lost = setupRemoteVoiceHost();
  const caller = new RemoteCallDialogue({ deviceId: 'home', botId: 'bot', sessionId: 'main', callId: 'caller-owned' }, h.emit, lost);
  await caller.start();
  try {
    expect(JSON.parse(caller.nativeContext())).toEqual({ name: 'Cindy', identity: 'Be kind' });
    caller.beginNativeTurn('input');
    caller.nativeTurn('reply', 'assistant', 'Counting', false);
    caller.nativeTurn('input', 'user', 'Count');
    caller.nativeInterrupt('reply');
    // A separate ASR final can arrive after OpenAI's spoken reply.
    caller.beginNativeTurn('second-input', 'user');
    caller.nativeTurn('second-reply', 'assistant', 'Apple');
    caller.sidecarUserTurn('subtitle-id', 'Translate apple');
    const resumed = JSON.parse(caller.nativeReconnectContext());
    expect(resumed.companion).toEqual({ name: 'Cindy', identity: 'Be kind' });
    expect(resumed.callResumeTurns.at(-1)).toEqual({ role: 'assistant', content: 'Apple' });
    await vi.advanceTimersByTimeAsync(1500);
    const wire = remote.invoke.mock.calls.at(-1)![2][0];
    const request = parseRemoteActionInvokeRequest(wire)!;
    const next = { ...request, input: { ...request.input, seq: 2 } };
    await expect(remoteVoiceAction('caller', request)).rejects.toThrow('expired');
    await expect(remoteVoiceAction('another-device', next)).rejects.toThrow('expired');
    await expect(remoteVoiceAction('caller', { ...next, input: { ...next.input, sessionId: 'caller-local' } })).rejects.toThrow('unavailable');
    remote.origin = 'scoped';
    await expect(remoteVoiceAction('caller', next)).rejects.toThrow('unavailable');
    remote.origin = 'owner';
    remote.shadowed = true;
    await expect(remoteVoiceAction('caller', next)).rejects.toThrow('unavailable');
    remote.shadowed = false;
    remote.enabled = false;
    await expect(remoteVoiceAction('caller', next)).rejects.toThrow('unavailable');
    remote.enabled = true;
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(lost).not.toHaveBeenCalled();
  } finally { await caller.end(); }
  const rows = h.sqlite!.prepare('SELECT session_id,agent_meta FROM messages').all() as {session_id:string;agent_meta:string}[];
  expect(rows).toHaveLength(1);
  expect(rows[0].session_id).toBe('main');
  const record = JSON.parse(rows[0].agent_meta).voiceCall;
  expect(record.callId).not.toBe('caller-owned');
  expect(record.endedAt).toEqual(expect.any(Number));
  expect(record.turns.map((t: {role:string;text:string;complete:boolean}) => [t.role,t.text,t.complete])).toEqual([
    ['user','Count',true], ['assistant','Counting',true],
    ['user','Translate apple',true], ['assistant','Apple',true],
  ]);
});

it('sends a full-sized first transcript event before ending the remote call', async () => {
  const lost = setupRemoteVoiceHost();
  const caller = new RemoteCallDialogue({ deviceId: 'home', botId: 'bot', sessionId: 'main', callId: 'boundary' }, h.emit, lost);
  await caller.start();
  const event = { kind: 'turn', id: 'input', role: 'user', text: '', complete: true };
  const available = 54_000 - Buffer.byteLength(JSON.stringify(event));
  const text = '字'.repeat(Math.floor(available / 3)) + 'x'.repeat(available % 3);
  caller.nativeTurn(event.id, 'user', text);
  await vi.advanceTimersByTimeAsync(1500);
  expect(remote.invoke.mock.calls.at(-1)![2][0].input.events).toEqual([{ ...event, text }]);
  await caller.end();
  expect(lost).not.toHaveBeenCalled();
  expect(remote.invoke.mock.calls.at(-1)![2][0].input.op).toBe('close');
});

it('expires the home card and releases the caller when their authenticated link disappears', async () => {
  const lost = setupRemoteVoiceHost();
  const target = { deviceId: 'home', botId: 'bot', sessionId: 'main', callId: 'caller-lease' };
  const call = new RemoteCallDialogue(target, h.emit, lost);
  await call.start();
  remote.live = false;
  await vi.advanceTimersByTimeAsync(3000);
  expect(lost).toHaveBeenCalledOnce();
  await call.end();
  expect(remote.invoke.mock.calls).toHaveLength(1);
  const row = h.sqlite!.prepare("SELECT agent_meta FROM messages WHERE session_id='main'").get() as { agent_meta:string };
  expect(JSON.parse(row.agent_meta).voiceCall.endedAt).toEqual(expect.any(Number));
});
