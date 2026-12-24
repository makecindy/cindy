export interface BotRotationSettings {
  softMessages: number;
  hardMessages: number;
  softBytes: number;
  hardBytes: number;
  idleMinutes: number;
  intervalMinutes: number;
  contextTokens?: number;
}

export const defaultBotRotation: BotRotationSettings = {
  softMessages: 800,
  hardMessages: 2_000,
  softBytes: 8 * 1024 * 1024,
  hardBytes: 16 * 1024 * 1024,
  idleMinutes: 30,
  intervalMinutes: 60,
};

export function isBotRotationSettings(value: unknown): value is BotRotationSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some(key => key !== 'contextTokens' && !Object.hasOwn(defaultBotRotation, key))) return false;
  for (const key of [...Object.keys(defaultBotRotation), 'contextTokens']) {
    const n = row[key];
    if (key === 'contextTokens' && n === undefined) continue;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) return false;
  }
  const settings = value as BotRotationSettings;
  return settings.softMessages <= settings.hardMessages && settings.softBytes <= settings.hardBytes
    && Number.isSafeInteger(settings.idleMinutes * 60_000)
    && settings.intervalMinutes * 60_000 <= 2_147_483_647;
}
