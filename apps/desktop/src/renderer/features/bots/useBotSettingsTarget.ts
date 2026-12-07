import { localBotSettingsTarget } from './localBotSettingsTarget';
import { useOptionalBotSettingsTarget, type BotSettingsTarget } from './botSettingsTarget';

export function useBotSettingsTarget(): BotSettingsTarget {
  return useOptionalBotSettingsTarget() ?? localBotSettingsTarget;
}
