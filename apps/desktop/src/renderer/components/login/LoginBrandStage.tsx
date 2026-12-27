import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

import { LOGIN_HANDOFF_TIMINGS, useLoginHandoff } from '@/contexts/LoginHandoffContext';
import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';
import { followsThemeSplashArtwork } from '@/appearance/splashArtworkPreference';
import { readInitialDesktopOrgSplash } from '@/lib/orgSplash';
import {
  claimStartupSignatureWrite,
  ThemeSignature,
  useActiveBrandTheme,
} from '@/components/branding/ThemeSignature';

import heroWebp from '@/assets/login/hero.webp';
import heroWebp2x from '@/assets/login/hero@2x.webp';
import heroMask from '@/assets/login/hero-mask.svg';
import wordmarkPng from '@/assets/login/wordmark.png';
import wordmarkPng2x from '@/assets/login/wordmark@2x.png';
import wordmarkDarkPng from '@/assets/login/wordmark-dark.png';
import wordmarkDarkPng2x from '@/assets/login/wordmark-dark@2x.png';
import sloganPng from '@/assets/login/slogan.png';
import sloganPng2x from '@/assets/login/slogan@2x.png';
import sloganDarkPng from '@/assets/login/slogan-dark.png';
import sloganDarkPng2x from '@/assets/login/slogan-dark@2x.png';

import { brandPlacement, sloganShiftX, splashBrandPlacement } from './loginScale';
import { HERO, LOGIN_COLORS, LOGIN_LOCAL_MODE, SLOGAN, STAGE, WORDMARK } from './loginDesignTokens';
import { useViewportSize } from './LoginStage';

