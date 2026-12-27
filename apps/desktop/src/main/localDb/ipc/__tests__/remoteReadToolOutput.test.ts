import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseRemoteAgentRequest } from '@cindy/device-link';
import type { AgentEvent } from '@cindy/maker-core';

import { messages, sessions } from '../../schema';

const h = vi.hoisted(() => ({
  sqlite: null as Database.Database | null,
  client: null as unknown,
}));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../session-import/legacy', () => ({ adoptLegacySessionBeforeOpen: vi.fn(async () => undefined) }));
vi.mock('../../../embedders/chat-history-embedder', () => ({ onMessageCreated: vi.fn(async () => undefined) }));
vi.mock('../../../git-context/prRefsStore', () => ({
  recomputePrRefsForSession: vi.fn(async () => undefined),
  recordPrRefsForMessage: vi.fn(async () => undefined),
}));
vi.mock('../../../cindy-media/chatAttachments', () => ({
  commitMessageMediaRefs: vi.fn(async () => null),
  collectCindyMediaHashes: vi.fn(() => []),
}));
vi.mock('../../../cindy-media/ledger', () => ({
  removeRefs: vi.fn(async () => undefined),
  removeSessionAttachmentRefIfUnreferencedByLiveMessage: vi.fn(async () => undefined),
}));
vi.mock('../../../device-link/invoke-context', () => ({ isDeviceLinkInvoke: vi.fn(() => false) }));
vi.mock('../../../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: vi.fn(() => null),
  isDataOwnerBroadcastScopeCurrent: vi.fn(() => true),
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('../../client/current', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../client/current')>()),
  getDbClient: () => h.client,
}));

import { AcpUpdateTranslator } from '../../../../../../../packages/maker-core/src/agents/acp/translator.js';
import {
  newCodexRuntimeState,
  translateItemNotification,
} from '../../../../../../../packages/maker-core/src/agents/codex/translator.js';
import {
  createPiTranslateContext,
  disposePiTranslateContext,
  translatePiEvent,
} from '../../../../../../../packages/maker-core/src/agents/pi/translator.js';
import { persistRemoteReadMessages } from '../../../maker-ipc/remoteReadMessageRecovery';
import { createRemoteRunReader, type RemoteRunReadCheckpoint } from '../../../remote-agent/controller/readRecovery';
import { tx } from '../../worker/opHandlers/tx';

type CodexArgs = Parameters<typeof translateItemNotification>;
type AgentKind = Parameters<typeof persistRemoteReadMessages>[0]['agentKind'];
type Engine = 'codex' | 'pi' | 'acp';

const RUN_ID = '12345678-1234-4234-8234-123456789012';
const START: RemoteRunReadCheckpoint = {
  runId: RUN_ID, cursor: 0, nativeId: 'original-native', target: 'remote-host', deviceId: 'remote-host',
};
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} } as unknown as Parameters<typeof createPiTranslateContext>[0];

function engineEvents(engine: Engine, output: string, failed = false, id = 'call'): AgentEvent[] {
  const events: AgentEvent[] = [];
  const queue = { push: (event: AgentEvent) => events.push(event), pending: 0 } as unknown as CodexArgs[2];
  if (engine === 'codex') {
    const ctx = { rt: newCodexRuntimeState(), log };
    const item = { type: 'commandExecution', id, command: 'run', cwd: '/work', status: 'inProgress' };
    const notify = (phase: CodexArgs[0], value: object) =>
      translateItemNotification(phase, { threadId: 't', turnId: 'u', item: value } as unknown as CodexArgs[1], queue, ctx);
    notify('started', item);
    notify('completed', { ...item, status: failed ? 'failed' : 'completed', exitCode: failed ? 1 : 0, aggregatedOutput: output });
  } else if (engine === 'pi') {
    const ctx = createPiTranslateContext(log);
    const tool = { toolCallId: id, toolName: 'bash' };
    const send = (event: object) => translatePiEvent(event as Parameters<typeof translatePiEvent>[0], queue, ctx);
    send({ type: 'agent_start' });
    send({ type: 'tool_execution_start', ...tool, args: { command: 'run' } });
    send({ type: 'tool_execution_end', ...tool, isError: failed, result: { content: [{ type: 'text', text: output }] } });
    disposePiTranslateContext(ctx);
  } else {
    const translator = new AcpUpdateTranslator({ blockIdPrefix: 'remote' });
    events.push(
      ...translator.handleUpdate({
        sessionUpdate: 'tool_call', toolCallId: id, title: 'Run', kind: 'execute',
        rawInput: { command: 'run' }, status: 'in_progress',
      }),
      ...translator.handleUpdate({
        sessionUpdate: 'tool_call_update', toolCallId: id, status: failed ? 'failed' : 'completed',
        content: [{ type: 'content', content: { type: 'text', text: output } }],
      }),
    );
  }
  return events.filter((event) => event.type === 'tool_use' || event.type === 'tool_result' || event.type === 'tool_result_full');
}

