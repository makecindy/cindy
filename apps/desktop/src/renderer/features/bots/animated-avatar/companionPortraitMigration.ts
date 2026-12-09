import { useEffect } from 'react';
import { createLogger } from '@/lib/logger';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isManagedBotAvatarUrl } from '../../../../shared/botAvatarValue';
import { ANIMATED_PORTRAIT_SOURCE, type PortraitMatch } from '../../../../shared/companionPortraitFingerprint';
import { chooseBotAvatar, getBotProfiles, useBotProfiles, type BotProfile } from '../botStore';
import { galleryPortrait } from './companionPortraitArt';
import { identifyCompanionPortrait } from './companionPortraitIdentity';

const log = createLogger('companion-portrait-migration');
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

export async function migrateLegacyCompanionPortrait(
  bot: Pick<BotProfile, 'id' | 'avatar'>,
  deps: CompanionPortraitMigrationDeps = defaultDeps,
): Promise<boolean> {
  const avatar = bot.avatar.trim();
  if (!isManagedBotAvatarUrl(avatar)) return false;
  const owner = getDataOwnerGeneration();
  const match = await deps.identify(avatar);
  if (!match || match.source === ANIMATED_PORTRAIT_SOURCE) return false;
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

export function useCompanionPortraitMigration(): void {
  const bots = useBotProfiles();
  useEffect(() => {
    const pending = bots.filter((bot) => !attempted.has(attemptKey(bot)));
    if (pending.length === 0) return;
    for (const bot of pending) attempted.add(attemptKey(bot));
    void (async () => {
      for (const bot of pending) {
        try {
          if (await migrateLegacyCompanionPortrait(bot)) log.info('migrated legacy portrait', { botId: bot.id });
        } catch (error) {
          log.warn('legacy portrait migration failed', { botId: bot.id, error: String(error) });
        }
      }
    })();
  }, [bots]);
}

export function CompanionPortraitMigration(): null {
  useCompanionPortraitMigration();
  return null;
}

export function resetCompanionPortraitMigrationForTests(): void {
  attempted.clear();
}
