import { buildUserProvider } from '@cindy/model-providers';
import { normalizeVoiceInputSettings } from '../../../shared/voiceInputData.js';
import { encodeCatalogModelPin } from '../../../shared/catalogModelPin.js';
import { resolveVoiceReply } from '../replyModelCore.js';
import { REMOTE_TEXT_INPUT_CHARS } from '@cindy/device-link';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { messages, sessions } from '../../localDb/schema.js';
import type { VoiceCallLiveSessionState } from '@cindy/maker-core';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import type {
  VoiceSessionQueueManageInput,
  VoiceSessionQueueManageResult,
  VoiceTaskDispatchInput,
  VoiceTaskDispatchResult,
} from '../taskBridge.js';
import { tx as runInprocTx } from '../../localDb/worker/opHandlers/tx.js';
import { isVoiceCallTaskMessage } from '../../../shared/voiceConversation.js';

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
  probe: vi.fn(async () => undefined),
  remote: vi.fn(),
  dispatch: vi.fn(),
  dispatchWithReceipt: null as ((input: VoiceTaskDispatchInput) => Promise<VoiceTaskDispatchResult>) | null,
  liveState: null as VoiceCallLiveSessionState | null,
  activityListeners: new Set<(transition: {
    sessionId: string;
    previous: Pick<SessionActivitySnapshot, 'phase' | 'attention'> | null;
    current: Pick<SessionActivitySnapshot, 'phase' | 'attention'> | null;
  }) => void>(),
  readLiveStateImpl: null as (() => Promise<VoiceCallLiveSessionState | null>) | null,
  listTasksImpl: null as
    | ((input?: { view?: string; limit?: number; currentSessionId?: string }) => Promise<{
        ok: boolean;
        view: string;
        totalMatching: number;
        counts: { inbox: number; working: number; needsAttention: number };
        tasks: Array<{
          id: string;
          title: string;
          kind: 'task' | 'companion';
          project?: string;
          section: 'inbox' | 'working' | 'snoozed' | 'archived' | null;
          phase: string;
          attention: boolean;
          preview?: string;
          action?: string;
        }>;
      }>)
    | null,
  stopTurn: vi.fn(async () => ({ ok: true as const, status: 'stopped' as const })),
  manageQueue: vi.fn(async (input: VoiceSessionQueueManageInput): Promise<VoiceSessionQueueManageResult> => ({
    ok: true as const,
    action: input.action,
    queuedMessageId: input.queuedMessageId,
  })),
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
vi.mock('../../utility-model/remoteText.js', () => ({
  probeRemoteText: h.probe,
  requestRemoteText: h.remote,
}));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({
  requestExplicitUtilityText: h.generate,
}));
vi.mock('../semanticExit.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../semanticExit.js')>(),
  readVoiceCompanionRoute: vi.fn((await importOriginal<typeof import('../semanticExit.js')>()).readVoiceCompanionRoute),
  readVoiceSessionRoute: async () => h.route,
  isVoiceSessionBindingValid: async () => h.bindingValid,
  isVoiceCompanionBindingValid: async () => h.bindingValid,
}));
vi.mock('../taskBridge.js', () => ({
  subscribeVoiceSessionActivity(listener: Parameters<typeof h.activityListeners.add>[0]) {
    h.activityListeners.add(listener);
    return () => h.activityListeners.delete(listener);
  },
  dispatchVoiceTask: h.dispatch,
  dispatchVoiceTaskWithReceipt: async (input: VoiceTaskDispatchInput) =>
    h.dispatchWithReceipt ? h.dispatchWithReceipt(input) : { ok: await h.dispatch(input) },
  readVoiceSessionState: async () =>
    h.readLiveStateImpl ? h.readLiveStateImpl() : h.liveState,
  listVoiceTasks: async (input?: { view?: string; limit?: number; currentSessionId?: string }) =>
    h.listTasksImpl
      ? h.listTasksImpl(input)
      : {
          ok: false,
          view: input?.view ?? 'all',
          totalMatching: 0,
          counts: { inbox: 0, working: 0, needsAttention: 0 },
          tasks: [],
          reason: 'TASK_LIST_UNAVAILABLE',
        },
  stopVoiceSessionTurn: h.stopTurn,
  manageVoiceSessionQueue: h.manageQueue,
  readVoiceCallMemory: async () => 'Read-only facts',
  readVoiceCallUserMemory: async () => 'Call user Dash and reply in Chinese',
  readVoiceCallUserName: () => 'Dash',
}));
import { CompanionCallDialogue, CompanionSpeechUnsupportedError, classifyVoiceTaskErrorRow } from '../dialogue.js';
import { readVoiceCompanionRoute } from '../semanticExit.js';
import * as messageStore from '../../localDb/ipc/messages.js';
import { verifiedOwnerRequestText } from '../../../shared/forwardedRequest.js';

const originalCreateMessage = messageStore.createMessage;
const createMessage = vi.spyOn(messageStore, 'createMessage');
const calls: CompanionCallDialogue[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.mocked(readVoiceCompanionRoute).mockReset();
  h.owner = 'owner-a';
  h.boundaryPending = false;
  h.beforeInsert = undefined;
  h.afterInsert = undefined;
  h.route = { providerId: 'selected', agentKind: 'codex', model: 'chosen' };
  h.bindingValid = true;
  h.dispatchWithReceipt = null;
  h.liveState = null;
  h.readLiveStateImpl = null;
  h.listTasksImpl = null;
  h.stopTurn.mockReset().mockResolvedValue({ ok: true, status: 'stopped' });
  h.manageQueue.mockReset().mockImplementation(async (input: VoiceSessionQueueManageInput) => ({
    ok: true,
    action: input.action,
    queuedMessageId: input.queuedMessageId,
  }));
  const sqlite = new Database(':memory:');
  h.sqlite = sqlite;
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, cleared_at INTEGER, status TEXT DEFAULT 'active',
      list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER,
      provider_id TEXT DEFAULT 'selected', agent_kind TEXT DEFAULT 'codex', model TEXT DEFAULT 'chosen',
      source TEXT DEFAULT 'bot', remote_host_id TEXT, agent_device_id TEXT
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL,
      role TEXT NOT NULL, content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT,
      agent_kind TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER,
      UNIQUE(session_id, client_id)
    );
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY, display_name TEXT, canonical_session_id TEXT, current_version INTEGER,
      hidden_at INTEGER, status TEXT DEFAULT 'active'
    );
    CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER);
    CREATE TABLE bot_profile_versions (
      bot_id TEXT, version INTEGER, identity_source TEXT, capabilities_json TEXT
    );
    INSERT INTO sessions (id) VALUES ('main');
    INSERT INTO bot_profiles (id, display_name, canonical_session_id, current_version) VALUES ('bot', 'Cindy', 'main', 1);
    INSERT INTO bot_session_links VALUES ('bot', 'main', 'canonical', NULL);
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
async function start(resolveReply?: (botId: string) => ReturnType<typeof resolveVoiceReply>) {
  const call = new CompanionCallDialogue({
    resolveReply,
    callId: 'call',
    botId: 'bot',
    sessionId: 'main',
    emit: h.emit,
  });
  calls.push(call);
  await call.start();
  return call;
}
function replySetup() {
  const providers = ['global', 'companion'].map(id => {
    const provider = buildUserProvider({ id, name: id, runtimes: { codex: {
      wireProtocol: 'openai-chat', baseUrl: `https://${id}.invalid/v1`, models: [{ id: 'quick', name: 'Quick' }],
    } } });
    provider.models.codex![0]!.efforts = ['low', 'medium'];
    return provider;
  });
  const settings = normalizeVoiceInputSettings({});
  const [global, companion] = providers.map(p => ({
    pin: encodeCatalogModelPin({ providerId: p.id, agentKind: 'codex', model: 'quick' }),
  }));
  const catalog = {
    catalog: { version: 'test', providers }, hasCredential: () => true,
    visibility: () => true, paymentRequired: () => false, changing: () => false, gatewayBase: () => '',
  };
  let revision = 0;
  const resolve = (botId: string) => resolveVoiceReply(settings, botId, () => catalog, () => {
    const previous = revision;
    return () => revision === previous;
  });
  return { settings, catalog, providers, global: global!, companion: companion!, resolve, rotate: () => ++revision };
}

it.each(['main', 'global', 'companion', 'clear companion', 'clear both'] as const)(
  'uses the complete %s reply selection without changing the original session or its context',
  async layer => {
    const { settings, global, companion, resolve, providers } = replySetup();
    settings.voiceReplyModel = { ...global, reasoningEffort: 'low' };
    settings.companionReplyModels = { bot: companion };
    if (layer !== 'companion') delete settings.companionReplyModels.bot;
    if (layer === 'main' || layer === 'clear both') settings.voiceReplyModel = null;
    const chosen = layer === 'companion' ? providers[1] : settings.voiceReplyModel ? providers[0] : null;
    h.sqlite!.exec("INSERT INTO messages (session_id, client_id, role, content, created_at) VALUES ('main', 'marker', 'user', 'Earlier text marker', 1)");
    const call = await start(resolve);
    if (layer === 'companion') settings.voiceReplyModel = { pin: 'cat:gone:codex:quick' };
    await call.submit('user', 'Hi', false);
    await vi.waitFor(() => expect(h.generate).toHaveBeenCalledOnce());
    const [prompt, options] = h.generate.mock.calls[0]!;
    expect(options).toMatchObject({
      providerId: chosen?.id ?? 'selected', model: chosen ? 'quick' : 'chosen', sessionId: 'main', source: 'voice-dialogue',
    });
    expect(await options.beforeDispatch(options)).toBe(true);
    expect(options.reasoningEffort).toBe(chosen === providers[0] ? 'low' : undefined);
    expect(options.disableReasoning).toBe(chosen === providers[0] ? undefined : true);
    for (const marker of ['Earlier text marker', 'Read-only facts', 'Call user Dash']) expect(prompt).toContain(marker);
    await call.submit('task', 'Write a report', true);
    expect(h.dispatch).toHaveBeenCalledWith(expect.objectContaining({ targetSessionId: 'main', persistedContent: 'Write a report' }));
    await call.end();
    expect(h.sqlite!.prepare('SELECT provider_id, model FROM sessions WHERE id = ?').get('main')).toEqual({
      provider_id: 'selected', model: 'chosen',
    });
    expect(await readVoiceCompanionRoute('bot', 'main')).toMatchObject({ providerId: 'selected', model: 'chosen' });
  },
);

