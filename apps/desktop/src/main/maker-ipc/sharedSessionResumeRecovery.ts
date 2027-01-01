import { AsyncLocalStorage } from 'node:async_hooks';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import type { commitContextRebuild } from '../localDb/ipc/messages.js';
import type { sessions } from '../localDb/schema.js';
import { isUndeliveredSend } from '../remote-agent/undeliveredSend.js';
import { buildHandoff, type HandoffSourceMessage } from './agentHandoff.js';
import type { MakerSessionCreateOpts } from './sessionRequest.js';

type RecoveryRow = Pick<typeof sessions.$inferSelect,
  'sdkSessionId' | 'status' | 'agentKind' | 'agentDeviceId' | 'providerId' | 'model' | 'clearedAt'>;

export interface SharedSessionResumeRecoveryDeps {
  assertCurrent(): void;
  readGeneration(sessionId: string): number;
  getSessionRow(sessionId: string): Promise<RecoveryRow | undefined>;
  listMessages(sessionId: string): Promise<{ messages: HandoffSourceMessage[]; complete: boolean }>;
  resolveHandoffWindow?(sessionId: string, route: {
    agentKind: MakerSessionCreateOpts['agentKind'];
    agentDeviceId: string;
    model: string;
    providerId: string | null;
    workingBudget?: number | null;
  }): Promise<number | null>;
  commit: typeof commitContextRebuild;
  setPending(sessionId: string, handoff: string, generation: number): void;
  captureReload?(sessionId: string): () => void;
  publish(sessionId: string): void;
}

const RESUME_REFUSAL = '[REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer';

const undispatchedInput = new AsyncLocalStorage<Set<string>>();

export function isUndeliveredResumeRefusal(error: unknown): boolean {
  return error instanceof Error && error.message === RESUME_REFUSAL && isUndeliveredSend(error);
}

export async function withUndispatchedInput<T>(clientIds: Iterable<string>, run: () => Promise<T>): Promise<T> {
  const excluded = new Set(clientIds);
  try {
    return await undispatchedInput.run(excluded, run);
  } finally {
    excluded.clear();
  }
}

export async function withSharedSessionResumeRecovery<T>(
  options: MakerSessionCreateOpts,
  start: () => Promise<T>,
  deps: SharedSessionResumeRecoveryDeps,
): Promise<T> {
  const sessionId = options.id;
  const resumeId = options.resumeSessionId;
  const generation = sessionId ? deps.readGeneration(sessionId) : undefined;
  try {
    return await start();
  } catch (error) {
    if (!sessionId || !resumeId || !isProviderShareAgentDeviceId(options.agentDeviceId) || options.remoteHostId ||
      options.agentKind === 'acp' || !(error instanceof Error) ||
      error.message !== RESUME_REFUSAL) throw error;
    const assertCurrent = () => {
      deps.assertCurrent();
      if (deps.readGeneration(sessionId) !== generation) throw new Error('Session history changed during resume recovery');
    };
    assertCurrent();
    const row = await deps.getSessionRow(sessionId);
    assertCurrent();
    const kind = options.agentKind === 'claude-code' ? 'cc' : options.agentKind;
    if (!row || row.status === 'deleted' || row.sdkSessionId !== resumeId || row.agentKind !== kind ||
      row.agentDeviceId !== options.agentDeviceId || row.providerId !== (options.providerId ?? null) ||
      row.model !== options.model || !row.model) throw error;
    const history = await deps.listMessages(sessionId);
    const targetContextWindow = await deps.resolveHandoffWindow?.(sessionId, {
      agentKind: options.agentKind, agentDeviceId: options.agentDeviceId!, model: row.model,
      providerId: row.providerId, workingBudget: options.contextWindowBudget,
    });
    assertCurrent();
    const excluded = undispatchedInput.getStore();
    const messages = history.messages.filter(message =>
      !(message.role === 'user' && message.clientId && excluded?.has(message.clientId)));
    const { handoff, handoffCoverage } = buildHandoff(messages, {
      sqlTruncated: !history.complete,
      targetContextWindow,
      fromLabel: options.agentKind, toLabel: options.agentKind, sessionId, reason: 'native-session-recovery',
    });
    const reloadStaleHandoff = deps.captureReload?.(sessionId);
    await deps.commit(sessionId, handoff, {
      reason: 'native-session-recovery', handoffCoverage, sourceUserClientId: null,
      sourceAgentKind: kind, sourceModel: row.model, sourceProviderId: row.providerId,
      expectedClearedAt: row.clearedAt,
      expectedSdkSessionId: resumeId,
    });
    try {
      assertCurrent();
    } catch (interrupted) {
      if (deps.readGeneration(sessionId) === generation) reloadStaleHandoff?.();
      throw interrupted;
    }
    deps.setPending(sessionId, handoff, generation!);
    options.resumeSessionId = undefined;
    const vendorOptions = { ...options.vendorOptions };
    for (const key of ['resumeSessionAt', 'forkSession', 'threadId', 'tailTurnsToDrop', '_cindyRequireNativeResume']) {
      delete vendorOptions[key];
    }
    options.vendorOptions = vendorOptions;
    deps.publish(sessionId);
    assertCurrent();
  }
  return start();
}
