import type { AcpActionRequiredDetails, byokModelRelayErrorReason } from '@cindy/maker-shared/error-redaction';
import type { SessionSendResult } from '@cindy/maker-core';
import {
  assertSendDispatched,
  SESSION_UNAVAILABLE_CODES,
  toSessionDispatchOutcome,
  type SessionDispatchOutcome,
} from '@cindy/maker-core';

import { createLogger } from '../logger.js';

const log = createLogger('maker-send-outcome');

export const HOST_SEND_FAILURE_CODES = [
  'WORKDIR_MISSING',
  'LAZY_CREATE_FAILED',
  'REHYDRATE_FAILED',
  'SESSION_NOT_FOUND',
  'HOST_NOT_READY',
  'SESSION_RUNNING',
  'CREDENTIAL_SWITCH_BUSY',
  'SEND_FAILED',
  'PLUGIN_TURN_SKIPPED',
  'PLUGIN_TURN_BLOCKED',
] as const;

export type HostSendFailureCode = (typeof HOST_SEND_FAILURE_CODES)[number];

export const HOST_STARTUP_ERROR_REASON = Symbol('hostStartupErrorReason');
export const LOCAL_ACP_STARTUP_RETRY_GENERATION = Symbol('localAcpStartupRetryGeneration');
export const TOOLS_DISABLED_UNSUPPORTED = Symbol('toolsDisabledUnsupported');

export type HostSendOutcome = {
  kind: 'host-send';
  accepted: false;
  code: HostSendFailureCode;
  message: string;
  [HOST_STARTUP_ERROR_REASON]?: ReturnType<typeof byokModelRelayErrorReason>;
  [LOCAL_ACP_STARTUP_RETRY_GENERATION]?: number;
  [TOOLS_DISABLED_UNSUPPORTED]?: true;
  busySessionIds?: string[];
  actionRequired?: AcpActionRequiredDetails;
  startupAdmission?: 'subscription-account-limited' | 'subscription-account-unavailable' | 'model-not-found' | 'no-automatic-replay';
  startupReplayScope?: 'full-bootstrap' | 'none';
  remoteAgentDeviceId?: string;
  accountReadRetryAt?: number;
};

export type DesktopSessionDispatchSuccess = {
  kind: 'session-dispatch';
  source: string;
  dispatched: true;
};

export type DesktopSessionDispatchFailure = {
  kind: 'session-dispatch';
  source: string;
} & Extract<SessionDispatchOutcome, { dispatched: false }>;

export type DesktopSessionDispatchOutcome =
  | DesktopSessionDispatchSuccess
  | DesktopSessionDispatchFailure;

export type DesktopSendOutcome = HostSendOutcome | DesktopSessionDispatchOutcome;

export type DesktopMakerSendResult =
  | { accepted: true; outcome: DesktopSessionDispatchSuccess }
  | { accepted: false; reason: HostSendFailureCode; outcome: HostSendOutcome }
  | {
      accepted: false;
      reason: DesktopSessionDispatchFailure['reason'];
      outcome: DesktopSessionDispatchFailure;
    };

export interface SendOutcomeLogContext {
  owner: string;
  entrypoint: string;
  sessionId?: string;
  agentKind?: string;
  action: string;
  context: string;
}

export interface SanitizedSendOutcomeError {
  errorName?: string;
  errorCode?: string;
  errorKind?: string;
  safeMessage?: string;
}

