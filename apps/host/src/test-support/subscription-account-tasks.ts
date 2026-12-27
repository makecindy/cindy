import { eq } from 'drizzle-orm';

import { createHostContextRecoveryRollover } from '../agent/context-recovery-assembly.ts';
import type { createHostProviderConfig } from '../agent/provider-config.ts';
import type { createHostAgentGraph } from '../agent/runtime.ts';
import { createHostRuntimeSelection } from '../agent/runtime-selection.ts';
import type { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.ts';

type Session = Awaited<ReturnType<ReturnType<typeof createHostAgentGraph>['maker']['createSession']>>;

export interface SubscriptionAccountTasksSetup {
  client: ReturnType<typeof createDbClientForHandle>;
  graph: ReturnType<typeof createHostAgentGraph>;
  config: ReturnType<typeof createHostProviderConfig>;
  project: string;
  agentKind: 'claude-code' | 'codex';
  model: string;
  codexHistory?: object;
  held(): boolean;
  started?(taskId: string, sdkSessionId: string): void;
}

export function subscriptionAccountTasks({ client, graph, config, project, agentKind, model, codexHistory = {}, held, started }: SubscriptionAccountTasksSetup) {
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const dbKind = agentKind === 'codex' ? 'codex' : 'cc';
  const runTask = async (id: string, providerId: string | null, extra: object = {}): Promise<Session> => {
    const session = await graph.maker.createSession({ id, agentKind, model, workingDir: project, providerId, ...extra } as never);
    const finished = new Promise<void>((resolve, reject) => {
      session.onEvent((event: { type: string; data?: unknown }) => {
        if (event.type === 'done') resolve();
        else if (event.type === 'error') reject(new Error(JSON.stringify(event.data)));
      });
    });
    await session.send('hello');
    await finished;
    return session;
  };
  const taskRow = async (id: string) => (await client.drizzle.select().from(sessions).where(eq(sessions.id, id)))[0]!;
  const startedTask = async (id: string, providerId: string) => {
    const session = await runTask(id, providerId);
    const sdkSessionId = session.sdkSessionId as string;
    await session.close();
    started?.(id, sdkSessionId);
    await client.drizzle.update(sessions).set({ sdkSessionId, contextTokens: 5_000 }).where(eq(sessions.id, id));
    await client.drizzle.insert(messages).values((['user', 'assistant'] as const).map((role, index) => (
      { id: `${id}-${role}`, clientId: `${id}-${role}`, sessionId: id, role, content: JSON.stringify(`First ${role} message`), createdAt: index + 1 })));
    return sdkSessionId;
  };
  const rollover = createHostContextRecoveryRollover({
    getMaker: () => graph.maker, publish() {}, codexHistory, persistMessage: async () => {}, log: quiet,
    resolveVerifiedWindow: () => 200_000, resolveHandoffWindow: async () => 200_000, pendingHandoff: { set() {}, readGeneration: () => 0 },
  } as never, { assertCurrent() {}, drainHistories: async () => {}, coordinator: { clearError() {} }, resetWireNotes() {}, noteRebuilt() {},
    behindDurableWrites: async (_id: string, _label: string, write: () => Promise<void>) => write() } as never);
  const sendNext = async (id: string) => {
    await rollover.prepareUnhealthySession(id, `${id}-next`);
    const { providerId, sdkSessionId } = await taskRow(id);
    await runTask(id, providerId!, sdkSessionId ? { resumeSessionId: sdkSessionId } : {});
  };
  const chooseConnection = (id: string, providerId: string) =>
    client.drizzle.update(sessions).set({ providerId }).where(eq(sessions.id, id));
  const routeTo = async (id: string, target: { providerId: string; accountId?: string }, crossAccount: boolean) => {
    const selection = createHostRuntimeSelection({
      getMaker: () => graph.maker, getMakerIfReady: () => graph.maker, publish() {}, createDbMessage: async () => {}, log: quiet,
      pendingHandoff: { set() {}, readGeneration: () => 0 }, listProviderViews: async () => config.publicViews(),
      resolveConfiguredContextWindow: () => 200_000, readStoredSessionContextWindowBudget: async () => null,
      contextWindowBudgetChangesEffectiveWindow: () => false, codexProxyAuthInjectionState: () => null,
      inputQueue: { contextRecoveryRollover: () => rollover, accountSelectionReplay: () => undefined, sessionDbAgentKind: () => dbKind,
        isTurnRunning: () => false, isHeldForDesktop: held, profileRouteStartupSignal: () => new AbortController().signal,
        wakeSession() {}, refreshQueuedRoute() {}, cancelUsageLimitWait() {} },
      modelGroups: { projectBinding: () => null, readBeforeSendSessionRow: taskRow, describeTurnSwitchCause: () => 'source unavailable', commitTurnRoutePick() {},
        evaluateTurnRouting: async (_id: string, _current: unknown, turn: { excludedCandidateKeys?: ReadonlySet<string> }) => turn.excludedCandidateKeys?.size
          ? { action: 'keep', reason: 'no-alternative' }
          : { action: 'switch', cause: 'preflight-unavailable', selection: { type: 'route', id: 'smart' }, groupName: 'Smart', fromLabel: 'Main', toLabel: 'Other',
            crossEngine: false, crossLocation: false, ...(crossAccount ? { crossAccount: true } : {}),
            target: { agentKind: dbKind, model, agentDeviceId: null, ...target } } },
    } as never);
    await selection.applyPendingAgentSwitch(id);
  };
  return { runTask, taskRow, startedTask, sendNext, chooseConnection, routeTo };
}
