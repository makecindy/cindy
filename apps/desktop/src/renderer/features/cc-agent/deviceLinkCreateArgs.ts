import { effectiveSourceIdForModel, getModel, reconcileInvocationEffort, type ProviderView } from '@cindy/model-providers';

import type { Session, WorkspaceKind } from '@/lib/ccAgent.types';
import type { AgentKind } from '@/hooks/useAgentCapabilities';
import type { Effort, PermissionMode } from '@/lib/userPreferences.types';
import { PLUGIN_ENGINE_DEFAULT_MODEL, type PluginEngineEffort } from '../../../shared/pluginEngines';

export interface DeviceLinkCreateParams {
  agentKind: 'cc' | 'codex' | 'pi' | 'acp';
  workingDir?: string;
  id?: string;
  model: string;
  effort: Effort | null;
  permissionMode: PermissionMode;
  fastMode: boolean | 'ultrafast';
  planModeEnabled?: boolean;
  extraDirs?: string[];
  writableDirs?: string[];
  providerId?: string | null;
  agentDeviceId?: string | null;
}

export interface DeviceLinkCreateArgs {
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  id?: string;
  workingDir?: string;
  projectDir?: string;
  workspaceKind: WorkspaceKind;
  model: string;
  effort: Effort | '';
  permissionMode: PermissionMode;
  fastMode: boolean | 'ultrafast';
  planMode?: boolean;
  extraDirs?: string[];
  writableDirs?: string[];
  providerId?: string;
  agentDeviceId?: string;
}

export function buildDeviceLinkCreateArgs(p: DeviceLinkCreateParams): DeviceLinkCreateArgs {
  const hasDir = Boolean(p.workingDir?.trim());
  return {
    agentKind: p.agentKind === 'cc' ? 'claude-code' : p.agentKind,
    ...(p.id ? { id: p.id } : {}),
    ...(hasDir ? { workingDir: p.workingDir } : {}),
    workspaceKind: hasDir ? 'project' : 'dialogue',
    model: p.model,
    effort: p.effort ?? '',
    permissionMode: p.permissionMode,
    fastMode: p.fastMode,
    ...(p.planModeEnabled ? { planMode: true } : {}),
    ...(p.extraDirs && p.extraDirs.length > 0 ? { extraDirs: p.extraDirs } : {}),
    ...(p.writableDirs && p.writableDirs.length > 0 ? { writableDirs: p.writableDirs } : {}),
    ...(p.providerId ? { providerId: p.providerId } : {}),
    ...(p.agentDeviceId ? { agentDeviceId: p.agentDeviceId } : {}),
  };
}

export interface DeviceLinkSubmissionCandidate {
  model: string;
  effort: Effort | null;
  permissionMode: PermissionMode;
  fastMode: boolean | 'ultrafast';
  planModeEnabled?: boolean;
  providerId?: string | null;
}

export interface DeviceLinkSubmissionParams {
  agentKind: 'cc' | 'codex' | 'pi';
  workingDir?: string;
  id?: string;
  extraDirs?: string[];
  writableDirs?: string[];
  candidate: DeviceLinkSubmissionCandidate;
  deviceProviders: ProviderView[];
  capabilityAgentKind: AgentKind;
  agentDeviceId?: string | null;
  pluginEngine?: {
    providerId: string;
    model: string;
    effort: PluginEngineEffort | '';
    fastMode?: boolean | 'ultrafast';
    permissionMode: PermissionMode;
    agentDeviceId?: string;
  };
}

export function resolveDeviceLinkSubmission(p: DeviceLinkSubmissionParams): DeviceLinkCreateArgs {
  if (p.pluginEngine) {
    return buildDeviceLinkCreateArgs({
      agentKind: 'acp',
      id: p.id,
      workingDir: p.workingDir,
      model: p.pluginEngine.model || PLUGIN_ENGINE_DEFAULT_MODEL,
      effort: p.pluginEngine.effort || null,
      permissionMode: p.pluginEngine.permissionMode,
      fastMode: p.pluginEngine.fastMode ?? false,
      providerId: p.pluginEngine.providerId,
      agentDeviceId: p.pluginEngine.agentDeviceId,
    });
  }
  const providerId = p.candidate.providerId || effectiveSourceIdForModel(
    p.deviceProviders,
    null,
    p.candidate.model,
    p.capabilityAgentKind,
  );
  const routeProvider = providerId
    ? p.deviceProviders.find((provider) => provider.id === providerId)
    : undefined;
  const routeModel = routeProvider
    ? getModel(routeProvider, p.candidate.model, p.capabilityAgentKind)
    : undefined;
  const effort =
    !routeModel || routeModel.effortsUnknown === true ||
      (routeModel.efforts.length === 0 && routeModel.effortsUnknown !== false)
      ? p.candidate.effort
      : reconcileInvocationEffort({
          requested: p.candidate.effort,
          model: routeModel,
          noEffortFallback: null,
        });
  return buildDeviceLinkCreateArgs({
    agentKind: p.agentKind,
    id: p.id,
    workingDir: p.workingDir,
    model: p.candidate.model,
    effort,
    permissionMode: p.candidate.permissionMode,
    fastMode: p.candidate.fastMode,
    planModeEnabled: p.candidate.planModeEnabled,
    extraDirs: p.extraDirs,
    writableDirs: p.writableDirs,
    providerId,
    agentDeviceId: p.agentDeviceId,
  });
}

export interface ProvisionalRemoteSessionParams {
  sessionId: string;
  workDir: string;
  args: DeviceLinkCreateArgs;
  nowIso: string;
  modelGroupBinding?: Session['modelGroupBinding'];
}

export function buildProvisionalRemoteSession(p: ProvisionalRemoteSessionParams): Session {
  return {
    id: p.sessionId,
    userId: '',
    title: 'New Maker',
    workingDir: p.workDir,
    workspaceKind: p.args.workspaceKind,
    model: p.args.model,
    effort: p.args.effort,
    permissionMode: p.args.permissionMode,
    providerId: p.args.providerId ?? null,
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: p.args.fastMode,
    planModeEnabled: p.args.planMode ?? false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    status: 'active',
    agentKind: (p.args.agentKind === 'claude-code' ? 'cc' : p.args.agentKind) as Session['agentKind'],
    ...(p.args.agentDeviceId ? { agentDeviceId: p.args.agentDeviceId } : {}),
    ...(p.modelGroupBinding ? { modelGroupBinding: p.modelGroupBinding } : {}),
    extraDirs: p.args.extraDirs ?? [],
    writableDirs: p.args.writableDirs ?? [],
    createdAt: p.nowIso,
    updatedAt: p.nowIso,
  };
}