it.each(['effort', 'clear', 'disable', 'credential', 'endpoint', 'binding', 'device', 'owner', 'hangup', 'different route'] as const)(
  'blocks a %s change between reply preparation and dispatch without switching sources',
  async change => {
    const { settings, global, companion, providers, resolve, rotate, catalog } = replySetup();
    settings.voiceReplyModel = { ...global, reasoningEffort: 'low' };
    settings.companionReplyModels = { bot: companion };
    const call = await start(resolve);
    h.generate.mockReturnValueOnce(new Promise(() => {}));
    await call.submit('input', 'Question', false);
    await vi.waitFor(() => expect(h.generate).toHaveBeenCalledOnce());
    const options = h.generate.mock.calls[0]![1];
    expect(await options.beforeDispatch(options)).toBe(true);
    const actual = { ...options };
    if (change === 'effort') settings.companionReplyModels.bot = { ...companion, reasoningEffort: 'medium' };
    if (change === 'clear') delete settings.companionReplyModels.bot;
    if (change === 'disable') catalog.hasCredential = () => false;
    if (change === 'credential') rotate();
    if (change === 'endpoint') providers[1]!.routing.codex!.upstream = 'https://replaced.invalid';
    if (change === 'binding') h.sqlite!.exec('UPDATE bot_session_links SET archived_at = 1');
    if (change === 'device') h.sqlite!.exec("UPDATE sessions SET agent_device_id = 'elsewhere'");
    if (change === 'owner') h.boundaryPending = true;
    if (change === 'hangup') await call.end();
    if (change === 'different route') actual.providerId = providers[0]!.id;
    expect(await options.beforeDispatch(actual)).toBe(false);
    expect(h.remote).not.toHaveBeenCalled();
    expect(h.generate).toHaveBeenCalledOnce();
  },
);

it('rejects a missing companion reply at dial and a changed selection on the next turn', async () => {
  const { settings, global, companion, resolve } = replySetup();
  settings.voiceReplyModel = global;
  settings.companionReplyModels = { bot: { pin: 'cat:missing:codex:quick' } };
  await expect(start(resolve)).rejects.toThrow('call_reply_model_unavailable');
  settings.companionReplyModels.bot = companion;
  const call = await start(resolve);
  delete settings.companionReplyModels.bot;
  await call.submit('input', 'Keep my words', false);
  await vi.waitFor(() => expect(h.emit.mock.lastCall?.[1]).toBe(true));
  expect(h.generate).not.toHaveBeenCalled();
  expect(h.remote).not.toHaveBeenCalled();
});

