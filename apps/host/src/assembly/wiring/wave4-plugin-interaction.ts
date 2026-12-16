import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { SharedWiringServices } from './services.js';

export type Wave4PluginInteractionServices = Pick<SharedWiringServices, 'captureWave4'>;

export function wireWave4PluginInteraction(ports: Wave4PluginInteractionServices) {
  return {
    captureLibraryOverview(request: HostIpcHandlerContext) {
      return ports.captureWave4(request)?.operation('plugins', 'ghosts:library-overview');
    },
  };
}
