import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { SharedWiringServices } from './services.js';

export type AccountRestoredNoticeServices = Pick<
  SharedWiringServices,
  'accountRestoredNotice' | 'captureDocument'
>;

export function wireAccountRestoredNotice(ports: AccountRestoredNoticeServices) {
  return {
    consumeAccountRestoredNotice(request: HostIpcHandlerContext): boolean {
      if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Local session only');
      return ports.accountRestoredNotice.consume(request, ctx => ports.captureDocument(ctx));
    },
  };
}
