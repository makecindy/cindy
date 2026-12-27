import { BrowserWindow, ipcMain } from 'electron';
import { COMPANION_IMPORT_BOTS_PRIMITIVE, COMPANION_IMPORT_CHUNK_PRIMITIVE, COMPANION_IMPORT_GROK_BOT_PRIMITIVE, type CompanionImportSelection, type CompanionImportSubmission } from '@cindy/maker-shared/companion-import';
import { remoteResourceRegistry, RemoteResourceRegistryError } from '../device-link/remoteResourceRegistry.js';
import { isHostClientMode } from '../host-client-mode.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { listCompanionImportSources, previewCompanionImport, startCompanionImport, getCompanionImportResult, readRemoteCompanionImport, submitRemoteCompanionImport, listNativeBotPackages, inviteNativeBotPackage, getGrokBotImportGuide, openGrokBotApp, pickGrokBotExportFile, importGrokBotExportText } from './host.js';
import type { BotPackageIdentity } from '../../shared/botMarket.js';
import { throwCompanionImportIpcError } from './importIpcErrorCore.js';
import { CompanionImportError } from './types.js';

export function registerCompanionImport(): void {
  ipcMain.handle('companion-import', async (event, operation: unknown, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    const controller = `renderer:${event.sender.id}`;
    try {
      if (isHostClientMode()) throw new CompanionImportError('IMPORT_UNSUPPORTED');
      if (operation === 'sources') return await listCompanionImportSources(controller);
      if (operation === 'preview' && typeof input === 'string') return await previewCompanionImport(input, controller);
      if (operation === 'start') return await startCompanionImport(input as CompanionImportSelection, controller);
      if (operation === 'status' && typeof input === 'string') return await getCompanionImportResult(input);
      if (operation === 'grok-bot-guide') return await getGrokBotImportGuide();
      if (operation === 'open-grok-bot') return await openGrokBotApp();
      if (operation === 'pick-grok-bot-file') return await pickGrokBotExportFile(controller, BrowserWindow.fromWebContents(event.sender));
      if (operation === 'import-grok-bot-text' && typeof input === 'string') return await importGrokBotExportText(input, controller);
      throw new CompanionImportError('INVALID_REQUEST');
    } catch (error) { throwCompanionImportIpcError(error); }
  });
  ipcMain.handle('companion-packages:list', async event => {
    assertTrustedAppRendererEvent(event);
    try { return await listNativeBotPackages(); } catch (error) { throwCompanionImportIpcError(error); }
  });
  ipcMain.handle('companion-packages:invite', async (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    try { return await inviteNativeBotPackage(input as BotPackageIdentity, `renderer:${event.sender.id}`); }
    catch (error) { throwCompanionImportIpcError(error); }
  });
  ipcMain.handle('companion-packages:status', async (event, requestId: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      if (typeof requestId !== 'string') throw new CompanionImportError('INVALID_REQUEST');
      return await getCompanionImportResult(requestId);
    } catch (error) { throwCompanionImportIpcError(error); }
  });
  remoteResourceRegistry.register({
    collection: { id: 'companion-import', resourceKind: 'import', title: 'Import', placement: 'hidden', icon: { name: 'import', fallbackText: '↓' } },
    async list() { return { collectionId: 'companion-import', revision: '1', items: [] }; },
    async get(context, request) {
      try {
        const id = request.ref.id;
        const data = await readRemoteCompanionImport(id, context.controllerDeviceId,
          request.client.primitives.includes(COMPANION_IMPORT_CHUNK_PRIMITIVE),
          request.client.primitives.includes(COMPANION_IMPORT_BOTS_PRIMITIVE),
          request.client.primitives.includes(COMPANION_IMPORT_GROK_BOT_PRIMITIVE));
        return { ref: request.ref, revision: '1', display: { title: 'Import' }, links: [],
          blocks: [{ id: 'import', primitive: 'companion-import', fallbackMarkdown: 'Hermes / OpenClaw / Grok Bot', data }],
          actions: id.startsWith('preview:') ? [{ id: 'import', label: 'Import' }] : [] };
      } catch (error) {
        const code = error instanceof CompanionImportError ? error.code : 'IMPORT_FAILED';
        throw new RemoteResourceRegistryError(code === 'IMPORT_CLIENT_UPGRADE_REQUIRED' ? 'UNSUPPORTED_CAPABILITY' : 'NOT_FOUND', code);
      }
    },
    async invoke(context, request) {
      try {
        if (request.actionId !== 'import' || !request.resourceRef?.id.startsWith('preview:')) throw new CompanionImportError('INVALID_REQUEST');
        const result = await submitRemoteCompanionImport(request.input as unknown as CompanionImportSubmission, context.controllerDeviceId);
        if (!result) return { effects: [] };
        return { effects: [{ kind: 'navigate', target: { kind: 'resource', ref: { collectionId: 'companion-import', kind: 'import', id: `result:${result.requestId}` } } }] };
      } catch (error) {
        throw new RemoteResourceRegistryError(error instanceof CompanionImportError ? 'INVALID_PARAMS' : 'INTERNAL', error instanceof CompanionImportError ? error.code : 'IMPORT_FAILED');
      }
    },
  });
}
