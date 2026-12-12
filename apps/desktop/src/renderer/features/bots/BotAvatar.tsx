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
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { CINDY_AVATAR_SCHEME_PREFIX, isCindyAvatarSentinel } from './botAvatarIdentity';
import { useCachedCompanionAvatar, type CompanionAvatarSource } from './companionAvatarCache';
import { AnimatedCompanionPortrait } from './animated-avatar/AnimatedCompanionPortrait';
import { useCompanionAvatarState } from './animated-avatar/useCompanionAvatarState';
import type { CompanionAvatarActivity } from './animated-avatar/companionAvatarState';
import { useCompanionPortraitArt } from './animated-avatar/companionPortraitArt';
import { useCompanionPortraitIndex } from './animated-avatar/companionPortraitIdentity';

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

const GLYPH_FONT_SIZE = 'clamp(10px, 1em, 55cqmin)';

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

export interface BotAvatarMotion {
  ownerKey: string;
  activity?: CompanionAvatarActivity | null;
  animateWhenIdle?: boolean;
  pokeOnClick?: boolean;
}

export interface BotAvatarProps {
  bot: { avatarUrl?: string | null; deviceId?: string; name: string; avatar?: string | null; avatarColor?: string | null };
  size?: BotAvatarSize;
  className?: string;
  motion?: BotAvatarMotion;
}

export function BotAvatar({ bot, size = 'md', className, motion }: BotAvatarProps) {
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
  const storedArtwork = candidates.find((candidate) => !failed.includes(candidate)) ?? null;
  const presetShown = !!bundledArtwork && !publicArtwork;
  const portraitIndex = useCompanionPortraitIndex(presetShown ? emoji : '', presetShown ? null : storedArtwork);
  const portraitArt = useCompanionPortraitArt(portraitIndex);
  const visibleArtwork = portraitArt && !failed.includes(portraitArt) ? portraitArt : storedArtwork;
  const reducedMotion = useReducedMotion();
  const motionState = useCompanionAvatarState(motion?.activity);
  const animated = portraitIndex !== null && !!motion && !reducedMotion && (!!motion.animateWhenIdle || motionState !== 'idle');
  const glyph = !visibleArtwork && isSingleBotAvatarGrapheme(emoji) ? emoji : '';
  const fallbackInitial = botAvatarInitial(bot.name);
  const initial = waiting ? '' : fallbackInitial;
  return (
    <span
      aria-hidden
      className={cn(
        'relative inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full',
        SIZE_CLASSES[size],
        className,
      )}
      style={{ backgroundColor: botAvatarHueToken(bot.avatarColor), containerType: 'size',
        ...((size === 'row' || size === 'strip') ? { width: TEAMMATE_AVATAR[size], height: TEAMMATE_AVATAR[size] } : {}) }}
    >
      {animated && motion && portraitIndex !== null && (
        <AnimatedCompanionPortrait
          portraitIndex={portraitIndex}
          ownerKey={motion.ownerKey}
          state={motionState}
          pokeOnClick={motion.pokeOnClick}
          className="absolute inset-0 h-full w-full"
        />
      )}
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
        <span className="leading-none" style={{ fontSize: GLYPH_FONT_SIZE }}>{glyph}</span>
      ) : (
        <span className="font-medium leading-none text-[var(--text-primary)]" style={{ fontSize: GLYPH_FONT_SIZE }}>{initial}</span>
      )}
    </span>
  );
}
