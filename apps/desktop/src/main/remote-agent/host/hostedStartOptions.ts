import { LOCAL_AGENT_CLIENT, type StartSessionOptions } from '@cindy/maker-core';
import type { RemoteAgentKind } from '@cindy/device-link';
import { normalizeContextWindowBudget } from '../../../shared/sessionContextWindowBudget.js';
import type { HostedStartInput } from './runHost.js';

/** This computer's settlement of a budget for one of its routes (null = it cannot settle one). */
export type HostedContextWindowBudgetResolver = (
  kind: RemoteAgentKind,
  providerId: string | null,
  model: string,
  budget: number,
) => number | null;

/**
 * 控制端带来的任务预算 → 本机内置引擎实际用的预算：按本机为这个任务绑定的线路和本机目录再收敛一次，
 * 与本机任务启动同一口径(sessionContextBudgetCore.ts)，不越过这条线路的上限。收敛不出值时不带，
 * 引擎回退本机默认窗口。插件引擎自己管窗口，不走这里。
 */
export function hostedContextWindowBudget(
  options: Pick<HostedStartInput['options'], 'contextWindowBudget' | 'model'>,
  kind: RemoteAgentKind,
  providerId: string | null,
  resolve: HostedContextWindowBudgetResolver,
): { contextWindowBudget?: number } {
  const requested = normalizeContextWindowBudget(options.contextWindowBudget);
  if (requested === null) return {};
  const settled = normalizeContextWindowBudget(resolve(kind, providerId, options.model, requested));
  return settled === null ? {} : { contextWindowBudget: settled };
}

/** 对方任务的启动选项 → 本机 Agent 的启动选项(工作目录是影子目录，工具经隧道回到对方)。 */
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
    ...(input.confirmRuntimeSelection ? { confirmHostedRuntimeSelection: true } : {}),
    workingDir: input.shadowDir,
    model: options.model,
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
    // 记忆在对方电脑上：没有快照时也给空快照，本机不读自己的记忆库。
    ...(options.makerMemoryEnabled ? { makerMemoryIndexSnapshot: options.makerMemoryIndexSnapshot ?? '' } : {}),
    // 插件同理在对方电脑上：Agent 用对方给的花名册快照(空串表示对方没有可用插件，也要原样传下去)。
    ...(options.ghostRosterSnapshot !== undefined ? { ghostRosterSnapshot: options.ghostRosterSnapshot } : {}),
    ...(options.permissionMode ? { permissionMode: options.permissionMode as StartSessionOptions['permissionMode'] } : {}),
    ...(options.planMode !== undefined ? { planMode: options.planMode } : {}),
    ...(options.displayReasoning ? { displayReasoning: options.displayReasoning as StartSessionOptions['displayReasoning'] } : {}),
    ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
    ...(options.codexHistoryHasProductPrompt !== undefined ? { codexHistoryHasProductPrompt: options.codexHistoryHasProductPrompt } : {}),
    ...(options.vendorOptions ? { vendorOptions: { ...options.vendorOptions } } : {}),
    extraDirs: [...(input.extraDirs ?? workspace.extraDirs)],
    writableDirs: [...(input.writableDirs ?? workspace.writableDirs)],
    deviceHosted: {
      ...workspace,
      workingDir: input.virtualWorkspace ? input.shadowDir : workspace.workingDir,
      // 旧协议把控制端真实路径直接交给 Agent；只有虚拟工作区才采用 Agent 主机的路径风格。
      pathPlatform: input.virtualWorkspace ? process.platform : workspace.platform,
      extraDirs: [...(input.extraDirs ?? workspace.extraDirs)],
      writableDirs: [...(input.writableDirs ?? workspace.writableDirs)],
      // HOME 属于 Agent 主机；不能把控制端的个人目录带入 Agent 上下文。
      homeDir: undefined,
      tunnelUrl: input.tunnel.url,
      tunnelToken: input.tunnel.token,
      ...(input.tunnel.linkActivity ? { linkActivity: input.tunnel.linkActivity } : {}),
      mcpServers: [...input.mcpServers],
      mirrorRoot: input.mirrorRoot,
      ...(input.personalInstructions ? { personalInstructions: input.personalInstructions } : {}),
      ...(input.guest ? { guest: true } : {}),
      ...(input.guest && input.guestHome ? { guestHome: input.guestHome } : {}),
      ...(input.guest && input.guestProvider
        ? { guestProvider: { ...input.guestProvider, modelIds: [...input.guestProvider.modelIds] } }
        : {}),
      ...(input.controllerManagedSkills
        ? { controllerManagedSkills: { claudePluginRoots: [...input.controllerManagedSkills.claudePluginRoots] } }
        : {}),
      ...(input.onClaudeConfigDir ? { onClaudeConfigDir: input.onClaudeConfigDir } : {}),
    },
    ...(input.onInvalidResumeSession ? { onInvalidResumeSession: input.onInvalidResumeSession } : {}),
  };
}
