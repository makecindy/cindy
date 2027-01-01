import { LOCAL_AGENT_CLIENT, type AgentSessionHandle, type StartSessionOptions } from '@cindy/maker-core';
import type { RemoteAgentKind } from '@cindy/device-link';
import { normalizeContextWindowBudget } from '../../../shared/sessionContextWindowBudget.js';
import type { HostedStartInput } from './runHost.js';

export type HostedContextWindowBudgetResolver = (
  kind: RemoteAgentKind,
  providerId: string | null,
  model: string,
  budget: number,
  options?: { guest?: boolean },
) => number | null;

export function hostedContextWindowBudget(
  options: Pick<HostedStartInput['options'], 'contextWindowBudget' | 'model'>,
  kind: RemoteAgentKind,
  providerId: string | null,
  resolve: HostedContextWindowBudgetResolver,
  settleOptions?: { guest?: boolean },
): { contextWindowBudget?: number } {
  const requested = normalizeContextWindowBudget(options.contextWindowBudget);
  if (requested === null) return {};
  const settled = normalizeContextWindowBudget(
    settleOptions ? resolve(kind, providerId, options.model, requested, settleOptions) : resolve(kind, providerId, options.model, requested),
  );
  return settled === null ? {} : { contextWindowBudget: settled };
}

export async function startHostedAfterFastPolicy(
  input: HostedStartInput,
  bindFastPolicy: (providerId: string, sessionId: string) => Promise<void>,
  start: () => Promise<AgentSessionHandle>,
): Promise<AgentSessionHandle> {
  if (input.groupProviderId) await bindFastPolicy(input.groupProviderId, input.hostSessionId);
  input.assertStartupCurrent?.();
  return start();
}

export function hostedStartOptions(input: Omit<HostedStartInput, 'kind'>): StartSessionOptions {
  const { options, workspace } = input;
  const client = options.localApplication;
  if (client && (!input.localApplicationStorage || !input.mcpServers.includes(client.mcpName))) {
    throw new Error('[REMOTE_AGENT_INVALID] Missing isolated application tools or storage.');
  }
  return {
    ...(client ? { [LOCAL_AGENT_CLIENT]: {
      url: `${input.tunnel.url.replace(/\/+$/, '')}/mcp/${encodeURIComponent(client.mcpName)}`,
      token: input.tunnel.token,
      mcpName: client.mcpName, hostToolsOnly: client.hostToolsOnly,
      storageDirectory: input.localApplicationStorage,
    } } : {}),
    sessionId: input.hostSessionId,
    ...(input.startupSignal ? { startupSignal: input.startupSignal } : {}),
    ...(input.confirmRuntimeSelection ? { confirmHostedRuntimeSelection: true } : {}),
    workingDir: input.shadowDir,
    model: options.model,
    ...(options.compactionPolicy !== undefined ? { compactionPolicy: options.compactionPolicy } : {}),
    ...(!input.guest && options.subscriptionReservePercent ? { subscriptionReservePercent: options.subscriptionReservePercent } : {}),
    ...(options.providerId !== undefined ? { providerId: options.providerId } : {}),
    ...(options.effort ? { effort: options.effort as StartSessionOptions['effort'] } : {}),
    ...(options.fastMode !== undefined ? { fastMode: options.fastMode } : {}),
    ...(options.thinkingEnabled !== undefined ? { thinkingEnabled: options.thinkingEnabled } : {}),
    ...(options.userPrompt ? { userPrompt: options.userPrompt } : {}),
    ...(options.botProfilePrompt ? { botProfilePrompt: options.botProfilePrompt } : {}),
    ...(options.botProfileContextPrompt ? { botProfileContextPrompt: options.botProfileContextPrompt } : {}),
    ...(options.botUserProfilePrompt ? { botUserProfilePrompt: options.botUserProfilePrompt } : {}),
    ...(options.makerMemoryEnabled !== undefined ? { makerMemoryEnabled: options.makerMemoryEnabled } : {}),
    ...(options.makerMemorySwitchOwned ? { makerMemorySwitchOwned: true } : {}),
    ...(options.makerMemoryScopeKey ? { makerMemoryScopeKey: options.makerMemoryScopeKey } : {}),
    ...(options.makerMemoryProjectDir ? { makerMemoryProjectDir: options.makerMemoryProjectDir } : {}),
    ...(options.makerMemoryEnabled ? { makerMemoryIndexSnapshot: options.makerMemoryIndexSnapshot ?? '' } : {}),
    ...(options.ghostRosterSnapshot !== undefined ? { ghostRosterSnapshot: options.ghostRosterSnapshot } : {}),
    ...(options.permissionMode ? { permissionMode: options.permissionMode as StartSessionOptions['permissionMode'] } : {}),
    ...(options.planMode !== undefined ? { planMode: options.planMode } : {}),
    ...(options.displayReasoning ? { displayReasoning: options.displayReasoning as StartSessionOptions['displayReasoning'] } : {}),
    ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
    ...(options.codexHistoryHasProductPrompt !== undefined ? { codexHistoryHasProductPrompt: options.codexHistoryHasProductPrompt } : {}),
    ...(options.vendorOptions || options.requireNativeResume ? { vendorOptions: {
      ...options.vendorOptions,
      ...(options.requireNativeResume ? { _cindyRequireNativeResume: true } : {}),
    } } : {}),
    extraDirs: [...(input.extraDirs ?? workspace.extraDirs)],
    writableDirs: [...(input.writableDirs ?? workspace.writableDirs)],
    deviceHosted: {
      ...workspace,
      ...(options.acpSkillsAllowed === true ? { acpSkillsAllowed: true } : {}),
      workingDir: input.virtualWorkspace ? input.shadowDir : workspace.workingDir,
      pathPlatform: input.virtualWorkspace ? process.platform : workspace.platform,
      extraDirs: [...(input.extraDirs ?? workspace.extraDirs)],
      writableDirs: [...(input.writableDirs ?? workspace.writableDirs)],
      homeDir: undefined,
      tunnelUrl: input.tunnel.url,
      tunnelToken: input.tunnel.token,
      ...(input.tunnel.linkActivity ? { linkActivity: input.tunnel.linkActivity } : {}),
      mcpServers: [...input.mcpServers],
      ...(input.mcpServerStartupTimeouts ? { mcpServerStartupTimeouts: { ...input.mcpServerStartupTimeouts } } : {}),
      mirrorRoot: input.mirrorRoot,
      ...(input.personalInstructions ? { personalInstructions: input.personalInstructions } : {}),
      ...(input.guest ? { guest: true } : {}),
      ...(input.guest && input.guestHome ? { guestHome: input.guestHome } : {}),
      ...(input.guest && input.guestProvider
        ? { guestProvider: { ...input.guestProvider, modelIds: [...input.guestProvider.modelIds] } }
        : {}),
      ...(input.controllerManagedSkills
        ? {
            controllerManagedSkills: {
              claudePluginRoots: [...input.controllerManagedSkills.claudePluginRoots],
              ...(input.controllerManagedSkills.hostedManagedSkillDirs
                ? { hostedManagedSkillDirs: [...input.controllerManagedSkills.hostedManagedSkillDirs] }
                : {}),
            },
          }
        : {}),
      ...(input.onClaudeConfigDir ? { onClaudeConfigDir: input.onClaudeConfigDir } : {}),
    },
    ...(input.onInvalidResumeSession ? { onInvalidResumeSession: input.onInvalidResumeSession } : {}),
  };
}
