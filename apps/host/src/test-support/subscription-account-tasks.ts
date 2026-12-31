import { eq } from 'drizzle-orm';

import { createHostContextRecoveryRollover } from '../agent/context-recovery-assembly.ts';
import { createHostAgentHandoffPending } from '../agent/handoff-pending.ts';
import { createInputQueue } from '../agent/input-queue.mjs';
import type { createHostProviderConfig } from '../agent/provider-config.ts';
import type { createHostAgentGraph } from '../agent/runtime.ts';
import { createHostRuntimeSelection } from '../agent/runtime-selection.ts';
import { createHostMessageStore } from '../message-store.ts';
import type { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.ts';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import { clearSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';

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
  after(step: () => unknown): void;
}

export function subscriptionAccountTasks({ client, graph, config, project, agentKind, model, codexHistory = {}, held, started, after }: SubscriptionAccountTasksSetup) {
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
  const persistRoute = async (id: string, providerId: string) => { await client.drizzle.update(sessions).set({ providerId }).where(eq(sessions.id, id)); };
  let rebuilt = () => {};
  const recovery = { getMaker: () => graph.maker, publish() {}, codexHistory, persistRoute, log: quiet,
    resolveVerifiedWindow: () => 200_000, resolveHandoffWindow: async () => 200_000 };
  const rollover = createHostContextRecoveryRollover({ ...recovery, persistMessage: async () => {}, pendingHandoff: { set() {}, readGeneration: () => 0 } } as never, { assertCurrent() {}, drainHistories: async () => {}, coordinator: { clearError() {} }, resetWireNotes() {}, noteRebuilt() {},
    behindDurableWrites: async (_id: string, _label: string, write: () => Promise<void>) => write() } as never);
  const sendNext = async (id: string) => {
    await rollover.prepareUnhealthySession(id, `${id}-next`);
    const { providerId, sdkSessionId } = await taskRow(id);
    await runTask(id, providerId!, sdkSessionId ? { resumeSessionId: sdkSessionId } : {});
  };
  const chooseConnection = (id: string, providerId: string) =>
    client.drizzle.update(sessions).set({ providerId }).where(eq(sessions.id, id));
  const modelSelection = (evaluateTurnRouting: (id: string, current: unknown, turn: { excludedCandidateKeys?: ReadonlySet<string> }) => Promise<object>) =>
    createHostRuntimeSelection({
      getMaker: () => graph.maker, getMakerIfReady: () => graph.maker, publish() {}, createDbMessage: async () => {}, log: quiet,
      pendingHandoff: { set() {}, readGeneration: () => 0 }, listProviderViews: async () => config.publicViews(),
      resolveConfiguredContextWindow: () => 200_000, readStoredSessionContextWindowBudget: async () => null,
      contextWindowBudgetChangesEffectiveWindow: () => false, codexProxyAuthInjectionState: () => null,
      inputQueue: { contextRecoveryRollover: () => rollover, accountSelectionReplay: () => undefined, sessionDbAgentKind: () => dbKind,
        isTurnRunning: () => false, isHeldForDesktop: held, profileRouteStartupSignal: () => new AbortController().signal,
        wakeSession() {}, refreshQueuedRoute() {}, cancelUsageLimitWait() {} },
      modelGroups: { projectBinding: () => null, readBeforeSendSessionRow: taskRow, describeTurnSwitchCause: () => 'source unavailable', commitTurnRoutePick() {},
        evaluateTurnRouting },
    } as never);
  const routeTo = async (id: string, target: { providerId: string; accountId?: string }, crossAccount: boolean) => {
    await modelSelection(async (_id, _current, turn) => turn.excludedCandidateKeys?.size
      ? { action: 'keep', reason: 'no-alternative' }
      : { action: 'switch', cause: 'preflight-unavailable', selection: { type: 'route', id: 'smart' }, groupName: 'Smart', fromLabel: 'Main', toLabel: 'Other',
        crossEngine: false, crossLocation: false, ...(crossAccount ? { crossAccount: true } : {}),
        target: { agentKind: dbKind, model, agentDeviceId: null, ...target } }).applyPendingAgentSwitch(id);
  };
  const pickConnection = async (id: string, providerId: string) => {
    const selection = modelSelection(async () => ({ action: 'keep', reason: 'user-pick' }));
    await selection.setModel(id, model, providerId, undefined, undefined);
    await selection.applyPendingAgentSwitch(id);
    clearSessionProvider(id);
  };
  const chat = async (id: string, providerId: string) => {
    await client.drizzle.insert(sessions).values({ id, source: 'desktop', status: 'active', agentKind: dbKind, model, providerId,
      workingDir: project, agentDeviceId: null, createdAt: 1, updatedAt: 1 });
    setSessionProvider(id, providerId);
    after(() => clearSessionProvider(id));
    let ended = 0;
    let texts = 0;
    let failure: string | null = null;
    let wake = () => {};
    const pendingHandoff = createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot, publish() {}, log: quiet });
    const persistMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} });
    const queue = createInputQueue({
      getMaker: () => graph.maker, getOwner: getCurrentDbClientSnapshot, readSession: getSessionRowSnapshotStrict, admitLocalRoute: async () => {}, sent() {},
      checkTurnProvider: (session: Session) => graph.checkTurnProvider(session), persistMessage, pendingHandoff, isContextRecoveryOpen: () => true,
      createContextRecoveryRollover: (runtime: Parameters<typeof createHostContextRecoveryRollover>[1]) =>
        createHostContextRecoveryRollover({ ...recovery, persistMessage, pendingHandoff } as never,
          { ...runtime, drainHistories: async () => { rebuilt(); await runtime.drainHistories(); } }),
      hub: { publish(event: { sessionId?: string; type?: string; data?: { message?: string; isTerminal?: boolean } }) {
        if (event.sessionId === id && event.type === 'text') texts++;
        if (event.sessionId === id && (event.type === 'done' || (event.type === 'error' && event.data?.isTerminal))) {
          ended++;
          failure = event.type === 'error' ? event.data?.message ?? 'failed' : null;
        }
        wake();
      } },
    });
    after(() => queue.dispose());
    const settled = async (from: number): Promise<string | null> => {
      for (;;) {
        const { error, turnInProgress } = queue.projection(id);
        if (!turnInProgress && !queue.isTurnRunning(id) && (error || ended > from)) return error ?? failure;
        if (ended > from) await new Promise<void>(resolve => { setImmediate(resolve); });
        else await new Promise<void>(resolve => { wake = resolve; });
      }
    };
    const run = async (start: () => Promise<unknown>) => { const from = ended; await start(); return settled(from); };
    return { queue,
      async answering(text: string) {
        const before = texts;
        await queue.enqueue(id, { clientId: text, text });
        while (texts === before) await new Promise<void>(resolve => { wake = resolve; });
      },
      say: (text: string) => run(() => queue.enqueue(id, { clientId: text, text })),
      retry: () => run(() => queue.retryLastError(id)),
      async idle() { while (queue.projection(id).turnInProgress || queue.isTurnRunning(id)) await new Promise<void>(resolve => { setImmediate(resolve); }); },
      async said() {
        await queue.drainHistories();
        const rows = await client.drizzle.select().from(messages).where(eq(messages.sessionId, id)).orderBy(messages.createdAt);
        return rows.filter(row => row.role === 'user').map(row => row.clientId);
      } };
  };
  return { runTask, taskRow, startedTask, sendNext, chooseConnection, pickConnection, routeTo, chat, onRebuild: (step: () => void) => { rebuilt = step; } };
}
