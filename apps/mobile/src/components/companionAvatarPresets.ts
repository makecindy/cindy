export const COMPANION_AVATAR_PRESETS: Record<string, number> = {
  'cindy://avatar/preset/cindy': require('../../assets/bot-presets/cindy.webp'),
  'cindy://avatar/preset/dash': require('../../assets/bot-presets/dash.webp'),
  'cindy://avatar/preset/lizi': require('../../assets/bot-presets/lizi.webp'),
};

export function companionAvatarPreset(value: string): number | null {
  return COMPANION_AVATAR_PRESETS[value] ?? null;
}
