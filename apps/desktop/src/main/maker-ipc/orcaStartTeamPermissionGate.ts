import type { SavedTeamBatchApproval, SavedTeamBatchApprovalResult } from '@cindy/mcps';

import {
  isFullAccessLeadPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode.js';
import type { OrcaWorkerPermissionConfirmBridge, OrcaWorkerPermissionConfirmCopy, OrcaWorkerPermissionConfirmDecision } from './orcaWorkerPermissionConfirmBridge.js';

export interface OrcaStartTeamPermissionGateParams {
  leadSessionId: string;
  workerPermissionMode?: OrcaWorkerPermissionMode;
  persistWorkerPermissionMode?: boolean;
}

interface OrcaStartTeamPermissionGateDeps<TResult> {
  getCurrentWorkerPermissionMode: () => OrcaWorkerPermissionMode;
  getLeadPermissionMode?: (
    leadSessionId: string,
  ) => Promise<string | null | undefined> | string | null | undefined;
  requestFullAccessConfirmation: (
    leadSessionId: string,
  ) => Promise<OrcaWorkerPermissionConfirmDecision>;
  startTeam: (params: OrcaStartTeamPermissionGateParams) => Promise<TResult>;
}

export type OrcaStartTeamPermissionGateResult<TResult> =
  TResult | { ok: false; errorCode: 'USER_CANCELLED' | 'CONFIRM_TIMEOUT'; message: string };

export async function startOrcaTeamWithPermissionGate<TResult>(
  params: OrcaStartTeamPermissionGateParams,
  deps: OrcaStartTeamPermissionGateDeps<TResult>,
): Promise<OrcaStartTeamPermissionGateResult<TResult>> {
  const currentPreference = deps.getCurrentWorkerPermissionMode();
  const upgradingFromAuto =
    currentPreference !== 'bypassPermissions' &&
    params.workerPermissionMode === 'bypassPermissions';
  const leadIsFullAccess =
    upgradingFromAuto &&
    isFullAccessLeadPermissionMode(await deps.getLeadPermissionMode?.(params.leadSessionId));
  const requiresConfirmation = upgradingFromAuto && !leadIsFullAccess;
  if (requiresConfirmation) {
    const decision = await deps.requestFullAccessConfirmation(params.leadSessionId);
    if (!decision.confirmed) {
      return {
        ok: false,
        errorCode: decision.reason === 'timeout' ? 'CONFIRM_TIMEOUT' : 'USER_CANCELLED',
        message:
          decision.reason === 'timeout'
            ? 'Worker Full access 确认超时，本次未更新默认权限，也未开启协同。'
            : '用户未确认 Worker Full access，本次未更新默认权限，也未开启协同。',
      };
    }
  }
  return deps.startTeam(
    leadIsFullAccess ? { ...params, persistWorkerPermissionMode: false } : params,
  );
}

export async function approveSavedTeamBatch(
  batch: SavedTeamBatchApproval,
  deps: {
    getCurrentWorkerPermissionMode(): OrcaWorkerPermissionMode;
    getLeadPermissionMode: NonNullable<OrcaStartTeamPermissionGateDeps<unknown>['getLeadPermissionMode']>;
    confirm: OrcaWorkerPermissionConfirmBridge;
    copy: Omit<OrcaWorkerPermissionConfirmCopy, 'action'>;
    hasConfirmationChannel?(id: string): boolean;
  },
): Promise<SavedTeamBatchApprovalResult> {
  const ended = { ok: false, errorCode: 'TEAM_ENDED_SKIPPED', message: '本批绑定的协同已结束或更换，未尝试创建。' } as const;
  batch.assertCurrent();
  const explicitFullAccess = batch.tool === 'start_team' && batch.workerPermissionMode === 'bypassPermissions';
  const leadIsFullAccess = (explicitFullAccess || batch.fullAccessWorkers.length > 0)
    && isFullAccessLeadPermissionMode(await deps.getLeadPermissionMode(batch.leadSessionId));
  const upgradingDefault = explicitFullAccess && deps.getCurrentWorkerPermissionMode() !== 'bypassPermissions';
  if (!await batch.isTeamCurrent()) return ended;
  batch.assertCurrent();
  if (leadIsFullAccess || (!upgradingDefault && !batch.fullAccessWorkers.length)) {
    return {
      ok: true, confirmedUpgrade: false,
      ...(explicitFullAccess && upgradingDefault && leadIsFullAccess ? { persistWorkerPermissionMode: false as const } : {}),
    };
  }
  if (deps.hasConfirmationChannel?.(batch.leadSessionId) === false)
    return { ok: false, errorCode: 'USER_CANCELLED', message: '请在已连接的设备上打开这个任务，确认成员的 Full access。' };
  const decision = await deps.confirm.request(batch.leadSessionId, {
    ...deps.copy,
    action: {
      toolName: `mcp__cindy_orca__${batch.tool}`,
      input: { ...batch.approval, workers: batch.fullAccessWorkers },
      confirmation: 'orca_worker_full_access',
    },
  }, () => {
    try { batch.assertCurrent(); return true; } catch { return false; }
  }, { batchId: batch.batchId, teamId: batch.teamId, signal: batch.signal });
  if ((!decision.confirmed && decision.reason === 'team_ended') || !await batch.isTeamCurrent()) return ended;
  batch.assertCurrent();
  if (!decision.confirmed) return decision.reason === 'timeout'
    ? { ok: false, errorCode: 'CONFIRM_TIMEOUT', message: 'Full access 确认超时，未开启协同或创建成员。' }
    : { ok: false, errorCode: 'USER_CANCELLED', message: '未确认本批成员的 Full access，未开启协同或创建成员。' };
  return { ok: true, confirmedUpgrade: upgradingDefault };
}
