import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { SharedWiringServices } from './services.js';
import { wireWave4PluginConfirmations, type Wave4PluginConfirmationsServices } from './wave4-plugin-confirmations.js';

export type Wave4PluginInteractionServices = Pick<SharedWiringServices, 'captureWave4'>
  & Wave4PluginConfirmationsServices;

export function wireWave4PluginInteraction(ports: Wave4PluginInteractionServices) {
  return {
    ...wireWave4PluginConfirmations(ports),
    captureLibraryOverview(request: HostIpcHandlerContext) {
      return ports.captureWave4(request)?.operation('plugins', 'ghosts:library-overview');
    },
  };
}
