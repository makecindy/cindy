import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { isBotImConnectionId } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import {
  ImChatSettingsError,
  listImChatSettingsForUi,
  resumeImChatMembers,
  saveImChatSettings,
} from '../../../desktop/src/main/im/shared/chatSettingsService.js';
import { imChatSettingsFile } from '../../../desktop/src/main/im/shared/chatSettingsStore.js';
import {
  imChatSource,
  registerBotImChatSourceResolver,
  registerImChatSource,
  resolveImChatSource,
  unregisterImChatSource,
  type BotImChatSourceResolver,
  type ImChatSource,
} from '../../../desktop/src/main/im/shared/chatSources.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  isImChatSettingsChannel,
  isImChatSettingsKey,
  parseImChatSettingsPatch,
  type ImChatSettingsChannel,
  type ImChatSettingsList,
  type ImChatSettingsPatch,
  type ImChatSettingsView,
} from '../../../desktop/src/shared/imChatSettings.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { ImColdSettingsScope } from './imColdSettingsCore.js';
import { isRegionalImClaimActive } from './wave4/imAccountBoundaryOwners.js';

export type ImChatSettingsScope = Pick<ImColdSettingsScope, 'profileDir' | 'owner' | 'assertCurrent' | 'warn' | 'readCompanionRoute'>;

const MAX_NAME_LENGTH = 200;
const sourceChecks = new WeakMap<ImChatSource, () => void>();
let botResolverCheck: (() => void) | null = null;

function isRegionalChannel(channel: ImChatSettingsChannel): boolean {
  return channel === 'wecom' || channel === 'dingtalk';
}

export function registerHostImChatSource(
  channel: ImChatSettingsChannel,
  source: ImChatSource,
  assertCurrent: () => void,
): () => void {
  assertCurrent();
  sourceChecks.set(source, assertCurrent);
  registerImChatSource(channel, source);
  return () => unregisterImChatSource(channel, source);
}

export function registerHostBotImChatSourceResolver(
  resolver: BotImChatSourceResolver,
  assertCurrent: () => void,
): () => void {
  assertCurrent();
  botResolverCheck = assertCurrent;
  const unregister = registerBotImChatSourceResolver(resolver);
  return () => {
    if (botResolverCheck === assertCurrent) botResolverCheck = null;
    unregister();
  };
}

function unavailable(channel: ImChatSettingsChannel): never {
  if (isRegionalChannel(channel)) throwIpcError('PRECONDITION_FAILED', 'IM_REGIONAL_HANDOVER_REQUIRED');
  throwIpcError('PRECONDITION_FAILED', 'Personal IM runtime is unavailable');
}

function captureWriter(
  scope: ImChatSettingsScope,
  channel: ImChatSettingsChannel,
  connectionId: string | null,
): () => void {
  const ownerId = scope.owner.dataOwnerId;
  if (!ownerId) throwIpcError('OWNER_CHANGED', 'Active account is unavailable');
  const file = imChatSettingsFile(channel, ownerScopedPath(scope.profileDir, ownerId));
  scope.assertCurrent();
  if (connectionId) {
    const resolverCurrent = botResolverCheck;
    const source = resolveImChatSource(channel, connectionId);
    if (!resolverCurrent || !source) {
      throwIpcError('PRECONDITION_FAILED', 'Companion IM runtime is unavailable');
    }
    const check = () => {
      scope.assertCurrent();
      if (botResolverCheck !== resolverCurrent) {
        throwIpcError('PRECONDITION_FAILED', 'Companion IM runtime is unavailable');
      }
      try {
        resolverCurrent();
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'Companion IM runtime is unavailable');
      }
      if (imChatSettingsFile(channel) !== file) throwIpcError('OWNER_CHANGED', 'Active account path changed');
    };
    check();
    return check;
  }
  if (isRegionalChannel(channel) && !isRegionalImClaimActive(scope.profileDir, scope.owner)) unavailable(channel);
  const source = imChatSource(channel);
  const sourceCurrent = source ? sourceChecks.get(source) : undefined;
  if (!source || !sourceCurrent) unavailable(channel);
  const check = () => {
    scope.assertCurrent();
    if (isRegionalChannel(channel) && !isRegionalImClaimActive(scope.profileDir, scope.owner)) unavailable(channel);
    if (imChatSource(channel) !== source) unavailable(channel);
    try {
      sourceCurrent();
    } catch {
      unavailable(channel);
    }
    if (imChatSettingsFile(channel) !== file) throwIpcError('OWNER_CHANGED', 'Active account path changed');
  };
  check();
  return check;
}

