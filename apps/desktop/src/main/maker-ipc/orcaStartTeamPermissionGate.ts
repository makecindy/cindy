import {
  isFullAccessLeadPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode.js';
import type { OrcaWorkerPermissionConfirmDecision } from './orcaWorkerPermissionConfirmBridge.js';

export interface OrcaStartTeamPermissionGateParams {
  leadSessionId: string;
  workerPermissionMode?: OrcaWorkerPermissionMode;
  /** 为 false 时只作用于当前 Team，不把显式模式回写到全局 Worker 权限偏好。 */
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

/**
 * Agent tool 把 Worker 默认权限提升为 Full access 前的 Main 侧门禁。
 *
 * lifecycle.startTeam 同时负责更新偏好和创建 Team，因此必须在用户确认成功后才能调用。
 * 若当前 Lead 本身已是完全访问（`bypassPermissions`），本 Team 默认就是完全访问，无需再弹确认，
 * 但也不会在未确认的情况下改写其它非完全访问任务所用的全局 `auto` 偏好。
 */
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
