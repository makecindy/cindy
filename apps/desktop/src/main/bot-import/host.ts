import path from 'node:path';
import { app, dialog, shell, type BrowserWindow } from 'electron';
import type { CompanionImportSource } from '@cindy/maker-shared/companion-import';
import { t } from '../i18n.desktop.js';
import {
  createBotCanonicalSession, createBotProfile, getBotMemoryService, getBotRemoteResourceSource, listBotRemoteResourceSources,
  prepareImportedBotInvitation, reconcileBotProfileFolder,
} from '../localDb/ipc/bots.js';
import { createMessage } from '../localDb/ipc/messages.js';
import {
  findRoutineAutomations, prepareTeammateRoutineProject, setRoutineAutomationsRunning, writeRoutineAutomations,
} from '../maker-ipc/botRoutineAutomations.js';
import { captureCompanionImportOwner, findGrokBotApp, importGrokBotExportFile, setCompanionImportPorts } from './companionImportCore.js';
import { importMemoryMedia } from './memoryMedia.js';
import { readOpenClawCronDatabase } from './openclawCron.js';
import { companionEnvironmentStore, recoverCompanionEnvironmentRemovals } from './runtime.js';
import { verifyImportedAutomation } from './verification.js';

export {
  cancelCompanionImportsForDeletion, continueCompanionImport, getCompanionImportResult, getCompanionImportSetupStatus,
  getGrokBotImportGuide, importGrokBotExportText, inviteNativeBotPackage, listCompanionImportSources,
  listNativeBotPackages, prepareCompanionImportDeletion, previewCompanionImport, readRemoteCompanionImport,
  recoverCompanionImports, startCompanionImport, submitRemoteCompanionImport, useCindyImportSettings,
} from './companionImportCore.js';

setCompanionImportPorts({
  home: () => app.getPath('home'),
  packageRoot: () => path.join(app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources'), 'bot-packages'),
  legacyUserDataDir: () => app.getPath('userData'),
  t: key => t(key),
  captureWrite: () => () => {},
  get environment() { return companionEnvironmentStore; },
  recoverEnvironmentRemovals: () => recoverCompanionEnvironmentRemovals(),
  readCronDatabase: input => readOpenClawCronDatabase(input),
  createMessage: (sessionId, message) => createMessage(sessionId, message),
  companions: {
    list: () => listBotRemoteResourceSources(),
    read: botId => getBotRemoteResourceSource(botId),
    create: input => createBotProfile(input),
    createConversation: input => createBotCanonicalSession(input),
    reconcile: botId => reconcileBotProfileFolder(botId),
    importDocument: (...args) => getBotMemoryService().importDocument(...args),
    prepareInvitation: (...args) => prepareImportedBotInvitation(...args),
  },
  routines: {
    prepare: (...args) => prepareTeammateRoutineProject(...args),
    find: (...args) => findRoutineAutomations(...args),
    write: (...args) => writeRoutineAutomations(...args),
    setRunning: (...args) => setRoutineAutomationsRunning(...args),
  },
  importMedia: (...args) => importMemoryMedia(...args),
  verifyAutomation: (...args) => verifyImportedAutomation(...args),
  im: {
    connect: async (...args) => (await import('./imBotConnections.js')).connectImportedImBot(...args),
    target: async (...args) => (await import('./imBotConnections.js')).importedImBotTarget(...args),
    takeOver: async input => (await import('./botTakeover.js')).takeOverImportedBot(input),
  },
});

export async function openGrokBotApp(): Promise<boolean> {
  const appPath = await findGrokBotApp();
  return appPath ? !await shell.openPath(appPath) : false;
}

export async function pickGrokBotExportFile(controller: string, parentWindow?: BrowserWindow | null): Promise<CompanionImportSource[] | undefined> {
  const scope = captureCompanionImportOwner();
  const options: Electron.OpenDialogOptions = {
    properties: ['openFile'],
    defaultPath: app.getPath('downloads'),
    filters: [
      { name: 'Grok Bot Export', extensions: ['json', 'zip', 'md', 'txt'] },
    ],
  };
  const picked = parentWindow
    ? await dialog.showOpenDialog(parentWindow, options)
    : await dialog.showOpenDialog(options);
  scope.assert();
  if (picked.canceled || !picked.filePaths[0]) return undefined;
  const sources = await importGrokBotExportFile(picked.filePaths[0], controller);
  scope.assert();
  return sources;
}
