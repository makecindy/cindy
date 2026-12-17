import type { McpProvider } from '@cindy/maker-core';

export const ORCA_WORKER_BRIDGE_MCP_SERVER_NAME = 'orca_worker_bridge';
export const SLACK_MCP_SERVER_NAME = 'cindy_slack';


export function isOrcaWorkerVendorOptions(vendorOptions?: Record<string, unknown>): boolean {
  return vendorOptions?.orcaRole === 'worker' || vendorOptions?.orcaRemoteWorker === true;
}

export function isSlackSessionEnabled(
  providers: readonly McpProvider[],
  agentKind: 'codex' | 'pi',
  session?: { workingDir?: string; vendorOptions?: Record<string, unknown> },
): boolean {
  const provider = providers.find((item) => item.name === SLACK_MCP_SERVER_NAME);
  if (!provider?.isEnabled) return true;
  const workingDir =
    typeof session?.workingDir === 'string' && session.workingDir.trim().length > 0
      ? session.workingDir
      : '__session__';
  return provider.isEnabled({
    agentKind,
    workingDir,
    ...(session?.vendorOptions ? { vendorOptions: session.vendorOptions } : {}),
  });
}
