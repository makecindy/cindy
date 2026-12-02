import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@cindy/maker-core';
import type { PersistSessionStreamEventDeps } from '../sessionEventStream.js';
import type { PreparedSessionEvent } from '../sessionEventPreparation.js';

// #12110: the desktop session entry builds its event dependencies with
// Object.create(...) and defines a few hooks as own properties. Everything else
// (log, orcaTeamServiceForEvents) stays on the prototype, so the persistence
// boundary must pass those two through explicitly instead of spreading deps.
const mocks = vi.hoisted(() => ({
  persistSubagentTaskUpdate: vi.fn(),
  broadcastSubagentRunsChanged: vi.fn(),
  captureSubagentObservationGeneration: vi.fn(),
  enqueueSubagentObservationWrite: vi.fn(),
  onAssistantTextEvent: vi.fn(),
  promotePluginProgress: vi.fn(),
  onAgentTaskUpdateEvent: vi.fn(),
  enqueueDurableWrite: vi.fn(),
}));

vi.mock('../../localDb/subagentRuns.js', () => ({ persistSubagentTaskUpdate: mocks.persistSubagentTaskUpdate }));
vi.mock('../../localDb/ipc/subagentRuns.js', () => ({ broadcastSubagentRunsChanged: mocks.broadcastSubagentRunsChanged }));
vi.mock('../../subagentObservationRewindFence.js', () => ({
  captureSubagentObservationGeneration: mocks.captureSubagentObservationGeneration,
  enqueueSubagentObservationWrite: mocks.enqueueSubagentObservationWrite,
}));
vi.mock('../../messagePersistBroadcaster.desktop.js', () => ({
  enqueueDurableWrite: mocks.enqueueDurableWrite,
  getSessionTextSnapshot: vi.fn(() => null),
  flushAssistantBlock: vi.fn(),
  onAssistantTextEvent: mocks.onAssistantTextEvent,
  promotePluginProgress: mocks.promotePluginProgress,
  onAssistantAttemptFailure: vi.fn(),
  onAssistantSamplingAccepted: vi.fn(),
  onAgentTaskUpdateEvent: mocks.onAgentTaskUpdateEvent,
  onThinkingEvent: vi.fn(),
  onToolResultEvent: vi.fn(),
  onToolResultFullEvent: vi.fn(),
  persistToolProcessMedia: vi.fn(),
  onToolUseEvent: vi.fn(),
}));

const { persistSessionStreamEvent } = await import('../sessionEventStream.js');

const session = { id: 'session-1', remoteHostId: null, agentKind: 'codex' } as unknown as Session;
const tick = () => new Promise(resolve => setImmediate(resolve));

