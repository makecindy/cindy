import { beforeAll, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ channel: 'maker:remote-resources:invoke', remote: vi.fn(), start: vi.fn(), sources: vi.fn(), preview: vi.fn(), status: vi.fn(), packages: vi.fn(), invitePackage: vi.fn(), grokGuide: vi.fn(), openGrok: vi.fn(), pickGrok: vi.fn(), importGrokText: vi.fn(), importGrokFile: vi.fn(), handlers: new Map<string, (event: unknown, operation: unknown, input?: unknown) => Promise<unknown>>() }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: () => null }, ipcMain: { handle: (name: string, fn: (event: unknown, operation: unknown, input?: unknown) => Promise<unknown>) => h.handlers.set(name, fn) } }));
vi.mock('../host.js', () => ({ startCompanionImport: h.start, submitRemoteCompanionImport: h.start, listCompanionImportSources: h.sources, previewCompanionImport: h.preview, getCompanionImportResult: h.status, readRemoteCompanionImport: h.remote, listNativeBotPackages: h.packages, inviteNativeBotPackage: h.invitePackage, getGrokBotImportGuide: h.grokGuide, openGrokBotApp: h.openGrok, chooseGrokBotExportFile: h.pickGrok, importGrokBotExportFile: h.importGrokFile, importGrokBotExportText: h.importGrokText }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../device-link/invoke-context.js', () => ({ getDeviceLinkInvokeContext: () => ({ controllerDeviceId: 'phone', channel: h.channel }) }));
import { pickHostGrokBotExport, registerCompanionImport } from '../registration.js';
import { registerRemoteResourcesIpc } from '../../device-link/remoteResourcesIpc.js';
import { CompanionImportError } from '../types.js';
import { extractIpcError } from '../../../shared/ipcError.js';
import { COMPANION_IMPORT_ERROR_CODES } from '../../../shared/ipc-errors.js';
beforeAll(() => { registerCompanionImport(); registerRemoteResourcesIpc(); });
it('routes the native catalog and package identity to the same trusted import owner', async () => {
  h.packages.mockResolvedValueOnce([{ packageId: 'engineer-bot' }]);
  const event = { sender: { id: 23 } };
  expect(await h.handlers.get('companion-packages:list')!(event, undefined)).toEqual([{ packageId: 'engineer-bot' }]);
  const identity = { packageId: 'engineer-bot', packageVersion: '0.2.0', packageHash: 'a'.repeat(64), locale: 'zh-CN' };
  h.invitePackage.mockResolvedValueOnce({ botId: 'original-bot', requestId: 'original-request' });
  expect(await h.handlers.get('companion-packages:invite')!(event, identity)).toEqual({ botId: 'original-bot', requestId: 'original-request' });
  expect(h.invitePackage).toHaveBeenCalledWith(identity, 'renderer:23');
  h.status.mockResolvedValueOnce({ requestId: 'original-request', status: 'complete' });
  expect(await h.handlers.get('companion-packages:status')!(event, 'original-request')).toEqual({ requestId: 'original-request', status: 'complete' });
  expect(h.status).toHaveBeenCalledWith('original-request');
  h.invitePackage.mockRejectedValueOnce(new CompanionImportError('SELECTION_CHANGED'));
  await expect(h.handlers.get('companion-packages:invite')!(event, identity)).rejects.toThrow('[SELECTION_CHANGED] SELECTION_CHANGED');
});
it.each([
  ['sources', 'SOURCE_CONFIG_INVALID'], ['preview', 'PREVIEW_EXPIRED'],
  ['start', 'INVALID_SELECTION'], ['status', 'OWNER_CHANGED'],
] as const)('decodes %s failures after Electron drops custom Error fields', async (operation, code) => {
  h[operation].mockRejectedValueOnce(new CompanionImportError(code));
  const error = await h.handlers.get(`companion-import:${operation}`)!({ sender: { id: 1 } }, 'fixture').catch(error => error);
  if (!(error instanceof Error)) throw new Error('Expected IPC rejection');
  expect(error).toMatchObject({ code });
  const serialized = new Error(`Error invoking remote method 'companion-import:${operation}': Error: ${error.message}`);
  expect(extractIpcError(serialized)).toEqual({ code, message: code });
});
it('opens the file picker in this window and reads the chosen export here or through the background service', async () => {
  const event = { sender: { id: 23 } };
  const forward = vi.fn().mockResolvedValue([{ id: 'host-source' }]);
  h.pickGrok.mockResolvedValueOnce(undefined);
  expect(await pickHostGrokBotExport(event as never, forward)).toBeUndefined();
  expect(forward).not.toHaveBeenCalled();
  h.pickGrok.mockResolvedValue('/fixture/export.zip');
  expect(await pickHostGrokBotExport(event as never, forward)).toEqual([{ id: 'host-source' }]);
  expect(forward).toHaveBeenCalledWith({ filePath: '/fixture/export.zip' });
  expect(h.importGrokFile).not.toHaveBeenCalled();
  h.importGrokFile.mockResolvedValueOnce([{ id: 'local-source' }]);
  expect(await h.handlers.get('companion-import:pick-grok-bot-file')!(event, undefined)).toEqual([{ id: 'local-source' }]);
  expect(h.importGrokFile).toHaveBeenCalledWith('/fixture/export.zip', 'renderer:23');
  h.pickGrok.mockReset().mockRejectedValueOnce(new CompanionImportError('OWNER_CHANGED'));
  await expect(pickHostGrokBotExport(event as never, forward)).rejects.toThrow('[OWNER_CHANGED] OWNER_CHANGED');
});
it('encodes invalid operations and hides unexpected local failures', async () => {
  for (const operation of ['preview', 'status', 'import-grok-bot-text'])
    await expect(h.handlers.get(`companion-import:${operation}`)!({ sender: { id: 1 } }, undefined)).rejects.toThrow('[INVALID_REQUEST] INVALID_REQUEST');
  h.start.mockRejectedValueOnce(new Error('fixture private filesystem path'));
  await expect(h.handlers.get('companion-import:start')!({ sender: { id: 1 } }, {})).rejects.toThrow('[IMPORT_FAILED] IMPORT_FAILED');
  h.start.mockRejectedValueOnce(new CompanionImportError('fixture unknown private failure'));
  await expect(h.handlers.get('companion-import:start')!({ sender: { id: 1 } }, {})).rejects.toThrow('[IMPORT_FAILED] IMPORT_FAILED');
});
it.each(COMPANION_IMPORT_ERROR_CODES)('preserves the typed %s code through the local handler and decoder', async code => {
  h.start.mockRejectedValueOnce(new CompanionImportError(code));
  const error = await h.handlers.get('companion-import:start')!({ sender: { id: 1 } }, {}).catch(error => error);
  if (!(error instanceof Error)) throw new Error('Expected IPC rejection');
  expect(extractIpcError(new Error(error.message))?.code).toBe(code);
});
const invoke = () => h.handlers.get('maker:remote-resources:invoke')!({}, { collectionId: 'companion-import', resourceRef: { collectionId: 'companion-import', kind: 'import', id: 'preview:source' }, actionId: 'import', input: {}, client: { protocolVersion: 1, primitives: ['companion-import'] } });
it.each(['IMPORT_NAME_EXISTS', 'INVALID_SELECTION', 'PROFILE_TEXT_TOO_LARGE', 'SOURCE_SNAPSHOT_TOO_LARGE', 'SOURCE_TOO_MANY_FILES'])('preserves %s through the actual remote provider and IPC boundary', async code => {
  h.start.mockRejectedValueOnce(new CompanionImportError(code));
  await expect(invoke()).rejects.toThrow(`[INVALID_PARAMS] ${code}`);
});
it('continues to hide unexpected provider failures from mobile', async () => {
  h.start.mockRejectedValueOnce(new Error('fixture private filesystem path'));
  await expect(invoke()).rejects.toThrow('[INTERNAL] remote resource provider failed');
});

it.each([false, true])('negotiates chunk reads, bots category and grok-bot sources without changing the legacy resource (%s)', async supported => {
  h.channel = 'maker:remote-resources:get';
  h.remote.mockResolvedValueOnce({ preview: { id: 'preview', entries: [] } });
  await h.handlers.get('maker:remote-resources:get')!({}, { ref: { collectionId: 'companion-import', kind: 'import', id: 'preview:source' }, client: { protocolVersion: 1, primitives: ['companion-import', ...(supported ? ['companion-import-chunks-v1', 'companion-import-bots-v1', 'companion-import-grok-bot-v1'] : [])] } });
  expect(h.remote).toHaveBeenLastCalledWith('preview:source', 'phone', supported, supported, supported);
});

it('acknowledges a selection chunk without navigating before the host accepts the full import', async () => {
  h.channel = 'maker:remote-resources:invoke';
  h.start.mockResolvedValueOnce(undefined);
  expect(await invoke()).toMatchObject({ effects: [] });
});

it('returns a bounded upgrade error through the legacy Remote Resource IPC', async () => {
  h.channel = 'maker:remote-resources:get';
  h.remote.mockRejectedValueOnce(new CompanionImportError('IMPORT_CLIENT_UPGRADE_REQUIRED'));
  await expect(h.handlers.get(h.channel)!({}, { ref: { collectionId: 'companion-import', kind: 'import', id: 'preview:source' },
    client: { protocolVersion: 1, primitives: ['companion-import'] } })).rejects.toThrow('[UNSUPPORTED_CAPABILITY] IMPORT_CLIENT_UPGRADE_REQUIRED');
});
