import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseRemoteAgentRequest } from '@cindy/device-link';
import type { AgentEvent, Session } from '@cindy/maker-core';
import { buildMessageToolResultPairing } from '@cindy/maker-shared/message-normalize';
import { resolveWorkStepState } from '@cindy/maker-shared/work-activity-projection';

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
import { mapServerMessages } from '../../../../renderer/lib/makerChatStore';
import { projectMobileMessagePage } from '../../../device-link/mobileToolProjection';
import { persistSessionStreamEventCore } from '../../../maker-ipc/sessionEventStreamCore';
import { createMessagePersistence, type MessagePersistencePorts } from '../../../messagePersistBroadcaster';
import { persistRemoteReadMessages } from '../../../maker-ipc/remoteReadMessageRecovery';
import { createRemoteRunReader, type RemoteRunReadCheckpoint } from '../../../remote-agent/controller/readRecovery';
import { tx } from '../../worker/opHandlers/tx';
import { createMessage, patchMessageAgentMetaWithResult, readMessagesList, updateMessageContent } from '../messages';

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

async function recover(agentKind: AgentKind, pages: AgentEvent[][], from = START, isCurrent = () => true) {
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
        sessionId: 's1', startedAt: 1, clearedAt: null, agentKind, checkpoint: next, events, isCurrent,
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
const outcomes = () => h.sqlite!.prepare(`SELECT content, json_extract(agent_meta, '$.toolResultIsError') AS isError,
  json_type(agent_meta, '$.remoteReadCursor') AS cursor FROM messages WHERE role = 'tool_result' ORDER BY rowid`).all();
const outcome = (content: string, isError: boolean | null) =>
  ({ content, isError: isError === null ? null : Number(isError), cursor: null });

async function saveLive(engine: Engine, events: AgentEvent[]) {
  const persistence = createMessagePersistence({
    broadcastTap: { captureDataOwnerBroadcastScope: () => null },
    createDbMessage: createMessage, updateDbMessageContent: updateMessageContent, patchMessageAgentMetaWithResult,
    broadcastMessageRow: () => {}, commitMessageMediaRefs: async () => {}, findVisibleToolUseMessageByAliases: async () => null,
  } as unknown as MessagePersistencePorts);
  for (const event of events) persistSessionStreamEventCore({
    persistence, orcaTeamServiceForEvents: null, log: { warn: () => {} }, broadcastSubagentRunsChanged: () => {},
  }, { id: 's1', agentKind: engine, workDir: '/work' } as unknown as Session, { event, eventAgentMeta: null });
  await persistence.drainPersistQueue();
}

async function shownFailures() {
  const failed = (toolResult: string | undefined, toolResultIsError: boolean | undefined) => resolveWorkStepState({
    kind: 'tool', key: 'call', status: 'done', toolResult, toolResultIsError,
    message: { clientId: 'call', content: '', toolName: 'exec', toolInput: { command: 'run' } },
  }) === 'error';
  const wire = (rows: unknown[]) => {
    const page: Awaited<ReturnType<typeof readMessagesList>> = JSON.parse(JSON.stringify(projectMobileMessagePage(rows, {})));
    const pairing = buildMessageToolResultPairing(page);
    return failed(pairing.resultByToolUseId.get('call'), pairing.resultIsErrorByToolUseId.get('call'));
  };
  const rows = await readMessagesList('s1', {}, true);
  const desktop = mapServerMessages(rows).find((row) => row.role === 'tool_result');
  return {
    desktop: failed(desktop?.content, desktop?.toolResultIsError),
    phone: wire(rows),
    folded: wire(await readMessagesList('s1', {}, true, true)),
  };
}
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

    it.each(['error', '错误：', '无法访问', 'error: this text is longer than any status label'].flatMap((output) => [
      [output, false] as const, [output, true] as const,
    ]))('shows the reported outcome of %j when failed is %s', async (output, failed) => {
      const events = engineEvents(engine, output, failed);
      const saved = [outcome(failed ? `<tool_use_error>${output}</tool_use_error>` : output, failed)];
      await recover(engine, [events]);
      expect(outcomes()).toEqual(saved);
      expect(await shownFailures()).toEqual({ desktop: failed, phone: failed, folded: failed });
      expect(resultWrites()).toBe(1);
      await recover(engine, events.map((event) => [event]));
      expect(outcomes()).toEqual(saved);
      expect(resultWrites()).toBe(1);
    });

    it.each([false, true])('keeps the content and outcome saved live when failed is %s', async (failed) => {
      const events = engineEvents(engine, '错误：', failed);
      await saveLive(engine, events);
      await recover(engine, events.map((event) => [event]));
      expect(outcomes()).toEqual([outcome(failed ? '<tool_use_error>错误：</tool_use_error>' : '错误：', failed)]);
      expect(await shownFailures()).toEqual({ desktop: failed, phone: failed, folded: failed });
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

  it.each([[false, true], [true, false]])('replaces outcome %s with %s in one write', async (before, after) => {
    liveRow('ok', { model: 'm', toolResultIsError: before });
    await recover('pi', [[fullResult('call', 'no', after), status(['call'], 'done')]]);
    expect(outcomes()).toEqual([outcome(after ? '<tool_use_error>no</tool_use_error>' : 'no', after)]);
    expect(h.sqlite!.prepare("SELECT json_extract(agent_meta, '$.model') FROM messages").pluck().get()).toBe('m');
    expect(resultWrites()).toBe(2);
  });

  describe('when live saving writes the same call during recovery', () => {
    const CONTENTS: Record<string, string> = { ok: 'ok', failed: '<tool_use_error>no</tool_use_error>' };
    const pair = (name: string) => outcome(CONTENTS[name], name === 'failed');
    const recovered = (name: string) => fullResult('call', name === 'ok' ? 'ok' : 'no', name === 'failed');
    const saveOther = (name: string) => h.sqlite!.prepare(
      "UPDATE messages SET content = ?, agent_meta = json_set(agent_meta, '$.toolResultIsError', json(?)) WHERE client_id = 'live'",
    ).run(CONTENTS[name], JSON.stringify(name === 'failed'));
    const recoverWhileOtherSaves = async (event: AgentEvent, other: string) => {
      let checks = 0;
      await recover('pi', [[event]], START, () => {
        checks += 1;
        if (checks === 2) {
          saveOther(other);
          expect(outcomes()).toEqual([pair(other)]);
        }
        return true;
      });
      expect(checks).toBeGreaterThan(1);
    };

    it.each([['ok', 'failed'], ['failed', 'ok']])('recovery finishing last keeps its own %s pair over %s', async (mine, other) => {
      liveRow('done', { model: 'm', toolResultIsError: mine === 'failed' });
      await recoverWhileOtherSaves(recovered(mine), other);
      expect(outcomes()).toEqual([pair(mine)]);
      expect(resultWrites()).toBe(3);
      expect(h.sqlite!.prepare("SELECT json_extract(agent_meta, '$.model') FROM messages").pluck().get()).toBe('m');
    });

    it.each([['ok', 'failed'], ['failed', 'ok']])('live saving finishing last keeps its own %s pair over %s', async (other, mine) => {
      liveRow('done', { toolResultIsError: other === 'failed' });
      await recover('pi', [[recovered(mine)]]);
      expect(outcomes()).toEqual([pair(mine)]);
      saveOther(other);
      await recover('pi', [[status(['call'], 'done')]]);
      expect(outcomes()).toEqual([pair(other)]);
    });

    it('clears the outcome saved by the other side when its own output has none', async () => {
      liveRow('done', {});
      await recoverWhileOtherSaves({ type: 'tool_result_full', data: { toolUseId: 'call', fullText: 'main' } }, 'failed');
      expect(outcomes()).toEqual([outcome('main', null)]);
    });

    it('leaves the other pair alone when its own output was already saved', async () => {
      liveRow('ok', { toolResultIsError: false });
      await recoverWhileOtherSaves(recovered('ok'), 'failed');
      expect(outcomes()).toEqual([pair('failed')]);
      expect(resultWrites()).toBe(2);
    });
  });

  it('updates the outcome when the content is unchanged', async () => {
    liveRow('error', null);
    await recover('pi', [[fullResult('call', 'error'), status(['call'], 'done')]]);
    expect(outcomes()).toEqual([outcome('error', false)]);
    expect(resultWrites()).toBe(2);
  });

  it('drops an outcome that does not belong to new output', async () => {
    liveRow('ok', { toolResultIsError: true });
    await recover('pi', [[{ type: 'tool_result_full', data: { toolUseId: 'call', fullText: 'main' } }, status(['call'], 'completed')]]);
    expect(outcomes()).toEqual([outcome('main', null)]);
  });

  it('does not treat a summary without an outcome as successful', async () => {
    await recover('pi', [[status(['a'], 'done'), status(['a'], 'completed')]]);
    expect(outcomes()).toEqual([outcome('completed', null)]);
  });

  it('shows the latest label after empty output', async () => {
    await recover('pi', [[fullResult('a', 'ok'), status(['a'], 'done'), fullResult('a', ''), status(['a'], 'done'), status(['a'], 'completed')]]);
    expect(outcomes()).toEqual([outcome('completed', false)]);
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

  describe.each(['codex', 'pi', 'acp'] as const)('%s output that looks like JSON', (engine) => {
    const label = engine === 'codex' ? 'Exit 0' : 'done';
    const withoutOutcome = (events: AgentEvent[]) => events.map((event) => {
      const { isError: _isError, ...data } = event.data as Record<string, unknown>;
      return { ...event, data } as AgentEvent;
    });
    const reopened = async () => {
      const rows = await readMessagesList('s1', {}, true);
      const wire: typeof rows = JSON.parse(JSON.stringify(projectMobileMessagePage(rows, {})));
      return {
        desktop: mapServerMessages(rows).find((row) => row.role === 'tool_result')?.content,
        phone: buildMessageToolResultPairing(wire).resultByToolUseId.get('call'),
      };
    };

    describe.each(['3', '1e3', 'true', 'null', '12345678901234567890'])('%s', (output) => {
      it('stays as stored when live output is recovered again', async () => {
        const events = engineEvents(engine, output);
        await saveLive(engine, events);
        expect(outcomes()).toEqual([outcome(output, false)]);
        const saved = Number(resultWrites());
        await recover(engine, [events]);
        expect(outcomes()).toEqual([outcome(output, false)]);
        expect(resultWrites()).toBe(saved + 1);
        await recover(engine, events.map((event) => [event]));
        expect(outcomes()).toEqual([outcome(output, false)]);
        expect(resultWrites()).toBe(saved + 2);
        expect(await reopened()).toEqual({ desktop: output, phone: output });
      });

      it('is not replaced by a label on the next page when no outcome was reported', async () => {
        const events = withoutOutcome(engineEvents(engine, output));
        await recover(engine, [events.slice(0, 2), events.slice(2)]);
        expect(results()).toEqual([output]);
        expect(resultWrites()).toBe(1);
        expect(await reopened()).toEqual({ desktop: output, phone: output });
      });

      it('is not replaced by a label when it was stored without an outcome', async () => {
        liveRow(output, null);
        await recover(engine, [engineEvents(engine, output).slice(2)]);
        expect(results()).toEqual([output]);
        expect(resultWrites()).toBe(1);
      });
    });

    it('still shows the label when live output was empty', async () => {
      const events = engineEvents(engine, '');
      await saveLive(engine, events);
      await recover(engine, [events]);
      expect(results()).toEqual([label]);
      expect(await reopened()).toEqual({ desktop: label, phone: label });
    });
  });

  it('clears an earlier outcome when the same output is reported again without one', async () => {
    liveRow('1e3', { toolResultIsError: false });
    await recover('pi', [[{ type: 'tool_result_full', data: { toolUseId: 'call', fullText: '1e3' } }]]);
    expect(outcomes()).toEqual([outcome('1e3', null)]);
    expect(resultWrites()).toBe(2);
  });

  it('keeps output that looks like JSON when a summary covers several calls', async () => {
    const outputs = ['3', '1e3', 'true', 'null', '12345678901234567890'];
    const ids = outputs.map((_, index) => `call-${index}`);
    const full = ids.map((id, index) => fullResult(id, outputs[index]));
    const summary = status(ids, 'Checked the branch and listed files');
    await recover('claude-code', [[...full, summary]]);
    await recover('claude-code', [[summary]]);
    expect(results()).toEqual(outputs);
    expect(resultWrites()).toBe(outputs.length);
  });
});
