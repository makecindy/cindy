import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError, DL_HISTORY_MESSAGES_CHANNEL, DL_SESSION_HANDOFF_CHANNEL } from '@cindy/device-link';

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: state.db }) }));
vi.mock('../../maker-host/active-catalog.js', () => ({ getActiveCatalog: () => null }));
vi.mock('../../maker-host/bot-model-chain-settings-store.js', () => ({ readEffectiveBotModelChain: () => null }));
vi.mock('../../maker-host/model-context-settings.js', () => ({ resolveConfiguredContextWindow: () => null }));
vi.mock('../../maker-ipc/contextOverflowRollover.js', () => ({ lookupVerifiedContextWindow: () => null }));
vi.mock('../../maker-ipc/sessionRuntimeControl.js', () => ({ getSessionRuntimeControlSnapshot: () => ({ visitedRoutes: [] }) }));
vi.mock('../../maker-ipc/orcaTurnErrorQuery.js', () => ({ readLatestWorkerTurnError: async () => null }));
vi.mock('../../maker-ipc/sessionLastExchange.js', () => ({ lastExchange: () => ({}), readSessionLastExchange: async () => ({}) }));
vi.mock('../remoteChatHistory.js', () => ({ readChatHistoryMessages: async () => ({ ok: false }) }));
vi.mock('../../maker-ipc/remoteTaskActionReceipt.js', () => ({}));
vi.mock('../../maker-ipc/taskActionAuthorization.js', () => ({}));

import { readLatestSessionTerminal } from '../../localDb/sessionTerminal.js';
import { createSessionActivityReader } from '../../maker-ipc/sessionActivityReader.js';
import { createRemoteSessionControl } from '../sessionControlRemote.js';
import { createTaskDigestReader } from '../taskDigest.js';
import { createDesktopTaskDigestDeps } from '../taskDigestHost.js';
import type { WatchedSession } from '../../../shared/botAutonomy.js';
import { XdtHelperToolRegistry } from '../../../../../../packages/lizi-mcps/src/lizi_xdtHelperToolRegistry.js';
import { registerGetTaskDigestTool } from '../../../../../../packages/lizi-mcps/src/xdt-helper/get_task_digest.js';

const LIST = 'maker:list-active';
const EMPTY = { format: 'active-sessions-v2', sessions: [] };
const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

type Message = readonly [role: string, createdAt: number, content?: string];
function setup(options: {
  list?: unknown;
  queued?: number;
  shared?: boolean;
  paused?: boolean;
  watched?: boolean;
  clearedAt?: number;
  runtime?: Record<string, unknown>;
  messages?: readonly Message[];
  startedAt?: number;
  endedAt?: number;
  turnRunning?: boolean;
  supported?: boolean;
  controlError?: string;
}) {
  const sqlite = new Database(':memory:');
  databases.push(sqlite);
  sqlite.exec('CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER)');
  for (const [role, at, content = '{}'] of options.messages ?? [['user', 100], ['error', 105]]) {
    sqlite.prepare('INSERT INTO messages VALUES (?, ?, ?, NULL, ?, NULL)').run('task', role, content, at);
  }
  state.db = drizzle(sqlite);
  const startedAt = options.startedAt ?? 100;
  const endedAt = options.endedAt ?? 110;
  const activity = createSessionActivityReader({
    getLiveSnapshot: () => null,
    getPersistedFacts: async () => ({ status: 'active', title: 'synthetic', startedAt, endedAt, clearedAt: null }),
    getLatestTerminal: readLatestSessionTerminal,
    isTurnRunning: () => options.turnRunning === true,
  });
  const calls: string[] = [];
  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
    const action = (args[0] as { action?: string } | undefined)?.action;
    calls.push(channel === DL_SESSION_HANDOFF_CHANNEL ? String(action) : channel);
    if (channel === LIST) {
      if (options.list instanceof Error) throw options.list;
      return (options.list ?? { ok: true, result: null }) as never;
    }
    if (channel === DL_SESSION_HANDOFF_CHANNEL) {
      if (options.controlError) return { ok: false, error: { code: options.controlError, message: 'synthetic' } } as never;
      if (action === 'task-action-capability') return { ok: true as const, result: options.supported === false ? {} : { sessionControlVersion: 1 } };
      return { ok: true as const, result: { ok: true, runtime: options.runtime ?? await activity('task') } };
    }
    return { ok: true as const, result:
      channel === 'local-db:sessions:get' ? { title: 'synthetic', status: 'active', source: options.shared ? 'shared' : 'desktop', agentKind: 'codex', model: 'm', activeTurnStartedAt: startedAt, lastTurnEndedAt: endedAt, clearedAt: options.clearedAt ?? null }
        : channel === 'maker:input:get-projection' ? { queuedCount: options.queued ?? 1, queuePaused: options.paused === true } : [] };
  });
  const control = createRemoteSessionControl({ captureAccess: () => () => {}, resolveSender: async () => { throw new Error('unexpected sender'); }, invoke });
  const deps = createDesktopTaskDigestDeps({
    invokeRemote: invoke,
    getSessionRuntime: async () => ({ ok: false }),
    listSessionQueuedCounts: async () => ({ ok: false }),
    readSessionPrStatuses: async () => [],
    readRemoteRuntime: (deviceId, sessionId) => control.getSessionRuntime(deviceId, sessionId),
  });
  if (options.watched) deps.watched = () => ({ sessionId: 'task', phase: 'idle', phaseSince: 100, title: 'synthetic' }) as WatchedSession;
  const read = createTaskDigestReader(deps);
  return {
    calls,
    async digest(callerSessionId: string | null = 'caller') {
      const registry = new XdtHelperToolRegistry();
      const unexpected = async (): Promise<never> => { throw new Error('History calls are not expected'); };
      registerGetTaskDigestTool(registry, {
        history: {
          listWorkdirs: unexpected, listSessions: unexpected, getMessages: unexpected, searchChatHistory: unexpected,
          taskDigest: args => read({ sessionId: args.sessionId, ...(callerSessionId ? { callerSessionId } : {}) }),
          resolveSessionScope: async () => ({ ok: true, sessionIds: ['peer::task'] }),
        },
        getSessionContext: () => ({ sessionId: 'caller', agentKind: 'codex', workingDir: '/synthetic' }),
      });
      const block = (await registry.call('get_task_digest', { session_id: 'peer::task' })).content[0];
      if (block.type !== 'text') throw new Error('Expected digest JSON');
      return JSON.parse(block.text) as Record<string, unknown>;
    },
  };
}
const rejected = (code: string, message = 'synthetic') => ({ ok: false, error: { code, message } });
const BASE = ['local-db:sessions:get', LIST, 'git-context:pr-refs:list', 'maker:input:get-projection'];
const QUEUED = [...BASE, 'task-action-capability', 'get-runtime'];
const timeout = () => rejected('INVOKE_TIMEOUT');