export function createHostSendFailure(
  code: HostSendFailureCode,
  message: string,
  extra?: Pick<HostSendOutcome, 'busySessionIds' | 'startupAdmission' | 'startupReplayScope' | 'remoteAgentDeviceId' | 'accountReadRetryAt' | 'actionRequired'>,
): HostSendOutcome {
  return {
    kind: 'host-send',
    accepted: false,
    code,
    message,
    ...(extra?.accountReadRetryAt !== undefined ? { accountReadRetryAt: extra.accountReadRetryAt } : {}),
    ...(extra?.actionRequired ? { actionRequired: extra.actionRequired } : {}),
    ...(extra?.startupAdmission ? { startupAdmission: extra.startupAdmission } : {}),
    ...(extra?.startupReplayScope ? { startupReplayScope: extra.startupReplayScope } : {}),
    ...(extra?.remoteAgentDeviceId ? { remoteAgentDeviceId: extra.remoteAgentDeviceId } : {}),
    ...(extra?.busySessionIds ? { busySessionIds: [...extra.busySessionIds] } : {}),
  };
}

export function toDesktopSessionDispatchOutcome(
  result: SessionSendResult,
  meta: { source: string; context: string },
): DesktopSessionDispatchOutcome {
  const outcome = toSessionDispatchOutcome(result, meta.context);
  if (outcome.dispatched) {
    return {
      kind: 'session-dispatch',
      source: meta.source,
      dispatched: true,
    };
  }
  return {
    kind: 'session-dispatch',
    source: meta.source,
    ...outcome,
  };
}

export function toCompatibleMakerSendResult(
  outcome: DesktopSendOutcome,
): DesktopMakerSendResult {
  if (outcome.kind === 'host-send') {
    return {
      accepted: false,
      reason: outcome.code,
      outcome,
    };
  }
  if (outcome.dispatched) {
    return { accepted: true, outcome };
  }
  return {
    accepted: false,
    reason: outcome.reason,
    outcome,
  };
}

const SAFE_ERROR_NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const HOST_SEND_FAILURE_CODE_SET: ReadonlySet<string> = new Set([
  ...HOST_SEND_FAILURE_CODES,
  ...SESSION_UNAVAILABLE_CODES,
  'PRECONDITION_FAILED',
  'SESSION_CLEANUP_PENDING',
]);

export function sanitizeSendOutcomeError(err: unknown): SanitizedSendOutcomeError {
  if (!(err instanceof Error)) {
    return { errorKind: typeof err };
  }
  const rawName = typeof err.name === 'string' ? err.name : '';
  const errorName = SAFE_ERROR_NAME_RE.test(rawName) ? rawName : 'Error';
  const rawCode = (err as { code?: unknown }).code;
  const code = typeof rawCode === 'string' && HOST_SEND_FAILURE_CODE_SET.has(rawCode)
    ? rawCode
    : undefined;
  return {
    errorName,
    ...(errorName === 'Error' && rawName !== 'Error' ? { errorKind: 'unknown' } : {}),
    ...(code ? { errorCode: code } : {}),
    safeMessage: code ?? errorName,
  };
}

export function assertDesktopSendDispatched(
  result: SessionSendResult,
  context: string,
): void {
  assertSendDispatched(result, context);
}

export function observeFireAndForgetSendOutcome(
  promise: Promise<SessionSendResult>,
  meta: SendOutcomeLogContext,
): void {
  promise
    .then((result) => {
      const outcome = toDesktopSessionDispatchOutcome(result, {
        source: 'fire-and-forget',
        context: meta.context,
      });
      if (!outcome.dispatched) {
        log.warn('fire-and-forget send not dispatched', {
          kind: outcome.kind,
          source: outcome.source,
          owner: meta.owner,
          entrypoint: meta.entrypoint,
          sessionId: meta.sessionId,
          agentKind: meta.agentKind,
          action: meta.action,
          reason: outcome.reason,
          context: outcome.context,
        });
      }
    })
    .catch((err) => {
      log.warn('fire-and-forget send failed', {
        kind: 'session-dispatch',
        source: 'fire-and-forget',
        owner: meta.owner,
        entrypoint: meta.entrypoint,
        sessionId: meta.sessionId,
        agentKind: meta.agentKind,
        action: meta.action,
        context: meta.context,
        error: sanitizeSendOutcomeError(err),
      });
    });
}
