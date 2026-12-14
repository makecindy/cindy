import { MAKER_INVOKE } from '../../../desktop/src/main/maker-ipc/channels.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostIpcBinding, HostIpcResultFields } from './index.js';

type WriteCaller = Parameters<typeof captureHostTaskWriteAdmission>[1] & { signal: AbortSignal };

export interface MakerSessionStopDeps extends HostTaskWriteAdmissionDeps {
  readonly abort: (sessionId: unknown, assertAuthority: () => void) => Promise<void>;
  readonly close: (sessionId: string, opts: unknown, assertAuthority: () => void) => Promise<void>;
  readonly stopBackgroundTasks: (sessionId: unknown, assertAuthority: () => void) => Promise<{ ok: true }>;
  readonly discardProvisional: (sessionId: string, caller: WriteCaller) => Promise<{ discarded: boolean; remaining: boolean }>;
  readonly anySessionInTurn: () => boolean;
}

export const MAKER_SESSION_STOP_RESULT_FIELDS = {
  [MAKER_INVOKE.STOP_SESSION_BACKGROUND_TASKS]: { result: { ok: 'required' } },
  [MAKER_INVOKE.SESSION_DISCARD_PROVISIONAL]: { result: { discarded: 'required', remaining: 'required' } },
} as const satisfies HostIpcResultFields;

export function makerSessionStopIpcBindings(deps: MakerSessionStopDeps): Record<string, HostIpcBinding> {
  return {
    [MAKER_INVOKE.ABORT_SESSION]: async ([sessionId], ctx) => {
      await deps.abort(sessionId, captureHostTaskWriteAdmission(deps, ctx));
    },
    [MAKER_INVOKE.ANY_SESSION_IN_TURN]: () => deps.anySessionInTurn(),
    [MAKER_INVOKE.CLOSE_SESSION]: async ([sessionId, opts], ctx) => {
      await deps.close(sessionId as string, opts, captureHostTaskWriteAdmission(deps, ctx));
    },
    [MAKER_INVOKE.STOP_SESSION_BACKGROUND_TASKS]: ([sessionId], ctx) =>
      deps.stopBackgroundTasks(sessionId, captureHostTaskWriteAdmission(deps, ctx)),
    [MAKER_INVOKE.SESSION_DISCARD_PROVISIONAL]: ([sessionId], ctx) =>
      deps.discardProvisional(sessionId as string, ctx),
  };
}
