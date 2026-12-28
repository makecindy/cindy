import { describe, expect, it } from 'vitest';

import type { AgentEvent, Session } from '@cindy/maker-core';
import { EMPTY_SESSION_STATE, handleStreamEvent, mapServerMessages } from '@/lib/makerChatStore';
import { buildRenderItems } from '../components/chat/MessageStream';
import { createMessagePersistence, type MessagePersistencePorts } from '../../main/messagePersistBroadcaster';
import { persistSessionStreamEventCore } from '../../main/maker-ipc/sessionEventStreamCore';
import { AcpUpdateTranslator } from '../../../../../packages/maker-core/src/agents/acp/translator.js';
import { newCodexRuntimeState, translateItemNotification } from '../../../../../packages/maker-core/src/agents/codex/translator.js';
import {
  createPiTranslateContext,
  disposePiTranslateContext,
  translatePiEvent,
} from '../../../../../packages/maker-core/src/agents/pi/translator.js';

type Row = Parameters<typeof mapServerMessages>[0][number];
type CodexArgs = Parameters<typeof translateItemNotification>;
type PiEvent = Parameters<typeof translatePiEvent>[0];

const SESSION = 'short-output';
const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} } as unknown as Parameters<typeof createPiTranslateContext>[0];

function eventQueue() {
  const events: AgentEvent[] = [];
  const queue = { push: (event: AgentEvent) => events.push(event), pending: 0 } as unknown as CodexArgs[2];
  return { events, queue };
}

const engines = {
  codex(output: string, failed: boolean) {
    const { events, queue } = eventQueue();
    const ctx = { rt: newCodexRuntimeState(), log };
    const item = { type: 'commandExecution', id: 'call', command: 'run', cwd: '/work', status: 'inProgress' };
    const notify = (phase: CodexArgs[0], value: object) =>
      translateItemNotification(phase, { threadId: 't', turnId: 'u', item: value } as unknown as CodexArgs[1], queue, ctx);
    notify('started', item);
    notify('completed', { ...item, status: failed ? 'failed' : 'completed', exitCode: failed ? 1 : 0, aggregatedOutput: output });
    return events;
  },
  pi(output: string, failed: boolean) {
    const { events, queue } = eventQueue();
    const ctx = createPiTranslateContext(log);
    const tool = { toolCallId: 'call', toolName: 'bash' };
    const send = (event: object) => translatePiEvent(event as PiEvent, queue, ctx);
    send({ type: 'agent_start' });
    send({ type: 'tool_execution_start', ...tool, args: { command: 'run' } });
    send({ type: 'tool_execution_end', ...tool, isError: failed, result: { content: [{ type: 'text', text: output }] } });
    disposePiTranslateContext(ctx);
    return events;
  },
  acp(output: string, failed: boolean) {
    const translator = new AcpUpdateTranslator({ blockIdPrefix: SESSION });
    return [
      ...translator.handleUpdate({
        sessionUpdate: 'tool_call', toolCallId: 'call', title: 'Run', kind: 'execute',
        rawInput: { command: 'run' }, status: 'in_progress',
      }),
      ...translator.handleUpdate({
        sessionUpdate: 'tool_call_update', toolCallId: 'call', status: failed ? 'failed' : 'completed',
        content: [{ type: 'content', content: { type: 'text', text: output } }],
      }),
    ];
  },
};
type Engine = keyof typeof engines;

function shownResults(messages: Parameters<typeof buildRenderItems>[0]) {
  return buildRenderItems(messages).items.flatMap((item) =>
    item.type === 'tool_segment' ? [...item.resultMap.values()] : []);
}

async function play(engine: Engine, events: AgentEvent[]) {
  const rows = new Map<string, Row>();
  let contentUpdates = 0;
  const persistence = createMessagePersistence({
    broadcastTap: { captureDataOwnerBroadcastScope: () => null },
    createDbMessage: async (_id: string, body: { clientId: string; createdAt: number }) => {
      const row = JSON.parse(JSON.stringify({
        ...body, sessionId: SESSION, createdAt: new Date(body.createdAt).toISOString(),
      })) as Row;
      rows.set(body.clientId, row);
      return row;
    },
    updateDbMessageContent: async (_id: string, clientId: string, content: unknown) => {
      contentUpdates += 1;
      const row = rows.get(clientId);
      if (row) row.content = JSON.parse(JSON.stringify(content));
      return row;
    },
    broadcastMessageRow: () => {},
    commitMessageMediaRefs: async () => {},
    findVisibleToolUseMessageByAliases: async () => null,
  } as unknown as MessagePersistencePorts);
  let live = EMPTY_SESSION_STATE;
  for (const event of events) {
    const stored = persistSessionStreamEventCore({
      persistence, orcaTeamServiceForEvents: null, log: { warn: () => {} }, broadcastSubagentRunsChanged: () => {},
    }, { id: SESSION, agentKind: engine, workDir: '/work' } as unknown as Session, { event, eventAgentMeta: null });
    live = handleStreamEvent(live, { ...event, sessionId: SESSION, ...stored } as Parameters<typeof handleStreamEvent>[1]);
  }
  await persistence.drainPersistQueue();
  const history = [...rows.values()];
  return {
    saved: history.filter((row) => row.role === 'tool_result').map((row) => row.content),
    live: shownResults(live.messages),
    reopened: shownResults(mapServerMessages(history)),
    contentUpdates,
  };
}

const everywhere = (content: string, contentUpdates: number) =>
  ({ saved: [content], live: [content], reopened: [content], contentUpdates });

describe.each(['codex', 'pi', 'acp'] as const)('%s short command output', (engine) => {
  const label = engine === 'codex' ? 'Exit 0' : 'done';

  it.each(['main', '3', 'ok', '0', 'a\nb', 'x\n'])('keeps %j instead of the status label', async (output) => {
    expect(await play(engine, engines[engine](output, false))).toEqual(everywhere(output, 0));
  });

  it.each(['', '\n'])('shows the status label when the output is %j', async (output) => {
    expect(await play(engine, engines[engine](output, false))).toEqual(everywhere(label, 1));
  });

  it('keeps a short failed output with its failure tag', async () => {
    expect(await play(engine, engines[engine]('no', true)))
      .toEqual(everywhere('<tool_use_error>no</tool_use_error>', 0));
  });
});

it('keeps the interruption text of an unfinished ACP call', async () => {
  const translator = new AcpUpdateTranslator({ blockIdPrefix: SESSION });
  const events = [
    ...translator.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call', title: 'Run', kind: 'execute', rawInput: {} }),
    ...translator.settleOpenTools('interrupted'),
  ];
  const result = await play('acp', events);
  expect(result.saved).toEqual([expect.stringContaining('Interrupted before the tool finished.')]);
  expect(result.live).toEqual(result.saved);
  expect(result.reopened).toEqual(result.saved);
});
