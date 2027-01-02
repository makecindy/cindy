import type { Effort, EngineKind } from '@cindy/maker-core';
import type { SessionRuntimeProfile as ToolRuntimeProfile } from '@cindy/mcps';
import type { SessionRuntimePendingProjection, SessionRuntimeSetResult } from './sessionControlService.js';
import { isUserPendingAgentSwitchIntent, type PendingAgentSwitchIntent } from './sessionAgentSwitchHandler.js';

export function pendingHarnessRuntimeMutation(
  intent: PendingAgentSwitchIntent | undefined,
  generation: number,
  currentAgentDeviceId?: string | null,
): { generation: number; source: 'agent'; profile: ToolRuntimeProfile<EngineKind> } | null {
  if (intent?.runtimeSource !== 'agent') return null;
  return {
    generation,
    source: 'agent',
    profile: {
      ...(intent.targetAgentDeviceId !== undefined || currentAgentDeviceId !== undefined
        ? { agentDeviceId: intent.targetAgentDeviceId === undefined ? currentAgentDeviceId : intent.targetAgentDeviceId }
        : {}),
      agentKind: intent.targetAgentKind,
      model: intent.model,
      providerId: intent.providerId ?? null,
      effort: (intent.effort ?? null) as Effort | null,
      fastMode: intent.fastMode === 'ultrafast' ? 'ultrafast' : intent.fastMode === true,
    },
  };
}

export function stagedSelectionProfile(
  intent: PendingAgentSwitchIntent | undefined,
  currentAgentDeviceId?: string | null,
): ToolRuntimeProfile<EngineKind> | null {
  if (!intent || intent.resumeFallbackRecovery) return null;
  const agentDeviceId = intent.targetAgentDeviceId === undefined ? currentAgentDeviceId : intent.targetAgentDeviceId;
  return {
    ...(agentDeviceId !== undefined ? { agentDeviceId } : {}),
    agentKind: intent.targetAgentKind,
    model: intent.model,
    providerId: intent.providerId ?? null,
    effort: (intent.effort ?? null) as Effort | null,
    fastMode: intent.fastMode === 'ultrafast' ? 'ultrafast' : intent.fastMode === true,
  };
}

export function userStagedSelectionProjection(
  intent: PendingAgentSwitchIntent | undefined,
  generation: number,
  currentAgentDeviceId?: string | null,
): { generation: number; source: 'user'; profile: ToolRuntimeProfile<EngineKind> } | null {
  if (!isUserPendingAgentSwitchIntent(intent)) return null;
  const profile = stagedSelectionProfile(intent, currentAgentDeviceId);
  return profile ? { generation, source: 'user', profile } : null;
}

export const LOCAL_WORKER_ACP_EXIT_REQUIRED =
  'To switch this plugin-engine Worker, specify a built-in agent and model on this computer.';

export function isLocalWorkerAcpExit(patch: {
  harness?: EngineKind;
  model?: string;
  agentDeviceId?: string | null;
  modelGroup?: string;
}, selfDeviceId?: string | null): boolean {
  return (patch.harness === 'claude-code' || patch.harness === 'codex' || patch.harness === 'pi')
    && Boolean(patch.model?.trim())
    && !patch.modelGroup
    && (patch.agentDeviceId == null || patch.agentDeviceId === selfDeviceId);
}

export function workerModelGroupRouteAxes<Kind extends EngineKind = EngineKind>(
  target: { agentKind: Kind; agentDeviceId: string | null },
  effective: Pick<ToolRuntimeProfile<EngineKind>, 'agentKind' | 'agentDeviceId'> | null | undefined,
  hasStagedSelection: boolean,
): { harness?: Kind; agentDeviceId?: string | null } {
  return {
    ...(hasStagedSelection || target.agentKind !== effective?.agentKind ? { harness: target.agentKind } : {}),
    ...(hasStagedSelection || !effective || target.agentDeviceId !== (effective.agentDeviceId ?? null)
      ? { agentDeviceId: target.agentDeviceId } : {}),
  };
}

