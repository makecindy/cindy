import { readMemorySettings } from './memory-settings-store.js';
import { createAgentRuntimeConfigs } from './runtimeConfigsCore.js';

import type { AgentRuntimeConfig } from '@cindy/maker-core';
import { app } from 'electron';
import path from 'node:path';
import { getCachedBinaryStatus } from '../agent-binaries/index.js';
import { withCloudPluginOauthPrompt } from '../plugin-oauth/prompt.js';
import { localRouteCandidatesInPickOrder } from '../utility-model/auxiliaryRouteRefs.js';

export { claudeUpstreamEndpoint } from './runtimeConfigsCore.js';

function desktopRipgrepCandidates(key: string): string[] {
  return app.isPackaged
    ? [path.join(process.resourcesPath, 'tools', 'ripgrep')]
    : [
        ...(typeof app.getAppPath === 'function'
          ? [path.join(app.getAppPath(), '..', '..', 'apps', 'ripgrep-bin', key)]
          : []),
        path.join(process.cwd(), 'apps', 'ripgrep-bin', key),
        path.join(process.cwd(), '..', 'ripgrep-bin', key),
      ];
}

export const desktopRuntimeConfigs = createAgentRuntimeConfigs({
  readMemorySettings,
  userDataPath: () => app.getPath('userData'),
  ripgrepCandidates: desktopRipgrepCandidates,
  codexBinaryPath: () => getCachedBinaryStatus('codex').binaryPath,
  subagentRouteMembers: (routeId) => localRouteCandidatesInPickOrder(routeId)
    .filter((candidate) => candidate.agentKind === 'cc')
    .map(({ providerId, model }) => ({ providerId, model })),
});

export function getRipgrepBinaryPath(): string {
  return desktopRuntimeConfigs.getRipgrepBinaryPath();
}

export function ensureBundledRipgrepReady(): void {
  desktopRuntimeConfigs.ensureBundledRipgrepReady();
}

export function buildDesktopClaudeRuntimeConfig(endpointFn: () => string, resolveLocalEndpoint?: () => Promise<string>): AgentRuntimeConfig {
  return withCloudPluginOauthPrompt(desktopRuntimeConfigs.buildClaudeRuntimeConfig(endpointFn, resolveLocalEndpoint));
}

export const desktopCodexRuntimeConfig: AgentRuntimeConfig = withCloudPluginOauthPrompt(desktopRuntimeConfigs.buildCodexRuntimeConfig());
