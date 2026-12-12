export { LIVE_BLACK_CAT_AVATAR, isLiveBlackCatAvatar } from '../../../shared/botAvatarValue';

export const CINDY_AVATAR_SCHEME_PREFIX = 'cindy://avatar/';

export function isCindyAvatarSentinel(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  return value.trim().toLowerCase().startsWith(CINDY_AVATAR_SCHEME_PREFIX);
}
