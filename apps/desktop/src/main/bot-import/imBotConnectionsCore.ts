import { createLogger } from '../logger.js';
import { parseBotImConnectionAddInput } from '../im/shared/botImConnectionAddCore.js';
import type { BotImConnectionAddOptions } from '../im/shared/botImConnectionRuntimeCore.js';
import type { BotImConnectionAddInput } from '../../shared/botImConnection.js';
import { CompanionImportError, object } from './types.js';

const log = createLogger('bot-import:im-bot');

const TELEGRAM_CONFLICT_WINDOW_MS = 5_000;

export interface ImportedImBotTarget {
  channel: BotImConnectionAddInput['channel'];
  existing(): 'self' | 'other' | undefined;
  preflight(): Promise<string | undefined>;
  connect(): Promise<string | undefined>;
}

export interface ImportedImBotPorts {
  find(channel: BotImConnectionAddInput['channel'], identity: string): { botId: string } | null;
  assertAddable(input: BotImConnectionAddInput): Promise<void>;
  add(input: BotImConnectionAddInput, options: BotImConnectionAddOptions): Promise<unknown>;
}

const string = (value: unknown) => typeof value === 'string' ? value.trim() : '';

function issueOf(channel: string, error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const issue = /\bownerUserId is invalid\b/.test(message) ? 'IMPORT_IM_BOT_OWNER_MISSING'
    : /\b(TOKEN_IN_USE|APP_IN_USE):/.test(message) ? 'IMPORT_IM_BOT_IN_USE'
      : /\bCONNECT_FAILED: conflict$/.test(message) ? 'IMPORT_IM_BOT_GATEWAY_RUNNING'
        : 'IMPORT_IM_BOT_CONNECT_FAILED';
  log.warn(`imported ${channel} bot connection not created: ${issue}`);
  return issue;
}

export function importedImBotTarget(ports: ImportedImBotPorts, botId: string, credential: { format: string; value: unknown }): ImportedImBotTarget | string {
  const value = object(credential.value);
  const channel = credential.format;
  if (!['telegram', 'discord', 'feishu', 'wecom', 'dingtalk'].includes(channel)) return 'IMPORT_IM_BOT_CONNECT_FAILED';
  const owner = string(value.ownerUserId);
  if (!owner) return 'IMPORT_IM_BOT_OWNER_MISSING';
  let input: BotImConnectionAddInput;
  try {
    input = parseBotImConnectionAddInput({ botId, channel, token: value.token, ownerUserId: owner, appId: value.appId, appSecret: value.appSecret,
      service: value.service, wecomBotId: value.wecomBotId, secret: value.secret, appKey: value.appKey });
  } catch (error) { return issueOf(channel, error); }
  if (input.channel === 'imessage') return 'IMPORT_IM_BOT_CONNECT_FAILED';
  const identity = input.channel === 'telegram' || input.channel === 'discord' ? input.token
    : input.channel === 'feishu' ? input.appId : input.channel === 'wecom' ? input.wecomBotId : input.appKey;
  return {
    channel: input.channel,
    existing() {
      const found = ports.find(input.channel, identity);
      return found ? found.botId === botId ? 'self' : 'other' : undefined;
    },
    async preflight() {
      try { await ports.assertAddable(input); return undefined; } catch (error) { return issueOf(input.channel, error); }
    },
    async connect() {
      try {
        await ports.add(input, { ...(owner && input.channel !== 'telegram' && input.channel !== 'discord' ? { ownerUserId: owner } : {}),
          rejectConflictWithinMs: input.channel === 'telegram' ? TELEGRAM_CONFLICT_WINDOW_MS : 0 });
        return undefined;
      } catch (error) { return issueOf(input.channel, error); }
    },
  };
}

export async function connectImportedImBot(ports: ImportedImBotPorts, botId: string, credential: { format: string; value: unknown }): Promise<string | undefined> {
  if (credential.format !== 'telegram' && credential.format !== 'discord') return undefined;
  const target = importedImBotTarget(ports, botId, credential);
  if (typeof target === 'string') return target;
  try {
    const existing = target.existing();
    if (existing) return existing === 'self' ? undefined : 'IMPORT_IM_BOT_IN_USE';
  } catch (error) {
    if (error instanceof CompanionImportError && error.code === 'IMPORT_IM_UNAVAILABLE') throw error;
    return issueOf(target.channel, error);
  }
  return target.connect();
}
