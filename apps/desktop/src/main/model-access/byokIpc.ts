import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { runByokAction } from './byokAction.js';
import type { ByokGroupQuotaSnapshot, ByokRetryStatus, ByokStatus } from '../../shared/modelAccess.js';

interface ByokControl {
  getStatus(): ByokStatus;
  readGroupQuota?(): Promise<ByokGroupQuotaSnapshot | null>;
  sync(): Promise<boolean>;
  retryBinding?(pluginId: string, event: IpcMainInvokeEvent): Promise<void>;
}
export function registerByokIpc(
  ipc: Pick<IpcMain, 'handle'>,
  control: ByokControl,
  assertSender: (event: IpcMainInvokeEvent) => void,
): void {
  ipc.handle('model-access:byok-status', (event) => {
    assertSender(event);
    return control.getStatus();
  });
  ipc.handle('model-access:byok-group-quota', (event, ...args: unknown[]) => {
    assertSender(event);
    return args.length === 0 ? control.readGroupQuota?.() ?? null : null;
  });
  ipc.handle('model-access:byok-retry', async (event, pluginId?: unknown): Promise<ByokRetryStatus> => {
    assertSender(event);
    if (pluginId === undefined) return runByokAction(control, 'retry');
    if (typeof pluginId !== 'string' || !/^c[a-z0-9]{24}$/.test(pluginId) || !control.retryBinding) throw new Error('Invalid BYOK binding installation request');
    if (!await control.sync()) return { ...control.getStatus(), bindingRetry: 'unconfirmed' };
    assertSender(event);
    await control.retryBinding(pluginId, event);
    return control.getStatus();
  });
}
