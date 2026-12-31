import { useEffect, useSyncExternalStore } from 'react';
import { createLogger } from '@/lib/logger';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isManagedBotAvatarUrl } from '../../../../shared/botAvatarValue';
import { chooseBotAvatar, getBotProfiles, useBotProfiles, type BotProfile } from '../botStore';
import { galleryPortrait } from './companionPortraitArt';
import { identifyLegacyPortraitSignature, type LegacyPortraitSignatureMatch } from './companionPortraitIdentity';

const log = createLogger('companion-portrait-migration');

let attemptedOwner = getDataOwnerGeneration();
const attempted = new Set<string>();

export interface CompanionPortraitMigrationDeps {
  verify(artwork: string): Promise<LegacyPortraitSignatureMatch | null>;
  render(index: number): Promise<string>;
  save(botId: string, imageBase64: string, expectedAvatar: string): Promise<unknown>;
  readAvatar(botId: string): string | null;
}

const defaultDeps: CompanionPortraitMigrationDeps = {
  verify: (artwork) => identifyLegacyPortraitSignature(artwork),
  render: galleryPortrait,
  save: chooseBotAvatar,
  readAvatar: (botId) => getBotProfiles().find((profile) => profile.id === botId)?.avatar ?? null,
};

function hostClientMode(): boolean {
  return typeof window !== 'undefined' && window.electronAPI?.hostClientMode === true;
}

function migratableAvatar(bot: Pick<BotProfile, 'avatar'>): boolean {
  return isManagedBotAvatarUrl(bot.avatar.trim());
}

export async function migrateLegacyCompanionPortrait(
  bot: Pick<BotProfile, 'id' | 'avatar'>,
  deps: CompanionPortraitMigrationDeps = defaultDeps,
): Promise<boolean> {
  if (hostClientMode()) return false;
  const avatar = bot.avatar.trim();
  if (!isManagedBotAvatarUrl(avatar)) return false;
  const owner = getDataOwnerGeneration();
  const signature = await deps.verify(avatar);
  if (!signature) return false;
  if (!isDataOwnerGenerationCurrent(owner)) {
    log.warn('legacy portrait migration abandoned: data owner changed', { botId: bot.id });
    return false;
  }
  const portrait = await deps.render(signature.index);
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

function pruneAttempts(keys: Set<string>, bots: readonly Pick<BotProfile, 'id' | 'avatar'>[]): void {
  const live = new Set<string>();
  for (const bot of bots) if (migratableAvatar(bot)) live.add(attemptKey(bot));
  for (const key of keys) if (!live.has(key)) keys.delete(key);
}

export function useCompanionPortraitMigration(): void {
  const bots = useBotProfiles();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  useEffect(() => {
    if (hostClientMode()) return;
    const keys = attemptsForCurrentOwner();
    pruneAttempts(keys, bots);
    const pending = bots.filter((bot) => migratableAvatar(bot) && !keys.has(attemptKey(bot)));
    if (pending.length === 0) return;
    for (const bot of pending) keys.add(attemptKey(bot));
    void (async () => {
      for (const bot of pending) {
        if (!isDataOwnerGenerationCurrent(owner)) return;
        if (!keys.has(attemptKey(bot))) continue;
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
