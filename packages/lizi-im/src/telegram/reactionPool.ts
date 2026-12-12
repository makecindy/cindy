export const PROCESSING_REACTION_POOL = ['🤔', '🤓', '✍'] as const;

export const EXPRESSIVE_DONE_POOL = [
  '👍', '❤', '🔥', '🥰', '👏', '😁', '🎉', '🤩', '🙏', '👌',
  '😍', '❤‍🔥', '💯', '🤣', '⚡', '🏆', '🍾', '🤗', '🫡', '😇',
  '🤝', '💅', '🆒', '💘', '😎', '🦄', '🕊', '🐳', '🍓', '💋',
  '😘', '🎃', '👾', '🍌', '🌭',
] as const;

export const EXPRESSIVE_ERROR_POOL = [
  '👎', '😱', '😢', '💔', '😨', '🤯', '🥴', '🙈', '😐', '🗿',
] as const;

export function pickExpressiveReaction(
  pool: readonly string[],
  random: () => number = Math.random,
): string {
  return pool[Math.floor(random() * pool.length)];
}
