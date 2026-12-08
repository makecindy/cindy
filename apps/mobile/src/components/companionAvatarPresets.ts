export const COMPANION_AVATAR_PRESETS: Record<string, number> = {
  'cindy://avatar/preset/cindy': require('../../assets/bot-presets/cindy.png'),
  'cindy://avatar/preset/dash': require('../../assets/bot-presets/dash.png'),
  'cindy://avatar/preset/lizi': require('../../assets/bot-presets/lizi.png'),
};

export function companionAvatarPreset(value: string): number | null {
  return COMPANION_AVATAR_PRESETS[value] ?? null;
}
