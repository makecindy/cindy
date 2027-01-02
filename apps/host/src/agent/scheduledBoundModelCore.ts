import {
  applyScheduledModelSelection,
  createScheduledModelScope,
  ScheduledModelSelectionBusyError,
  type createScheduledModelSelectionResolver,
  type ScheduledModelSelection,
} from '../../../desktop/src/main/maker-ipc/scheduledModelSelection.js';
import { parseScheduledModelBaseline } from '../../../desktop/src/shared/scheduledModelBaseline.js';
import type { createScheduledModelBaselineStore } from '../../../desktop/src/main/maker-ipc/scheduledModelBaselineStore.js';
import type { createScheduledTaskAccounts } from '../../../desktop/src/main/maker-ipc/scheduledTaskAccounts.js';

type ScopePorts = Parameters<typeof createScheduledModelScope>[0];
type ApplyPorts = Parameters<typeof applyScheduledModelSelection>[1];
type RestoreOptions = Parameters<NonNullable<ScopePorts['recoverDisabledBaseline']>>[2];

export interface ScheduledBoundModelApply {
  signal?: AbortSignal;
  restoring?: boolean;
  check(): void;
}

export interface ScheduledBoundModelPorts extends Pick<ScopePorts, 'createId' | 'ownerEpoch' | 'onRestoreDeferred'> {
  store: ReturnType<typeof createScheduledModelBaselineStore>;
  accounts: Pick<ReturnType<typeof createScheduledTaskAccounts>, 'assertAvailable' | 'recordBeforeMove' | 'removedAccount' | 'resolveRestoreProfile' | 'restore'>;
  readTask(sessionId: string): Promise<(NonNullable<Awaited<ReturnType<ApplyPorts['getTarget']>>> & { scheduledModelBaseline?: string | null }) | null>;
  isTurnRunning(sessionId: string): boolean;
  hasOpenTurn(sessionId: string): boolean;
  hasUserPick(sessionId: string): boolean;
  hasPendingRoute(sessionId: string): boolean;
  bindingMatchesBaseline?: ScopePorts['bindingMatchesBaseline'];
  reconcileBinding?: ScopePorts['reconcileBinding'];
  recoverCommittedBinding?: ScopePorts['recoverCommittedBinding'];
  resolveSelection: ReturnType<typeof createScheduledModelSelectionResolver>;
  switchHarness(sessionId: string, route: ScheduledModelSelection, options: ScheduledBoundModelApply): ReturnType<ApplyPorts['switchHarness']>;
  applyModel(sessionId: string, route: ScheduledModelSelection, options: ScheduledBoundModelApply): Promise<void>;
  recoverDisabledBaseline(sessionId: string, baseline: string, options: RestoreOptions, check: () => void): Promise<boolean>;
  refusal(reason: 'scheduleBoundModelOtherDevice' | 'scheduleBoundModelPluginCompanion'): string;
}

export function createScheduledBoundModel(ports: ScheduledBoundModelPorts) {
  const assertSameDevice = (
    { agentDeviceId }: ScheduledModelSelection, task: Awaited<ReturnType<ScheduledBoundModelPorts['readTask']>>,
  ) => {
    if (task && agentDeviceId !== undefined && (agentDeviceId || null) !== (task.agentDeviceId ?? null))
      throw new Error(ports.refusal('scheduleBoundModelOtherDevice'));
  };
  const apply = (sessionId: string, selection: ScheduledModelSelection, options: ScheduledBoundModelApply) =>
    applyScheduledModelSelection(selection, {
      restoring: options.restoring,
      getTarget: () => ports.readTask(sessionId),
      isBusy: () => ports.isTurnRunning(sessionId),
      assertAccount: ports.accounts.assertAvailable,
      ...(options.restoring ? {} : { recordAccount: route => ports.accounts.recordBeforeMove(sessionId, route) }),
      async resolveSelection(route, task) {
        assertSameDevice(route, task ?? null);
        const resolved = await ports.resolveSelection(route, task);
        options.check();
        return resolved;
      },
      switchHarness: route => ports.switchHarness(sessionId, route, options),
      applyModel: route => ports.applyModel(sessionId, route, options),
    });
  const scope = (check: () => void) => createScheduledModelScope({
    read: ports.store.read,
    write: (...args) => { check(); return ports.store.write(...args); },
    clearNoop: (...args) => { check(); return ports.store.clearNoop(...args); },
    createId: ports.createId,
    ownerEpoch: ports.ownerEpoch,
    isBusy: sessionId => ports.isTurnRunning(sessionId) || ports.hasUserPick(sessionId),
    async prepareBaseline(sessionId) {
      if (ports.hasPendingRoute(sessionId))
        throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the selected model');
    },
    bindingMatchesBaseline: ports.bindingMatchesBaseline,
    reconcileBinding: ports.reconcileBinding
      ? (sessionId, baseline, profile) => {
          check();
          return ports.reconcileBinding!(sessionId, baseline, profile);
        }
      : undefined,
    recoverCommittedBinding: ports.recoverCommittedBinding
      ? (sessionId, baseline, rawBaseline, profile, sdkSessionId) => {
          check();
          return ports.recoverCommittedBinding!(sessionId, baseline, rawBaseline, profile, sdkSessionId, check);
        }
      : undefined,
    recoverDisabledBaseline: (sessionId, baseline, options) =>
      ports.recoverDisabledBaseline(sessionId, baseline, options, check),
    removedAccount: ports.accounts.removedAccount,
    resolveRestoreProfile: ports.accounts.resolveRestoreProfile,
    apply: (sessionId, profile) => apply(sessionId, profile, { restoring: true, check }),
    restorePriorTaskAccounts: ports.accounts.restore,
    onRestoreDeferred: (sessionId, error) => { check(); ports.onRestoreDeferred?.(sessionId, error); },
  });
  const begin = (sessionId: string, modelGroupId: string | null, check: () => void) =>
    scope(check).begin(sessionId, { modelGroupId });
  return {
    begin,
    async use(sessionId: string, selection: ScheduledModelSelection, options: Omit<ScheduledBoundModelApply, 'restoring'>) {
      if (ports.hasOpenTurn(sessionId)) throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      const task = await ports.readTask(sessionId);
      assertSameDevice(selection, task);
      const saved = parseScheduledModelBaseline(task?.scheduledModelBaseline);
      const ownAgentKind = saved && !saved.pendingBotProfileVersion ? saved.agentKind : task?.agentKind;
      if (task?.status === 'active' && task.source === 'bot' && ownAgentKind === 'acp')
        throw new Error(ports.refusal('scheduleBoundModelPluginCompanion'));
      await begin(sessionId, selection.modelGroupId ?? null, options.check);
      return apply(sessionId, selection, options);
    },
    async restoreBeforeFire(sessionId: string, options: RestoreOptions, check: () => void) {
      if (!(await ports.store.read(sessionId))?.baseline) return;
      if (ports.hasOpenTurn(sessionId)) throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
      await scope(check).restoreBeforeSend(sessionId, options);
    },
    async restoreBeforeSend(sessionId: string, options: RestoreOptions, check: () => void) {
      if ((await ports.store.read(sessionId))?.baseline) await scope(check).restoreBeforeSend(sessionId, options);
    },
  };
}
