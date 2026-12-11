import {
  isFullAccessLeadPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode.js';
import type { OrcaWorkerPermissionConfirmDecision } from './orcaWorkerPermissionConfirmBridge.js';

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

export async function createSavedTeamWorkerWithPermissionGate<TResult>(
  leadSessionId: string,
  workerPermissionMode: OrcaWorkerPermissionMode | undefined,
  assertCurrent: () => void,
  deps: Omit<OrcaStartTeamPermissionGateDeps<TResult>, 'startTeam' | 'getCurrentWorkerPermissionMode'> & {
    createWorker(mode: OrcaWorkerPermissionMode | undefined): Promise<TResult>;
  },
): Promise<OrcaStartTeamPermissionGateResult<TResult>> {
  assertCurrent();
  const result = await startOrcaTeamWithPermissionGate({ leadSessionId, workerPermissionMode }, {
    ...deps,
    getCurrentWorkerPermissionMode: () => 'auto',
    startTeam: params => {
      assertCurrent();
      return deps.createWorker(params.workerPermissionMode);
    },
  });
  assertCurrent();
  if (result && typeof result === 'object' && 'ok' in result && result.ok === false && 'errorCode' in result) {
    if (result.errorCode === 'USER_CANCELLED') return { ok: false, errorCode: 'USER_CANCELLED', message: '用户未确认这个 Worker 的 Full access，本项未创建。' };
    if (result.errorCode === 'CONFIRM_TIMEOUT') return { ok: false, errorCode: 'CONFIRM_TIMEOUT', message: '这个 Worker 的 Full access 确认超时，本项未创建。' };
  }
  return result;
}
