/**
 * web-search-settings-ipc —— 设置页读写右键网页搜索引擎,并把右键菜单接到同一份设置。
 */

import { ipcMain } from 'electron';

import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { setSelectionSearchUrlTemplateProvider } from './selection-context-menu.js';
import {
  readWebSearchSettingsState,
  readWebSearchUrlTemplate,
  resetWebSearchSettings,
  toWebSearchSettingsWire,
  WebSearchSettingsError,
  writeWebSearchSettings,
} from './web-search-settings-store.js';
import {
  WEB_SEARCH_SETTINGS_GET_CHANNEL,
  WEB_SEARCH_SETTINGS_RESET_CHANNEL,
  WEB_SEARCH_SETTINGS_SET_CHANNEL,
} from '../shared/webSearchEngine.js';

let registered = false;

/** Settings page IPC plus the context menu's live template source. */
export function registerWebSearchSettingsIpc(): void {
  if (registered) return;
  registered = true;
  setSelectionSearchUrlTemplateProvider(readWebSearchUrlTemplate);
  ipcMain.handle(WEB_SEARCH_SETTINGS_GET_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    return toWebSearchSettingsWire(readWebSearchSettingsState());
  });
  ipcMain.handle(WEB_SEARCH_SETTINGS_SET_CHANNEL, (event, patch: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throwIpcError('INVALID_PARAMS', 'web search settings patch required');
    }
    const { engine, customUrlTemplate } = patch as Record<string, unknown>;
    try {
      return toWebSearchSettingsWire(writeWebSearchSettings({ engine, customUrlTemplate }));
    } catch (error) {
      if (error instanceof WebSearchSettingsError) throwIpcError('INVALID_PARAMS', error.code);
      throw error;
    }
  });
  ipcMain.handle(WEB_SEARCH_SETTINGS_RESET_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    return toWebSearchSettingsWire(resetWebSearchSettings());
  });
}
