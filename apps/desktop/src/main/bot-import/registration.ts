import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { CompanionImportSelection } from '@cindy/maker-shared/companion-import';
import { remoteResourceRegistry } from '../device-link/remoteResourceRegistry.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { listCompanionImportSources, previewCompanionImport, startCompanionImport, getCompanionImportResult, readRemoteCompanionImport, submitRemoteCompanionImport, listNativeBotPackages, inviteNativeBotPackage, getGrokBotImportGuide, importGrokBotExportFile, importGrokBotExportText, openGrokBotApp, chooseGrokBotExportFile } from './host.js';
import type { BotPackageIdentity } from '../../shared/botMarket.js';
import { throwCompanionImportIpcError } from './importIpcErrorCore.js';
import { createCompanionImportRemoteProvider } from './remoteResourceCore.js';
import { CompanionImportError } from './types.js';

function handle(channel: string, run: (input: unknown, controller: string, event: IpcMainInvokeEvent) => Promise<unknown>): void {
  ipcMain.handle(channel, async (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    try { return await run(input, `renderer:${event.sender.id}`, event); }
    catch (error) { return throwCompanionImportIpcError(error); }
  });
}

function text(input: unknown): string {
  if (typeof input !== 'string') throw new CompanionImportError('INVALID_REQUEST');
  return input;
}

const pickExport = (event: IpcMainInvokeEvent) => chooseGrokBotExportFile(BrowserWindow.fromWebContents(event.sender));

export async function pickHostGrokBotExport(event: IpcMainInvokeEvent, read: (input: { filePath: string }) => Promise<unknown>): Promise<unknown> {
  const filePath = await pickExport(event).catch(throwCompanionImportIpcError);
  return filePath ? read({ filePath }) : undefined;
}

export function registerCompanionImport(): void {
  handle('companion-import:sources', (_input, controller) => listCompanionImportSources(controller));
  handle('companion-import:preview', async (input, controller) => previewCompanionImport(text(input), controller));
  handle('companion-import:start', (input, controller) => startCompanionImport(input as CompanionImportSelection, controller));
  handle('companion-import:status', async input => getCompanionImportResult(text(input)));
  handle('companion-import:grok-bot-guide', () => getGrokBotImportGuide());
  handle('companion-import:open-grok-bot', () => openGrokBotApp());
  handle('companion-import:pick-grok-bot-file', async (_input, controller, event) => {
    const filePath = await pickExport(event);
    return filePath ? importGrokBotExportFile(filePath, controller) : undefined;
  });
  handle('companion-import:import-grok-bot-text', async (input, controller) => importGrokBotExportText(text(input), controller));
  handle('companion-packages:list', () => listNativeBotPackages());
  handle('companion-packages:invite', (input, controller) => inviteNativeBotPackage(input as BotPackageIdentity, controller));
  handle('companion-packages:status', async input => getCompanionImportResult(text(input)));
  remoteResourceRegistry.register(createCompanionImportRemoteProvider({
    read: readRemoteCompanionImport, submit: submitRemoteCompanionImport,
  }));
}
