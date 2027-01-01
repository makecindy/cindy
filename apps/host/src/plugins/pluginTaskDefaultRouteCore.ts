import type { AgentKind, Effort } from '@cindy/maker-core';
import type { PluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import type { ModelRoute } from '@cindy/maker-shared/model-route';
import {
  auxiliaryChainSessionCandidatesFrom, pluginTaskRouteAttempts, pluginTaskSelectionIsOpen, resolveLightestPluginTaskFallback,
} from '../../../desktop/src/main/maker-ipc/pluginTaskDefaultRouteCore.js';
import { PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskError.js';
import { savedPluginTaskRemoteRoute } from '../../../desktop/src/main/maker-ipc/pluginTaskModelRoute.js';
import {
  createSessionExecutionResolver, type SessionExecutionResolverDeps, type SessionExecutionSelection, type SessionModelSelection,
} from '../../../desktop/src/main/maker-ipc/sessionExecutionSelection.js';
import type { ParsedAuxiliaryModelRef } from '../../../desktop/src/shared/auxiliaryModelChain.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { PluginTaskRoute } from '../../../desktop/src/shared/pluginTasks.js';

export const SAVED_ROUTE_NEEDS_DESKTOP = 'This plugin saves a task route that only the original Cindy app can run';

export interface HostPluginTaskDefaultRoutePorts {
  resolveExecution(selection: SessionModelSelection): Promise<SessionExecutionSelection>;
  auxiliaryModels(): readonly ParsedAuxiliaryModelRef[];
  readCurrentNewTaskRoute?(): ModelRoute | undefined;
  reportAuxiliaryFallback?(route: { agentKind: string; providerId: string; model: string } | null): void;
}

export interface HostPluginTaskRouteSources extends Pick<SessionExecutionResolverDeps,
  'captureOwner' | 'availableAgents' | 'availableModels' | 'readProviderRouting' | 'hasCindyAiApiKey'> {
  readNewTaskRoute(): Promise<ModelRoute | undefined>;
  readCurrentNewTaskRoute?(): ModelRoute | undefined;
  auxiliaryModels(): readonly ParsedAuxiliaryModelRef[];
  reportAuxiliaryFallback?: HostPluginTaskDefaultRoutePorts['reportAuxiliaryFallback'];
}

export function createHostPluginTaskDefaultRoutePorts(sources: HostPluginTaskRouteSources): HostPluginTaskDefaultRoutePorts {
  return {
    async resolveExecution(selection) {
      const route = selection.agentKind && selection.model && selection.providerId ? undefined : await sources.readNewTaskRoute();
      const fallback: SessionExecutionSelection | undefined = route && !route.agentDeviceId ? {
        agentKind: (route.harness === 'claude' ? 'claude-code' : route.harness) as AgentKind,
        model: route.model, providerId: route.providerId, effort: (route.effort || undefined) as Effort | undefined,
        fastMode: route.fastMode,
      } : undefined;
      return createSessionExecutionResolver({
        ...sources,
        readCaller: () => Promise.reject(new Error('Plugin task source sessions are unavailable on this Host')),
        readDefault: () => fallback,
      })(selection);
    },
    auxiliaryModels: () => sources.auxiliaryModels(),
    ...(sources.readCurrentNewTaskRoute ? { readCurrentNewTaskRoute: () => sources.readCurrentNewTaskRoute!() } : {}),
    reportAuxiliaryFallback: sources.reportAuxiliaryFallback,
  };
}

export function pluginTaskDefaultsOf(ghost: Pick<InstalledGhost, 'manifest'> | null, config: PluginTaskConfig) {
  return ghost && ghost.manifest.showTaskPreferences !== false ? config : undefined;
}

export function readHostPluginTaskModelPreference(
  defaults: PluginTaskConfig | undefined,
  ports?: Pick<HostPluginTaskDefaultRoutePorts, 'readCurrentNewTaskRoute' | 'auxiliaryModels'>,
) {
  const config = defaults ?? {};
  const fallback = config.agentKind && config.model && config.providerId
    ? undefined : ports?.readCurrentNewTaskRoute?.();
  const chain = pluginTaskSelectionIsOpen(config) && ports
    ? ports.auxiliaryModels()
    : undefined;
  return {
    ...config,
    inheritedDefault: fallback || chain ? JSON.stringify([
      fallback?.harness, fallback?.model, fallback?.providerId, fallback?.effort, fallback?.fastMode, chain,
    ]) : undefined,
  };
}

export async function resolveHostPluginTaskDefaultRoute(
  defaults: PluginTaskConfig | undefined,
  ports: HostPluginTaskDefaultRoutePorts,
  assertCurrent: () => void,
): Promise<PluginTaskRoute> {
  if (defaults?.modelGroup || savedPluginTaskRemoteRoute(defaults ?? {}) || defaults?.agentKind === 'acp') {
    throw new PluginTaskError('UNSUPPORTED_CAPABILITY', SAVED_ROUTE_NEEDS_DESKTOP);
  }
  const { agentKind, model, providerId, effort, fastMode } = defaults ?? {};
  const selection: SessionModelSelection = {
    ...(agentKind ? { agentKind } : {}), ...(model ? { model } : {}), ...(providerId ? { providerId } : {}),
    ...(effort !== undefined ? { effort } : {}), ...(fastMode !== undefined ? { fastMode } : {}),
  };
  try {
    let execution: SessionExecutionSelection | undefined;
    if (pluginTaskSelectionIsOpen(selection)) {
      for (const { candidate, effort } of pluginTaskRouteAttempts(auxiliaryChainSessionCandidatesFrom(ports.auxiliaryModels()))) {
        try {
          execution = await ports.resolveExecution({ ...selection, ...candidate, ...(effort ? { effort } : {}) });
          assertCurrent();
          break;
        } catch (error) {
          assertCurrent();
          if (error instanceof PluginTaskError) throw error;
          execution = undefined;
        }
      }
      if (execution) ports.reportAuxiliaryFallback?.(null);
      else {
        execution = await resolveLightestPluginTaskFallback(ports.resolveExecution, selection);
        assertCurrent();
        if (execution.providerId) ports.reportAuxiliaryFallback?.({ ...execution, providerId: execution.providerId });
      }
    }
    execution ??= await ports.resolveExecution(selection);
    assertCurrent();
    if (!execution.providerId) throw new PluginTaskError('ROUTE_UNAVAILABLE', '任务模型不可用，请重新选择');
    return {
      agentKind: execution.agentKind === 'claude-code' ? 'cc' : execution.agentKind,
      providerId: execution.providerId,
      model: execution.model,
      effort: execution.effort ?? '',
      fastMode: execution.fastMode ?? false,
    };
  } catch (error) {
    if (error instanceof PluginTaskError) throw error;
    assertCurrent();
    throw new PluginTaskError('ROUTE_UNAVAILABLE', error instanceof Error ? error.message : '任务模型不可用，请重新选择');
  }
}
