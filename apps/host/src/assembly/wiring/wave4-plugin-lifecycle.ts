import { createWave4PluginPanels, type Wave4PluginPanelChannel } from '../../agent/wave4/pluginPanelsCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { SharedWiringServices } from './services.js';
import type { WorktreesServices } from './worktrees.js';

export type Wave4PluginLifecycleServices =
  Pick<SharedWiringServices, 'captureWave4' | 'profileDir' | 'admission' | 'taskWriteAdmission' | 'hostLog'>
  & Partial<Pick<SharedWiringServices, 'captureDocument'>>
  & Pick<WorktreesServices, 'plugins'>;

export function wireWave4PluginLifecycle(ports: Wave4PluginLifecycleServices) {
  let panels: ReturnType<typeof createWave4PluginPanels> | null = null;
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

  return {
    capturePluginAuthorReview(request: HostIpcHandlerContext) {
      return ports.captureWave4(request)?.operation('plugins', 'plugin-author:review-updates');
    },
    capturePluginLifecycle(request: HostIpcHandlerContext, channel: string) {
      return ports.captureWave4(request)?.operation('plugins', channel);
    },
    capturePluginPanel(request: HostIpcHandlerContext, channel: Wave4PluginPanelChannel, args: readonly unknown[]) {
      return getPanels().invoke(request, channel, args);
    },
  };
}
