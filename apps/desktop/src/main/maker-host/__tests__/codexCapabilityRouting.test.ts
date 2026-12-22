import { describe, expect, it, vi } from 'vitest';

import { buildDesktopCapabilityRoutingPolicy } from '../capability-routing.js';
import { CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY } from '../../mcp-integrations/codexBuiltinToolPolicy.js';
import { createCodexCapabilityRouting } from '../codexCapabilityRouting.js';

describe('createCodexCapabilityRouting', () => {
  it('reads the applied bridge on every call', () => {
    let names: string[] | null = null;
    const routing = createCodexCapabilityRouting({ getBridgeServerNames: () => names, getDisabledRuntimePluginIds: () => [] });
    expect(routing.capabilityRouting()).toEqual(buildDesktopCapabilityRoutingPolicy({ cindyComputerAvailable: false }));
    names = ['cindy_computer'];
    expect(routing.capabilityRouting()).toEqual(buildDesktopCapabilityRoutingPolicy({ cindyComputerAvailable: true }));
  });

  it('prefers the task vendorOptions over workdir preferences and checks the local Codex browser only when needed', async () => {
    const getDisabledRuntimePluginIds = vi.fn(() => ['browser']);
    const routing = createCodexCapabilityRouting({ getBridgeServerNames: () => null, getDisabledRuntimePluginIds });
    const ensureCodexBrowserUseReady = vi.fn(async () => true);
    const fromOptions = await routing.resolveCapabilityRouting({
      workingDir: '/work', vendorOptions: { [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: [] },
      codexBrowserUseProvisioned: true, ensureCodexBrowserUseReady,
    } as never);
    expect(getDisabledRuntimePluginIds).not.toHaveBeenCalled();
    expect(ensureCodexBrowserUseReady).not.toHaveBeenCalled();
    expect(fromOptions).toEqual(buildDesktopCapabilityRoutingPolicy({
      cindyComputerAvailable: false, cindyBrowserEnabled: true, codexBrowserUseAvailable: true, codexBrowserUseProvisioned: true,
    }));

    const fromPrefs = await routing.resolveCapabilityRouting({
      workingDir: '/work', codexBrowserUseProvisioned: true, ensureCodexBrowserUseReady,
    } as never);
    expect(getDisabledRuntimePluginIds).toHaveBeenCalledWith('/work');
    expect(ensureCodexBrowserUseReady).toHaveBeenCalledTimes(1);
    expect(fromPrefs).toEqual(buildDesktopCapabilityRoutingPolicy({
      cindyComputerAvailable: false, cindyBrowserEnabled: false, codexBrowserUseAvailable: true, codexBrowserUseProvisioned: true,
    }));

    await routing.resolveCapabilityRouting({
      workingDir: '/work', remoteHostId: 'ssh-1', codexBrowserUseProvisioned: true, ensureCodexBrowserUseReady,
    } as never);
    expect(ensureCodexBrowserUseReady).toHaveBeenCalledTimes(1);
  });
});
