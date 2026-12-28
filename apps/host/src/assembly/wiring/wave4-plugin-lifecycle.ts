import {
  createWave4PluginLocalPackages,
  type Wave4PluginLocalPackageChannel,
} from '../../agent/wave4/pluginLocalPackagesCore.js';
import { createWave4PluginPanels, type Wave4PluginPanelChannel } from '../../agent/wave4/pluginPanelsCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { HostAssemblyContext } from '../context.js';
import type { SharedWiringServices } from './services.js';
import type { WorktreesServices } from './worktrees.js';

export type Wave4PluginLifecycleServices =
  Pick<SharedWiringServices, 'captureWave4' | 'profileDir' | 'admission' | 'taskWriteAdmission' | 'hostLog'>
  & Partial<Pick<SharedWiringServices, 'captureDocument' | 'targetedConfirmations'>>
  & Pick<WorktreesServices, 'plugins'>
  & {
    readonly readGithubToken?: (caller: HostIpcHandlerContext) => Promise<string | null>;
    readonly githubFetch?: typeof fetch;
  };

export function wireWave4PluginLifecycle(ports: Wave4PluginLifecycleServices) {
  let panels: ReturnType<typeof createWave4PluginPanels> | null = null;
  let localPackages: ReturnType<typeof createWave4PluginLocalPackages> | null = null;
  function getPanels() {
    if (!panels) {
      panels = createWave4PluginPanels({
        profileDir: ports.profileDir,
        admission: ports.taskWriteAdmission,
        lease: () => ports.admission,
        plugins: () => ports.plugins,
        captureDocument: caller => ports.captureWave4(caller)?.scope ?? ports.captureDocument?.(caller) ?? null,
        log: ports.hostLog,
      });
    }
    return panels;
  }
  function getLocalPackages() {
    if (!localPackages) {
      localPackages = createWave4PluginLocalPackages({
        confirmations: () => ports.targetedConfirmations ?? null,
        captureDocument: caller => ports.captureWave4(caller)?.scope ?? ports.captureDocument?.(caller) ?? null,
        readGithubToken: ports.readGithubToken,
        githubFetch: ports.githubFetch,
      });
    }
    return localPackages;
  }

  return {
    capturePluginAuthorReview(request: HostIpcHandlerContext) {
      return ports.captureWave4(request)?.operation('plugins', 'plugin-author:review-updates');
    },
    capturePluginLifecycle(request: HostIpcHandlerContext, channel: string) {
      return ports.captureWave4(request)?.operation('plugins', channel);
    },
    captureContributionExecution(request: HostIpcHandlerContext, channel: string) {
      return ports.captureWave4(request)?.operation('plugins', channel);
    },
    capturePluginPanel(request: HostIpcHandlerContext, channel: Wave4PluginPanelChannel, args: readonly unknown[]) {
      return getPanels().invoke(request, channel, args);
    },
    capturePluginLocalPackage(
      ctx: Pick<HostAssemblyContext, 'currentAdmission' | 'profileDir' | 'localDbAdmission' | 'pluginLifecycleEnvironment'>,
      request: HostIpcHandlerContext,
      channel: Wave4PluginLocalPackageChannel,
      args: readonly unknown[],
      readTokenOverride?: (caller: HostIpcHandlerContext) => Promise<string | null>,
    ) {
      return getLocalPackages().invoke(ctx, request, channel, args, readTokenOverride);
    },
  };
}
