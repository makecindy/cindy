import * as core from './botAttentionServiceCore.js';
import { broadcastBotRemoteResourceChanged } from './botRemoteResourceInvalidation.js';

export type { BotAttentionWriteResult } from './botAttentionServiceCore.js';

export const clearBotAttention = (input: Parameters<typeof core.clearBotAttention>[0]) =>
  core.clearBotAttention(input, botId => broadcastBotRemoteResourceChanged(botId));

export const noteBotAttention = (input: Parameters<typeof core.noteBotAttention>[0]) =>
  core.noteBotAttention(input, botId => broadcastBotRemoteResourceChanged(botId));