const fullResult = (id: string, fullText: string, isError = false): AgentEvent =>
  ({ type: 'tool_result_full', data: { toolUseId: id, fullText, isError } });
const status = (ids: string[], summary: string): AgentEvent =>
  ({ type: 'tool_result', data: { summary, toolUseIds: ids } });

async function recover(agentKind: AgentKind, pages: AgentEvent[][], from = START) {
  const encoded = pages.map((events) => Buffer.from(events.map((event) => JSON.stringify({ t: 'event', event }) + '\n').join('')));
  let checkpoint = from;
  const base = from.cursor;
  for (let index = 0; index < pages.length; index += 1) {
    const reader = createRemoteRunReader(JSON.parse(JSON.stringify(checkpoint)) as RemoteRunReadCheckpoint);
    await reader(async ([raw]: unknown[]) => {
      const request = parseRemoteAgentRequest(raw);
      if (request.op !== 'poll') throw new Error('Expected a poll request');
      const cursor = request.runs[0].cursor;
      expect(cursor).toBe(base + encoded.slice(0, index).reduce((sum, page) => sum + page.length, 0));
      const data = encoded[index];
      return { runs: [{ runId: RUN_ID, from: cursor, cursor: cursor + data.length, data: data.toString('base64') }] };
    }, async (next, events) => {
      checkpoint = await persistRemoteReadMessages({
        sessionId: 's1', startedAt: 1, clearedAt: null, agentKind, checkpoint: next, events, isCurrent: () => true,
      });
      return checkpoint;
    });
  }
  return checkpoint;
}

const results = () => h.sqlite!.prepare("SELECT content FROM messages WHERE role = 'tool_result' ORDER BY rowid").pluck().all();
const liveRow = (content: string, agentMeta: object | null) => h.sqlite!.prepare(
  `INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, created_at)
   VALUES ('live', 'live', 's1', 'tool_result', ?, 'call', ?, 10)`,
).run(content, agentMeta ? JSON.stringify(agentMeta) : null);
const resultWrites = () => h.sqlite!.prepare("SELECT count(*) FROM write_log WHERE role = 'tool_result'").pluck().get();