it('ignores local reply preferences when the main binding uses another computer', async () => {
  h.sqlite!.exec("UPDATE sessions SET agent_device_id = 'elsewhere'");
  const resolve = vi.fn(() => { throw new Error('unavailable'); });
  h.remote.mockResolvedValueOnce('{"say":"Hello."}');
  const call = await start(resolve);
  await call.submit('remote', 'Hi', false);
  await vi.waitFor(() => expect(h.remote).toHaveBeenCalledOnce());
  expect(resolve).not.toHaveBeenCalled();
  expect(h.generate).not.toHaveBeenCalled();
});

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
it('uses the current task route per reply and rejects a route superseded before dispatch', async () => {
  const call = new CompanionCallDialogue({
    callId: 'call',
    sessionId: 'main',
    mode: 'speech',
    emit: h.emit,
  });
  calls.push(call);
  await call.start();

  const nextRoute = { providerId: 'next-provider', agentKind: 'pi', model: 'next-model' } as const;
  const finalRoute = { providerId: 'final-provider', agentKind: 'claude-code', model: 'final-model' } as const;
  h.route = nextRoute;
  h.generate.mockImplementationOnce(async (_prompt, options) => {
    h.route = finalRoute;
    return (await options.beforeDispatch())
      ? { ok: true, text: '{"say":"Stale reply."}' }
      : { ok: false };
  }).mockImplementationOnce(async (_prompt, options) => (
    await options.beforeDispatch()
      ? { ok: true, text: '{"say":"Current reply."}' }
      : { ok: false }
  ));

  await call.submit('first', 'First question', false);
  await vi.waitFor(() => expect(h.emit.mock.lastCall?.[0].turns.at(-1)).toMatchObject({
    role: 'assistant', failed: true, complete: true, text: '',
  }));
  expect(h.generate.mock.calls[0]?.[1]).toMatchObject(nextRoute);

  await call.submit('second', 'Second question', false);
  await vi.waitFor(() => expect(h.emit.mock.lastCall?.[0].turns.at(-1)).toMatchObject({
    role: 'assistant', complete: true, text: 'Current reply.',
  }));
  expect(h.generate.mock.calls[1]?.[1]).toMatchObject(finalRoute);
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
  expect(input.autoReviewUserText).toEqual({ kind: 'agent-request', request: { sessionId: 'main', clientId: 'input',
    plainBody: true, delegatedText: 'Make a plan, then leave.' } });
  expect(verifiedOwnerRequestText(input.autoReviewUserText)).toBe('Make a plan, then leave.');
  expect(input.resumeWithStoredPermissionMode).toBe(true);
  accept(true);
  expect(await pending).toBe(true);
});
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
    content: result,
    agentMeta: { assistantPhase: 'final_answer', turnCompleted: true },
  });
  if (format === 'json') {
    h.sqlite!.prepare("UPDATE messages SET content = ? WHERE session_id = 'main' AND client_id = 'final'").run(
      JSON.stringify(result),
    );
  }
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
    ALTER TABLE sessions ADD COLUMN orca_role TEXT;
    ALTER TABLE sessions ADD COLUMN orca_remote_lead TEXT;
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
      ('task-worker', 'Worker task', '/Users/dash/Code/Cindy', 'project', 'active', 'desktop', NULL, NULL, NULL, 7000, 1000),
      ('remote-worker', 'Remote worker', '/Users/dash/Code/Cindy', 'project', 'active', 'desktop', NULL, NULL, NULL, 8000, 1000);
    UPDATE sessions SET hidden_at = 1 WHERE id = 'task-hidden';
    UPDATE sessions SET orca_role = 'worker' WHERE id = 'task-worker';
    UPDATE sessions SET orca_remote_lead = '{"leadDeviceId":"other","leadSessionId":"lead","workerLabel":"developer"}' WHERE id = 'remote-worker';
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

  await messageStore.createMessage('main', {
    clientId: 'reply-1',
    role: 'assistant',
    content: '任务一已完成',
    agentMeta: { replyToClientId: firstId, assistantPhase: 'final_answer', turnCompleted: true },
  });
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

  call.beginNativeTurn('a2');
  call.nativeTurn('a2', 'assistant', '这条回复中途被打断了。', true);
  call.nativeInterrupt('a2', true);
  expect(call.nativeReconnectContext().callResumeTurns).toEqual([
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

  clock = 29_000;
  await vi.advanceTimersByTimeAsync(650);
  expect(progressEvents).toEqual([]);

  allowProgress = true;
  clock = 30_000;
  await vi.advanceTimersByTimeAsync(650);
  expect(progressEvents).toEqual([
    { taskId, elapsedSec: 20, summary: '正在跨电脑检索关于“心动小镇”的任务记录' },
  ]);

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

  clock = 95_000;
  await vi.advanceTimersByTimeAsync(650);
  expect(progressEvents).toHaveLength(2);
  expect(progressEvents[1]).toEqual({
    taskId,
    elapsedSec: 85,
    summary: '已定位到目标任务，正在拉取最新进度',
  });

  clock = 160_000;
  await vi.advanceTimersByTimeAsync(650);
  expect(progressEvents).toHaveLength(2);

  for (const [idx, nextClock, toolInput] of [
    [3, 165_000, { toolName: 'Bash', input: { command: 'pnpm vitest run' } }],
    [4, 230_000, { toolName: 'Bash', input: { command: 'pnpm build' } }],
    [5, 295_000, { toolName: 'Read', input: { file_path: 'README.md' } }],
  ] as const) {
    clock = nextClock;
    await messageStore.createMessage('main', {
      clientId: `tu-phase-${idx}`,
      role: 'tool_use',
      content: JSON.stringify(toolInput),
      agentMeta: { replyToClientId: taskId },
    });
    await vi.advanceTimersByTimeAsync(650);
  }
  expect(progressEvents).toHaveLength(4);

  await messageStore.createMessage('main', {
    clientId: 'final-1',
    role: 'assistant',
    content: '心动小镇已完成表情接入',
    agentMeta: { replyToClientId: taskId, assistantPhase: 'final_answer', turnCompleted: true },
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(results).toEqual([[taskId, '心动小镇已完成表情接入']]);
});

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

it.each([
  ['cc', 'anthropic'],
  ['claude-code', 'anthropic-sub-0a1b2c3d'],
])('rejects remote Claude subscription %s/%s before dialing only in speech mode', async (kind, provider) => {
  h.sqlite!.prepare("UPDATE sessions SET agent_device_id = 'other-device', agent_kind = ?, provider_id = ? WHERE id = 'main'")
    .run(kind, provider);
  await expect(start()).rejects.toThrow('This subscription model is on another computer. Speech synthesis is not supported. Try realtime voice instead.');
  expect(storedRecord()).toBeUndefined();
  const call = new CompanionCallDialogue({
    callId: 'realtime', botId: 'bot', sessionId: 'main', mode: 'realtime', emit: h.emit,
  });
  calls.push(call);
  await call.start();
  expect(h.probe).not.toHaveBeenCalled();
  expect(h.remote).not.toHaveBeenCalled();
  expect(h.generate).not.toHaveBeenCalled();
});

it('probes a Claude route with an unknown provider and rejects a device change before dispatch', async () => {
  h.sqlite!.prepare("UPDATE sessions SET agent_device_id = 'other-device', agent_kind = 'cc', provider_id = 'anthropic-custom' WHERE id = 'main'").run();
  const call = await start();
  expect(h.probe).toHaveBeenCalledWith('other-device');
  const guard = vi.fn();
  h.remote.mockImplementationOnce(async (_prompt, options) => {
    guard(await options.beforeDispatch());
    h.sqlite!.prepare("UPDATE sessions SET agent_device_id = 'different-device' WHERE id = 'main'").run();
    guard(await options.beforeDispatch());
    throw new Error('REMOTE_TEXT_UNAVAILABLE');
  });
  await call.submit('input', 'Hi', false);
  await vi.waitFor(() => expect(storedRecord()?.record.turns.at(-1)).toMatchObject({ failed: true }));
  expect(guard.mock.calls).toEqual([[true], [false]]);
  expect(h.remote).toHaveBeenCalledOnce();
  expect(h.generate).not.toHaveBeenCalled();
});

it.each(['REMOTE_TEXT_UNSUPPORTED', 'REMOTE_TEXT_UNAVAILABLE', 'REMOTE_TEXT_TIMEOUT'])(
  'refuses speech before dialing when the model computer reports %s', async reason => {
    h.sqlite!.prepare("UPDATE sessions SET agent_device_id = 'other-device' WHERE id = 'main'").run();
    h.probe.mockRejectedValueOnce(new Error(reason));
    await expect(start()).rejects.toThrow('call_model_unavailable');
    expect(h.probe).toHaveBeenCalledOnce();
    expect(h.warn).toHaveBeenCalledWith('remote speech probe failed', { code: reason });
    expect(storedRecord()).toBeUndefined();
    expect(h.emit).not.toHaveBeenCalled();
    expect(h.remote).not.toHaveBeenCalled();
    expect(h.generate).not.toHaveBeenCalled();
  },
);

it('redacts unexpected probe failures and throttles repeated attempts across calls', async () => {
  h.sqlite!.prepare("UPDATE sessions SET agent_device_id = 'other-device' WHERE id = 'main'").run();
  for (const error of [new Error('REMOTE_TEXT_TIMEOUT: private details'), 'private details']) {
    h.probe.mockRejectedValueOnce(error);
    await expect(start()).rejects.toThrow('call_model_unavailable');
  }
  expect(h.warn).toHaveBeenCalledExactlyOnceWith('remote speech probe failed', { code: 'REMOTE_TEXT_UNKNOWN' });
  await vi.advanceTimersByTimeAsync(60_000);
  h.probe.mockRejectedValueOnce(new Error('private details'));
  await expect(start()).rejects.toThrow('call_model_unavailable');
  expect(h.warn.mock.calls).toEqual([
    ['remote speech probe failed', { code: 'REMOTE_TEXT_UNKNOWN' }],
    ['remote speech probe failed', { code: 'REMOTE_TEXT_UNKNOWN' }],
  ]);
  expect(storedRecord()).toBeUndefined();
});

it('generates a speech reply once on the model computer without local generation', async () => {
  h.sqlite!.prepare("UPDATE sessions SET agent_device_id = 'other-device' WHERE id = 'main'").run();
  h.remote.mockResolvedValueOnce('{"say":"Hello."}');
  const call = await start();
  expect(h.probe).toHaveBeenCalledExactlyOnceWith('other-device');
  await call.submit('input', 'Hi', false);
  await vi.waitFor(() => expect(storedRecord()?.record.turns).toHaveLength(2));
  expect(h.remote).toHaveBeenCalledOnce();
  const [prompt, options] = h.remote.mock.calls[0];
  expect(prompt).toContain('Hi');
  expect(options).toMatchObject({
    agentDeviceId: 'other-device', providerId: 'selected', model: 'chosen', agentKind: 'codex',
    systemPrompt: expect.any(String), signal: expect.any(AbortSignal), onText: expect.any(Function),
  });
  expect(h.generate).not.toHaveBeenCalled();
});

it('keeps remote result and follow-up prompts valid without shrinking the call record', async () => {
  h.sqlite!.prepare("UPDATE sessions SET agent_device_id = 'other-device' WHERE id = 'main'").run();
  h.remote.mockResolvedValue('{"say":"Done."}');
  const call = await start();
  for (let i = 0; i < 5; i++) {
    const content = 'Result ' + i + 'x'.repeat(31_992);
    await call.submit('input-' + i, 'Check task ' + i, true);
    const clientId = h.dispatch.mock.calls[i][0].clientId;
    await messageStore.createMessage('main', { clientId, role: 'user', content: 'Check task ' + i });
    await messageStore.createMessage('main', {
      clientId: 'final-' + i, role: 'assistant', content,
      agentMeta: { replyToClientId: clientId, assistantPhase: 'final_answer', turnCompleted: true },
    });
    await vi.advanceTimersByTimeAsync(650);
    expect(h.remote).toHaveBeenCalledTimes(i + 1);
    const prompt = h.remote.mock.calls[i][0];
    expect(JSON.parse(prompt).taskResult).toBe(content);
    expect(prompt.length).toBeLessThanOrEqual(REMOTE_TEXT_INPUT_CHARS);
  }
  await call.submit('follow-up', 'What changed?', false);
  await vi.waitFor(() => expect(h.remote).toHaveBeenCalledTimes(6));
  const prompt = h.remote.mock.calls[5][0];
  expect(prompt.length).toBeLessThanOrEqual(REMOTE_TEXT_INPUT_CHARS);
  expect(JSON.parse(prompt).conversation.at(-1).text).toBe('What changed?');
  expect(JSON.parse(prompt).handoffs.at(-1).result).toMatch(/^Result 4/);
  expect(storedRecord()?.record.handoffs[0].result).toHaveLength(32_000);
  expect(h.generate).not.toHaveBeenCalled();
});

it('budgets JSON escaping in a remote voice turn', async () => {
  h.sqlite!.prepare("UPDATE sessions SET agent_device_id = 'other-device' WHERE id = 'main'").run();
  h.remote.mockResolvedValueOnce('{"say":"Done."}');
  const call = await start();
  await call.submit('escaped', 'Start' + '\u0001'.repeat(31_990) + 'End', false);
  await vi.waitFor(() => expect(h.remote).toHaveBeenCalledOnce());
  const prompt = h.remote.mock.calls[0][0];
  expect(prompt.length).toBeLessThanOrEqual(REMOTE_TEXT_INPUT_CHARS);
  expect(JSON.parse(prompt).conversation.at(-1).text).toMatch(/End$/);
  expect(h.generate).not.toHaveBeenCalled();
});

it('hands realtime work to the remote companion without probing or generating text', async () => {
  h.sqlite!.prepare("UPDATE sessions SET agent_device_id = 'other-device' WHERE id = 'main'").run();
  const call = new CompanionCallDialogue({
    callId: 'remote-realtime', botId: 'bot', sessionId: 'main', mode: 'realtime', emit: h.emit,
  });
  calls.push(call);
  await call.start();
  expect(h.probe).not.toHaveBeenCalled();
  call.nativeTurn('u1', 'user', '核对测试结果', true);
  expect(await call.nativeHandoff('u1', '核对测试结果')).toBe(true);
  expect(h.dispatch).toHaveBeenCalledOnce();
  expect(h.generate).not.toHaveBeenCalled();
});

it('allows realtime call startup and handoff_task on ACP companions while still rejecting invalid bindings', async () => {
  h.sqlite!.prepare("UPDATE sessions SET agent_kind = 'acp' WHERE id = 'main'").run();
  h.route = null;
  h.bindingValid = true;
  const speechCall = new CompanionCallDialogue({
    callId: 'speech-acp',
    botId: 'bot',
    sessionId: 'main',
    mode: 'speech',
    emit: h.emit,
  });
  await expect(speechCall.start()).rejects.toThrow(CompanionSpeechUnsupportedError);
  expect(h.emit).not.toHaveBeenCalled();
  expect(h.generate).not.toHaveBeenCalled();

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

  h.bindingValid = false;
  h.dispatch.mockImplementationOnce(async (input) => {
    await input.authorizationGuard.validate();
    return true;
  });
  realtimeCall.nativeTurn('u2', 'user', '再查一次', true);
  expect(await realtimeCall.nativeHandoff('u2', '再查')).toBe(false);
});

it.each(['speech', 'realtime'] as const)('rechecks the companion after switching back to Codex for %s', async mode => {
  const switchEngine = h.sqlite!.prepare("UPDATE sessions SET agent_kind = ? WHERE id = 'main'");
  switchEngine.run('acp');
  await expect(start()).rejects.toThrow(CompanionSpeechUnsupportedError);
  expect(storedRecord()).toBeUndefined();
  switchEngine.run('codex');
  const call = new CompanionCallDialogue({ callId: 'call', botId: 'bot', sessionId: 'main', mode, emit: h.emit });
  calls.push(call);
  await call.start();
  expect(storedRecord()?.record.callId).toBe('call');
});

it('tells only an asking caller that the companion became realtime-only during a speech call', async () => {
  const call = await start();
  const switchEngine = h.sqlite!.prepare("UPDATE sessions SET agent_kind = ? WHERE id = 'main'");
  switchEngine.run('acp');
  h.route = null;
  await expect(call.submit('u1', '你好', false, true)).rejects.toThrow(CompanionSpeechUnsupportedError);
  await vi.waitFor(() => expect(storedRecord()?.record.turns).toMatchObject([
    { id: 'u1', role: 'user', text: '你好' },
    { id: 'u1:reply', role: 'assistant', failed: true },
  ]));
  expect(h.generate).not.toHaveBeenCalled();
  h.dispatch.mockImplementationOnce(async (input) => {
    await input.authorizationGuard.validate();
    return true;
  });
  expect(await call.submit('u2', '查下日志，再见', true, true)).toBe(true);
  expect(h.dispatch).toHaveBeenCalledOnce();
  expect(await call.submit('u3', '还在吗', false)).toBe(true);
  await vi.waitFor(() =>
    expect(storedRecord()?.record.turns.at(-1)).toMatchObject({ id: 'u3:reply', failed: true }));
  expect(h.generate).not.toHaveBeenCalled();

  switchEngine.run('codex');
  h.route = { providerId: 'selected', agentKind: 'codex', model: 'chosen' };
  expect(await call.submit('u4', '你好', false, true)).toBe(true);
  await vi.waitFor(() => expect(h.generate).toHaveBeenCalledOnce());
});

it('keeps a speech turn flowing when the engine check itself cannot be read', async () => {
  const call = await start();
  vi.mocked(readVoiceCompanionRoute).mockImplementation(async () => h.route);
  const read = h.queryOne.getMockImplementation()!;
  h.queryOne.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('bot_session_links')) throw new Error('synthetic read failure');
    return read(sql, params);
  });
  expect(await call.submit('u1', '你好', false, true)).toBe(true);
  await vi.waitFor(() => expect(h.generate).toHaveBeenCalledOnce());
});

