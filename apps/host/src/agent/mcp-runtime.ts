import type { AgentDeps } from '@cindy/maker-core';
import { createCodexHttpBridgeRuntime } from '../../../desktop/src/main/mcp-integrations/codexHttpBridge.js';
import { createCodexEnvironment } from '../../../desktop/src/main/mcp-integrations/codexEnvironment.js';
import { createPiEnvironment } from '../../../desktop/src/main/mcp-integrations/piEnvironment.js';
import { CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY, readDisabledBuiltinPluginIds } from '../../../desktop/src/main/mcp-integrations/codexBuiltinToolPolicy.js';
import { createPluginRegistry } from '../../../desktop/src/main/maker-host/plugins/index.js';
import { createMakerLogger } from '../../../desktop/src/main/maker-host/logger-adapter.js';

export function createHostMcpRuntime(ports: { appServerIds(): string[]; getRemoteMcpBridgeToken(): string | null }) {
  const http = createCodexHttpBridgeRuntime(ports);
  const codex = createCodexEnvironment({ ...http, ...ports });
  const pi = createPiEnvironment(http);
  const logger = createMakerLogger('maker/mcp');
  const codexDeps: Required<Pick<AgentDeps, 'prepareCodexExtraSpawnConfig' | 'registerCodexMcpThreadContext' |
    'resolveDisabledBuiltinPluginIds' |
    'unregisterCodexMcpThreadContext' | 'closeCodexMcpSessionInstance' | 'prepareCodexMcpToolCancellation' | 'withCodexMcpDiscoveryContext'>> = {
    prepareCodexExtraSpawnConfig: providers => codex.getCodexExtraSpawnConfig({ mcpProviders: providers, logger }),
    resolveDisabledBuiltinPluginIds: workingDir => createPluginRegistry().getDisabledRuntimePluginIds(workingDir),
    registerCodexMcpThreadContext: ({ threadId, refreshDisabledPolicy, ...context }) => {
      const disabled = readDisabledBuiltinPluginIds(context.vendorOptions)
        ?? createPluginRegistry().getDisabledRuntimePluginIds(context.workingDir);
      codex.registerCodexMcpThreadContext(
        threadId,
        {
          ...context,
          agentKind: 'codex',
          vendorOptions: { ...context.vendorOptions, [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: disabled },
        },
        refreshDisabledPolicy ? { refreshDisabledPolicy: true } : undefined,
      );
    },
    unregisterCodexMcpThreadContext: codex.unregisterCodexMcpThreadContext,
    closeCodexMcpSessionInstance: codex.closeCodexMcpSessionInstance,
    prepareCodexMcpToolCancellation: codex.prepareCodexMcpToolCancellation,
    withCodexMcpDiscoveryContext: (context, run) => codex.withCodexMcpDiscoveryContext({ ...context, agentKind: 'codex' }, run),
  };
  const piDeps: Required<Pick<AgentDeps, 'preparePiExtraSpawnConfig'>> = {
    preparePiExtraSpawnConfig: (providers, ctx) => pi.getPiExtraSpawnConfig(providers, logger, ctx),
  };
  return {
    codexDeps,
    piDeps,
    prepareCodexMcp: codex.getCodexExtraSpawnConfig,
    shutdownCodexEnvironment: codex.shutdownCodexEnvironment,
    getActiveCodexBridgeServerNames: codex.getActiveCodexBridgeServerNames,
    invalidatePiEnvironment: pi.invalidatePiEnvironment,
    async close() {
      const settled = await Promise.allSettled([codex.shutdownCodexEnvironment(), pi.shutdownPiEnvironment()]);
      const errors = settled.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, 'MCP bridges did not stop cleanly');
    },
  };
}
