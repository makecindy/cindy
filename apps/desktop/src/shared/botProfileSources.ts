import { createIpcError } from './ipc-errors.js';

export const BOT_PROFILE_SOURCE_MAX_LENGTH = 12000;

export interface BotProfileSourceFailure {
  field: 'identitySource' | 'userContextSource';
  maxLength: number;
}

export class BotProfileSourceTooLong extends Error {
  readonly code = 'INVALID_PARAMS';
  readonly failure: BotProfileSourceFailure;

  constructor(field: BotProfileSourceFailure['field'], maxLength: number) {
    super(createIpcError('INVALID_PARAMS', `${field} 超过长度上限 ${maxLength}`).message);
    this.failure = { field, maxLength };
  }
}

export function readBotProfileSource(value: unknown, field: BotProfileSourceFailure['field']): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw createIpcError('INVALID_PARAMS', `${field} 必须是字符串`);
  const text = value.trim();
  if (text.length > BOT_PROFILE_SOURCE_MAX_LENGTH) throw new BotProfileSourceTooLong(field, BOT_PROFILE_SOURCE_MAX_LENGTH);
  return text;
}

export function validateCompanionProfileSources(profile: { soul: string; user: string }): void {
  readBotProfileSource(profile.soul, 'identitySource');
  readBotProfileSource(profile.user, 'userContextSource');
}
