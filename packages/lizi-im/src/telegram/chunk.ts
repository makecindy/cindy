import { chunkDiscordText } from '../discord/chunk.js';

export const TELEGRAM_MESSAGE_LIMIT = 4096;
const SOURCE_CHUNK_LIMIT = 3000;

export function chunkTelegramSource(text: string): string[] {
  return chunkDiscordText(text, SOURCE_CHUNK_LIMIT);
}