it.each(['codex', 'acp'] as const)('keeps the words in the record when a %s call ends during the engine check', async (kind) => {
  const call = await start();
  h.sqlite!.prepare("UPDATE sessions SET agent_kind = ? WHERE id = 'main'").run(kind);
  const sent = call.submit('u1', '你好', false, true);
  await call.end();
  expect(await sent).toBe(true);
  expect(storedRecord()?.record.turns).toMatchObject([{ id: 'u1', role: 'user', text: '你好' }]);
});

it('accepts a recorded turn when the engine check stalls', async () => {
  const call = await start();
  const read = h.queryOne.getMockImplementation()!;
  h.queryOne.mockImplementation((sql: string, params: unknown[] = []) =>
    sql.includes('bot_session_links') ? new Promise(() => {}) : read(sql, params));
  const accepted = vi.fn();
  void call.submit('u1', '你好', false, true).then(accepted);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(accepted).toHaveBeenCalledWith(true);
  expect(storedRecord()?.record.turns[0]).toMatchObject({ id: 'u1', text: '你好' });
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

it('injects liveSessionState at start, continuously syncs non-voice chat messages, and updates reconnect context', async () => {
  h.liveState = {
    phase: 'running',
    activeTurnRunning: true,
    currentActionSummary: '正在跑测试',
    pendingInteractionCount: 0,
    canSteer: true,
    canStop: true,
    queuePaused: false,
    queue: [
      { id: 'q-1', position: 0, consuming: false, source: 'user', text: '顺便看下日志', editable: true },
    ],
  };
  const syncUpdates: Array<{ messages: Array<{ role: string; text: string }>; state: unknown }> = [];
  const call = new CompanionCallDialogue({
    callId: 'call-live',
    botId: 'bot',
    sessionId: 'main',
    emit: h.emit,
    nativeChatSync: (update) => syncUpdates.push(update),
  });
  calls.push(call);
  await call.start();

  expect(call.nativeContext().liveSessionState).toEqual(h.liveState);

  await messageStore.createMessage('main', {
    clientId: 'typed-u1',
    role: 'user',
    content: '手动发的文字消息',
  });
  await vi.advanceTimersByTimeAsync(200);
  expect(syncUpdates).toHaveLength(1);
  expect(syncUpdates[0].messages).toEqual([
    expect.objectContaining({ role: 'user', text: '手动发的文字消息' }),
  ]);

  await messageStore.createMessage('main', {
    clientId: 'typed-a1',
    role: 'assistant',
    content: '正在处理中...',
    agentMeta: { replyToClientId: 'typed-u1', turnCompleted: false },
  });
  await vi.advanceTimersByTimeAsync(200);
  expect(syncUpdates).toHaveLength(1);

  const midState = await call.getChatState(5);
  expect(midState.session).toEqual(h.liveState);
  expect(midState.recentMessages.at(-1)).toEqual(
    expect.objectContaining({ role: 'assistant', text: '正在处理中...', completed: false }),
  );

  h.sqlite!.prepare(
    `UPDATE messages SET content = ?, agent_meta = ? WHERE session_id = 'main' AND client_id = 'typed-a1'`,
  ).run('处理完了，测试全绿。', JSON.stringify({ replyToClientId: 'typed-u1', turnCompleted: true }));
  await messageStore.broadcastMessageAgentMetaUpdate('main', 'typed-a1', { ownerScopeKey: h.owner });
  await vi.advanceTimersByTimeAsync(200);
  expect(syncUpdates).toHaveLength(2);
  expect(syncUpdates[1].messages).toEqual([
    expect.objectContaining({ role: 'assistant', text: '处理完了，测试全绿。', completed: true }),
  ]);

  const reconnect = call.nativeReconnectContext();
  expect(reconnect.mainChat?.some((m) => m.content.includes('处理完了，测试全绿。'))).toBe(true);
});

it('settles a chain of voice steers once and removes a cancelled queued handoff', async () => {
  const results: Array<{ taskId: string; text: string }> = [];
  const syncedTexts: string[] = [];
  const call = new CompanionCallDialogue({
    callId: 'call-steer',
    botId: 'bot',
    sessionId: 'main',
    emit: h.emit,
    nativeResult: (taskId, text) => results.push({ taskId, text }),
    nativeChatSync: (payload) => {
      for (const m of payload.messages) syncedTexts.push(m.text);
    },
  });
  calls.push(call);
  await call.start();

  h.dispatchWithReceipt = async (input) => ({
    ok: true,
    delivery: 'started',
    activeTurnRunning: true,
    canSteer: true,
    queuedMessageId: input.clientId,
  });
  call.nativeTurn('u1', 'user', '先改桌面端', true);
  const r1 = await call.nativeHandoffWithReceipt('u1', '', '先改桌面端');
  expect(r1).toEqual(
    expect.objectContaining({ accepted: true, delivery: 'started', taskId: 'voice-task:call-steer:u1' }),
  );
  await messageStore.createMessage('main', {
    clientId: 'voice-task:call-steer:u1',
    role: 'user',
    content: '先改桌面端',
  });

  h.dispatchWithReceipt = async () => ({
    ok: true,
    delivery: 'steered',
    activeTurnRunning: true,
    canSteer: true,
    activeTurnClientId: 'voice-task:call-steer:u1',
  });
  call.nativeTurn('u2', 'user', '顺便把移动端也改了', true);
  const r2 = await call.nativeHandoffWithReceipt('u2', '', '顺便把移动端也改了', 'steer');
  expect(r2).toEqual(
    expect.objectContaining({ accepted: true, delivery: 'steered', taskId: 'voice-task:call-steer:u2' }),
  );
  await messageStore.createMessage('main', {
    clientId: 'voice-task:call-steer:u2',
    role: 'user',
    content: '顺便把移动端也改了',
  });

  h.dispatchWithReceipt = async (input) => ({
    ok: true,
    delivery: 'queued',
    queuedMessageId: input.clientId,
    queuePosition: 0,
    activeTurnRunning: true,
    canSteer: true,
  });
  call.nativeTurn('u3', 'user', '也检查一下测试结果', true);
  expect((await call.nativeHandoffWithReceipt('u3', '', '也检查一下测试结果')).delivery).toBe('queued');
  const thirdId = 'voice-task:call-steer:u3';
  h.manageQueue.mockResolvedValueOnce({
    ok: true,
    action: 'steer',
    queuedMessageId: thirdId,
    delivery: 'steered',
    activeTurnClientId: 'voice-task:call-steer:u2',
  });
  expect(await call.manageQueue({ action: 'steer', queuedMessageId: thirdId })).toMatchObject({
    ok: true,
    delivery: 'steered',
  });
  await messageStore.createMessage('main', {
    clientId: thirdId,
    role: 'user',
    content: '也检查一下测试结果',
  });

  await messageStore.createMessage('main', {
    clientId: 'a-combined',
    role: 'assistant',
    content: '桌面端和移动端都已改完，测试已通过。',
    agentMeta: { replyToClientId: thirdId, turnCompleted: true },
  });
  await vi.advanceTimersByTimeAsync(200);

  expect(results).toEqual([{ taskId: thirdId, text: '桌面端和移动端都已改完，测试已通过。' }]);
  expect(syncedTexts).not.toContain('桌面端和移动端都已改完，测试已通过。');
  const latestRecord = h.emit.mock.calls.at(-1)?.[0];
  expect(latestRecord.handoffs.map((item: { state: string }) => item.state)).toEqual([
    'completed', 'completed', 'completed',
  ]);

  call.nativeTurn('u4', 'user', '等下再查 PR', true);
  expect((await call.nativeHandoffWithReceipt('u4', '', '等下再查 PR')).delivery).toBe('queued');
  const cancelRes = await call.manageQueue({
    action: 'cancel',
    queuedMessageId: 'voice-task:call-steer:u4',
  });
  expect(cancelRes.ok).toBe(true);
  const afterCancel = h.emit.mock.calls.at(-1)?.[0];
  expect(
    afterCancel.handoffs.some((item: { id: string }) => item.id === 'voice-task:call-steer:u4'),
  ).toBe(false);

  h.dispatchWithReceipt = async () => ({
    ok: true,
    delivery: 'steered',
    activeTurnRunning: true,
    canSteer: true,
    activeTurnClientId: 'typed-root-1',
  });
  call.nativeTurn('u5', 'user', '顺手看一下日志', true);
  expect((await call.nativeHandoffWithReceipt('u5', '', '顺手看一下日志', 'steer')).delivery).toBe('steered');
  await messageStore.createMessage('main', {
    clientId: 'voice-task:call-steer:u5',
    role: 'user',
    content: '顺手看一下日志',
  });
  h.dispatchWithReceipt = async () => ({
    ok: true,
    delivery: 'steered',
    activeTurnRunning: true,
    canSteer: true,
    activeTurnClientId: 'voice-task:call-steer:u5',
  });
  call.nativeTurn('u6', 'user', '把错误原因也总结出来', true);
  expect((await call.nativeHandoffWithReceipt('u6', '', '把错误原因也总结出来', 'steer')).delivery).toBe('steered');
  await messageStore.createMessage('main', {
    clientId: 'voice-task:call-steer:u6',
    role: 'user',
    content: '把错误原因也总结出来',
  });
  await messageStore.createMessage('main', {
    clientId: 'a-typed-root',
    role: 'assistant',
    content: '日志已查完，原因是端口冲突。',
    agentMeta: { replyToClientId: 'typed-root-1', turnCompleted: true },
  });
  await vi.advanceTimersByTimeAsync(200);
  expect(results.at(-1)).toEqual({
    taskId: 'voice-task:call-steer:u6',
    text: '日志已查完，原因是端口冲突。',
  });
  expect(results).toHaveLength(2);
  expect(syncedTexts).not.toContain('日志已查完，原因是端口冲突。');
  const afterRootReply = h.emit.mock.calls.at(-1)?.[0];
  expect(afterRootReply.handoffs.every((item: { state: string }) => item.state === 'completed')).toBe(true);

  const stopRes = await call.stopCurrentTurn();
  expect(stopRes).toEqual({ ok: true, status: 'stopped' });
  expect(h.stopTurn).toHaveBeenCalledTimes(1);
});

it('classifies error rows into sanitized structured results and emits immediate waiting_interaction alerts', async () => {
  expect(classifyVoiceTaskErrorRow(JSON.stringify({ status: 402, message: 'insufficient_quota sk-secret-999' }))).toEqual({
    kind: 'quota',
    retryable: false,
  });
  expect(classifyVoiceTaskErrorRow(JSON.stringify({ status: 429, message: 'Too many requests' }))).toEqual({
    kind: 'rate_limited',
    retryable: true,
  });
  expect(classifyVoiceTaskErrorRow(JSON.stringify({ reason: 'silent-stop-exhausted', silentStopFailureCause: 'budget' }))).toEqual({
    kind: 'silent_stop',
    retryable: true,
  });
  expect(classifyVoiceTaskErrorRow(JSON.stringify({ message: 'Request aborted by user' }))).toEqual({
    kind: 'cancelled',
    retryable: false,
  });
  expect(classifyVoiceTaskErrorRow(JSON.stringify({ code: 'ECONNREFUSED', message: 'connect failed' }))).toEqual({
    kind: 'network',
    retryable: true,
  });
  expect(classifyVoiceTaskErrorRow(JSON.stringify({ sdkError: 'billing_error', message: 'plan limit' }))).toEqual({
    kind: 'quota',
    retryable: false,
  });
  expect(classifyVoiceTaskErrorRow(JSON.stringify({ errorStatus: 401, message: 'denied' }))).toEqual({
    kind: 'auth',
    retryable: false,
  });
  expect(classifyVoiceTaskErrorRow(JSON.stringify({ reason: 'context-overflow', message: 'context exceeded' }))).toEqual({
    kind: 'context_too_long',
    retryable: false,
  });
  expect(classifyVoiceTaskErrorRow(JSON.stringify({ message: 'Compilation failed at line 401' }))).toEqual({
    kind: 'unknown',
    retryable: false,
  });
  expect(classifyVoiceTaskErrorRow(JSON.stringify({ message: 'Failed after 500 records' }))).toEqual({
    kind: 'unknown',
    retryable: false,
  });

  const results: Array<{ taskId: string; text: string }> = [];
  const progresses: Array<{ taskId: string; progress: { elapsedSec: number; summary: string; kind?: string } }> = [];
  let acceptProgress = false;
  h.dispatchWithReceipt = async (input) => ({
    ok: true,
    delivery: 'started',
    activeTurnRunning: true,
    canSteer: true,
    queuedMessageId: input.clientId,
  });

  const call = new CompanionCallDialogue({
    callId: 'call-nonterminal',
    botId: 'bot',
    sessionId: 'main',
    emit: h.emit,
    getLocale: () => 'zh-CN',
    nativeResult: (taskId, text) => results.push({ taskId, text }),
    nativeProgress: (taskId, progress) => {
      if (!acceptProgress) return false;
      progresses.push({ taskId, progress });
      return true;
    },
  });
  calls.push(call);
  await call.start();

  h.liveState = {
    phase: 'waiting_interaction',
    activeTurnRunning: true,
    pendingInteractionCount: 1,
    pendingInteraction: {
      requestId: 'perm-db-1',
      kind: 'permission',
      summary: '运行数据库迁移命令',
    },
    queue: [],
  };
  call.nativeTurn('u-wait', 'user', '跑一下迁移', true);
  await call.nativeHandoffWithReceipt('u-wait', '', '跑一下迁移');
  const taskId = 'voice-task:call-nonterminal:u-wait';
  await messageStore.createMessage('main', { clientId: taskId, role: 'user', content: '跑一下迁移' });

  await vi.advanceTimersByTimeAsync(700);
  expect(progresses).toHaveLength(0);
  acceptProgress = true;
  h.readLiveStateImpl = () => new Promise(() => undefined);
  await vi.advanceTimersByTimeAsync(2_100);
  expect(progresses).toHaveLength(1);
  expect(progresses[0]).toMatchObject({
    taskId,
    progress: {
      kind: 'waiting_interaction',
      summary: '运行数据库迁移命令',
    },
  });
  h.readLiveStateImpl = async () => null;
  await vi.advanceTimersByTimeAsync(1_200);
  expect(progresses).toHaveLength(1);
  expect(call.nativeReconnectContext().liveSessionState?.phase).toBe('waiting_interaction');

  h.readLiveStateImpl = null;
  h.liveState = { phase: 'idle', activeTurnRunning: false, pendingInteractionCount: 0, queue: [] };
  await messageStore.createMessage('main', {
    clientId: 'err-quota',
    role: 'error',
    content: JSON.stringify({ status: 402, message: 'credit_balance_exhausted Bearer sk-live-raw-secret' }),
    agentMeta: { replyToClientId: taskId },
  });
  await vi.advanceTimersByTimeAsync(200);
  expect(results).toHaveLength(1);
  const parsed = JSON.parse(results[0]!.text);
  expect(parsed).toMatchObject({ status: 'failed', errorKind: 'quota', retryable: false });
  expect(results[0]!.text).not.toContain('sk-live-raw-secret');
});

it('gates sync cursors on delivery receipts, preserves state on read timeout, tracks inFlightHandoffs, and signals empty active-task transitions', async () => {
  let acceptSync = false;
  const syncUpdates: Array<{
    messages: Array<{ role: string; text: string }>;
    state: VoiceCallLiveSessionState | null;
    activeTasksUpdate?: { count: number; summary: string; changedToEmpty?: boolean };
  }> = [];
  let runningTasks = [
    {
      id: 'sess-other',
      title: '账单服务扩容',
      kind: 'task' as const,
      project: 'billing-api',
      section: 'inbox' as const,
      phase: 'running',
      attention: false,
      action: '正在跑压测',
    },
  ];
  const listTasks = vi.fn(async () => ({
    ok: true,
    view: 'all',
    totalMatching: runningTasks.length,
    counts: { inbox: runningTasks.length, working: runningTasks.filter((t) => t.phase === 'running').length, needsAttention: 0 },
    tasks: runningTasks,
  }));
  h.listTasksImpl = listTasks;
  h.liveState = {
    phase: 'running',
    activeTurnRunning: true,
    currentActionSummary: '正在排查',
    pendingInteractionCount: 0,
    canSteer: true,
    canStop: true,
    queue: [],
  };

  const call = new CompanionCallDialogue({
    callId: 'call-sync-receipt',
    botId: 'bot',
    sessionId: 'main',
    emit: h.emit,
    getLocale: () => 'zh-CN',
    nativeChatSync: (update) => {
      if (!acceptSync) return false;
      syncUpdates.push(update);
      return true;
    },
  });
  calls.push(call);
  await call.start();

  await messageStore.createMessage('main', {
    clientId: 'typed-retry-1',
    role: 'user',
    content: '断线窗口内手打的消息',
  });
  await vi.advanceTimersByTimeAsync(200);
  expect(syncUpdates).toHaveLength(0);

  acceptSync = true;
  call.requestChatSync();
  await vi.advanceTimersByTimeAsync(200);
  expect(syncUpdates).toHaveLength(1);
  expect(syncUpdates[0]!.messages[0]?.text).toBe('断线窗口内手打的消息');

  h.dispatchWithReceipt = async (input) => ({
    ok: true,
    delivery: 'started',
    activeTurnRunning: true,
    canSteer: true,
    queuedMessageId: input.clientId,
  });
  call.nativeTurn('u-inflight', 'user', '核查线上日志', true);
  await call.nativeHandoffWithReceipt('u-inflight', '', '核查线上日志');
  await messageStore.createMessage('main', {
    clientId: 'voice-task:call-sync-receipt:u-inflight',
    role: 'user',
    content: '核查线上日志',
  });
  const snap = await call.getChatState(4);
  expect(snap.session?.inFlightHandoffs).toEqual([
    expect.objectContaining({
      taskId: 'voice-task:call-sync-receipt:u-inflight',
      request: '核查线上日志',
    }),
  ]);
  expect(call.nativeReconnectContext().liveSessionState?.inFlightHandoffs).toHaveLength(1);

  let resolveOldRead!: (state: VoiceCallLiveSessionState) => void;
  const oldRead = new Promise<VoiceCallLiveSessionState>((resolve) => { resolveOldRead = resolve; });
  h.readLiveStateImpl = () => oldRead;
  const staleLookup = call.getChatState(4);
  h.readLiveStateImpl = async () => h.liveState;
  expect((await call.getChatState(4)).session?.phase).toBe('running');
  resolveOldRead({ phase: 'idle', activeTurnRunning: false, queue: [] });
  expect((await staleLookup).session?.phase).toBe('running');

  runningTasks = [];
  listTasks.mockImplementationOnce(() => new Promise(() => undefined));
  h.readLiveStateImpl = () => new Promise<VoiceCallLiveSessionState | null>(() => undefined);
  const readsBefore = listTasks.mock.calls.length;
  for (const listener of h.activityListeners) {
    listener({ sessionId: 'sess-other', previous: { phase: 'running', attention: false }, current: null });
    listener({ sessionId: 'sess-other-2', previous: { phase: 'running', attention: false }, current: null });
  }
  await vi.advanceTimersByTimeAsync(1_000);
  expect(listTasks).toHaveBeenCalledTimes(readsBefore);
  await vi.advanceTimersByTimeAsync(5_700);
  expect(listTasks).toHaveBeenCalledTimes(readsBefore + 1);
  expect(syncUpdates.at(-1)?.activeTasksUpdate?.changedToEmpty).not.toBe(true);

  h.readLiveStateImpl = async () => null;
  acceptSync = false;
  await messageStore.createMessage('main', { clientId: 'sync-declined', role: 'user', content: '等一下' });
  await vi.advanceTimersByTimeAsync(200);
  expect(listTasks).toHaveBeenCalledTimes(readsBefore + 2);
  expect(syncUpdates.at(-1)?.activeTasksUpdate?.changedToEmpty).not.toBe(true);

  acceptSync = true;
  await messageStore.createMessage('main', { clientId: 'sync-accepted', role: 'user', content: '继续' });
  await vi.advanceTimersByTimeAsync(200);
  expect(listTasks).toHaveBeenCalledTimes(readsBefore + 3);
  const lastSync = syncUpdates.at(-1);
  expect(lastSync?.state?.currentActionSummary).toBe('正在排查');
  expect(lastSync?.activeTasksUpdate).toEqual({
    count: 0,
    summary: '',
    changedToEmpty: true,
  });
  expect(call.nativeReconnectContext().activeTasks).toBeUndefined();

  h.readLiveStateImpl = null;
  await messageStore.createMessage('main', {
    clientId: 'a-inflight-done',
    role: 'assistant',
    content: '线上日志已查完。',
    agentMeta: { replyToClientId: 'voice-task:call-sync-receipt:u-inflight', turnCompleted: true },
  });
  await vi.advanceTimersByTimeAsync(700);
  expect(call.nativeReconnectContext().liveSessionState?.inFlightHandoffs).toBeUndefined();

  call.nativeTurn('u-replayed', 'user', '待重放的用户发言', true);
  expect(call.hasCompletedNativeUserTurn('u-replayed')).toBe(true);
  expect(
    call.nativeReconnectContext({ excludeTurnId: 'u-replayed' }).callResumeTurns?.map((t) => t.content),
  ).not.toContain('待重放的用户发言');
  expect(
    call.nativeReconnectContext().callResumeTurns?.map((t) => t.content),
  ).toContain('待重放的用户发言');
  call.beginNativeTurn('u-replayed', 'user');
  expect(call.sidecarUserTurn('asr-after-replay', '重连后的下一句')).toBe(true);
  expect(
    call.nativeReconnectContext().callResumeTurns?.map((t) => t.content),
  ).toContain('重连后的下一句');
});

function insertBulkMessages(
  rows: ReadonlyArray<{
    id: string;
    clientId: string;
    role: string;
    content: string;
    agentMeta?: Record<string, unknown> | null;
    rewindAt?: number | null;
  }>,
): void {
  const stmt = h.sqlite!.prepare(
    'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const baseTime = Date.now();
  const tx = h.sqlite!.transaction((items: typeof rows) => {
    items.forEach((item, index) => {
      stmt.run(
        item.id,
        item.clientId,
        'main',
        item.role,
        item.content,
        item.agentMeta ? JSON.stringify(item.agentMeta) : null,
        baseTime + index,
        item.rewindAt ?? null,
      );
    });
  });
  tx(rows);
}

it.each([
  { mode: 'speech' as const, toolMessageCount: 220 },
  { mode: 'speech' as const, toolMessageCount: 600 },
  { mode: 'realtime' as const, toolMessageCount: 220 },
  { mode: 'realtime' as const, toolMessageCount: 600 },
])(
  'delivers final handoff reply in $mode mode after $toolMessageCount tool messages',
  async ({ mode, toolMessageCount }) => {
    const delivered: Array<[string, string]> = [];
    const call = new CompanionCallDialogue({
      callId: `call-${mode}-${toolMessageCount}`,
      botId: 'bot',
      sessionId: 'main',
      mode,
      emit: h.emit,
      ...(mode === 'realtime'
        ? { nativeResult: (taskId: string, text: string) => delivered.push([taskId, text]) }
        : {}),
    });
    calls.push(call);
    await call.start();

    let taskId = '';
    if (mode === 'speech') {
      await call.submit('input', '整理所有模块并给出总结。', true);
      taskId = h.dispatch.mock.calls[0][0].clientId;
    } else {
      call.nativeTurn('u1', 'user', '整理所有模块并给出总结。', true);
      expect(await call.nativeHandoff('u1', '整理模块')).toBe(true);
      taskId = h.dispatch.mock.calls[0][0].clientId;
    }

    await messageStore.createMessage('main', {
      clientId: taskId,
      role: 'user',
      content: '整理所有模块并给出总结。',
    });

    const pairCount = Math.floor(toolMessageCount / 2);
    const bulk: Array<{
      id: string;
      clientId: string;
      role: string;
      content: string;
      agentMeta: Record<string, unknown>;
      rewindAt?: number | null;
    }> = [];
    for (let i = 0; i < pairCount; i += 1) {
      bulk.push({
        id: `tu-${mode}-${toolMessageCount}-${i}`,
        clientId: `tu-${mode}-${toolMessageCount}-${i}`,
        role: 'tool_use',
        content: JSON.stringify({ toolName: 'Read', input: { file_path: `file-${i}.ts` } }),
        agentMeta: { replyToClientId: taskId },
      });
      bulk.push({
        id: `tr-${mode}-${toolMessageCount}-${i}`,
        clientId: `tr-${mode}-${toolMessageCount}-${i}`,
        role: 'tool_result',
        content: `content-${i}`,
        agentMeta: { replyToClientId: taskId },
      });
    }
    bulk.push({
      id: `rewound-final-${mode}-${toolMessageCount}`,
      clientId: `rewound-final-${mode}-${toolMessageCount}`,
      role: 'assistant',
      content: '已撤回的旧结论',
      agentMeta: { replyToClientId: taskId, assistantPhase: 'final_answer', turnCompleted: true },
      rewindAt: Date.now(),
    });
    insertBulkMessages(bulk);

    const finalText = `已完成全部 ${pairCount} 次检查并输出结论。`;
    h.generate.mockResolvedValue({ ok: true, text: JSON.stringify({ say: finalText }) });
    await messageStore.createMessage('main', {
      clientId: `final-${mode}-${toolMessageCount}`,
      role: 'assistant',
      content: finalText,
      agentMeta: { replyToClientId: taskId, assistantPhase: 'final_answer', turnCompleted: true },
    });

    await vi.advanceTimersByTimeAsync(700);

    if (mode === 'realtime') {
      expect(delivered).toEqual([[taskId, finalText]]);
    } else {
      const row = h.sqlite!
        .prepare('SELECT agent_meta FROM messages WHERE client_id = ?')
        .get(`voice-call:call-${mode}-${toolMessageCount}`) as { agent_meta: string } | undefined;
      expect(row && JSON.parse(row.agent_meta).voiceCall.handoffs).toEqual([
        expect.objectContaining({ id: taskId, state: 'completed', result: finalText }),
      ]);
      expect(h.generate).toHaveBeenCalledOnce();
    }
  },
);

it('delivers error termination and latest progress hints beyond 200 tool messages', async () => {
  let clock = 10_000;
  const progressEvents: Array<{ taskId: string; elapsedSec: number; summary: string }> = [];
  const delivered: Array<[string, string]> = [];
  const call = new CompanionCallDialogue({
    callId: 'call-long-progress-error',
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
    nativeResult: (taskId, text) => delivered.push([taskId, text]),
  });
  calls.push(call);
  await call.start();

  call.nativeTurn('u1', 'user', '把整个仓库查一遍再跑测试', true);
  expect(await call.nativeHandoff('u1', '排查并运行测试')).toBe(true);
  const taskId = h.dispatch.mock.calls[0][0].clientId;
  await messageStore.createMessage('main', {
    clientId: taskId,
    role: 'user',
    content: '把整个仓库查一遍再跑测试',
  });

  const bulk: Array<{
    id: string;
    clientId: string;
    role: string;
    content: string;
    agentMeta: Record<string, unknown>;
  }> = [];
  for (let i = 0; i < 119; i += 1) {
    bulk.push({
      id: `prog-tu-${i}`,
      clientId: `prog-tu-${i}`,
      role: 'tool_use',
      content: JSON.stringify({ toolName: 'Read', input: { file_path: `src/f-${i}.ts` } }),
      agentMeta: { replyToClientId: taskId },
    });
    bulk.push({
      id: `prog-tr-${i}`,
      clientId: `prog-tr-${i}`,
      role: 'tool_result',
      content: `ok-${i}`,
      agentMeta: { replyToClientId: taskId },
    });
  }
  bulk.push({
    id: 'prog-tu-latest',
    clientId: 'prog-tu-latest',
    role: 'tool_use',
    content: JSON.stringify({ toolName: 'Bash', input: { command: 'pnpm vitest run' } }),
    agentMeta: { replyToClientId: taskId },
  });
  bulk.push({
    id: 'prog-tr-latest',
    clientId: 'prog-tr-latest',
    role: 'tool_result',
    content: 'running',
    agentMeta: { replyToClientId: taskId },
  });
  insertBulkMessages(bulk);

  clock = 35_000;
  await vi.advanceTimersByTimeAsync(700);
  expect(progressEvents).toEqual([
    { taskId, elapsedSec: 25, summary: '正在运行测试验证改动' },
  ]);
  expect(delivered).toEqual([]);

  await messageStore.createMessage('main', {
    clientId: 'err-after-240-tools',
    role: 'error',
    content: JSON.stringify({ status: 429, message: 'Too many requests' }),
    agentMeta: { replyToClientId: taskId },
  });
  await vi.advanceTimersByTimeAsync(200);
  expect(delivered).toHaveLength(1);
  expect(delivered[0]![0]).toBe(taskId);
  expect(JSON.parse(delivered[0]![1])).toMatchObject({
    status: 'failed',
    errorKind: 'rate_limited',
    retryable: true,
  });
});

it('paginates beyond 200 outcome rows, respects autoResume superseding, and handles missing anchors', async () => {
  const delivered: Array<[string, string]> = [];
  const call = new CompanionCallDialogue({
    callId: 'call-paginated-outcomes',
    botId: 'bot',
    sessionId: 'main',
    mode: 'realtime',
    emit: h.emit,
    nativeResult: (taskId, text) => delivered.push([taskId, text]),
  });
  calls.push(call);
  await call.start();

  call.nativeTurn('u-missing', 'user', '先排队等待落库的任务', true);
  expect(await call.nativeHandoff('u-missing', '排队任务')).toBe(true);
  const missingTaskId = h.dispatch.mock.calls[0][0].clientId;
  await vi.advanceTimersByTimeAsync(650);
  expect(delivered).toEqual([]);

  call.nativeTurn('u-main', 'user', '长任务继续跑', true);
  expect(await call.nativeHandoff('u-main', '长任务')).toBe(true);
  const taskId = h.dispatch.mock.calls[1][0].clientId;
  await messageStore.createMessage('main', {
    clientId: taskId,
    role: 'user',
    content: '长任务继续跑',
  });

  const bulk: Array<{
    id: string;
    clientId: string;
    role: string;
    content: string;
    agentMeta?: Record<string, unknown> | null;
  }> = [
    {
      id: 'superseded-err',
      clientId: 'superseded-err',
      role: 'error',
      content: 'upstream reset',
      agentMeta: { replyToClientId: taskId },
    },
  ];
  for (let i = 0; i < 110; i += 1) {
    bulk.push({
      id: `other-u-${i}`,
      clientId: `other-u-${i}`,
      role: 'user',
      content: `无关消息 ${i}`,
    });
    bulk.push({
      id: `other-a-${i}`,
      clientId: `other-a-${i}`,
      role: 'assistant',
      content: `无关回复 ${i}`,
      agentMeta: { replyToClientId: `other-u-${i}`, turnCompleted: true },
    });
  }
  bulk.push({
    id: 'linked-resume',
    clientId: 'linked-resume',
    role: 'user',
    content: '[UI_ACTION_TRIGGER] continue',
    agentMeta: {
      autoResume: true,
      recoveryCheckpoint: {
        version: 1,
        source: 'automatic',
        mode: 'fast',
        attempt: 1,
        failedUserClientId: taskId,
        rootUserClientId: taskId,
        contextTokens: 0,
        contextWindow: 128_000,
        contextRatio: null,
        progressCount: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        recentProgress: [],
      },
    },
  });
  insertBulkMessages(bulk);

  await vi.advanceTimersByTimeAsync(700);
  expect(delivered).toEqual([]);

  await messageStore.createMessage('main', {
    clientId: 'final-after-pagination',
    role: 'assistant',
    content: '跨越 220 条其他消息后依然成功送达。',
    agentMeta: {
      replyToClientId: 'linked-resume',
      assistantPhase: 'final_answer',
      turnCompleted: true,
    },
  });
  await vi.advanceTimersByTimeAsync(200);
  expect(delivered).toEqual([[taskId, '跨越 220 条其他消息后依然成功送达。']]);
  expect(missingTaskId).not.toBe(taskId);
});

it('handles untagged fallback progress and in-place turnCompleted updates beyond 200 tool messages', async () => {
  let clock = 10_000;
  const progressEvents: Array<{ taskId: string; elapsedSec: number; summary: string }> = [];
  const delivered: Array<[string, string]> = [];
  const call = new CompanionCallDialogue({
    callId: 'call-fallback-inplace',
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
    nativeResult: (taskId, text) => delivered.push([taskId, text]),
  });
  calls.push(call);
  await call.start();

  call.nativeTurn('u1', 'user', '构建并检查结果', true);
  expect(await call.nativeHandoff('u1', '构建检查')).toBe(true);
  const taskId = h.dispatch.mock.calls[0][0].clientId;
  await messageStore.createMessage('main', {
    clientId: taskId,
    role: 'user',
    content: '构建并检查结果',
  });

  const bulk: Array<{
    id: string;
    clientId: string;
    role: string;
    content: string;
    agentMeta?: Record<string, unknown> | null;
  }> = [];
  for (let i = 0; i < 109; i += 1) {
    bulk.push({
      id: `fb-tu-${i}`,
      clientId: `fb-tu-${i}`,
      role: 'tool_use',
      content: JSON.stringify({ toolName: 'Read', input: { file_path: `a-${i}.ts` } }),
    });
    bulk.push({
      id: `fb-tr-${i}`,
      clientId: `fb-tr-${i}`,
      role: 'tool_result',
      content: `r-${i}`,
    });
  }
  bulk.push({
    id: 'fb-tu-build',
    clientId: 'fb-tu-build',
    role: 'tool_use',
    content: JSON.stringify({ toolName: 'Bash', input: { command: 'pnpm build' } }),
  });
  bulk.push({
    id: 'fb-tr-build',
    clientId: 'fb-tr-build',
    role: 'tool_result',
    content: 'building',
  });
  bulk.push({
    id: 'fb-streaming-final',
    clientId: 'fb-streaming-final',
    role: 'assistant',
    content: '构建完成，全部检查通过。',
    agentMeta: { assistantPhase: 'final_answer', turnCompleted: false },
  });
  insertBulkMessages(bulk);

  clock = 35_000;
  await vi.advanceTimersByTimeAsync(700);
  expect(progressEvents).toEqual([
    { taskId, elapsedSec: 25, summary: '构建完成，全部检查通过。（正在执行类型检查和构建）' },
  ]);
  expect(delivered).toEqual([]);

  h.sqlite!
    .prepare(`UPDATE messages SET agent_meta = ? WHERE session_id = 'main' AND client_id = 'fb-streaming-final'`)
    .run(JSON.stringify({ assistantPhase: 'final_answer', turnCompleted: true }));
  await vi.advanceTimersByTimeAsync(700);
  expect(delivered).toEqual([[taskId, '构建完成，全部检查通过。']]);
});

it('ignores malformed agent_meta rows when querying progress and delivering final replies', async () => {
  h.sqlite!.exec(`
    CREATE INDEX idx_messages_session_visible
      ON messages (session_id, created_at)
      WHERE role IN ('user', 'assistant') AND rewind_at IS NULL;
  `);

  let clock = 10_000;
  const progressEvents: Array<{ taskId: string; elapsedSec: number; summary: string }> = [];
  const delivered: Array<[string, string]> = [];
  const call = new CompanionCallDialogue({
    callId: 'call-malformed-meta',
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
    nativeResult: (taskId, text) => delivered.push([taskId, text]),
  });
  calls.push(call);
  await call.start();

  call.nativeTurn('u-linked', 'user', '运行测试并汇报', true);
  expect(await call.nativeHandoff('u-linked', '运行测试')).toBe(true);
  const linkedTaskId = h.dispatch.mock.calls[0][0].clientId;
  await messageStore.createMessage('main', {
    clientId: linkedTaskId,
    role: 'user',
    content: '运行测试并汇报',
  });

  h.sqlite!
    .prepare(
      'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
    )
    .run(
      'malformed-assistant-1',
      'malformed-assistant-1',
      'main',
      'assistant',
      '损坏元数据消息',
      '{malformed-json',
      Date.now(),
    );
  await messageStore.createMessage('main', {
    clientId: 'linked-tu-after-malformed',
    role: 'tool_use',
    content: JSON.stringify({ toolName: 'Bash', input: { command: 'pnpm vitest run' } }),
    agentMeta: { replyToClientId: linkedTaskId },
  });

  clock = 35_000;
  await vi.advanceTimersByTimeAsync(700);
  expect(progressEvents).toEqual([
    { taskId: linkedTaskId, elapsedSec: 25, summary: '正在运行测试验证改动' },
  ]);
  expect(h.warn).not.toHaveBeenCalledWith(
    'call result observation failed',
    expect.anything(),
  );

  await messageStore.createMessage('main', {
    clientId: 'linked-final-after-malformed',
    role: 'assistant',
    content: '测试已全部通过。',
    agentMeta: {
      replyToClientId: linkedTaskId,
      assistantPhase: 'final_answer',
      turnCompleted: true,
    },
  });
  await vi.advanceTimersByTimeAsync(200);
  expect(delivered).toEqual([[linkedTaskId, '测试已全部通过。']]);

  clock = 100_000;
  call.nativeTurn('u-fallback', 'user', '构建项目并回报', true);
  expect(await call.nativeHandoff('u-fallback', '构建项目')).toBe(true);
  const fallbackTaskId = h.dispatch.mock.calls[1][0].clientId;
  await messageStore.createMessage('main', {
    clientId: fallbackTaskId,
    role: 'user',
    content: '构建项目并回报',
  });
  h.sqlite!
    .prepare(
      'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
    )
    .run(
      'malformed-assistant-2',
      'malformed-assistant-2',
      'main',
      'assistant',
      '正在准备构建',
      '{broken-json',
      Date.now(),
    );
  await messageStore.createMessage('main', {
    clientId: 'fallback-tu-after-malformed',
    role: 'tool_use',
    content: JSON.stringify({ toolName: 'Bash', input: { command: 'pnpm build' } }),
  });

  clock = 125_000;
  await vi.advanceTimersByTimeAsync(700);
  expect(progressEvents.at(-1)).toEqual({
    taskId: fallbackTaskId,
    elapsedSec: 25,
    summary: '正在准备构建（正在执行类型检查和构建）',
  });
});

it('retains current and root handoff IDs when a steered turn exceeds 50 linked IDs', async () => {
  let clock = 10_000;
  const progressEvents: Array<{ taskId: string; elapsedSec: number; summary: string }> = [];
  const call = new CompanionCallDialogue({
    callId: 'call-many-steers',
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

  h.dispatchWithReceipt = async (input) => ({
    ok: true,
    delivery: 'started',
    activeTurnRunning: true,
    canSteer: true,
    queuedMessageId: input.clientId,
  });
  call.nativeTurn('u-steer-0', 'user', '开始排查', true);
  expect((await call.nativeHandoffWithReceipt('u-steer-0', '', '开始排查')).accepted).toBe(true);
  const rootTaskId = 'voice-task:call-many-steers:u-steer-0';

  h.dispatchWithReceipt = async () => ({
    ok: true,
    delivery: 'steered',
    activeTurnRunning: true,
    canSteer: true,
    activeTurnClientId: rootTaskId,
  });
  for (let i = 1; i <= 51; i += 1) {
    const turnId = `u-steer-${i}`;
    call.nativeTurn(turnId, 'user', `补充要求 ${i}`, true);
    expect((await call.nativeHandoffWithReceipt(turnId, '', `补充要求 ${i}`, 'steer')).accepted).toBe(true);
  }
  const latestTaskId = 'voice-task:call-many-steers:u-steer-51';
  const previousTaskId = 'voice-task:call-many-steers:u-steer-50';

  await messageStore.createMessage('main', {
    clientId: latestTaskId,
    role: 'user',
    content: '补充要求 51',
  });
  insertBulkMessages([
    {
      id: 'steer-many-old-tu',
      clientId: 'steer-many-old-tu',
      role: 'tool_use',
      content: JSON.stringify({ toolName: 'Read', input: { file_path: 'old.ts' } }),
      agentMeta: { replyToClientId: previousTaskId },
    },
    {
      id: 'steer-many-root-tu',
      clientId: 'steer-many-root-tu',
      role: 'tool_use',
      content: JSON.stringify({ toolName: 'Bash', input: { command: 'pnpm build' } }),
      agentMeta: { replyToClientId: rootTaskId },
    },
    {
      id: 'steer-many-latest-tu',
      clientId: 'steer-many-latest-tu',
      role: 'tool_use',
      content: JSON.stringify({ toolName: 'Bash', input: { command: 'pnpm vitest run' } }),
      agentMeta: { replyToClientId: latestTaskId },
    },
  ]);

  clock = 35_000;
  await vi.advanceTimersByTimeAsync(700);
  expect(progressEvents).toEqual([
    { taskId: latestTaskId, elapsedSec: 25, summary: '正在运行测试验证改动' },
  ]);

  await messageStore.createMessage('main', {
    clientId: 'steer-many-root-later-tu',
    role: 'tool_use',
    content: JSON.stringify({ toolName: 'Bash', input: { command: 'pnpm build' } }),
    agentMeta: { replyToClientId: rootTaskId },
  });
  clock = 100_000;
  await vi.advanceTimersByTimeAsync(700);
  expect(progressEvents.at(-1)).toEqual({
    taskId: latestTaskId,
    elapsedSec: 90,
    summary: '正在执行类型检查和构建',
  });
});

it('dispatches two distinct native handoffs from one turn with separate receipts and settles both results', async () => {
  const results: Array<{ taskId: string; text: string }> = [];
  const call = new CompanionCallDialogue({
    callId: 'call-multi',
    botId: 'bot',
    sessionId: 'main',
    emit: h.emit,
    nativeResult: (taskId, text) => results.push({ taskId, text }),
  });
  calls.push(call);
  await call.start();

  const dispatched: VoiceTaskDispatchInput[] = [];
  h.dispatchWithReceipt = async (input) => {
    dispatched.push(input);
    if (dispatched.length === 1) {
      return {
        ok: true,
        delivery: 'started',
        activeTurnRunning: true,
        canSteer: true,
        queuedMessageId: input.clientId,
      };
    }
    return {
      ok: true,
      delivery: 'queued',
      queuedMessageId: input.clientId,
      queuePosition: dispatched.length - 2,
      activeTurnRunning: true,
      canSteer: true,
    };
  };

  call.nativeTurn('u1', 'user', '查一下明天的天气，再给小王发消息说会议改到三点', true);
  const [r1, r2, r2Dup] = await Promise.all([
    call.nativeHandoffWithReceipt('u1', '', '查一下明天的天气'),
    call.nativeHandoffWithReceipt('u1', '', '给小王发消息说会议改到三点'),
    call.nativeHandoffWithReceipt('u1', '重复线索', '给小王发消息说会议改到三点'),
  ]);

  expect(dispatched).toHaveLength(2);
  expect(dispatched.map((item) => ({ clientId: item.clientId, persistedContent: item.persistedContent }))).toEqual([
    { clientId: 'voice-task:call-multi:u1', persistedContent: '查一下明天的天气' },
    { clientId: 'voice-task:call-multi:2:u1', persistedContent: '给小王发消息说会议改到三点' },
  ]);
  for (const item of dispatched) {
    expect(
      isVoiceCallTaskMessage(item.clientId, item.targetSessionId, item.persistedContent, {
        kind: item.autoReviewUserText.kind,
        request: {
          ...item.autoReviewUserText.request,
          userText: item.persistedContent,
        },
      }),
    ).toBe(true);
  }
  expect(r1).toEqual(
    expect.objectContaining({
      accepted: true,
      delivery: 'started',
      taskId: 'voice-task:call-multi:u1',
    }),
  );
  expect(r2).toEqual(
    expect.objectContaining({
      accepted: true,
      delivery: 'queued',
      taskId: 'voice-task:call-multi:2:u1',
      queuedMessageId: 'voice-task:call-multi:2:u1',
      queuePosition: 0,
    }),
  );
  expect(r2Dup).toEqual(r2);

  await messageStore.createMessage('main', {
    clientId: 'voice-task:call-multi:u1',
    role: 'user',
    content: '查一下明天的天气',
  });
  await messageStore.createMessage('main', {
    clientId: 'a-weather',
    role: 'assistant',
    content: '明天北京晴，22度。',
    agentMeta: { replyToClientId: 'voice-task:call-multi:u1', turnCompleted: true },
  });
  await messageStore.createMessage('main', {
    clientId: 'voice-task:call-multi:2:u1',
    role: 'user',
    content: '给小王发消息说会议改到三点',
  });
  await messageStore.createMessage('main', {
    clientId: 'a-message',
    role: 'assistant',
    content: '已通知小王会议改到下午三点。',
    agentMeta: { replyToClientId: 'voice-task:call-multi:2:u1', turnCompleted: true },
  });
  await vi.advanceTimersByTimeAsync(200);

  expect(results).toEqual([
    { taskId: 'voice-task:call-multi:u1', text: '明天北京晴，22度。' },
    { taskId: 'voice-task:call-multi:2:u1', text: '已通知小王会议改到下午三点。' },
  ]);
});

it('tracks independent progress and final results beyond 200 tool messages for two handoffs from one turn', async () => {
  let clock = 10_000;
  const progressEvents: Array<{ taskId: string; elapsedSec: number; summary: string }> = [];
  const results: Array<{ taskId: string; text: string }> = [];
  const call = new CompanionCallDialogue({
    callId: 'call-multi-long',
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
    nativeResult: (taskId, text) => results.push({ taskId, text }),
  });
  calls.push(call);
  await call.start();

  let dispatchedCount = 0;
  h.dispatchWithReceipt = async (input) => {
    dispatchedCount += 1;
    if (dispatchedCount === 1) {
      return {
        ok: true,
        delivery: 'started',
        activeTurnRunning: true,
        canSteer: true,
        queuedMessageId: input.clientId,
      };
    }
    return {
      ok: true,
      delivery: 'queued',
      queuedMessageId: input.clientId,
      queuePosition: 0,
      activeTurnRunning: true,
      canSteer: true,
    };
  };

  call.nativeTurn('u1', 'user', '先跑测试，再构建并打包', true);
  const [r1, r2] = await Promise.all([
    call.nativeHandoffWithReceipt('u1', '', '先跑测试'),
    call.nativeHandoffWithReceipt('u1', '', '再构建并打包'),
  ]);
  expect(r1.taskId).toBe('voice-task:call-multi-long:u1');
  expect(r2.taskId).toBe('voice-task:call-multi-long:2:u1');
  const task1Id = r1.taskId!;
  const task2Id = r2.taskId!;

  await messageStore.createMessage('main', {
    clientId: task1Id,
    role: 'user',
    content: '先跑测试',
  });
  const task1Tools: Array<{
    id: string;
    clientId: string;
    role: string;
    content: string;
    agentMeta: Record<string, unknown>;
  }> = [];
  for (let i = 0; i < 109; i += 1) {
    task1Tools.push({
      id: `m1-tu-${i}`,
      clientId: `m1-tu-${i}`,
      role: 'tool_use',
      content: JSON.stringify({ toolName: 'Read', input: { file_path: `m1-${i}.ts` } }),
      agentMeta: { replyToClientId: task1Id },
    });
    task1Tools.push({
      id: `m1-tr-${i}`,
      clientId: `m1-tr-${i}`,
      role: 'tool_result',
      content: `ok-${i}`,
      agentMeta: { replyToClientId: task1Id },
    });
  }
  task1Tools.push({
    id: 'm1-tu-latest',
    clientId: 'm1-tu-latest',
    role: 'tool_use',
    content: JSON.stringify({ toolName: 'Bash', input: { command: 'pnpm vitest run' } }),
    agentMeta: { replyToClientId: task1Id },
  });
  task1Tools.push({
    id: 'm1-tr-latest',
    clientId: 'm1-tr-latest',
    role: 'tool_result',
    content: 'running',
    agentMeta: { replyToClientId: task1Id },
  });
  insertBulkMessages(task1Tools);

  clock = 35_000;
  await vi.advanceTimersByTimeAsync(700);
  expect(progressEvents).toEqual([
    { taskId: task1Id, elapsedSec: 25, summary: '正在运行测试验证改动' },
  ]);
  expect(results).toEqual([]);

  await messageStore.createMessage('main', {
    clientId: task2Id,
    role: 'user',
    content: '再构建并打包',
  });
  const task2Tools: Array<{
    id: string;
    clientId: string;
    role: string;
    content: string;
    agentMeta: Record<string, unknown>;
  }> = [];
  for (let i = 0; i < 109; i += 1) {
    task2Tools.push({
      id: `m2-tu-${i}`,
      clientId: `m2-tu-${i}`,
      role: 'tool_use',
      content: JSON.stringify({ toolName: 'Read', input: { file_path: `m2-${i}.ts` } }),
      agentMeta: { replyToClientId: task2Id },
    });
    task2Tools.push({
      id: `m2-tr-${i}`,
      clientId: `m2-tr-${i}`,
      role: 'tool_result',
      content: `ok-${i}`,
      agentMeta: { replyToClientId: task2Id },
    });
  }
  task2Tools.push({
    id: 'm2-tu-latest',
    clientId: 'm2-tu-latest',
    role: 'tool_use',
    content: JSON.stringify({ toolName: 'Bash', input: { command: 'pnpm build' } }),
    agentMeta: { replyToClientId: task2Id },
  });
  task2Tools.push({
    id: 'm2-tr-latest',
    clientId: 'm2-tr-latest',
    role: 'tool_result',
    content: 'building',
    agentMeta: { replyToClientId: task2Id },
  });
  insertBulkMessages(task2Tools);

  clock = 40_000;
  await vi.advanceTimersByTimeAsync(700);
  expect(progressEvents).toEqual([
    { taskId: task1Id, elapsedSec: 25, summary: '正在运行测试验证改动' },
    { taskId: task2Id, elapsedSec: 30, summary: '正在执行类型检查和构建' },
  ]);

  await messageStore.createMessage('main', {
    clientId: 'm1-final',
    role: 'assistant',
    content: '测试已全部通过。',
    agentMeta: { replyToClientId: task1Id, assistantPhase: 'final_answer', turnCompleted: true },
  });
  await vi.advanceTimersByTimeAsync(200);
  expect(results).toEqual([{ taskId: task1Id, text: '测试已全部通过。' }]);

  await messageStore.createMessage('main', {
    clientId: 'm2-final',
    role: 'assistant',
    content: '构建打包已完成。',
    agentMeta: { replyToClientId: task2Id, assistantPhase: 'final_answer', turnCompleted: true },
  });
  await vi.advanceTimersByTimeAsync(200);
  expect(results).toEqual([
    { taskId: task1Id, text: '测试已全部通过。' },
    { taskId: task2Id, text: '构建打包已完成。' },
  ]);

  await vi.advanceTimersByTimeAsync(2_000);
  expect(results).toHaveLength(2);
});
