import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentEvent, Session } from '@cindy/maker-core';
import {
  clearOrcaManualInterruptTestingState,
  markKnownOrcaWorkerSession,
} from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.js';
import type { OrcaTeamService, WorkerTerminalTurnParams } from '../../../desktop/src/main/maker-ipc/orcaTeamService.js';
import { createHostProductTurn } from './product-turn.js';

function fakeSession(id: string): Session {
  return {
    id,
    instanceId: `${id}-inst`,
    getTurnGeneration: () => 1,
  } as unknown as Session;
}

test('createHostProductTurn classifies unsuccessful done events as error Worker terminals', async (t) => {
  const sessionId = 'worker-cancelled-session';
  markKnownOrcaWorkerSession(sessionId);
  t.after(() => clearOrcaManualInterruptTestingState());

  const settled: WorkerTerminalTurnParams[] = [];
  const team = {
    captureWorkerTerminalTurn: () => ({ owner: 'turn-1' }),
    noteWorkerProductTerminal: () => {},
    handleWorkerTerminalTurn: async (params: WorkerTerminalTurnParams) => {
      settled.push(params);
    },
  } as unknown as OrcaTeamService;

  const session = fakeSession(sessionId);
  const productTurn = createHostProductTurn({
    getBoundSession: () => session,
    getOrcaTeam: () => team,
    log: { warn() {} },
  });

  const cancelledEvent: AgentEvent = {
    type: 'done',
    data: { type: 'acp/prompt_end', status: 'cancelled', result: '', stopReason: 'cancelled' },
  };
  const cancelledOwner = productTurn.capture(session, cancelledEvent);
  assert.deepEqual(productTurn.peekWorkerTerminal(cancelledOwner), {
    status: 'error',
    finalText: '',
    diagnostic: 'Turn ended with status: cancelled',
    capture: { owner: 'turn-1' },
  });
  productTurn.finish(cancelledOwner);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled.length, 1);
  assert.equal(settled[0]?.status, 'error');
  assert.equal(settled[0]?.diagnostic, 'Turn ended with status: cancelled');

  const completedEvent: AgentEvent = {
    type: 'done',
    data: { type: 'acp/prompt_end', status: 'completed', result: 'all good' },
  };
  const completedOwner = productTurn.capture(session, completedEvent);
  assert.equal(productTurn.peekWorkerTerminal(completedOwner), null);
  productTurn.finish(completedOwner);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled.length, 2);
  assert.equal(settled[1]?.status, 'done');
  assert.equal(settled[1]?.finalText, 'all good');
  assert.equal(settled[1]?.diagnostic, undefined);

  const autoBlockedEvent: AgentEvent = {
    type: 'done',
    data: {
      type: 'acp/prompt_end',
      status: 'completed',
      stopReason: 'end_turn',
      is_error: true,
      reason: 'MCP_APPROVAL_AUTO_BLOCKED',
      result: 'Cindy Auto-review blocked a tool call. No user rejection was received. Open the failed tool call in Cindy for the reason; the agent did not receive the reason.',
    },
  };
  const autoBlockedOwner = productTurn.capture(session, autoBlockedEvent);
  assert.deepEqual(productTurn.peekWorkerTerminal(autoBlockedOwner), {
    status: 'error',
    finalText: 'Cindy Auto-review blocked a tool call. No user rejection was received. Open the failed tool call in Cindy for the reason; the agent did not receive the reason.',
    diagnostic: 'MCP_APPROVAL_AUTO_BLOCKED',
    capture: { owner: 'turn-1' },
  });
  productTurn.finish(autoBlockedOwner);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled.length, 3);
  assert.equal(settled[2]?.status, 'error');
  assert.equal(settled[2]?.diagnostic, 'MCP_APPROVAL_AUTO_BLOCKED');

  const limitedOwner = productTurn.capture(session, {
    type: 'done',
    data: { type: 'acp/prompt_end', status: 'completed', stopReason: 'max_turn_requests', result: 'partial' },
  });
  productTurn.finish(limitedOwner);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled[3]?.status, 'error');
  assert.equal(settled[3]?.diagnostic, 'Turn ended with status: max_turn_requests');
  assert.equal(settled[3]?.finalText, 'partial');
});

test('createHostProductTurn passes only instanceId and generation to settlePluginTasks on unbound recovery failure', async () => {
  const session = fakeSession('plugin-recovery-session');
  const settledCalls: Array<{
    sessionId: string;
    execution: { instanceId: string; generation: number };
    inputClientIds?: readonly string[];
  }> = [];
  const productTurn = createHostProductTurn({
    getBoundSession: () => session,
    settlePluginTasks: (sessionId, execution, inputClientIds) => {
      settledCalls.push({ sessionId, execution, inputClientIds });
    },
    log: { warn() {} },
  });

  const errorEvent: AgentEvent = {
    type: 'error',
    data: { message: 'prompt is too long', reason: 'context_overflow', isTerminal: true },
  };
  const owner = productTurn.capture(session, errorEvent, null, ['plugin-target:req-1']);
  productTurn.defer(owner);

  const settled = productTurn.settleDeferred(session.id, {
    data: { message: 'prompt is too long', reason: 'context_overflow' },
  });
  assert.equal(settled, true);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(settledCalls.length, 1);
  assert.equal(settledCalls[0]?.sessionId, session.id);
  assert.deepEqual(Object.keys(settledCalls[0]!.execution).sort(), ['generation', 'instanceId']);
  assert.deepEqual(settledCalls[0]?.execution, { instanceId: 'plugin-recovery-session-inst', generation: 1 });
  assert.deepEqual(settledCalls[0]?.inputClientIds, ['plugin-target:req-1']);
});