describe('recovered remote tool output', () => {
  beforeEach(() => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, status TEXT NOT NULL DEFAULT 'active',
        list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
      CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
        content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER);
      CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
      CREATE TABLE write_log (role TEXT);
      CREATE TRIGGER log_insert AFTER INSERT ON messages BEGIN INSERT INTO write_log VALUES (new.role); END;
      CREATE TRIGGER log_update AFTER UPDATE ON messages BEGIN INSERT INTO write_log VALUES (new.role); END;
      INSERT INTO sessions (id) VALUES ('s1');
    `);
    h.sqlite = sqlite;
    h.client = {
      drizzle: drizzle(sqlite, { schema: { messages, sessions } }),
      tx: async (name: string, args: unknown) => tx(sqlite, { name, args }),
      query: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).all(...params),
    };
  });
  afterEach(() => h.sqlite?.close());

  describe.each(['codex', 'pi', 'acp'] as const)('%s', (engine) => {
    const label = engine === 'codex' ? 'Exit 0' : 'done';

    it.each(['main', '3', 'ok', '0', 'a\nb'])('keeps %j from one page, split pages, and a replay', async (output) => {
      const events = engineEvents(engine, output);
      expect(events).toHaveLength(3);
      await recover(engine, [events]);
      expect(results()).toEqual([output]);
      expect(resultWrites()).toBe(1);
      await recover(engine, events.map((event) => [event]));
      expect(results()).toEqual([output]);
    });

    it('writes nothing when saved output is replayed', async () => {
      const events = engineEvents(engine, 'ok');
      await recover(engine, [events]);
      await recover(engine, events.map((event) => [event]));
      expect(resultWrites()).toBe(1);
    });

    it('keeps output across a restart between the output and its label', async () => {
      const events = engineEvents(engine, 'ok');
      await recover(engine, [events.slice(0, 2), events.slice(2)]);
      expect(results()).toEqual(['ok']);
      expect(resultWrites()).toBe(1);
    });

    it.each(['', '\n'])('shows the label for output %j', async (output) => {
      await recover(engine, engineEvents(engine, output).map((event) => [event]));
      expect(results()).toEqual([label]);
      expect(resultWrites()).toBe(2);
    });

    it('keeps failed output tagged', async () => {
      await recover(engine, [engineEvents(engine, 'no', true)]);
      expect(results()).toEqual(['<tool_use_error>no</tool_use_error>']);
    });

    it('keeps output saved live before the connection dropped', async () => {
      liveRow('ok', { toolResultIsError: false });
      await recover(engine, [engineEvents(engine, 'ok').slice(2)]);
      expect(results()).toEqual(['ok']);
      expect(resultWrites()).toBe(1);
    });

    it('restores output that was saved live as a label', async () => {
      liveRow(label, { toolResultIsError: false });
      await recover(engine, [engineEvents(engine, 'ok')]);
      expect(results()).toEqual(['ok']);
    });
  });

  it('keeps each result when calls finish together', async () => {
    await recover('pi', [
      [fullResult('a', '1'), fullResult('b', 'ok')],
      [status(['a'], 'done'), status(['b'], 'done')],
    ]);
    expect(results()).toEqual(['1', 'ok']);
  });

  it('clears earlier output when a reused call has none', async () => {
    await recover('pi', [[fullResult('a', 'ok'), status(['a'], 'done'), fullResult('a', ''), status(['a'], 'done')]]);
    expect(results()).toEqual(['done']);
  });

  it('uses the latest output when a call id is reused', async () => {
    await recover('pi', [[fullResult('a', 'ok'), status(['a'], 'done')], [fullResult('a', 'no'), status(['a'], 'done')]]);
    expect(results()).toEqual(['no']);
    await recover('pi', [[fullResult('a', ''), status(['a'], 'done')]]);
    expect(results()).toEqual(['done']);
  });

  it('replaces an earlier label with short output and ignores repeated labels', async () => {
    await recover('pi', [[status(['a'], 'done')], [fullResult('a', 'ok'), status(['a'], 'completed'), status(['a'], 'completed')]]);
    expect(results()).toEqual(['ok']);
    expect(resultWrites()).toBe(2);
  });

  it('still shows a longer summary when no full output arrived', async () => {
    await recover('pi', [[status(['a'], 'done'), status(['a'], 'completed')]]);
    expect(results()).toEqual(['completed']);
  });

  it('leaves summaries covering several calls unchanged', async () => {
    const summary = 'Checked the branch and listed files';
    await recover('claude-code', [[fullResult('a', 'ok'), fullResult('b', '1'), status(['a', 'b'], summary)]]);
    expect(results()).toEqual([summary, '1']);
    await recover('claude-code', [[fullResult('c', 'main'), status(['c'], summary)]]);
    expect(results()).toEqual([summary, '1', 'main']);
  });

  it('keeps oversized output truncated', async () => {
    await recover('pi', [[fullResult('a', 'x'.repeat(200_000)), status(['a'], 'done')]]);
    const [content] = results() as string[];
    expect(content.length).toBeLessThan(200_000);
    expect(content.startsWith('xxx')).toBe(true);
    expect(resultWrites()).toBe(1);
  });
});
