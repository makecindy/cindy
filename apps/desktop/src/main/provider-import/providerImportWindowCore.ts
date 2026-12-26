import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { createIpcError } from '../../shared/ipc-errors.js';
import { pickProviderImportFile } from '../host-window-adapters/m7ProviderImportPicker.js';

type Document = { id: string; signal: AbortSignal };
type Approval = {
  providerId: string;
  action: 'create' | 'update' | 'replace-key';
  destination?: string;
  interrupt?: true;
};
type WindowServices = {
  window(event: IpcMainInvokeEvent): BrowserWindow | null;
  owner(): string | null;
  openAuthorization?(url: string): Promise<void>;
  dialog: Parameters<typeof pickProviderImportFile>[3];
  approve(window: BrowserWindow, approval: Approval, signal: AbortSignal): Promise<boolean>;
};

let services: WindowServices | undefined;
export function installProviderImportWindow(input: WindowServices) {
  services = input;
}

function deny(): never {
  throw createIpcError('PERMISSION_DENIED', 'Original import window required');
}

export function captureProviderWindow(event: IpcMainInvokeEvent, document: Document) {
  const native = services ?? deny();
  const frame = event.senderFrame;
  const owner = native.owner();
  const window = native.window(event) ?? deny();
  const check = () => {
    if (!owner || native.owner() !== owner || !frame || frame.detached || frame.isDestroyed() || frame.parent ||
        document.signal.aborted || window.isDestroyed() || window.webContents !== event.sender ||
        event.sender.isDestroyed() || frame !== event.sender.mainFrame || window !== native.window(event)) deny();
  };
  check();
  return { native, window, check };
}

export async function invokeProviderImport(event: IpcMainInvokeEvent, document: Document,
  channel: string, args: readonly unknown[], call: (intent: unknown) => Promise<unknown>) {
  const { native, window, check } = captureProviderWindow(event, document);
  if (channel === 'maker:provider:import:file') {
    if (args.length) deny();
    const { ticket } = await call({ start: true }) as { ticket: string };
    check();
    const selected = await pickProviderImportFile(document.id, window, check, native.dialog);
    check();
    if (!selected) return null;
    const { ids } = await call({ ticket, selected }) as { ids: string[] };
    check();
    return ids.length === 1 ? ids[0] : ids;
  }
  const [id, target, interrupt] = args;
  if (channel !== 'maker:provider:import:confirm' || args.length > 3 || typeof id !== 'string' ||
      (target !== undefined && typeof target !== 'string') || (interrupt !== undefined && interrupt !== true)) deny();
  const { ticket, providerId, action, destination } = await call({ id, ...(target !== undefined && { target }),
    ...(interrupt && { interrupt }) }) as Omit<Approval, 'interrupt'> & { ticket: string };
  const approval: Approval = {
    providerId,
    action,
    ...(destination !== undefined ? { destination } : {}),
    ...(interrupt && !destination ? { interrupt: true as const } : {}),
  };
  check();
  if (approval.destination || approval.action !== 'create' || interrupt) {
    if (!await native.approve(window, approval, document.signal))
      throw createIpcError('MUTATION_CANCELLED', 'Import not confirmed');
    check();
  }
  const result = await call({ ticket });
  check();
  return result;
}