export interface HarnessRuntimeSelectionDeps<Kind extends EngineKind = EngineKind> {
  withSessionLock<T>(sessionId: string, run: () => Promise<T>): Promise<T>;
  ownerEpoch(): string;
  generation(sessionId: string): number;
  pendingRevision(sessionId: string): number;
  read(sessionId: string): Promise<ToolRuntimeProfile<Kind> | null>;
  resolve(
    profile: ToolRuntimeProfile<EngineKind>,
    explicit: { effort: boolean; fast: boolean },
  ): Promise<ToolRuntimeProfile<EngineKind>>;
  stage(
    sessionId: string,
    profile: ToolRuntimeProfile<EngineKind>,
    assertCurrent: () => void,
    beforeMutation?: () => Promise<void>,
    source?: 'user' | 'agent',
  ): Promise<{
    applied?: boolean;
    deferred?: boolean;
    sameEngineSuperseded?: boolean;
    effectiveProfile?: ToolRuntimeProfile<EngineKind>;
    pendingMutation?: SessionRuntimePendingProjection<EngineKind> | null;
  }>;
  pending(sessionId: string): PendingAgentSwitchIntent | undefined;
}

export async function setSessionRuntimeHarness<Kind extends EngineKind>(
  deps: HarnessRuntimeSelectionDeps<Kind>,
  params: {
    targetSessionId: string;
    expectedGeneration?: number;
    beforeMutation?: () => Promise<void>;
    patch: {
      harness?: EngineKind;
      agentDeviceId?: string | null;
      model?: string;
      providerId?: string | null;
      effort?: Effort | null;
      fastMode?: boolean | 'ultrafast';
    };
  },
): Promise<SessionRuntimeSetResult<Kind>> {
  const { targetSessionId: id, expectedGeneration, patch } = params;
  const explicitHarness = patch.harness !== undefined;
  const changingDevice = patch.agentDeviceId !== undefined;
  const revisingStagedOnly = !explicitHarness && !changingDevice;
  const invalidExplicitHarness = explicitHarness && (
    !['claude-code', 'codex', 'pi', 'acp'].includes(patch.harness!)
    || (patch.harness === 'acp'
      ? (patch.model !== undefined && !patch.model.trim())
      : !patch.model?.trim())
  );
  if (invalidExplicitHarness || (!explicitHarness && patch.model !== undefined && !patch.model.trim())) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      message: 'harness requires a valid target harness and model',
    };
  }
  if (patch.agentDeviceId !== undefined && patch.agentDeviceId !== null &&
    (!/^[A-Za-z0-9_.:-]{1,128}$/.test(patch.agentDeviceId) || patch.agentDeviceId === 'local')) {
    return { ok: false, errorCode: 'INVALID_ARGS', message: 'Invalid Agent execution source' };
  }
  const owner = deps.ownerEpoch();
  try {
    return await deps.withSessionLock(id, async () => {
      const revision = deps.pendingRevision(id);
      const assertCurrent = () => {
        if (
          expectedGeneration === undefined ||
          deps.ownerEpoch() !== owner ||
          deps.generation(id) !== expectedGeneration ||
          deps.pendingRevision(id) !== revision
        ) {
          throw Object.assign(
            new Error('session runtime changed; read get_session_runtime again before retrying'),
            { code: 'CONFLICT' },
          );
        }
      };
      assertCurrent();
      const effective = await deps.read(id);
      if (params.beforeMutation) await params.beforeMutation();
      if (!effective)
        return { ok: false, errorCode: 'NOT_FOUND', message: `session ${id} not found` };
      const previous = deps.pending(id);
      const staged = !explicitHarness ? stagedSelectionProfile(previous, effective.agentDeviceId) : null;
      const source = revisingStagedOnly && isUserPendingAgentSwitchIntent(previous) ? 'user' : 'agent';
      if (revisingStagedOnly && !staged) {
        return {
          ok: false,
          errorCode: 'CONFLICT',
          message: 'the staged selection already landed or was cancelled; read get_session_runtime again',
        };
      }
      const base = staged ?? effective;
      const targetAgentDeviceId = patch.agentDeviceId === undefined ? base.agentDeviceId : patch.agentDeviceId;
      const deviceChanged = changingDevice && (targetAgentDeviceId ?? null) !== (base.agentDeviceId ?? null);
      const targetHarness: EngineKind = patch.harness ?? base.agentKind;
      const targetProviderId = targetHarness === 'acp'
        ? (patch.providerId !== undefined ? patch.providerId : (base.agentKind === 'acp' ? base.providerId : null))
        : (explicitHarness || deviceChanged
            ? (patch.providerId ?? null)
            : (patch.providerId !== undefined ? patch.providerId : base.providerId));
      const engineChanged = targetHarness !== base.agentKind
        || (targetHarness === 'acp' && targetProviderId !== base.providerId);
      const targetModel = patch.model?.trim()
        || (targetHarness === 'acp' && engineChanged ? 'default' : base.model);
      const resetAxes = engineChanged && (targetHarness === 'acp' || base.agentKind === 'acp');
      const profile = await deps.resolve(
        {
          ...(patch.agentDeviceId !== undefined || base.agentDeviceId !== undefined
            ? { agentDeviceId: targetAgentDeviceId }
            : {}),
          agentKind: targetHarness,
          model: targetModel,
          providerId: targetProviderId,
          effort: patch.effort !== undefined ? patch.effort : (resetAxes ? null : base.effort),
          fastMode: patch.fastMode !== undefined
            ? patch.fastMode
            : (resetAxes ? false : base.fastMode),
        },
        { effort: patch.effort !== undefined, fast: patch.fastMode !== undefined },
      );
      assertCurrent();
      const result = await deps.stage(id, profile, assertCurrent, params.beforeMutation, source);
      if (result.sameEngineSuperseded) {
        return {
          ok: false,
          errorCode: 'CONFLICT',
          message: 'session selection was superseded; read its runtime again',
        };
      }
      if (result.applied) {
        const generation = deps.generation(id);
        return {
          ok: true,
          status: 'applied',
          generation,
          effectiveProfile: (result.effectiveProfile ?? profile) as ToolRuntimeProfile<Kind>,
          pendingMutation: (pendingHarnessRuntimeMutation(deps.pending(id), generation, effective.agentDeviceId)
            ?? userStagedSelectionProjection(deps.pending(id), generation, effective.agentDeviceId)) as SessionRuntimeSetResult<Kind> extends infer R
            ? R extends { ok: true; pendingMutation: infer P }
              ? P
              : never
            : never,
        };
      }
      if (!result.deferred) {
        return {
          ok: false,
          errorCode: 'ROUTE_UNAVAILABLE',
          message: 'session selection could not be staged',
        };
      }
      const generation = deps.generation(id);
      return {
        ok: true,
        status: 'deferred',
        effectiveBoundary: 'next_send',
        generation,
        effectiveProfile: effective,
        pendingMutation: (result.pendingMutation
          ?? pendingHarnessRuntimeMutation(deps.pending(id), generation, effective.agentDeviceId)
          ?? userStagedSelectionProjection(deps.pending(id), generation, effective.agentDeviceId)) as SessionRuntimeSetResult<Kind> extends infer R
          ? R extends { ok: true; pendingMutation: infer P }
            ? P
            : never
          : never,
      };
    });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (
      code === 'CONFLICT' ||
      code === 'HARNESS_SWITCH_NOT_READY' ||
      code === 'NOT_FOUND' ||
      code === 'INVALID_PARAMS' ||
      code === 'PRECONDITION_FAILED' ||
      code === 'MODEL_SELECTION_UNAVAILABLE' ||
      code === 'UNSUPPORTED_CAPABILITY' ||
      code === 'SSH_HARNESS_SWITCH_UNSUPPORTED' ||
      code === 'CREDENTIAL_SWITCH_BUSY' ||
      code === 'REMOTE_MODEL_SWITCH_ROUTE_CHANGE' ||
      code === 'REMOTE_PROVIDER_UPDATING' ||
      code === 'REMOTE_PROVIDER_UNSUPPORTED' ||
      code === 'REMOTE_NATIVE_OAUTH_UNAVAILABLE' ||
      code === 'PROVIDER_ROUTE_UNAVAILABLE' ||
      code === 'PROVIDER_GROUP_UNAVAILABLE' ||
      code === 'REMOTE_AGENT_DEVICE_UNREACHABLE' ||
      code === 'REMOTE_AGENT_MODEL_UNAVAILABLE' ||
      code === 'REMOTE_AGENT_SHARE_PAUSED' ||
      code === 'REMOTE_AGENT_SHARE_REMOVED' ||
      code === 'REMOTE_AGENT_SHARE_UNAVAILABLE' ||
      code === 'REMOTE_AGENT_SHARE_LEGACY_DISABLED'
    ) {
      return {
        ok: false,
        errorCode: code === 'HARNESS_SWITCH_NOT_READY' ? 'CONFLICT'
          : code === 'CONFLICT' || code === 'NOT_FOUND' ? code : 'ROUTE_UNAVAILABLE',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    throw error;
  }
}
