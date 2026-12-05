/**
 * Shared Plugin icon renderer for catalog, detail, and composer surfaces.
 * Real package assets win; missing, failed, and legacy scaffold assets use a theme-aware functional symbol.
 * Error fallback survives initial effects and resets when the image source changes.
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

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

function isSvgIconSrc(src: string): boolean {
  return src.startsWith('data:image/svg+xml') || /\.svg(?:[?#]|$)/i.test(src);
}

export function GhostPluginIcon({
  iconDataUrl,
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
  // Reset with the source, before committing the image. A passive reset can
  // otherwise erase an error delivered before the first effect runs.
  if (imageState.source !== iconDataUrl) {
    setImageState({ source: iconDataUrl, failed: false });
  }
  const failed = imageState.source === iconDataUrl && imageState.failed;
  const antigravity = isAntigravityPluginId(iconId) || (officialCatalog && isAntigravityPluginName(iconName));
  const resolvedIconDataUrl = !antigravity && !failed ? ghostPluginIconSource(iconDataUrl) : undefined;
  const svg = resolvedIconDataUrl ? isSvgIconSrc(resolvedIconDataUrl) : false;
  const FallbackIcon = FALLBACK_ICONS[fallbackKind ?? ghostFallbackIconKind(iconName, iconId)];

  return (
    <span
      ref={iconContainerRef}
      className={cn(
        'inline-flex shrink-0 items-center justify-center overflow-hidden border-[0.5px] border-[var(--border-default)]',
        resolvedIconDataUrl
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
        <img
          src={resolvedIconDataUrl}
          alt=""
          draggable={false}
          referrerPolicy="no-referrer"
          onLoad={onIconLoad}
          onError={() => {
            setImageState({ source: iconDataUrl, failed: true });
            onIconLoadError?.();
          }}
          className={cn(
            svg ? SVG_ICON_CLASSES[size] : 'size-full object-cover',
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
