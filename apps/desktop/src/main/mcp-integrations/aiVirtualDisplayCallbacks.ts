import {
  AI_VIRTUAL_DISPLAY_CHANNEL,
  degradeLegacyHostAiVirtualDisplayError,
  type AiVirtualDisplayRequest,
  type AiVirtualDisplayResponse,
} from '@cindy/device-link';
import type { AiVirtualDisplayToolCallbacks } from '@cindy/mcps';
import {
  AiVirtualDisplayError,
  type AiVirtualDisplayRequestContext,
} from '../ai-virtual-display/index.js';
import { taskActionRevocationCode } from '../maker-ipc/taskActionAuthorization.js';

export interface AiVirtualDisplayCallbacksDeps {
  localService: {
    handleRequest: (
      raw: unknown,
      context?: AiVirtualDisplayRequestContext,
    ) => Promise<AiVirtualDisplayResponse>;
  };
  getLocalDeviceId?: () => string | null;
  isSessionSharedTaskActive: (sessionId: string) => boolean;
  isAppSessionBoundaryPending: () => boolean;
  activeOwnerScopeKey: () => string;
  assertTaskActionCurrent: () => Promise<void>;
  captureTaskActionSyncGuard: () => (() => void) | undefined;
  invokeRemote?: (
    targetDeviceId: string,
    channel: string,
    args: unknown[],
    options?: { preSend?: () => void; beforeDispatch?: () => void },
  ) => Promise<unknown>;
  captureRemoteControlTargetAccess?: (targetDeviceId: string) => () => void;
}

type FailureResult = { ok: false; errorCode: string; message: string };

/**
 * Builds the `cindy_helper` AI Virtual Display tool callbacks with strict
 * authorization re-verification across every async and queued execution
 * boundary (local serialized queue, Browser Use routing hooks, and remote
 * device-link `preSend`).
 */
