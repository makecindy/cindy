import type { Maker } from '@cindy/maker-core';
import { MAKER_INVOKE } from '../maker-ipc/channels.js';
import type { IpcHandlerRegistry } from '../maker-ipc/ipcHandlerRegistry.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { preserveLegacyMakerMemoryDisabled, readMemorySettings, readMemorySettingsState } from './memory-settings-store.js';

export function registerDesktopMemoryBootstrap(ipcMain: IpcHandlerRegistry, deps: {
  hostClientMode: boolean;
  getMakerIfReady(): Pick<Maker, 'makerMemory' | 'setAgentMemory'> | null | undefined;
}): void {
  if (deps.hostClientMode) return;
  ipcMain.handle(MAKER_INVOKE.MEMORY_GET_SETTINGS, () => readMemorySettings());
  ipcMain.handle(MAKER_INVOKE.MEMORY_GET_SETTINGS_STATE, () => {
    const { value, ...state } = readMemorySettingsState();
    return { ...value, ...state };
  });
  ipcMain.handle(MAKER_INVOKE.MEMORY_PRESERVE_LEGACY_MAKER_DISABLED, async (_event, raw: unknown) => {
    const legacy = typeof raw === 'boolean' ? raw : null;
    try {
      const settings = preserveLegacyMakerMemoryDisabled(legacy);
      const maker = deps.getMakerIfReady();
      if (!settings.maker && maker?.makerMemory?.isEnabled()) {
        await maker.makerMemory.disable();
        await maker.setAgentMemory('claude-code', settings.claudeCode);
        await maker.setAgentMemory('codex', settings.codex);
      }
      return settings;
    } catch (error) {
      throwIpcError('INTERNAL', `memory settings migration failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}
