export const TELEGRAM_PROGRESS_FRAME_MAX_CHARS = 3800;

export const NO_REPLY_SENTINEL = 'NO_REPLY';

export function isTelegramProgressFrameSilent(markdown: string): boolean {
  const trimmed = markdown.trim();
  return trimmed === '' || NO_REPLY_SENTINEL.startsWith(trimmed);
}
