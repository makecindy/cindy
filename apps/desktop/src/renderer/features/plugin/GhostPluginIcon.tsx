import { ANTIGRAVITY_MARK_PATH, isAntigravityPluginId, isAntigravityPluginName } from '@cindy/maker-shared/branding';
import {
  CalendarDays,
  Code2,
  Image as ImageIcon,
  MessageCircle,
  Puzzle,
  Search,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { useState, type Ref } from 'react';

import { cn } from '@/lib/utils';
import {
  ghostFallbackIconKind,
  ghostPluginIconSource,
  type GhostFallbackIconKind,
} from './lib/ghostPluginViewModel';
import './plugin-motion.css';

const FALLBACK_ICONS: Record<GhostFallbackIconKind, LucideIcon> = {
  diagram: Workflow,
  media: ImageIcon,
  search: Search,
  communication: MessageCircle,
  code: Code2,
  calendar: CalendarDays,
  generic: Puzzle,
};

type GhostPluginIconSize = 'mini' | 'menu' | 'sm' | 'md' | 'detail';

const CONTAINER_CLASSES: Record<GhostPluginIconSize, string> = {
  mini: 'size-full rounded-[5px] border-0 shadow-none',
  menu: 'size-5 rounded-[7px] border-0 shadow-none',
  sm: 'size-8 rounded-[22%]',
  md: 'size-12 rounded-[22%]',
  detail: 'size-16 rounded-xl',
};

const SVG_ICON_CLASSES: Record<GhostPluginIconSize, string> = {
  mini: 'size-2.5 object-contain',
  menu: 'size-3 object-contain',
  sm: 'size-5 object-contain',
  md: 'size-8 object-contain',
  detail: 'size-10 object-contain',
};

const FALLBACK_ICON_CLASSES: Record<GhostPluginIconSize, string> = {
  mini: 'size-3',
  menu: 'size-3',
  sm: 'size-4',
  md: 'size-5',
  detail: 'size-7',
};

const LOADED_ICON_CACHE_LIMIT = 512;
const loadedIconSources = new Set<string>();

function rememberLoadedIconSource(src: string): void {
  if (src.startsWith('data:')) return;
  loadedIconSources.delete(src);
  loadedIconSources.add(src);
  if (loadedIconSources.size > LOADED_ICON_CACHE_LIMIT) {
    loadedIconSources.delete(loadedIconSources.values().next().value!);
  }
}

function isInstantIconSrc(src: string): boolean {
  return src.startsWith('data:') || loadedIconSources.has(src);
}

export function __resetLoadedPluginIconsForTest(): void {
  loadedIconSources.clear();
}

function isSvgIconSrc(src: string): boolean {
  return src.startsWith('data:image/svg+xml') || /\.svg(?:[?#]|$)/i.test(src);
}

export function GhostPluginIcon({
  iconDataUrl,
  placeholderIconDataUrl,
  iconAbsent = false,
  iconId,
  iconName,
  officialCatalog = false,
  fallbackKind,
  iconContainerRef,
  onIconLoad,
  onIconLoadError,
  size = 'md',
  className,
}: {
  iconDataUrl?: string;
  placeholderIconDataUrl?: string;
  iconAbsent?: boolean;
  iconId: string;
  iconName: string;
  officialCatalog?: boolean;
  fallbackKind?: GhostFallbackIconKind;
  iconContainerRef?: Ref<HTMLSpanElement>;
  onIconLoad?: () => void;
  onIconLoadError?: () => void;
  size?: GhostPluginIconSize;
  className?: string;
}) {
  const [imageState, setImageState] = useState({ source: iconDataUrl, failed: false });
  const [placeholderState, setPlaceholderState] = useState({ source: placeholderIconDataUrl, failed: false });
  const [loadedSource, setLoadedSource] = useState<string | undefined>(undefined);
  const [retainedLoaded, setRetainedLoaded] = useState<{ iconId: string; src: string } | undefined>(undefined);
  if (imageState.source !== iconDataUrl) {
    setImageState({ source: iconDataUrl, failed: false });
  }
  if (placeholderState.source !== placeholderIconDataUrl) {
    setPlaceholderState({ source: placeholderIconDataUrl, failed: false });
  }
  const failed = imageState.source === iconDataUrl && imageState.failed;
  const placeholderFailed = placeholderState.source === placeholderIconDataUrl && placeholderState.failed;
  const antigravity = isAntigravityPluginId(iconId) || (officialCatalog && isAntigravityPluginName(iconName));
  const primarySource = !antigravity ? ghostPluginIconSource(iconDataUrl) : undefined;
  const suppressedPrimary = !antigravity && Boolean(iconDataUrl) && !primarySource;
  const unavailablePrimary = suppressedPrimary || iconAbsent;
  const resolvedIconDataUrl = primarySource && !failed ? primarySource : undefined;
  const ready = resolvedIconDataUrl ? isInstantIconSrc(resolvedIconDataUrl) || loadedSource === resolvedIconDataUrl : false;
  if (resolvedIconDataUrl && ready && (retainedLoaded?.iconId !== iconId || retainedLoaded.src !== resolvedIconDataUrl)) {
    setRetainedLoaded({ iconId, src: resolvedIconDataUrl });
  } else if ((antigravity || unavailablePrimary) && retainedLoaded?.iconId === iconId) {
    setRetainedLoaded(undefined);
  }
  const normalizedPlaceholder = !antigravity && !placeholderFailed ? ghostPluginIconSource(placeholderIconDataUrl) : undefined;
  const retainedPlaceholder =
    !antigravity && !unavailablePrimary && retainedLoaded?.iconId === iconId && retainedLoaded.src !== primarySource
      ? retainedLoaded.src
      : undefined;
  const candidatePlaceholder =
    normalizedPlaceholder && normalizedPlaceholder !== primarySource
      ? normalizedPlaceholder
      : retainedPlaceholder;
  const resolvedPlaceholder =
    !unavailablePrimary && (!resolvedIconDataUrl || !ready) && candidatePlaceholder
      ? candidatePlaceholder
      : undefined;
  const usingExplicitPlaceholder = Boolean(resolvedPlaceholder && resolvedPlaceholder === normalizedPlaceholder);
  const svg = resolvedIconDataUrl ? isSvgIconSrc(resolvedIconDataUrl) : false;
  const FallbackIcon = FALLBACK_ICONS[fallbackKind ?? ghostFallbackIconKind(iconName, iconId)];

  return (
    <span
      ref={iconContainerRef}
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center overflow-hidden border-[0.5px] border-[var(--border-default)]',
        (resolvedIconDataUrl && ready) || resolvedPlaceholder
          ? 'bg-[var(--plugin-icon-surface)]'
          : 'bg-[var(--surface-elevated)] text-[var(--text-secondary)]',
        CONTAINER_CLASSES[size],
        className,
      )}
    >
      {antigravity ? (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden className={SVG_ICON_CLASSES[size]}>
          <path d={ANTIGRAVITY_MARK_PATH} />
        </svg>
      ) : resolvedIconDataUrl ? (
        <>
          <img
            src={resolvedIconDataUrl}
            alt=""
            draggable={false}
            referrerPolicy="no-referrer"
            onLoad={() => {
              rememberLoadedIconSource(resolvedIconDataUrl);
              setLoadedSource(resolvedIconDataUrl);
              setRetainedLoaded({ iconId, src: resolvedIconDataUrl });
              onIconLoad?.();
            }}
            onError={() => {
              loadedIconSources.delete(resolvedIconDataUrl);
              if (retainedLoaded?.src === resolvedIconDataUrl) {
                setRetainedLoaded(undefined);
              }
              setImageState({ source: iconDataUrl, failed: true });
              onIconLoadError?.();
            }}
            className={cn(
              svg ? SVG_ICON_CLASSES[size] : 'size-full object-cover',
              iconId === 'cindy-github' && 'plugin-icon--github',
              !ready && 'opacity-0',
            )}
          />
          {!ready ? (
            resolvedPlaceholder ? (
              <img
                src={resolvedPlaceholder}
                alt=""
                aria-hidden="true"
                draggable={false}
                referrerPolicy="no-referrer"
                onError={() => {
                  if (usingExplicitPlaceholder) {
                    setPlaceholderState({ source: placeholderIconDataUrl, failed: true });
                  } else {
                    setRetainedLoaded(undefined);
                  }
                }}
                className={cn(
                  'pointer-events-none absolute inset-0 m-auto',
                  isSvgIconSrc(resolvedPlaceholder) ? SVG_ICON_CLASSES[size] : 'size-full object-cover',
                  iconId === 'cindy-github' && 'plugin-icon--github',
                )}
              />
            ) : (
              <FallbackIcon
                aria-hidden="true"
                strokeWidth={1.7}
                className={cn(FALLBACK_ICON_CLASSES[size], 'pointer-events-none absolute opacity-60')}
              />
            )
          ) : null}
        </>
      ) : resolvedPlaceholder ? (
        <img
          src={resolvedPlaceholder}
          alt=""
          draggable={false}
          referrerPolicy="no-referrer"
          onError={() => {
            if (usingExplicitPlaceholder) {
              setPlaceholderState({ source: placeholderIconDataUrl, failed: true });
            } else {
              setRetainedLoaded(undefined);
            }
          }}
          className={cn(
            isSvgIconSrc(resolvedPlaceholder) ? SVG_ICON_CLASSES[size] : 'size-full object-cover',
            iconId === 'cindy-github' && 'plugin-icon--github',
          )}
        />
      ) : (
        <FallbackIcon
          aria-hidden="true"
          strokeWidth={1.7}
          className={FALLBACK_ICON_CLASSES[size]}
        />
      )}
    </span>
  );
}
