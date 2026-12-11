import { useMemo } from 'react';
import type { ComposerBotMention } from '@/lib/fileTypes';
import { useBotProfiles } from '@/features/bots/botStore';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import { withoutShadowedBots } from '@/features/bots/companionCloudPresentation';

export function useTaskBotMentions(
  deviceId: string | null | undefined,
  remoteHostId: string | null | undefined,
  explicitMentions?: readonly ComposerBotMention[],
): readonly ComposerBotMention[] | undefined {
  const profiles = useBotProfiles();
  const cloud = useCompanionCloud();
  return useMemo(() => {
    if (explicitMentions !== undefined) return explicitMentions;
    if (deviceId !== null || remoteHostId) return undefined;
    return withoutShadowedBots(profiles, cloud)
      .filter((bot) => bot.enabled !== false && bot.status === 'active')
      .map(({ id, name, description }) => ({
        id,
        name,
        ...(description?.trim() ? { description } : {}),
      }));
  }, [deviceId, remoteHostId, explicitMentions, profiles, cloud]);
}
