import type { sessions } from '../localDb/schema.js';
import { buildHandoff } from './agentHandoff.js';
import type { MakerSessionCreateOpts } from './sessionRequest.js';
import type { SharedSessionResumeRecoveryDeps } from './sharedSessionResumeRecovery.js';

type Row = Pick<typeof sessions.$inferSelect, 'source' | 'status' | 'remoteHostId' | 'orcaRole' |
  'agentKind' | 'agentDeviceId' | 'model' | 'providerId' | 'sdkSessionId' | 'clearedAt'>;

export interface CloudModelResumeDeps extends Pick<SharedSessionResumeRecoveryDeps,
  'assertCurrent' | 'readGeneration' | 'listMessages' | 'commit' | 'setPending' | 'resolveHandoffWindow'> {
  readRow(id: string): Promise<Row | undefined>;
  eligible(id: string): boolean;
  selfId(): string | null;
  accessRevision(peer: string): string;
  denied(peer: string): boolean;
  reachable(peer: string): boolean;
  findDevice(formerModelDeviceId: string): Promise<string | null>;
  checkModel(peer: string, agent: 'claude-code' | 'codex' | 'pi', model: string, provider: string): Promise<number | null>;
  publish(id: string, device: string): void;
}

function physical(id: string | null | undefined): id is string {
  return !!id && id !== 'local' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

export async function recoverCloudModelBeforeStart(options: MakerSessionCreateOpts, deps: CloudModelResumeDeps) {
  const { id, resumeSessionId, agentDeviceId: from, agentKind, model, providerId, vendorOptions } = options;
  if (!id || !resumeSessionId || resumeSessionId.startsWith('<') || !physical(from) || !model || !providerId ||
      options.remoteHostId || options.deviceHosted || options.reviewMode || options.botRuntimeProfile || options.orcaRole ||
      (agentKind !== 'claude-code' && agentKind !== 'codex' && agentKind !== 'pi') ||
      vendorOptions?.forkSession || vendorOptions?.resumeSessionAt || vendorOptions?.tailTurnsToDrop ||
      vendorOptions?._cindyRequireNativeResume || deps.reachable(from) || deps.denied(from) || !deps.eligible(id)) return;

  const self = deps.selfId();
  if (!self || from === self) return;
  const generation = deps.readGeneration(id);
  const oldRevision = deps.accessRevision(from);
  const assertCurrent = () => {
    deps.assertCurrent();
    if (deps.selfId() !== self || deps.readGeneration(id) !== generation || !deps.eligible(id)
      || deps.reachable(from) || deps.denied(from) || deps.accessRevision(from) !== oldRevision) {
      throw new Error('Model route changed while checking the restored computer');
    }
  };
  assertCurrent();
  const row = await deps.readRow(id);
  assertCurrent();
  const kind = agentKind === 'claude-code' ? 'cc' : agentKind;
  if (!row || row.status !== 'active' || row.source !== 'desktop' || row.remoteHostId || row.orcaRole ||
      row.sdkSessionId !== resumeSessionId || row.agentKind !== kind || row.model !== model ||
      row.providerId !== providerId || row.agentDeviceId !== from) return;

  const to = await deps.findDevice(from).catch(() => null);
  assertCurrent();
  if (!physical(to) || to === from || to === self || deps.denied(to) || !deps.reachable(to)) return;
  const revision = deps.accessRevision(to);
  const assertTarget = () => {
    assertCurrent();
    if (deps.denied(to) || !deps.reachable(to) || deps.accessRevision(to) !== revision) {
      throw new Error('Restored model device is no longer available');
    }
  };
  const liveWindow = await deps.checkModel(to, agentKind, model, providerId);
  assertTarget();
  const window = await deps.resolveHandoffWindow?.(id, {
    agentKind, agentDeviceId: to, model, providerId, workingBudget: options.contextWindowBudget,
  });
  assertTarget();
  const history = await deps.listMessages(id);
  assertTarget();
  if (!history.messages.some(message => message.role === 'user' || message.role === 'assistant')) return;
  const { handoff, handoffCoverage } = buildHandoff(history.messages, {
    sqlTruncated: !history.complete, targetContextWindow: window ?? liveWindow,
    fromLabel: agentKind, toLabel: agentKind, sessionId: id, reason: 'native-session-recovery',
  });
  await deps.commit(id, handoff, {
    reason: 'native-session-recovery', handoffCoverage, sourceUserClientId: null,
    sourceAgentKind: kind, sourceModel: model, sourceProviderId: providerId,
    expectedClearedAt: row.clearedAt, expectedSdkSessionId: resumeSessionId,
    restoredModelRoute: { from, to, agentKind: kind, model, providerId },
  });
  deps.assertCurrent();
  if (deps.selfId() !== self || deps.readGeneration(id) !== generation) {
    throw new Error('Model route changed while checking the restored computer');
  }
  deps.setPending(id, handoff, generation);
  options.agentDeviceId = to;
  options.resumeSessionId = undefined;
  options.vendorOptions = { ...vendorOptions };
  delete options.vendorOptions.threadId;
  deps.publish(id, to);
  assertTarget();
}
