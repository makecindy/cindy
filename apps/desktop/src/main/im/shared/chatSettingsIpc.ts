import { assertDesktopImWritable } from '../clientImControl.js';
import { ipcMain } from 'electron';

import {
  isImChatSettingsKey,
  isImChatSettingsChannel,
  parseImChatSettingsPatch,
  type ImChatSettingsChannel,
  type ImChatSettingsList,
  type ImChatSettingsPatch,
  type ImChatSettingsView,
} from '../../../shared/imChatSettings.js';
import { activeOwnerScopeKey } from '../../appSessionState.js';
import { readEffectiveBotModelChain } from '../../maker-host/bot-model-chain-settings-store.js';
import { createLogger } from '../../logger.js';
import { MAKER_INVOKE } from '../../maker-ipc/channels.js';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { assertOwnerScopeSettledForWrite } from '../ownerScopedStorage.js';
import { isBotImConnectionId } from './botImConnectionStore.js';
import {
  ImChatSettingsError,
  listImChatSettingsForUi,
  resumeImChatMembers,
  saveImChatSettings,
} from './chatSettingsService.js';

const log = createLogger('im/chat-settings-ipc');
const MAX_NAME_LENGTH = 200;

function parseName(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throwIpcError('INVALID_PARAMS', 'chat name must be a string');
  return value.trim().slice(0, MAX_NAME_LENGTH) || null;
}

function parseConnectionId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (!isBotImConnectionId(value)) throwIpcError('INVALID_PARAMS', 'invalid connection id');
  return value;
}

function parseChannel(value: unknown): ImChatSettingsChannel {
  if (!isImChatSettingsChannel(value)) throwIpcError('INVALID_PARAMS', 'invalid channel');
  return value;
}

function parseChatId(channel: ImChatSettingsChannel, value: unknown): string {
  if (!isImChatSettingsKey(channel, value)) throwIpcError('INVALID_PARAMS', 'invalid chat id');
  return value;
}

function rethrow(err: unknown): never {
  if (err instanceof ImChatSettingsError) {
    throwIpcError(err.reason === 'not-configured' ? 'PRECONDITION_FAILED' : 'NOT_FOUND', err.message);
  }
  log.warn(`chat settings save failed: ${err instanceof Error ? err.message : String(err)}`);
  throwIpcError('INTERNAL', 'chat settings not saved');
}

export function registerImChatSettingsIpc(): void {
  ipcMain.handle(
    MAKER_INVOKE.IM_CHAT_SETTINGS_LIST,
    async (event, rawChannel: unknown, rawOptions: unknown): Promise<ImChatSettingsList> => {
      assertTrustedAppRendererEvent(event);
      const channel = parseChannel(rawChannel);
      const options = rawOptions !== null && typeof rawOptions === 'object' ? (rawOptions as Record<string, unknown>) : {};
      const connectionId = parseConnectionId(options.connectionId);
      return listImChatSettingsForUi(channel, {
        readCompanionRoute: async config => (await readEffectiveBotModelChain(config))[0] ?? null,
        refresh: options.refresh === true,
        summary: options.summary === true,
        ...(connectionId ? { connectionId } : {}),
      });
    },
  );
  ipcMain.handle(
    MAKER_INVOKE.IM_CHAT_SETTINGS_SET,
    async (event, rawChannel: unknown, rawChatId: unknown, rawPatch: unknown, rawName: unknown, rawConnectionId?: unknown): Promise<ImChatSettingsView> => {
      assertTrustedAppRendererEvent(event);
      const ownerScopeKey = activeOwnerScopeKey();
      const channel = parseChannel(rawChannel);
      assertDesktopImWritable(channel);
      const chatId = parseChatId(channel, rawChatId);
      const connectionId = parseConnectionId(rawConnectionId);
      let patch: ImChatSettingsPatch;
      try {
        patch = parseImChatSettingsPatch(rawPatch);
      } catch {
        throwIpcError('INVALID_PARAMS', 'invalid chat settings');
      }
      const name = parseName(rawName);
      try {
        return await saveImChatSettings(channel, chatId, patch, name, () => assertOwnerScopeSettledForWrite(ownerScopeKey), connectionId);
      } catch (err) {
        rethrow(err);
      }
    },
  );
  ipcMain.handle(
    MAKER_INVOKE.IM_CHAT_SETTINGS_RESUME_MEMBERS,
    async (event, rawChannel: unknown, rawChatId: unknown, rawName: unknown, rawConnectionId?: unknown): Promise<ImChatSettingsView> => {
      assertTrustedAppRendererEvent(event);
      const ownerScopeKey = activeOwnerScopeKey();
      const channel = parseChannel(rawChannel);
      assertDesktopImWritable(channel);
      const chatId = parseChatId(channel, rawChatId);
      const connectionId = parseConnectionId(rawConnectionId);
      const name = parseName(rawName);
      try {
        return await resumeImChatMembers(channel, chatId, name, () => assertOwnerScopeSettledForWrite(ownerScopeKey), connectionId);
      } catch (err) {
        rethrow(err);
      }
    },
  );
}
