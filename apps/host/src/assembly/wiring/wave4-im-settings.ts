import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { SharedWiringServices } from './services.js';

export type Wave4ImSettingsServices = Pick<SharedWiringServices, 'captureWave4'>;

export function wireWave4ImSettings(ports: Wave4ImSettingsServices) {
  return {
    async imSettings(caller: HostIpcHandlerContext, channel: string, args: readonly unknown[]) {
      const source = ports.captureWave4(caller);
      if (!source || !caller.registerReplyCheck) throwIpcError('PERMISSION_DENIED', 'Native IM document required');
      const run = source.operation('im', channel);
      if (!run) throwIpcError('UNSUPPORTED_CAPABILITY', 'IM settings unavailable');
      caller.registerReplyCheck(() => {
        try { source.scope.assertCurrent(); return true; } catch { return false; }
      });
      return run(args);
    },
  };
}
