import { TEAMMATE_AVATAR } from '@cindy/maker-shared/teammate-status';
import { rewriteToRemoteMediaOrigin } from '@/../shared/remoteMediaUrl';
import { useEffect, useState } from 'react';

import cindyPresetAvatar from '@/assets/bot-presets/cindy.png';
import dashPresetAvatar from '../../../../resources/legacy-teammate-avatars/dash.png';
import liziPresetAvatar from '../../../../resources/legacy-teammate-avatars/lizi.png';
import { cn } from '@/lib/utils';
import { isManagedBotAvatarUrl, isSingleBotAvatarGrapheme } from '../../../shared/botAvatarValue';
import {
  BOT_AVATAR_HUES,
  botAvatarHueForSeed,
  botAvatarInitial,
  normalizeBotAvatarHue,
  type BotAvatarHue,
} from '../../../shared/botAvatarHue';
import { CINDY_AVATAR_SCHEME_PREFIX, isCindyAvatarSentinel } from './botAvatarIdentity';
import { useCachedCompanionAvatar, type CompanionAvatarSource } from './companionAvatarCache';

export { CINDY_AVATAR_SCHEME_PREFIX, isCindyAvatarSentinel };
export { BOT_AVATAR_HUES, botAvatarHueForSeed, botAvatarInitial, normalizeBotAvatarHue, type BotAvatarHue };

const HUE_TOKENS: Record<BotAvatarHue, string> = {
  red: 'var(--bot-avatar-red-bg)',
  orange: 'var(--bot-avatar-orange-bg)',
  amber: 'var(--bot-avatar-amber-bg)',
  green: 'var(--bot-avatar-green-bg)',
  teal: 'var(--bot-avatar-teal-bg)',
  blue: 'var(--bot-avatar-blue-bg)',
  violet: 'var(--bot-avatar-violet-bg)',
  pink: 'var(--bot-avatar-pink-bg)',
  graphite: 'var(--bot-avatar-graphite-bg)',
};

const BUNDLED_AVATAR_BY_SENTINEL: Readonly<Record<string, string>> = {
  'cindy://avatar/preset/cindy': cindyPresetAvatar,
  'cindy://avatar/preset/dash': dashPresetAvatar,
  'cindy://avatar/preset/lizi': liziPresetAvatar,
};

const SIZE_CLASSES = {
  xs: 'h-5 w-5 text-11',
  sm: 'h-7 w-7 text-14',
  md: 'h-10 w-10 text-20',
  row: 'h-11 w-11 text-20',
  strip: 'h-9 w-9 text-18',
  lg: 'h-14 w-14 text-28',
  xl: 'h-16 w-16 text-28',
} as const;

export type BotAvatarSize = keyof typeof SIZE_CLASSES;

export interface BotAvatarAssignment {
  hue: BotAvatarHue;
  emoji: string;
}

export function botAvatarAssignment(seed: string): BotAvatarAssignment {
  return { hue: botAvatarHueForSeed(seed), emoji: '' };
}

export function botAvatarHueToken(value: string | null | undefined): string {
  return HUE_TOKENS[normalizeBotAvatarHue(value)];
}

export interface BotAvatarProps {
  bot: { avatarUrl?: string | null; deviceId?: string; name: string; avatar?: string | null; avatarColor?: string | null };
  size?: BotAvatarSize;
  className?: string;
}

export function BotAvatar({ bot, size = 'md', className }: BotAvatarProps) {
  const emoji = (bot.avatar ?? '').trim();
  const bundledArtwork = BUNDLED_AVATAR_BY_SENTINEL[emoji.toLowerCase()] ?? null;
  const publicArtwork = [bot.avatarUrl, emoji].find((value) => value?.startsWith('https://')) ?? null;
  const remoteManaged = !publicArtwork && !bundledArtwork && !!bot.deviceId && isManagedBotAvatarUrl(emoji);
  const cacheSource: CompanionAvatarSource | null = publicArtwork ? { avatar: publicArtwork, deviceId: null }
    : remoteManaged ? { avatar: emoji, deviceId: bot.deviceId! } : null;
  const cached = useCachedCompanionAvatar(cacheSource);
  const original = publicArtwork ?? bundledArtwork ?? (isManagedBotAvatarUrl(emoji) ? rewriteToRemoteMediaOrigin(emoji, bot.deviceId ? { kind: 'device', deviceId: bot.deviceId } : undefined) : null);
  const waiting = cached === undefined;
  const candidates = waiting ? [] : [...new Set([cached, original].filter((value): value is string => !!value))];
  const candidateKey = candidates.join('\n');
  const [failed, setFailed] = useState<readonly string[]>([]);
  useEffect(() => setFailed([]), [candidateKey]);
  const visibleArtwork = candidates.find((candidate) => !failed.includes(candidate)) ?? null;
  const glyph = !visibleArtwork && isSingleBotAvatarGrapheme(emoji) ? emoji : '';
  const fallbackInitial = botAvatarInitial(bot.name);
  const initial = waiting ? '' : fallbackInitial;
  return (
    <span
      aria-hidden
      className={cn(
        'inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full',
        SIZE_CLASSES[size],
        className,
      )}
      // container-type: size makes the frame a size query container, so the glyph
      // font-size below is capped at 55% of the actual circle even when a caller
      // overrides h/w (cluster avatars, thread previews). --text-N scales with the
      // global UI font size while the circle stays fixed; without the cap an inflated
      // font size grows the glyph beyond the circle and overflow-hidden clips the
      // descender of j/g/y/p/q (成员「join」首字母 j 截断). 55% matches the xs
      // text-11/20px ratio, so default sizes render unchanged.
      style={{ backgroundColor: botAvatarHueToken(bot.avatarColor), containerType: 'size',
        ...((size === 'row' || size === 'strip') ? { width: TEAMMATE_AVATAR[size], height: TEAMMATE_AVATAR[size] } : {}) }}
    >
      {visibleArtwork ? (
        <img
          referrerPolicy="no-referrer"
          src={visibleArtwork}
          alt=""
          draggable={false}
          data-share-avatar-fallback={fallbackInitial || undefined}
          onError={() => setFailed((previous) => [...previous, visibleArtwork])}
          className="pointer-events-none h-full w-full select-none rounded-full object-cover"
        />
      ) : glyph ? (
        <span className="leading-none" style={{ fontSize: 'min(1em, 55cqmin)' }}>{glyph}</span>
      ) : (
        <span className="font-medium leading-none text-[var(--text-primary)]" style={{ fontSize: 'min(1em, 55cqmin)' }}>{initial}</span>
      )}
    </span>
  );
}
