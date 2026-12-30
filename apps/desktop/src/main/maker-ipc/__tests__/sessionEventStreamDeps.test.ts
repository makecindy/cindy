import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@cindy/maker-core';
import type { PersistSessionStreamEventDeps } from '../sessionEventStream.js';
import type { PreparedSessionEvent } from '../sessionEventPreparation.js';

const mocks = vi.hoisted(() => ({
  persistSubagentTaskUpdate: vi.fn(),
  broadcastSubagentRunsChanged: vi.fn(),
  captureSubagentObservationGeneration: vi.fn(),
  enqueueSubagentObservationWrite: vi.fn(),
  onAssistantTextEvent: vi.fn(),
  onCompactBoundaryEvent: vi.fn(),
  promotePluginProgress: vi.fn(),
  onAgentTaskUpdateEvent: vi.fn(),
  enqueueDurableWrite: vi.fn(),
  markPiToolResultsUnconfirmed: vi.fn(),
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
  onCompactBoundaryEvent: mocks.onCompactBoundaryEvent,
  promotePluginProgress: mocks.promotePluginProgress,
  onAssistantAttemptFailure: vi.fn(),
  onAssistantSamplingAccepted: vi.fn(),
  onAgentTaskUpdateEvent: mocks.onAgentTaskUpdateEvent,
  onThinkingEvent: vi.fn(),
  onToolResultEvent: vi.fn(),
  onToolResultFullEvent: vi.fn(),
  persistToolProcessMedia: vi.fn(),
  onToolUseEvent: vi.fn(),
  markPiToolResultsUnconfirmed: mocks.markPiToolResultsUnconfirmed,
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

  it('marks unfinished tools only when the current Pi turn ends with a terminal error', () => {
    const deps = { log: { warn: vi.fn() }, orcaTeamServiceForEvents: null };
    const piSession = { id: 'session-pi', remoteHostId: null, agentKind: 'pi' } as unknown as Session;
    const event = { type: 'error', source: 'pi',
      data: { isTerminal: true, message: 'pi process exited', unconfirmedToolUseIds: ['call-1', '', 7, 'call-2'] } };
    const persist = (sourceEvent: unknown) => persistSessionStreamEvent(deps, piSession,
      { event: sourceEvent, eventAgentMeta: null } as unknown as PreparedSessionEvent);

    persist({ ...event, source: 'codex' });
    persist({ ...event, turnScope: 'background' });
    persist({ ...event, data: { ...event.data, isTerminal: false } });
    persist({ ...event, data: { isTerminal: true, message: 'pi process exited' } });
    expect(mocks.markPiToolResultsUnconfirmed).not.toHaveBeenCalled();

    persist(event);
    expect(mocks.markPiToolResultsUnconfirmed).toHaveBeenCalledExactlyOnceWith('session-pi', ['call-1', 'call-2']);

    mocks.markPiToolResultsUnconfirmed.mockClear();
    const remotePiSession = { id: 'session-pi-remote', remoteHostId: 'remote-1', agentKind: 'pi' } as unknown as Session;
    persistSessionStreamEvent(deps, remotePiSession, {
      event: { type: 'error', source: 'pi', data: {
        isTerminal: true, reason: 'pi-rpc-disconnected',
        message: 'pi RPC disconnected (EOF); tool outcome is unknown',
        unconfirmedToolUseIds: ['call-3'],
      } },
      eventAgentMeta: null,
    } as unknown as PreparedSessionEvent);
    expect(mocks.markPiToolResultsUnconfirmed).toHaveBeenCalledExactlyOnceWith('session-pi-remote', ['call-3']);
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

  it('wires deferred plugin progress tracking and promotion for Claude Code and ACP', () => {
    const deps = { log: { warn: vi.fn() }, orcaTeamServiceForEvents: null };
    const input = 'plugin-task:run';
    mocks.onAssistantTextEvent.mockReturnValue('persist-1');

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

  it('forwards compact_boundary turnScope and only flushes in-turn assistant text', () => {
    const deps = { log: { warn: vi.fn() }, orcaTeamServiceForEvents: null };
    mocks.onCompactBoundaryEvent.mockReturnValueOnce('compact:turn-1').mockReturnValueOnce('compact:bg-1');

    const inTurn = persistSessionStreamEvent(deps, session, {
      event: { type: 'compact_boundary', data: { trigger: 'auto', preTokens: 100, postTokens: 20 } },
      eventAgentMeta: null,
    } as unknown as PreparedSessionEvent);
    expect(inTurn.persistId).toBe('compact:turn-1');
    expect(mocks.onCompactBoundaryEvent).toHaveBeenLastCalledWith(
      'session-1',
      { trigger: 'auto', preTokens: 100, postTokens: 20 },
      null,
      'turn',
    );

    const bg = persistSessionStreamEvent(deps, session, {
      event: { type: 'compact_boundary', turnScope: 'background', data: { trigger: 'manual', preTokens: 80, postTokens: 10 } },
      eventAgentMeta: null,
    } as unknown as PreparedSessionEvent);
    expect(bg.persistId).toBe('compact:bg-1');
    expect(mocks.onCompactBoundaryEvent).toHaveBeenLastCalledWith(
      'session-1',
      { trigger: 'manual', preTokens: 80, postTokens: 10 },
      null,
      'background',
    );
  });
});
