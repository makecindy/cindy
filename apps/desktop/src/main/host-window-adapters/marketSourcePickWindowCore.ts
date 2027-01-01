import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { createIpcError } from '../../shared/ipc-errors.js';

interface MarketSourcePickWindowPorts {
  window(event: IpcMainInvokeEvent): BrowserWindow | null;
  owner(): string | null;
  dialog: { showOpenDialog(original: BrowserWindow, options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> };
}

export interface MarketSourceSelection {
  readonly path: string;
  readonly dev: string;
  readonly ino: string;
}

let services: MarketSourcePickWindowPorts | undefined;

export function installMarketSourcePickWindow(ports: MarketSourcePickWindowPorts | undefined): void {
  services = ports;
}

function denied(): never {
  throw createIpcError('PERMISSION_DENIED', 'Original plugin market window required');
}

export async function invokeMarketSourcePickWindow(event: IpcMainInvokeEvent, document: { signal: AbortSignal }, args: readonly unknown[],
  call: (selection: MarketSourceSelection) => Promise<unknown>): Promise<{ canceled: true } | { canceled: false; summary: unknown }> {
  const native = services ?? denied();
  const { sender, senderFrame: frame } = event;
  const owner = native.owner();
  const window = native.window(event) ?? denied();
  const check = () => {
    if (services !== native || !owner || native.owner() !== owner || document.signal.aborted || window.isDestroyed() ||
        sender.isDestroyed() || !frame || frame.parent || frame.detached || frame.isDestroyed() || sender.mainFrame !== frame ||
        native.window(event) !== window) denied();
  };
  check();
  const hint = args[0];
  if (args.length > 1 || (hint != null && (typeof hint !== 'string' || !hint.trim() || hint.length > 512)))
    throw createIpcError('INVALID_PARAMS', 'Invalid plugin source folder');
  const picked = await native.dialog.showOpenDialog(window, { properties: ['openDirectory'], ...(hint ? { defaultPath: hint as string } : {}) });
  check();
  const chosen = picked.filePaths[0];
  if (picked.canceled || !chosen) return { canceled: true };
  if (!path.isAbsolute(chosen)) throw createIpcError('INVALID_PARAMS', 'Invalid plugin source folder');
  const stat = statSync(realpathSync.native(chosen), { bigint: true });
  const summary = await call({ path: chosen, dev: String(stat.dev), ino: String(stat.ino) });
  check();
  return { canceled: false, summary };
}
