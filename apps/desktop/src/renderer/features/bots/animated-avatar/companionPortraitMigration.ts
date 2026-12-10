import { useEffect, useSyncExternalStore } from 'react';
import { createLogger } from '@/lib/logger';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isManagedBotAvatarUrl } from '../../../../shared/botAvatarValue';
import { type PortraitMatch } from '../../../../shared/companionPortraitFingerprint';
import { chooseBotAvatar, getBotProfiles, useBotProfiles, type BotProfile } from '../botStore';
import { galleryPortrait } from './companionPortraitArt';
import { identifyCompanionPortrait } from './companionPortraitIdentity';

const log = createLogger('companion-portrait-migration');
const ATTEMPTED_LIMIT = 128;
const LEGACY_PORTRAIT_SOURCES: ReadonlySet<string> = new Set(['gallery-26', 'gallery-17']);

let attemptedOwner = getDataOwnerGeneration();
const attempted = new Set<string>();

export interface CompanionPortraitMigrationDeps {
  identify(artwork: string): Promise<PortraitMatch | null>;
  render(index: number): Promise<string>;
  save(botId: string, imageBase64: string, expectedAvatar: string): Promise<unknown>;
  readAvatar(botId: string): string | null;
}

const defaultDeps: CompanionPortraitMigrationDeps = {
  identify: (artwork) => identifyCompanionPortrait(artwork),
  render: galleryPortrait,
  save: chooseBotAvatar,
  readAvatar: (botId) => getBotProfiles().find((profile) => profile.id === botId)?.avatar ?? null,
};

function migratableAvatar(bot: Pick<BotProfile, 'avatar'>): boolean {
  return isManagedBotAvatarUrl(bot.avatar.trim());
}

export async function migrateLegacyCompanionPortrait(
  bot: Pick<BotProfile, 'id' | 'avatar'>,
  deps: CompanionPortraitMigrationDeps = defaultDeps,
): Promise<boolean> {
  const avatar = bot.avatar.trim();
  if (!isManagedBotAvatarUrl(avatar)) return false;
  const owner = getDataOwnerGeneration();
  const match = await deps.identify(avatar);
  if (!match || !LEGACY_PORTRAIT_SOURCES.has(match.source)) return false;
  const portrait = await deps.render(match.index);
  if (!isDataOwnerGenerationCurrent(owner)) {
    log.warn('legacy portrait migration abandoned: data owner changed', { botId: bot.id });
    return false;
  }
  if (deps.readAvatar(bot.id) !== bot.avatar) {
    log.warn('legacy portrait migration abandoned: avatar changed', { botId: bot.id });
    return false;
  }
  try {
    await deps.save(bot.id, portrait.slice(portrait.indexOf(',') + 1), bot.avatar);
    return true;
  } catch (error) {
    log.warn('legacy portrait migration abandoned: write rejected', { botId: bot.id, error: String(error) });
    return false;
  }
}

function attemptKey(bot: Pick<BotProfile, 'id' | 'avatar'>): string {
  return `${bot.id}\n${bot.avatar}`;
}

function attemptsForCurrentOwner(): Set<string> {
  const owner = getDataOwnerGeneration();
  if (!isDataOwnerGenerationCurrent(attemptedOwner)) {
    attempted.clear();
    attemptedOwner = owner;
  }
  return attempted;
}

function recordAttempt(keys: Set<string>, key: string): void {
  keys.delete(key);
  keys.add(key);
  while (keys.size > ATTEMPTED_LIMIT) {
    const oldest = keys.keys().next().value;
    if (oldest === undefined) break;
    keys.delete(oldest);
  }
}

export function useCompanionPortraitMigration(): void {
  const bots = useBotProfiles();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  useEffect(() => {
    const keys = attemptsForCurrentOwner();
    const pending = bots.filter((bot) => migratableAvatar(bot) && !keys.has(attemptKey(bot)));
    if (pending.length === 0) return;
    for (const bot of pending) recordAttempt(keys, attemptKey(bot));
    void (async () => {
      for (const bot of pending) {
        try {
          if (await migrateLegacyCompanionPortrait(bot)) log.info('migrated legacy portrait', { botId: bot.id });
        } catch (error) {
          log.warn('legacy portrait migration failed', { botId: bot.id, error: String(error) });
        }
      }
    })();
  }, [bots, owner]);
}

export function CompanionPortraitMigration(): null {
  useCompanionPortraitMigration();
  return null;
}

export function companionPortraitMigrationAttemptCountForTests(): number {
  return attempted.size;
}

export function resetCompanionPortraitMigrationForTests(): void {
  attempted.clear();
  attemptedOwner = getDataOwnerGeneration();
}