describe('get_task_digest when the remote active list cannot be read', () => {
  it.each([
    ['thrown timeout', new DeviceLinkError('INVOKE_TIMEOUT', 'synthetic')],
    ['thrown reset', new DeviceLinkError('PEER_RESET', 'synthetic')],
    ['thrown backpressure', new DeviceLinkError('BACKPRESSURE', 'synthetic')],
    ['returned timeout', timeout()],
    ['returned reset', rejected('PEER_RESET')],
    ['returned backpressure', rejected('BACKPRESSURE')],
    ['matching encoded code', rejected('PEER_RESET', '[PEER_RESET] synthetic')],
    ['null result', { ok: true, result: null }],
    ['unknown object', { ok: true, result: { format: 'active-sessions-v2' } }],
  ])('reuses the queued runtime after %s', async (_name, list) => {
    const f = setup({ list });
    const digest = await f.digest();
    expect(digest).toMatchObject({ ok: true, phase: 'errored', queued_count: 1 });
    expect(digest.error ?? null).toBeNull();
    expect(digest).not.toHaveProperty('current_action_summary');
    expect(f.calls).toEqual(QUEUED);
  });

  it.each<[string, unknown]>([
    ...['REMOTE_DISABLED', 'ACCESS_REVOKED', 'CHANNEL_NOT_ALLOWED', 'VERSION_MISMATCH', 'DEVICE_OFFLINE', 'NOT_CONNECTED',
      'LINK_NOT_OPEN', 'NOT_FOUND', 'RATE_LIMITED', 'IPC_ERROR', 'UNRECOGNIZED'].map((code): [string, unknown] => [code, rejected(code)]),
    ['conflicting code', rejected('INVOKE_TIMEOUT', '[PERMISSION_DENIED] synthetic')],
    ['conflicting thrown code', new DeviceLinkError('BACKPRESSURE', 'Error: [ACCESS_REVOKED] synthetic')],
    ['mixed encoded codes', rejected('PEER_RESET', '[PEER_RESET] [REMOTE_DISABLED] synthetic')],
    ['uncoded timeout', new Error('INVOKE_TIMEOUT: synthetic')],
    ['unbracketed denial', rejected('INVOKE_TIMEOUT', 'ACCESS_REVOKED: synthetic')],
    ['conflicting lowercase code', rejected('INVOKE_TIMEOUT', '[permission_denied] synthetic')],
    ['conflicting padded code', rejected('BACKPRESSURE', '[ ACCESS_REVOKED ] synthetic')],
    ['nested cause', Object.assign(new DeviceLinkError('PEER_RESET', 'synthetic'), { cause: new Error('ACCESS_REVOKED') })],
    ['rejection as text', { ok: true, result: 'ACCESS_REVOKED' }],
    ['rejection as code', { ok: true, result: { code: 'ACCESS_REVOKED' } }],
    ['nested rejection', { ok: true, result: { result: { ok: false, errorCode: 'ACCESS_REVOKED' } } }],
    ['older rejection', { ok: true, result: { success: false } }],
    ['rejection inside a result', { ok: true, result: { ok: false, errorCode: 'NOT_AUTHORIZED' } }],
    ['error inside a result', { ok: true, result: { error: { code: 'PERMISSION_DENIED' } } }],
  ])('does not adopt the runtime after %s', async (_name, list) => {
    const f = setup({ list });
    const digest = await f.digest();
    expect(digest).toMatchObject({ ok: true, phase: 'idle' });
    expect(digest.error ?? null).toBeNull();
    expect(f.calls).toEqual(QUEUED);
  });

  it.each([
    { name: 'paused queue', options: { paused: true }, calls: BASE },
    { name: 'shared task', options: { shared: true }, calls: BASE },
    { name: 'watched task', options: { watched: true }, calls: QUEUED },
    { name: 'no caller', options: {}, caller: null, calls: QUEUED },
    { name: 'older peer', options: { supported: false }, calls: QUEUED.slice(0, -1) },
    { name: 'runtime rejection', options: { controlError: 'REMOTE_DISABLED' }, calls: QUEUED.slice(0, -1) },
  ])('stays idle without another request: $name', async ({ options, caller, calls }) => {
    for (const list of [timeout(), { ok: true, result: null }]) {
      const f = setup({ ...options, list });
      expect(await f.digest(caller)).toMatchObject({ ok: true, phase: 'idle' });
      expect(f.calls).toEqual(calls);
    }
  });

  it('reuses the runtime instead of reporting idle when the active list fails and the queue is empty', async () => {
    const runtime = { phase: 'error', source: 'persisted', currentTurnActive: false, attention: true, startedAtMs: 100, lastActivityAtMs: 105 };
    for (const list of [timeout(), { ok: true, result: null }]) {
      const f = setup({ queued: 0, list, messages: [['user', 100]], runtime });
      const digest = await f.digest();
      expect(digest).toMatchObject({ ok: true, phase: 'errored', queued_count: 0 });
      expect(digest.error ?? null).toBeNull();
      expect(f.calls).toEqual(QUEUED);
    }
  });

  it.each<{ name: string; messages: Message[]; turnRunning?: boolean; startedAt?: number; clearedAt?: number; phase: string }>([
    { name: 'old error, then a stopped turn', messages: [['error', 50], ['user', 100]], phase: 'finished' },
    { name: 'old error as the last row of a stopped turn', messages: [['error', 50]], phase: 'idle' },
    { name: 'error before the clear boundary', messages: [['user', 100], ['error', 105]], clearedAt: 105, phase: 'idle' },
    { name: 'dismissed error', messages: [['user', 100], ['error', 105, '{"dismissed":true}']], phase: 'finished' },
    { name: 'stopped turn without errors', messages: [['user', 100], ['assistant', 105]], phase: 'finished' },
    { name: 'old error while a new turn runs', messages: [['error', 50]], turnRunning: true, startedAt: 120, phase: 'running' },
    { name: 'turn without any terminal', messages: [['user', 120]], startedAt: 120, phase: 'errored' },
  ])('$name', async ({ phase, ...options }) => {
    const f = setup({ ...options, list: timeout() });
    expect(await f.digest()).toMatchObject({ ok: true, phase });
    expect(f.calls).toEqual(QUEUED);
  });

  it('ignores an undated error and never forwards runtime text', async () => {
    const runtime = { phase: 'error', source: 'live', currentActionSummary: 'synthetic private cause' };
    expect(await setup({ list: timeout(), runtime }).digest()).toMatchObject({ phase: 'idle' });
    const dated = await setup({ list: timeout(), runtime: { ...runtime, lastActivityAtMs: 105 } }).digest();
    expect(dated).toMatchObject({ phase: 'errored' });
    expect(JSON.stringify(dated)).not.toContain('private cause');
  });

  it('does not mix the reused runtime into a watched task', async () => {
    const runtime = { phase: 'completed', runtimeGeneration: 9, lastActivityAtMs: 105 };
    expect(await setup({ list: timeout(), runtime }).digest()).toMatchObject({ phase: 'finished', runtime_generation: 9 });
    expect(await setup({ list: timeout(), runtime, watched: true }).digest()).toMatchObject({ phase: 'idle', runtime_generation: null });
  });

  it('keeps the readable-list requests and phases unchanged', async () => {
    const empty = setup({ list: { ok: true, result: EMPTY } });
    expect(await empty.digest()).toMatchObject({ phase: 'errored' });
    expect(empty.calls).toEqual([...QUEUED, DL_HISTORY_MESSAGES_CHANNEL]);
    const running = setup({ list: { ok: true, result: [{ sessionId: 'task', isTurnRunning: true }] } });
    expect(await running.digest()).toMatchObject({ phase: 'running' });
    expect(running.calls).toEqual(QUEUED);
  });
});
