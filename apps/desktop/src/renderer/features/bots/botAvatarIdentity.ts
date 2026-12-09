export const CINDY_AVATAR_SCHEME_PREFIX = 'cindy://avatar/';

export const LIVE_BLACK_CAT_AVATAR = 'cindy://avatar/live/blackcat';

export function isLiveBlackCatAvatar(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  return value.trim().toLowerCase() === LIVE_BLACK_CAT_AVATAR;
}

export function isCindyAvatarSentinel(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  return value.trim().toLowerCase().startsWith(CINDY_AVATAR_SCHEME_PREFIX);
}