describe('session event persistence dependencies', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.onAgentTaskUpdateEvent.mockReturnValue(true);
    mocks.onAssistantTextEvent.mockReturnValue(undefined);
    mocks.enqueueDurableWrite.mockImplementation(async (_key: string, write: () => Promise<unknown>) => write());
    mocks.enqueueSubagentObservationWrite.mockImplementation(
      ({ enqueue }: { enqueue: () => Promise<unknown> }) => enqueue());
  });

  it('logs the original database failure when the subagent write is refused', async () => {
    mocks.captureSubagentObservationGeneration.mockReturnValue({ generation: 1, taskKey: 'codex:task-1' });
    mocks.persistSubagentTaskUpdate.mockRejectedValue(
      Object.assign(new Error('DB_TRANSPORT_OUTCOME_UNKNOWN'), { code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' }));
    const log = { warn: vi.fn() };
    const deps = Object.create({ log, orcaTeamServiceForEvents: null }) as PersistSessionStreamEventDeps;

    persistSessionStreamEvent(deps, session, {
      event: { type: 'agent_task_update', source: 'codex', data: { taskId: 'task-1', status: 'running' } },
      eventAgentMeta: null,
    } as unknown as PreparedSessionEvent);
    await tick();

    expect(log.warn).toHaveBeenCalledWith('Subagent workspace persistence failed',
      { sessionId: 'session-1', error: 'DB_TRANSPORT_OUTCOME_UNKNOWN' });
  });

  // Unit: plugin forwarding must distinguish finished foreground progress from a draft,
  // a subagent's text and a final answer even when all have identical content.
  it('marks only finished progress belonging to the current plugin input', () => {
    const deps = { log: { warn: vi.fn() }, orcaTeamServiceForEvents: null };
    const event = { type: 'text', source: 'codex',
      data: { text: 'same text', phase: 'commentary', isFinal: true, isFullText: true } };
    const input = 'plugin-task:run';
    for (const [sourceEvent, meta, identity, eligible] of [
      [event, {}, input, true],
      [{ ...event, source: 'claude-code' }, { stopReason: 'tool_use' }, input, true],
      [{ ...event, source: 'pi' }, { stopReason: 'toolUse' }, input, true],
      [{ ...event, data: { ...event.data, phase: 'final_answer' } }, {}, input, false],
      [{ ...event, data: { ...event.data, isFinal: false } }, {}, input, false],
      [{ ...event, runtimeRecovery: true }, {}, input, false],
      [{ ...event, turnScope: 'background' }, {}, input, false],
      [event, { parentUuid: 'subagent-parent' }, input, false],
      [event, {}, 'human-steer', false],
    ] as const) {
      persistSessionStreamEvent(deps, session, { event: sourceEvent, eventAgentMeta: meta,
        groupLaneInputClientId: identity } as unknown as PreparedSessionEvent);
      const persisted = mocks.onAssistantTextEvent.mock.lastCall?.[2];
      expect(persisted?.pluginProgressInputId).toBe(eligible ? input : undefined);
    }
  });

  it('captures worker text through the dependency inherited from the session entry', () => {
    const captureWorkerText = vi.fn();
    const deps = Object.create({ log: { warn: vi.fn() }, orcaTeamServiceForEvents: { captureWorkerText } }) as PersistSessionStreamEventDeps;

    persistSessionStreamEvent(deps, session, {
      event: { type: 'text', source: 'codex', data: { text: 'worker report', isFinal: true } },
      eventAgentMeta: null,
    } as unknown as PreparedSessionEvent);

    expect(captureWorkerText).toHaveBeenCalledWith('session-1', 'worker report', { isFinal: true });
  });

  // Unit: verify sessionEventStream wires deferred plugin progress candidate tracking and
  // boundary promotion for live Claude Code (no stopReason) and ACP sessions without leaking
  // background, subagent, or non-plugin events.
  it('wires deferred plugin progress tracking and promotion for Claude Code and ACP', () => {
    const deps = { log: { warn: vi.fn() }, orcaTeamServiceForEvents: null };
    const input = 'plugin-task:run';
    mocks.onAssistantTextEvent.mockReturnValue('persist-1');

    // Claude Code live stream (no stopReason): registers candidate on text, promotes on tool_use
    const ccSession = { id: 'session-cc', remoteHostId: null, agentKind: 'claude-code' } as unknown as Session;
    persistSessionStreamEvent(deps, ccSession, {
      event: { type: 'text', source: 'claude-code', data: { text: 'working', isFinal: true } },
      eventAgentMeta: {},
      groupLaneInputClientId: input,
    } as unknown as PreparedSessionEvent);
    expect(mocks.onAssistantTextEvent.mock.lastCall?.[4]).toBe(input);
    expect(mocks.promotePluginProgress).not.toHaveBeenCalled();

    persistSessionStreamEvent(deps, ccSession, {
      event: { type: 'tool_use', source: 'claude-code', data: { toolUseId: 't1', toolName: 'Bash', input: {} } },
      eventAgentMeta: {},
      groupLaneInputClientId: input,
    } as unknown as PreparedSessionEvent);
    expect(mocks.promotePluginProgress).toHaveBeenCalledWith('session-cc', input);

    // ACP session: promotes on thinking, ignores acpInputPatch and background tool_use
    vi.clearAllMocks();
    mocks.onAssistantTextEvent.mockReturnValue('persist-2');
    const acpSession = { id: 'session-acp', remoteHostId: null, agentKind: 'acp' } as unknown as Session;
    persistSessionStreamEvent(deps, acpSession, {
      event: { type: 'text', data: { text: 'step 1', isFinal: true, isFullText: true } },
      eventAgentMeta: {},
      groupLaneInputClientId: input,
    } as unknown as PreparedSessionEvent);
    expect(mocks.onAssistantTextEvent.mock.lastCall?.[4]).toBe(input);

    persistSessionStreamEvent(deps, acpSession, {
      event: { type: 'tool_use', data: { toolUseId: 't2', toolName: 'read', input: {}, acpInputPatch: true } },
      eventAgentMeta: {},
      groupLaneInputClientId: input,
    } as unknown as PreparedSessionEvent);
    persistSessionStreamEvent(deps, acpSession, {
      event: { type: 'tool_use', turnScope: 'background', data: { toolUseId: 't3', toolName: 'read', input: {} } },
      eventAgentMeta: {},
      groupLaneInputClientId: input,
    } as unknown as PreparedSessionEvent);
    expect(mocks.promotePluginProgress).not.toHaveBeenCalled();

    persistSessionStreamEvent(deps, acpSession, {
      event: { type: 'thinking', data: { stage: 'start', blockId: 'b1' } },
      eventAgentMeta: {},
      groupLaneInputClientId: input,
    } as unknown as PreparedSessionEvent);
    expect(mocks.promotePluginProgress).toHaveBeenLastCalledWith('session-acp', input);
  });

  // #12206: a plugin engine's reply between turns is the assignment's final answer. Only a
  // finalized background segment counts; deltas, turn-scoped text and other engines do not.
  it('reports a finalized plugin-engine background segment as the out-of-turn result', () => {
    const reportOutOfTurnWorkerText = vi.fn();
    const acpSession = { id: 'session-1', remoteHostId: null, agentKind: 'acp' } as unknown as Session;
    const deps = {
      log: { warn: vi.fn() },
      orcaTeamServiceForEvents: { captureWorkerText: vi.fn(), reportOutOfTurnWorkerText },
    } as unknown as PersistSessionStreamEventDeps;
    const background = {
      type: 'text', source: 'acp', turnScope: 'background',
      data: { text: '子代理的最终回答', isFinal: true, isFullText: true },
    };

    persistSessionStreamEvent(deps, acpSession, {
      event: background,
      eventAgentMeta: null,
    } as unknown as PreparedSessionEvent);
    persistSessionStreamEvent(deps, acpSession, {
      event: { ...background, data: { ...background.data, isFinal: false } },
      eventAgentMeta: null,
    } as unknown as PreparedSessionEvent);
    persistSessionStreamEvent(deps, acpSession, {
      event: { ...background, turnScope: 'turn' },
      eventAgentMeta: null,
    } as unknown as PreparedSessionEvent);
    persistSessionStreamEvent(deps, session, {
      event: { ...background, source: 'codex' },
      eventAgentMeta: null,
    } as unknown as PreparedSessionEvent);

    expect(reportOutOfTurnWorkerText).toHaveBeenCalledTimes(1);
    expect(reportOutOfTurnWorkerText).toHaveBeenCalledWith('session-1', '子代理的最终回答');
  });
});