export function LoginBrandStage() {
  const handoff = useLoginHandoff();
  const { width, height } = useViewportSize();
  const panelBottomReserve =
    handoff.panelBottomReserve ??
    (handoff.brandLayout === 'login' ? LOGIN_LOCAL_MODE.reservedHeight : 0);
  const { scale, translateY } =
    handoff.brandLayout === 'splash'
      ? splashBrandPlacement(width, height)
      : brandPlacement(width, height, panelBottomReserve);
  const sloganShift = sloganShiftX(width, scale);
  const isDark = useIsDarkMode();
  const showStartupArtwork = !handoff.startSignals?.splashExitCompleted || handoff.brandExiting;
  const orgSplash = showStartupArtwork ? readInitialDesktopOrgSplash() : null;
  const [customSplashError, setCustomSplashError] = useState(false);
  const themedSplashSrc = isDark ? orgSplash?.darkSrc : orgSplash?.lightSrc;
  const fallbackSplashSrc = isDark ? orgSplash?.lightSrc : orgSplash?.darkSrc;
  const customSplashSrc =
    orgSplash && !customSplashError && handoff.brandLayout === 'splash'
      ? (themedSplashSrc ?? fallbackSplashSrc)
      : null;
  const customSplashBg =
    orgSplash && customSplashSrc
      ? ((isDark ? orgSplash.bgDark : orgSplash.bgLight)
        ?? (!themedSplashSrc ? (isDark ? orgSplash.bgLight : orgSplash.bgDark) : null)
        ?? LOGIN_COLORS.bgBase)
      : LOGIN_COLORS.bgBase;
  const wordmarkSrc = isDark ? wordmarkDarkPng : wordmarkPng;
  const wordmarkSrcSet = isDark
    ? `${wordmarkDarkPng} 1x, ${wordmarkDarkPng2x} 2x`
    : `${wordmarkPng} 1x, ${wordmarkPng2x} 2x`;
  const sloganSrc = isDark ? sloganDarkPng : sloganPng;
  const sloganSrcSet = isDark
    ? `${sloganDarkPng} 1x, ${sloganDarkPng2x} 2x`
    : `${sloganPng} 1x, ${sloganPng2x} 2x`;
  const theme = useActiveBrandTheme();
  const signature = theme?.decorations?.signature;
  const [followTheme] = useState(followsThemeSplashArtwork);
  const [failedArtwork, setFailedArtwork] = useState<string>();
  const artwork = theme?.brand?.splashArtwork?.src;
  const splashHero = followTheme && showStartupArtwork && handoff.brandLayout === 'splash'
    && !orgSplash && artwork !== failedArtwork ? artwork : undefined;
  const [writeSignature] = useState(() => handoff.brandLayout === 'splash' && claimStartupSignatureWrite());

  const settledRef = useRef<Set<string>>(new Set());
  const reportedRef = useRef(false);
  const handleAssetSettled = useCallback(
    (key: string) => {
      if (reportedRef.current) return;
      settledRef.current.add(key);
      if (settledRef.current.size >= 3) {
        reportedRef.current = true;
        handoff.reportBrandAssetsReady();
      }
    },
    [handoff],
  );
  const assetRef = useCallback(
    (key: string) => (el: HTMLImageElement | null) => {
      if (el && el.complete && (key !== 'hero' || !splashHero || el.naturalWidth > 0)) handleAssetSettled(key);
    },
    [handleAssetSettled, splashHero],
  );
  useEffect(() => {
    if (signature) handleAssetSettled('wordmark');
  }, [signature, handleAssetSettled]);

  const customAssetRef = useCallback(
    (el: HTMLImageElement | null) => {
      if (el && el.complete && !reportedRef.current) {
        reportedRef.current = true;
        handoff.reportBrandAssetsReady();
      }
    },
    [handoff],
  );

  if (!handoff.brandStageMounted) return null;

  const contentStyle: CSSProperties = handoff.brandExiting
    ? {
        opacity: 0,
        transition: 'opacity var(--splash-fade-duration) var(--splash-fade-easing)',
      }
    : {};

  const sloganStyle: CSSProperties = {
    left: SLOGAN.x,
    top: SLOGAN.y,
    width: SLOGAN.width,
    height: SLOGAN.height,
    opacity: handoff.sloganRevealed ? 1 : 0,
    transform: sloganShift !== 0 ? `translateX(${sloganShift}px)` : undefined,
    transition: handoff.isPlaying
      ? `opacity ${LOGIN_HANDOFF_TIMINGS.sloganMs}ms ${LOGIN_HANDOFF_TIMINGS.sloganEasing}`
      : undefined,
  };

  return (
    <div
      aria-hidden
      data-testid="login-stage-root"
      className="pointer-events-none fixed inset-0 z-[9980] overflow-hidden"
    >
      <div
        aria-hidden
        data-testid="login-brand-bg"
        className="absolute inset-0"
        style={{
          backgroundColor: customSplashBg,
        }}
      />
      <div data-testid="login-brand-content" className="absolute inset-0" style={contentStyle}>
        {customSplashSrc && orgSplash ? (
          <img
            alt=""
            aria-hidden
            draggable={false}
            data-testid="org-splash-artwork"
            ref={customAssetRef}
            onLoad={() => {
              if (!reportedRef.current) {
                reportedRef.current = true;
                handoff.reportBrandAssetsReady();
              }
            }}
            onError={() => {
              setCustomSplashError(true);
            }}
            className={
              orgSplash.fitMode === 'contain'
                ? 'pointer-events-none h-full w-full select-none object-contain p-16'
                : 'pointer-events-none h-full w-full select-none object-cover'
            }
            src={customSplashSrc}
          />
        ) : (
        <div
          data-testid="login-brand-canvas"
          className="absolute left-1/2 top-1/2"
          style={{
            width: STAGE.width,
            height: STAGE.height,
            transform: `translate(-50%, calc(-50% + ${translateY}px)) scale(${scale})`,
            transformOrigin: '50% 50%',
            transition:
              handoff.isPlaying &&
              handoff.brandLayout === 'login' &&
              (handoff.phase === 'panel' || handoff.phase === 'slogan')
                ? `transform ${LOGIN_HANDOFF_TIMINGS.panelMs}ms ${LOGIN_HANDOFF_TIMINGS.panelEasing}`
                : undefined,
          }}
        >
          <img
            alt=""
            aria-hidden
            draggable={false}
            key={splashHero ?? heroWebp}
            data-testid="login-brand-hero"
            ref={assetRef('hero')}
            onLoad={() => handleAssetSettled('hero')}
            onError={() => {
              if (splashHero) setFailedArtwork(splashHero);
              else handleAssetSettled('hero');
            }}
            className="pointer-events-none absolute select-none object-cover"
            src={splashHero ?? heroWebp}
            srcSet={splashHero ? undefined : `${heroWebp} 1x, ${heroWebp2x} 2x`}
            style={{
              left: HERO.x,
              top: HERO.y,
              width: HERO.size,
              height: HERO.size,
              maskImage: `url("${heroMask}")`,
              WebkitMaskImage: `url("${heroMask}")`,
              maskMode: 'alpha',
              maskSize: `${HERO.size}px ${HERO.size}px`,
              maskRepeat: 'no-repeat',
              maskPosition: 'center',
              WebkitMaskSize: `${HERO.size}px ${HERO.size}px`,
              WebkitMaskRepeat: 'no-repeat',
              WebkitMaskPosition: 'center',
            }}
          />
          {signature ? (
            <ThemeSignature
              signature={signature}
              write={writeSignature && handoff.phase !== 'done' && handoff.brandLayout === 'splash'}
              label={BRAND_NAME}
              className="pointer-events-none absolute select-none"
              style={{
                left: WORDMARK.inner.x,
                top: WORDMARK.inner.y,
                width: WORDMARK.inner.width,
                height: WORDMARK.inner.height,
              }}
            />
          ) : (
            <img
              alt={BRAND_NAME}
              draggable={false}
              data-testid="login-brand-wordmark"
              ref={assetRef('wordmark')}
              onLoad={() => handleAssetSettled('wordmark')}
              onError={() => handleAssetSettled('wordmark')}
              className="pointer-events-none absolute select-none object-contain"
              src={wordmarkSrc}
              srcSet={wordmarkSrcSet}
              style={{
                left: WORDMARK.inner.x,
                top: WORDMARK.inner.y,
                width: WORDMARK.inner.width,
                height: WORDMARK.inner.height,
              }}
            />
          )}
          <img
            alt=""
            aria-hidden
            draggable={false}
            data-testid="login-slogan"
            ref={assetRef('slogan')}
            onLoad={() => handleAssetSettled('slogan')}
            onError={() => handleAssetSettled('slogan')}
            className="pointer-events-none absolute select-none object-contain"
            src={sloganSrc}
            srcSet={sloganSrcSet}
            style={sloganStyle}
          />
        </div>
        )}
      </div>
    </div>
  );
}
