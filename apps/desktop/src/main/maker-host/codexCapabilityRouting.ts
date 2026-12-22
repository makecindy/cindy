import type { AgentDeps } from '@cindy/maker-core';

import { buildDesktopCapabilityRoutingPolicy } from './capability-routing.js';
import { readDisabledBuiltinPluginIds } from '../mcp-integrations/codexBuiltinToolPolicy.js';

export interface CodexCapabilityRoutingPorts {
  getBridgeServerNames(): string[] | null;
  getDisabledRuntimePluginIds(workingDir: string | undefined): string[];
}

export function createCodexCapabilityRouting(ports: CodexCapabilityRoutingPorts) {
  const capabilityRouting = () => buildDesktopCapabilityRoutingPolicy({
    cindyComputerAvailable:
      ports.getBridgeServerNames()?.includes('cindy_computer') === true,
  });
  const resolveCapabilityRouting: NonNullable<AgentDeps['resolveCapabilityRouting']> = async ({
    workingDir,
    remoteHostId,
    vendorOptions,
    codexBrowserUseProvisioned,
    ensureCodexBrowserUseReady,
  }) => {
    const disabledPluginIds =
      readDisabledBuiltinPluginIds(vendorOptions) ??
      ports.getDisabledRuntimePluginIds(workingDir);
    const cindyBrowserEnabled = !disabledPluginIds.includes('browser');
    let connectedCodexBrowserUse = codexBrowserUseProvisioned;
    if (!remoteHostId && !cindyBrowserEnabled && connectedCodexBrowserUse) {
      connectedCodexBrowserUse = await ensureCodexBrowserUseReady();
    }
    return buildDesktopCapabilityRoutingPolicy({
      cindyComputerAvailable:
        ports.getBridgeServerNames()?.includes('cindy_computer') === true,
      cindyBrowserEnabled,
      codexBrowserUseAvailable: connectedCodexBrowserUse,
      codexBrowserUseProvisioned,
      remoteHostId,
    });
  };
  return { capabilityRouting, resolveCapabilityRouting };
}
