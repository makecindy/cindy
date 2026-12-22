import { app } from 'electron';
import { resolveBusinessUserDataDir } from '../attachedClientDataCore.js';
import { isHostClientMode } from '../host-client-mode.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { createLspSettingsOwner } from './lspSettingsOwnerCore.js';

export type { LspModeSettings } from './lspSettingsOwnerCore.js';

const owner = createLspSettingsOwner(() => resolveBusinessUserDataDir(app.getPath('userData')), desktopMakerLogger.child('lsp-mode-store'), { isHostClientMode });
export const {
  readLspModeSettings, writeLspModeEnabled, inspectLspModeSettings, getLspSettingsStore, lspModePortableSettings,
  captureWriter: captureLspSettingsWriter,
} = owner;
