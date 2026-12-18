import { createWave4PluginConfirmationsCore } from '../../agent/wave4/pluginConfirmationsCore.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { SharedWiringServices } from './services.js';
import type { WorktreesServices } from './worktrees.js';

export type Wave4PluginInteractionServices = Pick<
  SharedWiringServices,
  | 'admission'
  | 'captureWave4'
  | 'eventHub'
  | 'pluginWindowPrompts'
  | 'readSessionOwnerStamp'
  | 'sessionControlAdmission'
  | 'targetedConfirmations'
  | 'taskWriteAdmission'
> & Pick<WorktreesServices, 'plugins'>;

export function wireWave4PluginInteraction(ports: Wave4PluginInteractionServices) {
  let core: ReturnType<typeof createWave4PluginConfirmationsCore> | undefined;
  return {
    wave4PluginConfirmations() {
      return core ??= createWave4PluginConfirmationsCore({
        admission: ports.taskWriteAdmission,
        lease: () => ports.sessionControlAdmission?.current() ?? ports.admission,
        plugins: () => ports.plugins,
        confirmations: () => ports.targetedConfirmations,
        windowPrompts: () => ports.pluginWindowPrompts ?? null,
        readOwnerStamp: () => ports.readSessionOwnerStamp(),
        publishPush: (channel, payload, ownerStamp) => {
          ports.eventHub.publish({ type: 'plugin_push', channel, payload, ownerStamp });
        },
      });
    },
    captureLibraryOverview(request: HostIpcHandlerContext) {
      return ports.captureWave4(request)?.operation('plugins', 'ghosts:library-overview');
    },
  };
}
