import { useEffect } from 'react';
import { createLogger } from '@/lib/logger';
import { rewriteToRemoteMediaOrigin } from '@/../shared/remoteMediaUrl';
import { isManagedBotAvatarUrl } from '../../../../shared/botAvatarValue';
import { ANIMATED_PORTRAIT_SOURCE, type PortraitMatch } from '../../../../shared/companionPortraitFingerprint';
import { chooseBotAvatar, useBotProfiles, type BotProfile } from '../botStore';
import { galleryPortrait } from './companionPortraitArt';
import { identifyCompanionPortrait } from './companionPortraitIdentity';

const log = createLogger('companion-portrait-migration');
const attempted = new Set<string>();

export interface CompanionPortraitMigrationDeps {
  identify(artwork: string): Promise<PortraitMatch | null>;
  render(index: number): Promise<string>;
  save(botId: string, imageBase64: string): Promise<unknown>;
}

const defaultDeps: CompanionPortraitMigrationDeps = {
  identify: (artwork) => identifyCompanionPortrait(rewriteToRemoteMediaOrigin(artwork, undefined)),
  render: galleryPortrait,
  save: chooseBotAvatar,
};

export async function migrateLegacyCompanionPortrait(
  bot: Pick<BotProfile, 'id' | 'avatar'>,
  deps: CompanionPortraitMigrationDeps = defaultDeps,
): Promise<boolean> {
  const avatar = bot.avatar.trim();
  if (!isManagedBotAvatarUrl(avatar)) return false;
  const match = await deps.identify(avatar);
  if (!match || match.source === ANIMATED_PORTRAIT_SOURCE) return false;
  const portrait = await deps.render(match.index);
  await deps.save(bot.id, portrait.slice(portrait.indexOf(',') + 1));
  return true;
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
