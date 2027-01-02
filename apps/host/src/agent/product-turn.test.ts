import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AgentEvent, Session } from '@cindy/maker-core';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import {
  clearOrcaManualInterruptTestingState,
  markKnownOrcaWorkerSession,
} from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.js';
import type { OrcaTeamService, WorkerTerminalTurnParams } from '../../../desktop/src/main/maker-ipc/orcaTeamService.js';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostProductTurn } from './product-turn.js';
import { createTurnExecutor } from './turn-executor.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';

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

test('createTurnExecutor settles plugin terminal immediately on suppressed errors without double-settling on deferred failure', async (t) => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-product-turn-suppressed-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);

  const maker = createFakeMaker();
  const session = await maker.createSession({
    id: 'suppressed-task-run',
    agentKind: 'claude-code',
    workingDir: profile,
  });

  const pluginTerminalCalls: Array<{
    sessionId: string;
    execution: { instanceId: string; generation: number };
    error: unknown;
  }> = [];
  const deferredPluginSettleCalls: Array<unknown> = [];

  let boundSession: Session = session as unknown as Session;
  const productTurn = createHostProductTurn({
    getBoundSession: (id) => (id === session.id ? boundSession : undefined),
    settlePluginTasks: (sessionId, execution, inputClientIds) => {
      deferredPluginSettleCalls.push({ sessionId, execution, inputClientIds });
    },
    log: { warn() {} },
  });

  let resolveTerminal!: () => void;
  const terminalSettled = new Promise<void>((resolve) => { resolveTerminal = resolve; });

  const executor = createTurnExecutor({
    getMaker: () => maker,
    assertCurrent() {},
    isCurrent: () => true,
    isStoppingRuntime: () => false,
    statDirectory: async () => ({ isDirectory: () => true }),
    admitLocalRoute: async () => {},
    readSession: async () => ({
      id: session.id,
      status: 'active',
      agentKind: 'claude-code',
      workingDir: profile,
      providerId: null,
      permissionMode: 'ask',
      planModeEnabled: false,
    }),
    hub: { publish() {} },
    persistMessage: async () => {},
    onPersistenceError: (error: unknown) => { throw error; },
    onTerminal() {
      resolveTerminal();
    },
    productTurn,
    isSessionErrorSuppressed: () => true,
    holdSuppressedError: () => true,
    onPluginTerminal: (
      sessionId: string,
      execution: { instanceId: string; generation: number },
      _event: unknown,
      error: unknown,
    ) => {
      pluginTerminalCalls.push({ sessionId, execution, error });
    },
  });

  const sendResult = await executor.send(
    session.id,
    { type: 'user', content: 'run plugin task' },
    { id: session.id, agentKind: 'claude-code', workingDir: profile },
    { clientId: 'plugin-task:run-1' },
  );
  assert.equal((sendResult as { dispatched?: boolean })?.dispatched, true, JSON.stringify(sendResult));

  session.emit({
    type: 'error',
    data: { message: 'temporary upstream error', reason: 'rate_limit', isTerminal: true },
  });
  await terminalSettled;

  assert.equal(pluginTerminalCalls.length, 1);
  assert.deepEqual(pluginTerminalCalls[0], {
    sessionId: session.id,
    execution: { instanceId: session.instanceId, generation: session.getTurnGeneration() },
    error: 'temporary upstream error',
  });

  const replacement = fakeSession(session.id);
  boundSession = replacement;
  productTurn.rebind(session.id, replacement);
  const settled = productTurn.settleDeferred(session.id, {
    data: { message: 'temporary upstream error', reason: 'rate_limit' },
  });
  assert.equal(settled, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(deferredPluginSettleCalls.length, 0);

  await executor.close(session.id);
});
