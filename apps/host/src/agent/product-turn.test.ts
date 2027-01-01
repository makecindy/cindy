import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AgentEvent, Session } from '@cindy/maker-core';
import {
  clearOrcaManualInterruptTestingState,
  markKnownOrcaWorkerSession,
} from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.js';
import type { OrcaTeamService, WorkerTerminalTurnParams } from '../../../desktop/src/main/maker-ipc/orcaTeamService.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostProductTurn } from './product-turn.js';
import { createTurnExecutor } from './turn-executor.mjs';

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

test('turn-executor excludes pi and codex manualCompact status from productTurn worker start and usage bookkeeping on warm sessions', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'turn-exec-manual-compact-'));
  configureUserDataDir(dir);
  t.after(() => {
    clearOrcaManualInterruptTestingState();
    rmSync(dir, { recursive: true, force: true });
  });

  for (const source of ['pi', 'codex'] as const) {
    const sessionId = `worker-manual-compact-${source}`;
    markKnownOrcaWorkerSession(sessionId);
    const maker = createFakeMaker();
    const startedWorkers: string[] = [];
    const settledWorkers: WorkerTerminalTurnParams[] = [];
    const memoryTurnObservations: number[] = [];
    const boundProjects: string[] = [];
    const usageRunningStatuses: string[] = [];
    const team = {
      handleWorkerTurnStarted: async (id: string) => {
        startedWorkers.push(id);
      },
      captureWorkerTerminalTurn: () => ({ owner: `turn-${source}` }),
      noteWorkerProductTerminal: () => {},
      handleWorkerTerminalTurn: async (params: WorkerTerminalTurnParams) => {
        settledWorkers.push(params);
      },
    } as unknown as OrcaTeamService;
    let boundSession: Session | undefined;
    const productTurn = createHostProductTurn({
      getBoundSession: () => boundSession,
      getOrcaTeam: () => team,
      isPeerCollabEnabled: () => true,
      log: { warn() {} },
    });
    const listActivityStarts: string[] = [];
    const originalListActivityStart = productTurn.listActivity.start.bind(productTurn.listActivity);
    productTurn.listActivity.start = (id: string, identity?: string) => {
      listActivityStarts.push(id);
      originalListActivityStart(id, identity);
    };

    const executor = createTurnExecutor({
      getMaker: () => maker,
      hub: { publish() {} },
      isCurrent: () => true,
      assertCurrent: () => {},
      isStoppingRuntime: () => false,
      readSession: async () => ({ id: sessionId, agentKind: source, model: 'test-model', workingDir: dir }),
      persistMessage: async () => {},
      onPersistenceError() {},
      onTerminal() {},
      sent() {},
      statDirectory: async () => ({ isDirectory: () => true }),
      readAuthorizationHistory: async () => [],
      admitLocalRoute: async () => {},
      productTurn,
      memoryReceipts: {
        observeTurn: (_s: unknown, gen?: number) => { memoryTurnObservations.push(gen ?? -1); },
        observeEvent() {},
        sealTurn() {},
      },
      turnNotificationRegistry: {
        bindProjectKey: (id: string) => { boundProjects.push(id); },
        bindTurnGeneration() {},
        isSilenced: () => false,
        getPolicy: () => undefined,
        getActiveRecord: () => undefined,
        settleTurn: () => ({ quietArchive: false }),
        clearSession() {},
        clear() {},
      },
      usage: {
        noteRunningStatus: (s: { id: string }) => { usageRunningStatuses.push(s.id); },
        noteTurnEnded() {},
        noteTerminalError() {},
        usageTarget: () => undefined,
        record() {},
        clear() {},
      },
    });

    const session = await maker.createSession({ id: sessionId, agentKind: source, model: 'test-model', workingDir: dir });
    boundSession = session as unknown as Session;
    const firstTurn = executor.send(sessionId, 'hello', { agentKind: source, model: 'test-model', workingDir: dir }, { clientId: `c1-${source}` });
    for (let i = 0; i < 40 && session.sent.length === 0; i += 1) {
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(session.sent.length, 1);

    session.emit({
      type: 'status',
      source,
      data: { status: 'Running', isRunning: true },
      sessionInstanceId: session.instanceId,
      sessionTurnGeneration: session.generation,
    });
    session.emit({
      type: 'done',
      source,
      data: { result: 'done' },
      sessionInstanceId: session.instanceId,
      sessionTurnGeneration: session.generation,
    });
    await firstTurn;
    for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));

    assert.equal(startedWorkers.length, 1);
    assert.equal(settledWorkers.length, 1);
    assert.equal(listActivityStarts.length, 1);
    assert.equal(memoryTurnObservations.length, 1);
    assert.equal(boundProjects.length, 1);
    assert.equal(usageRunningStatuses.length, 1);

    session.emit({
      type: 'status',
      source,
      data: { status: 'Compacting...', isRunning: true, manualCompact: true },
      sessionInstanceId: session.instanceId,
      sessionTurnGeneration: session.generation,
    });
    session.emit({
      type: 'status',
      source,
      data: { status: 'Done', isRunning: false },
      sessionInstanceId: session.instanceId,
      sessionTurnGeneration: session.generation,
    });
    for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));

    assert.equal(startedWorkers.length, 1);
    assert.equal(listActivityStarts.length, 1);
    assert.equal(memoryTurnObservations.length, 1);
    assert.equal(boundProjects.length, 1);
    assert.equal(usageRunningStatuses.length, 1);

    const secondTurn = executor.send(sessionId, 'follow up', { agentKind: source, model: 'test-model', workingDir: dir }, { clientId: `c2-${source}` });
    for (let i = 0; i < 40 && session.sent.length < 2; i += 1) {
      await new Promise(resolve => setImmediate(resolve));
    }
    session.emit({
      type: 'status',
      source,
      data: { status: 'Running', isRunning: true },
      sessionInstanceId: session.instanceId,
      sessionTurnGeneration: session.generation,
    });
    session.emit({
      type: 'done',
      source,
      data: { result: 'done 2' },
      sessionInstanceId: session.instanceId,
      sessionTurnGeneration: session.generation,
    });
    await secondTurn;
    for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve));

    assert.equal(startedWorkers.length, 2);
    assert.equal(settledWorkers.length, 2);
    assert.equal(listActivityStarts.length, 2);
    await executor.close(sessionId, undefined, { deleted: true });
  }
});