export function createAiVirtualDisplayToolCallbacks(
  deps: AiVirtualDisplayCallbacksDeps,
): AiVirtualDisplayToolCallbacks {
  const execute = async (
    callerSessionId: string,
    device: string | undefined,
    request: AiVirtualDisplayRequest,
  ): Promise<
    | {
        ok: true;
        scope: 'local' | 'remote';
        device?: string;
        response: Exclude<AiVirtualDisplayResponse, { ok: false }>;
      }
    | FailureResult
  > => {
    const isMutation = request.op !== 'status';
    const owner = deps.activeOwnerScopeKey();
    const actionGuard = isMutation ? deps.captureTaskActionSyncGuard() : undefined;
    let revocationError: FailureResult | null = null;

    const assertAuthorized = () => {
      if (deps.isSessionSharedTaskActive(callerSessionId)) {
        revocationError = {
          ok: false,
          errorCode: 'PERMISSION_DENIED',
          message: 'Not available in a shared task',
        };
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
          revocationError.message,
        );
      }
      if (deps.isAppSessionBoundaryPending() || deps.activeOwnerScopeKey() !== owner) {
        revocationError = {
          ok: false,
          errorCode: 'OWNER_SCOPE_CHANGED',
          message: 'Active account changed; AI virtual display operation was cancelled.',
        };
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
          revocationError.message,
        );
      }
      if (actionGuard) {
        try {
          actionGuard();
        } catch (err) {
          const code = taskActionRevocationCode(err) ?? 'TASK_ACTION_AUTHORIZATION_EXPIRED';
          revocationError = {
            ok: false,
            errorCode: code,
            message: 'Task action authorization expired; AI virtual display operation was cancelled.',
          };
          throw new AiVirtualDisplayError(
            'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
            revocationError.message,
          );
        }
      }
    };

    try {
      assertAuthorized();
      if (isMutation) await deps.assertTaskActionCurrent();
      assertAuthorized();
    } catch (error) {
      if (revocationError) return revocationError;
      const revoked = taskActionRevocationCode(error);
      if (revoked) {
        return {
          ok: false,
          errorCode: revoked,
          message: 'Task action authorization expired; AI virtual display operation was cancelled.',
        };
      }
      return {
        ok: false,
        errorCode: 'PERMISSION_DENIED',
        message: error instanceof Error ? error.message : 'Not authorized.',
      };
    }

    const target = device?.trim();
    const localDeviceId = deps.getLocalDeviceId?.() ?? null;
    const isLocal =
      !target || target === 'local' || (localDeviceId !== null && target === localDeviceId);

    if (isLocal) {
      const response = await deps.localService.handleRequest(request, { assertAuthorized });
      if (revocationError) return revocationError;
      if (!response.ok) {
        return { ok: false, errorCode: response.errorCode, message: response.message };
      }
      try {
        assertAuthorized();
      } catch {
        if (revocationError) return revocationError;
      }
      return { ok: true, scope: 'local', response };
    }

    if (!deps.invokeRemote) {
      return {
        ok: false,
        errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE',
        message: 'Remote device link is not ready.',
      };
    }

    const assertAccess = deps.captureRemoteControlTargetAccess?.(target);
    const assertRemoteAuthorized = () => {
      assertAuthorized();
      assertAccess?.();
    };

    try {
      assertRemoteAuthorized();
      const raw = await deps.invokeRemote(target, AI_VIRTUAL_DISPLAY_CHANNEL, [request], {
        preSend: () => {
          assertRemoteAuthorized();
        },
      });
      assertRemoteAuthorized();
      const response = raw as AiVirtualDisplayResponse | undefined;
      if (!response || typeof response !== 'object') {
        return {
          ok: false,
          errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE',
          message: 'Unexpected empty reply from target computer.',
        };
      }
      if (!response.ok) {
        return { ok: false, errorCode: response.errorCode, message: response.message };
      }
      return { ok: true, scope: 'remote', device: target, response };
    } catch (error) {
      if (revocationError) return revocationError;
      const revoked = taskActionRevocationCode(error);
      if (revoked) {
        return {
          ok: false,
          errorCode: revoked,
          message: 'Task action authorization expired; AI virtual display operation was cancelled.',
        };
      }
      return degradeLegacyHostAiVirtualDisplayError(error);
    }
  };

  return {
    getStatus: async ({ callerSessionId, device }) => {
      const out = await execute(callerSessionId, device, { op: 'status' });
      if (!out.ok) return out;
      if (out.response.op !== 'status') {
        return {
          ok: false,
          errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE',
          message: 'Unexpected AI virtual display status reply.',
        };
      }
      return {
        ok: true,
        scope: out.scope,
        ...(out.device ? { device: out.device } : {}),
        status: out.response.status,
      };
    },
    start: async ({ callerSessionId, device, width, height, label }) => {
      const out = await execute(callerSessionId, device, { op: 'create', width, height, label });
      if (!out.ok) return out;
      if (out.response.op !== 'create') {
        return {
          ok: false,
          errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE',
          message: 'Unexpected AI virtual display create reply.',
        };
      }
      return {
        ok: true,
        scope: out.scope,
        ...(out.device ? { device: out.device } : {}),
        created: out.response.created,
        status: out.response.status,
      };
    },
    stop: async ({ callerSessionId, device }) => {
      const out = await execute(callerSessionId, device, { op: 'destroy' });
      if (!out.ok) return out;
      if (out.response.op !== 'destroy') {
        return {
          ok: false,
          errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE',
          message: 'Unexpected AI virtual display destroy reply.',
        };
      }
      return {
        ok: true,
        scope: out.scope,
        ...(out.device ? { device: out.device } : {}),
        destroyed: out.response.destroyed,
        status: out.response.status,
      };
    },
    routeWindow: async ({ callerSessionId, device, target, pid, windowId, title }) => {
      const req: AiVirtualDisplayRequest =
        target === 'browser'
          ? { op: 'route-window', target: 'browser' }
          : { op: 'route-window', target: 'window', pid, windowId, title };
      const out = await execute(callerSessionId, device, req);
      if (!out.ok) return out;
      if (out.response.op !== 'route-window') {
        return {
          ok: false,
          errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE',
          message: 'Unexpected AI virtual display route reply.',
        };
      }
      return {
        ok: true,
        scope: out.scope,
        ...(out.device ? { device: out.device } : {}),
        result: out.response.result,
      };
    },
  };
}
