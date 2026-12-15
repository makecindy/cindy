import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { SharedWiringServices } from './services.js';

export type Wave4PluginLifecycleServices = Pick<SharedWiringServices, 'captureWave4'>;

export function wireWave4PluginLifecycle(ports: Wave4PluginLifecycleServices) {
  return {
    capturePluginAuthorReview(request: HostIpcHandlerContext) {
      return ports.captureWave4(request)?.operation('plugins', 'plugin-author:review-updates');
    },
    capturePluginLifecycle(request: HostIpcHandlerContext, channel: string) {
      return ports.captureWave4(request)?.operation('plugins', channel);
    },
  };
}