function parseChannel(value: unknown): ImChatSettingsChannel {
  if (!isImChatSettingsChannel(value)) throwIpcError('INVALID_PARAMS', 'invalid channel');
  return value;
}

function parseChatId(channel: ImChatSettingsChannel, value: unknown): string {
  if (!isImChatSettingsKey(channel, value)) throwIpcError('INVALID_PARAMS', 'invalid chat id');
  return value;
}

function parseConnectionId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (!isBotImConnectionId(value)) throwIpcError('INVALID_PARAMS', 'invalid connection id');
  return value;
}

function parsePatch(value: unknown): ImChatSettingsPatch {
  try {
    return parseImChatSettingsPatch(value);
  } catch {
    throwIpcError('INVALID_PARAMS', 'invalid chat settings');
  }
}

function parseName(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throwIpcError('INVALID_PARAMS', 'chat name must be a string');
  return value.trim().slice(0, MAX_NAME_LENGTH) || null;
}

function rethrow(scope: ImChatSettingsScope, err: unknown): never {
  if (err instanceof ImChatSettingsError) {
    throwIpcError(err.reason === 'not-configured' ? 'PRECONDITION_FAILED' : 'NOT_FOUND', err.message);
  }
  if (isIpcError(err)) throw err;
  scope.warn(`chat settings save failed: ${err instanceof Error ? err.message : String(err)}`);
  throwIpcError('INTERNAL', 'chat settings not saved');
}

export function createImChatSettingsCore() {
  return {
    async list(scope: ImChatSettingsScope, args: readonly unknown[]): Promise<ImChatSettingsList> {
      const channel = parseChannel(args[0]);
      const raw = args[1];
      const options = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const connectionId = parseConnectionId(options.connectionId);
      const check = captureWriter(scope, channel, connectionId);
      const list = await listImChatSettingsForUi(channel, {
        readCompanionRoute: scope.readCompanionRoute,
        refresh: options.refresh === true,
        summary: options.summary === true,
        ...(connectionId ? { connectionId } : {}),
        assertWriter: check,
      });
      check();
      return list;
    },
    async set(scope: ImChatSettingsScope, args: readonly unknown[]): Promise<ImChatSettingsView> {
      const channel = parseChannel(args[0]);
      const chatId = parseChatId(channel, args[1]);
      const patch = parsePatch(args[2]);
      const name = parseName(args[3]);
      const connectionId = parseConnectionId(args[4]);
      const check = captureWriter(scope, channel, connectionId);
      try {
        const view = await saveImChatSettings(channel, chatId, patch, name, check, connectionId);
        check();
        return view;
      } catch (err) {
        rethrow(scope, err);
      }
    },
    async resumeMembers(scope: ImChatSettingsScope, args: readonly unknown[]): Promise<ImChatSettingsView> {
      const channel = parseChannel(args[0]);
      const chatId = parseChatId(channel, args[1]);
      const name = parseName(args[2]);
      const connectionId = parseConnectionId(args[3]);
      const check = captureWriter(scope, channel, connectionId);
      try {
        const view = await resumeImChatMembers(channel, chatId, name, check, connectionId);
        check();
        return view;
      } catch (err) {
        rethrow(scope, err);
      }
    },
  };
}
