import { resolveRemoteText, type RemoteActionInvokeRequest, type RemoteActionInvokeResponse } from '@cindy/device-link';
import {
  BOT_SETTINGS_HOST_OPS,
  BOT_SETTINGS_PROTOCOL_VERSION,
  BOT_SETTINGS_RETIRED_OPS,
  isBotSettingsOp,
  type BotSettingsCaps,
  type BotSettingsOp,
  type BotSettingsResult,
} from '../../../shared/botRemoteSettings.js';
import { extractIpcError } from '../../../shared/ipcError.js';
import type { OfficialTelegramStatus } from '../../../shared/hookControlIpc.js';
import type { RemoteResourceHostContext } from '../../device-link/remoteResourceRegistry.js';
import { RemoteResourceRegistryError } from '../../device-link/remoteResourceRegistry.js';
import { pickOfficialTelegramStatus } from '../../hook-control/officialTelegramStatus.js';
import { editorCopy } from './botRemoteEditors.js';

export interface BotSettingsCall {
  controllerDeviceId: string;
  botId: string | null;
  args: Record<string, unknown>;
  assertCurrent(): void;
}
export type BotSettingsOpHandler = (call: BotSettingsCall) => Promise<unknown>;

export interface BotSettingsHostDeps {
  ops: Partial<Record<BotSettingsOp, BotSettingsOpHandler>>;
  owner(): string;
  isOwnerCurrent(owner: string): boolean;
  controllerAllowed(controllerDeviceId: string): boolean;
  readOfficialTelegram?(): OfficialTelegramStatus | undefined;
  botVisible(botId: string): Promise<boolean>;
}

const FORWARDED_CODES = new Set(['PRECONDITION_FAILED', 'INVALID_PARAMS', 'NOT_FOUND', 'ALREADY_EXISTS', 'UNSUPPORTED_CAPABILITY']);
const BOT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const HOST_OP_BOT_ARGS: Partial<Record<BotSettingsOp, string>> = {};
const MAX_MESSAGE = 300;

const failure = (code: string, message: string): BotSettingsResult => ({ ok: false, code, message: message.slice(0, MAX_MESSAGE) });

export function createBotRemoteSettingsHost(deps: BotSettingsHostDeps) {
  const implemented = (): BotSettingsOp[] => (Object.keys(deps.ops) as BotSettingsOp[]).filter(isBotSettingsOp);
  const caps = (): BotSettingsCaps => ({ version: BOT_SETTINGS_PROTOCOL_VERSION,
    ops: ['caps', ...implemented().filter(op => op !== 'caps' && !BOT_SETTINGS_RETIRED_OPS.includes(op))] });

  async function run(context: RemoteResourceHostContext, request: RemoteActionInvokeRequest): Promise<BotSettingsResult> {
    const input = request.input ?? {};
    const op = input.op;
    if (input.v !== BOT_SETTINGS_PROTOCOL_VERSION || !isBotSettingsOp(op)) return failure('INVALID_PARAMS', 'Unknown settings operation');
    const args = input.args === undefined ? {} : input.args;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return failure('INVALID_PARAMS', 'Invalid settings arguments');
    if (!deps.controllerAllowed(context.controllerDeviceId)) return failure('PRECONDITION_FAILED', 'Remote control is unavailable');
    const owner = deps.owner();
    const botScoped = !BOT_SETTINGS_HOST_OPS.includes(op);
    let botId: string | null = null;
    if (botScoped) {
      const ref = request.resourceRef;
      if (ref?.collectionId !== 'teammates' || ref.kind !== 'bot' || !BOT_ID.test(ref.id)) return failure('INVALID_PARAMS', 'Buddy required');
      botId = ref.id;
    }
    const assertCurrent = () => {
      if (!deps.isOwnerCurrent(owner) || !deps.controllerAllowed(context.controllerDeviceId))
        throw new RemoteResourceRegistryError('NOT_FOUND', 'Account changed');
    };
    try {
      if (op === 'caps') {
        assertCurrent();
        const value = caps();
        const official = deps.readOfficialTelegram?.();
        if (official) {
          value.officialTelegram = {
            ...pickOfficialTelegramStatus(official),
            managementLabel: resolveRemoteText(editorCopy.officialInherited, request.client.locale ?? 'en'),
          };
        }
        return { ok: true, value };
      }
      const handler = deps.ops[op];
      if (!handler) return failure('UNSUPPORTED_CAPABILITY', 'Update Cindy on the buddy’s computer');
      if (botId && !(await deps.botVisible(botId))) {
        assertCurrent();
        return failure('NOT_FOUND', 'Buddy unavailable');
      }
      const namedArg = HOST_OP_BOT_ARGS[op];
      const named = namedArg ? (args as Record<string, unknown>)[namedArg] : null;
      if (typeof named === 'string' && !(BOT_ID.test(named) && await deps.botVisible(named))) {
        assertCurrent();
        return failure('NOT_FOUND', 'Buddy unavailable');
      }
      assertCurrent();
      const value = await handler({ controllerDeviceId: context.controllerDeviceId, botId, args: args as Record<string, unknown>, assertCurrent });
      assertCurrent();
      return { ok: true, value };
    } catch (error) {
      if (error instanceof RemoteResourceRegistryError) throw error;
      const ipc = extractIpcError(error);
      if (ipc && FORWARDED_CODES.has(ipc.code)) return failure(ipc.code, ipc.message.replace(/^\[[A-Z0-9_]+\]\s*/, ''));
      throw new RemoteResourceRegistryError('INTERNAL', 'Settings operation failed');
    }
  }

  return {
    caps,
    async invoke(context: RemoteResourceHostContext, request: RemoteActionInvokeRequest): Promise<RemoteActionInvokeResponse> {
      return { effects: [], result: await run(context, request) };
    },
  };
}
export type BotRemoteSettingsHost = ReturnType<typeof createBotRemoteSettingsHost>;
