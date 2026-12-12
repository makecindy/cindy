export type BotPermissionMode = 'ask' | 'auto' | 'trusted';

export const NEW_BOT_DEFAULT_PERMISSIONS: BotPermissionMode = 'auto';

export function normalizeBotPermissions(value: unknown): BotPermissionMode {
  return value === 'trusted' || value === 'auto' ? value : 'ask';
}

const GENERATED_SEED_SLUG_PATTERN = /^start-[1-9]\d*$/;

export function isBotSeedMemorySlug(slug: string): boolean {
  return GENERATED_SEED_SLUG_PATTERN.test(slug);
}
