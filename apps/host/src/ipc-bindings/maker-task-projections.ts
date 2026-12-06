import type { MakerSessionCreateOpts } from '../../../desktop/src/main/maker-ipc/sessionRequest.js';
import { parseAutoTitleRequest } from '../../../desktop/src/main/maker-ipc/titleCore.js';
import type { SessionAutoTitleResult } from '../../../desktop/src/main/maker-ipc/sessionAutoTitleCore.js';
import {
  captureHostTaskWriteAdmission,
  type createHostProvisionalSessionCommit,
  type HostTaskWriteAdmissionDeps,
} from '../agent/provisional-session-commit.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostAutoTitle } from '../agent/auto-title.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

type CommitReceipt = Awaited<ReturnType<ReturnType<typeof createHostProvisionalSessionCommit>>>;
type TurnActivity = { inTurn: boolean };
type PrewarmReceipt = { accepted: boolean; piRuntimePrepared?: true; pendingRouteApplied?: true };
type PiSelection = { model: string; nextInputChars?: number };

export interface MakerTaskProjectionsDeps {
  readonly taskProjections: HostTaskWriteAdmissionDeps & {
    readonly commitProvisional: ReturnType<typeof createHostProvisionalSessionCommit>;
    readonly runAutoTitle: ReturnType<typeof createHostAutoTitle>['runAutoTitle'];
    readonly isTurnRunning: (id: string) => boolean;
    readonly isTurnContinuationPending: (id: string) => boolean;
    readonly isLiveTurnRunning: (id: string) => boolean | undefined;
    readonly capturePiSkillPreparation: (id: string) => () => void;
    readonly preparePiSkillRuntime: (id: string, dir: string, options: {
      assertPreparationCurrent: () => void;
      applyPendingOwnerSelection?: true;
      expectedPiModel?: string;
      nextInputChars?: number;
      preferences: Pick<MakerSessionCreateOpts, 'userPrompt' | 'makerMemoryEnabled'>;
    }) => Promise<void>;
  };
}

export const MAKER_TASK_PROJECTIONS_RESULT_FIELDS = {
  'maker:auto-title': {
    result: { applied: 'required', done: 'required' } satisfies ResultFields<SessionAutoTitleResult>,
  },
  'maker:session:commit-provisional': {
    result: { committed: 'required' } satisfies ResultFields<CommitReceipt>,
  },
  'maker:session:prewarm': {
    result: { accepted: 'required', piRuntimePrepared: 'optional', pendingRouteApplied: 'optional' } satisfies ResultFields<PrewarmReceipt>,
  },
  'maker:session:turn-active': {
    result: { inTurn: 'required' } satisfies ResultFields<TurnActivity>,
  },
} as const satisfies HostIpcResultFields;

function parsePiSelection(request: Record<string, unknown>): PiSelection | undefined {
  const pending = request.pendingPiRoute;
  if (pending === undefined) return undefined;
  if (!pending || typeof pending !== 'object' || Array.isArray(pending)
    || ('agentDeviceId' in pending && pending.agentDeviceId != null)
    || typeof request.model !== 'string' || !request.model) {
    throwIpcError('INVALID_PARAMS', 'Invalid local Pi route');
  }
  const nextInputChars = 'nextInputChars' in pending ? pending.nextInputChars : undefined;
  if (nextInputChars !== undefined
    && (typeof nextInputChars !== 'number' || !Number.isSafeInteger(nextInputChars) || nextInputChars < 0)) {
    throwIpcError('INVALID_PARAMS', 'Invalid next input size');
  }
  return { model: request.model, nextInputChars };
}

export function makerTaskProjectionsIpcBindings({ taskProjections: deps }: MakerTaskProjectionsDeps): Record<string, HostIpcBinding> {
  return {
    'maker:auto-title': ([input]) => {
      const request = parseAutoTitleRequest(input);
      return deps.runAutoTitle({ ...request, agentKind: request.agentKind ?? 'acp' });
    },
    'maker:session:commit-provisional': ([sessionId], ctx) =>
      deps.commitProvisional(sessionId as string, ctx),
    'maker:session:prewarm': async ([sessionId, input], ctx): Promise<PrewarmReceipt> => {
      const id = sessionId as string;
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throwIpcError('INVALID_PARAMS', 'createOpts required');
      }
      const request = input as Record<string, unknown>;
      // Match the Host's existing Device Link capability. Typical speculative
      // requests fall back to the normal cold start on send.
      if (request.purpose !== 'pi-skill-dispatch') return { accepted: false };
      if (typeof request.workingDir !== 'string' || !request.workingDir) {
        throwIpcError('INVALID_PARAMS', 'workingDir required');
      }
      const selection = parsePiSelection(request);
      const assertCurrent = captureHostTaskWriteAdmission(deps, ctx);
      const assertPreparationCurrent = deps.capturePiSkillPreparation(id);
      await deps.preparePiSkillRuntime(id, request.workingDir, {
        assertPreparationCurrent: () => { assertCurrent(); assertPreparationCurrent(); },
        preferences: {
          ...(typeof request.userPrompt === 'string' ? { userPrompt: request.userPrompt } : {}),
          ...(typeof request.makerMemoryEnabled === 'boolean' ? { makerMemoryEnabled: request.makerMemoryEnabled } : {}),
        },
        ...(selection && {
          applyPendingOwnerSelection: true,
          expectedPiModel: selection.model,
          nextInputChars: selection.nextInputChars,
        }),
      });
      return { accepted: true, piRuntimePrepared: true, ...(selection && { pendingRouteApplied: true }) };
    },
    'maker:session:turn-active': ([sessionId]): TurnActivity => {
      const id = sessionId as string;
      return {
        inTurn: deps.isTurnRunning(id) || deps.isTurnContinuationPending(id) || deps.isLiveTurnRunning(id) === true,
      };
    },
  };
}
