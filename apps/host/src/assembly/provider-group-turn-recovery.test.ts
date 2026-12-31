import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { InterruptedTurnAutoResumeGuard } from '../../../desktop/src/main/maker-ipc/interruptedTurnAutoResume.ts';
import { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.ts';
import type { ProviderGroupTurnErrorHooks } from '../../../desktop/src/main/provider-group/service.ts';
import type { AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createHostGroupTurnRecoveryAssembly, HOST_GROUP_SWITCH_HOLD_MAX_MS } from './provider-group-turn-recovery.ts';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test('the assembly wires the real guard, hold generation and timers into the one real coordinator', async (t) => {
  const profile = mkdtempSync(path.join(tmpdir(), 'group-turn-recovery-'));
  let assembly: ReturnType<typeof createHostGroupTurnRecoveryAssembly> | undefined;
  t.after(() => {
    assembly?.dispose();
    rmSync(profile, { recursive: true, force: true });
  });
  configureUserDataDir(profile);
  const guard = new InterruptedTurnAutoResumeGuard({ isEnabled: () => true, log: { debug() {}, warn() {} } } as never);
  let generation = 1;
  const released: number[] = [];
  const hooks: Array<{ token: number; hooks: ProviderGroupTurnErrorHooks }> = [];
  function makeExecutor() {
    return {
      mayHandleTurnError: () => true,
      onTurnError: async (_id: string, _signals: unknown, token: number, h: ProviderGroupTurnErrorHooks) => {
        hooks.push({ token, hooks: h });
        await new Promise<void>(() => {});
      },
    };
  }
  const dispatched = Promise.withResolvers<void>();
  let coordinator!: AgentInputCoordinator;
  assembly = createHostGroupTurnRecoveryAssembly({
    executor: () => makeExecutor() as never,
    canRetry: () => true, isWorker: () => false, acceptsAccountsExhausted: () => false,
    get coordinator() { return coordinator; },
    waitForReset: async () => true,
    scheduler: null,
    held: { release: (_id, holdId) => { released.push(holdId); }, discard() {}, adopt() {}, hasWorkerTerminal: () => false, noteUserAction() {} },
    log: { warn() {} },
    guard,
    inputQueue: { profileHoldGeneration: () => generation },
  });
  coordinator = new AgentInputCoordinator({
    emitProjection() {}, isTurnRunning: () => false, hasPendingInteraction: () => false,
    getAgentKind: () => 'codex', getSdkSessionId: async () => undefined,
    createUserMessage: async () => ({}) as never, touchUserSend: async () => undefined,
    sendToAgent: async (_s, _w, _c, sendOpts) => {
      await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
      return { kind: 'session-dispatch', source: 'test', dispatched: true };
    },
    onDispatchedUserTurn: () => dispatched.resolve(),
    steerToAgent: async () => {}, abortSession: async () => {}, closeSessionForRebuild: async () => {},
    providerGroupSwitchCandidate: assembly.providerGroupSwitchCandidate,
    claimExternalAutomaticRecovery: sessionId => guard.claimExternalAutomaticRecovery(sessionId).action === 'allow',
    onUsageLimitedTurnError: assembly.onUsageLimitedTurnError,
  });
  await coordinator.enqueue('s', {
    clientId: 'c', text: 'hi', persistedContent: 'hi', chatMessage: { role: 'user', content: 'hi', clientId: 'c' },
    workingDir: '/p', model: 'fixture', effort: 'medium', permissionMode: 'default', hostAcceptedAtMs: 1,
    createOpts: { agentKind: 'codex', workingDir: '/p', model: 'fixture' },
  } as AgentInputQueuedMessage);
  await dispatched.promise;
  coordinator.onTurnEvent('s', 'error', 'Selected model is at capacity', { reason: 'upstream-overload', errorStatus: 529 });
  await flush();
  assert.equal(hooks.length, 1);
  assert.equal(coordinator.getProviderGroupSwitchHoldId('s'), 1);
  assert.equal(HOST_GROUP_SWITCH_HOLD_MAX_MS, 180_000);
  const lease = assembly.lease.leaseRecovery('s', hooks[0]!.token);
  assert.ok(lease);
  assert.equal(assembly.lease.isLeaseCurrent('s', lease), true);
  generation++;
  assert.equal(assembly.lease.isLeaseCurrent('s', lease), false);
  assert.equal(hooks[0]!.hooks.notHandled?.(hooks[0]!.token), false);
  assembly.dispose();
  assert.deepEqual(released, []);
});
