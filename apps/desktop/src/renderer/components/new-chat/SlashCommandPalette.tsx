import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { MENU_CURRENT_ROW_ATTR, currentMarkedRow } from '@/components/ui/dropdown-menu-highlight';
import {
  COMPOSER_MENU_ROW,
  MenuHighlightLayer,
  menuPanelAttrs,
  menuRowAttrs,
  useMenuPanel,
  withMenuLabels,
} from '@/components/ui/menu-row';

import { cn } from '@/lib/utils';
import {
  buddySkillLabel,
  filterSlashCommands,
  isCindyOfficialSlashCommand,
  isSlashCommandUnavailable,
  type SlashCommandBuddy,
  type UnifiedCommand,
} from '@/lib/slashCommands';
import { builtInSkillDescriptionKey } from '@/features/skillhub/lib/builtInSkillPresentation';
import { OfficialSkillBadge } from '@/features/skillhub/components/OfficialSkillBadge';

const TOOLTIP_W = 280;
const TOOLTIP_GAP = 8;
const VIEWPORT_PAD = 8;
const TOOLTIP_FALLBACK_H = 120;

type TooltipMeasure = {
  key: string | null;
  height: number;
};

interface SlashCommandPaletteProps {
  query: string;
  commands: UnifiedCommand[];
  additionalCommands?: UnifiedCommand[];
  showBuddyNewHint?: boolean;
  buddy?: SlashCommandBuddy;
  focusedIndex: number;
  onFocusedIndexChange: (i: number) => void;
  onSelect: (command: UnifiedCommand) => void;
  onClose: () => void;
  onOpenSkillDetails?: (command: UnifiedCommand) => void;
  allowProjectSkillDetails?: boolean;
  onTooltipHoverChange?: (hovered: boolean) => void;
  maxHeight?: number;
}

function metaLabel(cmd: UnifiedCommand): string | null {
  if (cmd.kind === 'agent-skill') return cmd.source;
  if (cmd.kind === 'agent-builtin') return 'agent-cmd';
  return cmd.meta ?? null;
}

function displayName(cmd: UnifiedCommand, buddy?: SlashCommandBuddy): string {
  return buddySkillLabel(cmd, buddy) ?? (cmd.kind === 'desktop' && cmd.label ? cmd.label : cmd.name);
}

function descriptionKey(cmd: UnifiedCommand | undefined) {
  if (cmd?.kind === 'agent-skill') return builtInSkillDescriptionKey(cmd);
  if (cmd?.kind === 'desktop' && cmd.meta === 'Cindy' && cmd.name === 'issue') {
    return 'commandPalette.issueDescription';
  }
  return undefined;
}

function accessibleName(cmd: UnifiedCommand, label: string): string {
  return cmd.kind === 'desktop' && cmd.meta ? `${label} ${cmd.meta}` : label;
}

export function SlashCommandPalette({
  query,
  commands,
  additionalCommands,
  showBuddyNewHint,
  buddy,
  focusedIndex,
  onFocusedIndexChange,
  onSelect,
  onClose,
  onOpenSkillDetails,
  allowProjectSkillDetails = true,
  onTooltipHoverChange,
  maxHeight = 400,
}: SlashCommandPaletteProps) {
  const { t } = useTranslation();
  const filtered = useMemo(() => {
    const original = filterSlashCommands(commands, query, undefined, buddy);
    return additionalCommands?.length ? [...original, ...additionalCommands] : original;
  }, [commands, query, additionalCommands, buddy]);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const highlightPanelRef = useMenuPanel(panelRef, {
    lockWidth: false,
    options: {
      current: currentMarkedRow,
      currentAttributes: [MENU_CURRENT_ROW_ATTR],
      keyboardSource: document,
    },
  });
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [tooltipMeasure, setTooltipMeasure] = useState<TooltipMeasure>({
    key: null,
    height: TOOLTIP_FALLBACK_H,
  });

  useEffect(() => {
    if (filtered.length === 0) return;
    if (focusedIndex < 0 || focusedIndex >= filtered.length) {
      onFocusedIndexChange(0);
    }
  }, [filtered.length, focusedIndex, onFocusedIndexChange]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (!rootRef.current) return;
      const target = e.target as Node;
      if (rootRef.current.contains(target) || tooltipRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [onClose]);

  const focusedRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    focusedRef.current?.scrollIntoView({ block: 'nearest' });
  }, [focusedIndex]);

  const focusedCmd = filtered[focusedIndex];
  const focusedDescriptionKey = descriptionKey(focusedCmd);
  const focusedDescription = focusedDescriptionKey
    ? t(focusedDescriptionKey)
    : focusedCmd?.description;
  const tooltipKey = focusedCmd
    ? `${focusedCmd.kind}:${focusedCmd.name}:${focusedDescription ?? ''}`
    : null;
  const tooltipHeight = tooltipMeasure.key === tooltipKey
    ? tooltipMeasure.height
    : TOOLTIP_FALLBACK_H;

  const [tooltipPos, setTooltipPos] = useState<{ left: number; top: number; maxHeight: number } | null>(null);
  useLayoutEffect(() => {
    if (!focusedCmd) {
      setTooltipPos(null);
      return;
    }
    const compute = () => {
      const panel = panelRef.current;
      if (!panel) return;
      const panelRect = panel.getBoundingClientRect();
      const rowRect = focusedRef.current?.getBoundingClientRect();
      const viewportW = window.innerWidth;
      const viewportH = window.innerHeight;
      const bottomBoundary = Math.min(panelRect.bottom, viewportH - VIEWPORT_PAD);
      const tooltipMaxHeight = Math.max(1, Math.min(maxHeight, bottomBoundary - VIEWPORT_PAD));
      const measuredHeight = Math.min(tooltipHeight, tooltipMaxHeight);
      const rightLeft = panelRect.right + TOOLTIP_GAP;
      const fitsRight = rightLeft + TOOLTIP_W + VIEWPORT_PAD <= viewportW;
      const left = fitsRight
        ? rightLeft
        : Math.max(VIEWPORT_PAD, panelRect.left - TOOLTIP_GAP - TOOLTIP_W);
      const rawTop = (rowRect?.top ?? panelRect.top) - 6;
      const top = Math.max(VIEWPORT_PAD, Math.min(rawTop, bottomBoundary - measuredHeight));
      const next = {
        left: Math.round(left),
        top: Math.round(top),
        maxHeight: Math.round(tooltipMaxHeight),
      };
      setTooltipPos((previous) =>
        previous?.left === next.left && previous.top === next.top && previous.maxHeight === next.maxHeight
          ? previous
          : next,
      );
    };
    compute();
    const handle = () => compute();
    window.addEventListener('resize', handle);
    window.addEventListener('scroll', handle, true);
    return () => {
      window.removeEventListener('resize', handle);
      window.removeEventListener('scroll', handle, true);
    };
  }, [focusedCmd, focusedIndex, filtered.length, maxHeight, tooltipHeight]);

  const tooltipVisible = !!focusedCmd && !!tooltipPos;
  useEffect(() => {
    if (!tooltipVisible) onTooltipHoverChange?.(false);
  }, [tooltipVisible, onTooltipHoverChange]);

  useEffect(() => () => onTooltipHoverChange?.(false), [onTooltipHoverChange]);

  useLayoutEffect(() => {
    if (!tooltipVisible || !tooltipKey) return;
    const tooltip = tooltipRef.current;
    if (!tooltip) return;
    const update = () => {
      const next = Math.max(1, Math.round(tooltip.getBoundingClientRect().height));
      setTooltipMeasure((prev) => (
        prev.key === tooltipKey && prev.height === next
          ? prev
          : { key: tooltipKey, height: next }
      ));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(tooltip);
    return () => observer.disconnect();
  }, [tooltipVisible, tooltipKey]);

  return (
    <div
      ref={rootRef}
      className={cn(
        'pointer-events-auto absolute left-0 bottom-full mb-2 z-float',
      )}
    >
      <div
        ref={highlightPanelRef}
        {...menuPanelAttrs}
        className={cn(
          'relative w-[320px] overflow-y-auto',
          'rounded-xl border p-1.5',
          'bg-[var(--cmd-palette-bg)]',
          'border-[var(--cmd-palette-border)]',
          'origin-bottom-left animate-float-in',
        )}
        style={{ boxShadow: 'var(--shadow-menu)', maxHeight }}
      >
        <MenuHighlightLayer />
        {filtered.length === 0 ? showBuddyNewHint ? (
          <p role="status" className="px-2.5 py-2 text-13 leading-normal text-[var(--cmd-palette-tooltip-body)]">
            {t('commandPalette.buddyNewHint', {
              restart: t('bots.lifecycle.restart'),
              startTopic: t('bots.groupChat.server.startTopic'),
            })}
          </p>
        ) : (
          <div
            className={cn(
              'flex items-center justify-center',
              'h-[40px] text-13',
              'text-[var(--cmd-palette-empty)]',
            )}
          >
            No matching commands
          </div>
        ) : (
          filtered.map((cmd, idx) => {
            const focused = idx === focusedIndex;
            const unavailable = isSlashCommandUnavailable(cmd);
            const official = isCindyOfficialSlashCommand(cmd);
            const label = displayName(cmd, buddy);
            const rowAccessibleName = accessibleName(cmd, label);
            return (
              <button
                key={`${cmd.kind}:${cmd.name}`}
                ref={focused ? focusedRef : undefined}
                type="button"
                aria-disabled={unavailable}
                aria-label={unavailable ? `${rowAccessibleName}: ${t('commandPalette.projectSkillNotLoaded')}` : rowAccessibleName}
                title={unavailable ? t('commandPalette.projectSkillNotLoaded') : undefined}
                onMouseDown={(e) => {
                  e.preventDefault();
                  if (unavailable) return;
                  onSelect(cmd);
                }}
                onMouseEnter={() => onFocusedIndexChange(idx)}
                {...menuRowAttrs({ current: focused, disabled: unavailable })}
                className={cn(
                  COMPOSER_MENU_ROW,
                  'flex w-full items-center justify-between',
                  'h-[36px] px-2.5 text-left',
                  unavailable && 'cursor-not-allowed opacity-50',
                )}
              >
                {withMenuLabels(<span className="truncate">{label}</span>)}
                {official ? (
                  <OfficialSkillBadge />
                ) : metaLabel(cmd) && (
                  <span className="shrink-0 text-12 font-normal text-[var(--cmd-palette-item-meta)]">
                    {metaLabel(cmd)}
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>

      {focusedCmd && tooltipPos && createPortal(
        <div
          ref={tooltipRef}
          onMouseEnter={() => onTooltipHoverChange?.(true)}
          onMouseLeave={() => onTooltipHoverChange?.(false)}
          onMouseDown={() => onTooltipHoverChange?.(true)}
          className={cn(
            'fixed z-float-top w-[280px] overflow-y-auto rounded-xl border p-3.5',
            'bg-[var(--cmd-palette-bg)]',
            'border-[var(--cmd-palette-border)]',
          )}
          style={{
            boxShadow: 'var(--cmd-palette-shadow)',
            left: tooltipPos.left,
            top: tooltipPos.top,
            maxHeight: tooltipPos.maxHeight,
          }}
        >
          <div className="flex items-center gap-1 text-14 font-medium text-[var(--cmd-palette-item-text)]">
            <span className="min-w-0 truncate">{displayName(focusedCmd, buddy)}</span>
            {onOpenSkillDetails && focusedCmd.kind === 'agent-skill'
              && focusedCmd.source === 'skill' && focusedCmd.path && focusedCmd.origin !== 'package'
              && (allowProjectSkillDetails || focusedCmd.scope === 'global' || focusedCmd.scope === 'user') && (
              <Tip text={t('commandPalette.viewSkillDetails')}>
                <Button variant="secondary" pressFeedback={false}
                  className="w-8 [--button-face-border:transparent] [--button-face-bg:transparent] p-0 text-[var(--cmd-palette-item-meta)]"
                  aria-label={t('commandPalette.viewSkillDetails')}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenSkillDetails(focusedCmd);
                    onClose();
                  }}>
                  <ArrowUpRight size={14} aria-hidden />
                </Button>
              </Tip>
            )}
          </div>
          <div className="mt-2 text-13 leading-[1.5] text-[var(--cmd-palette-tooltip-body)]">
            {isSlashCommandUnavailable(focusedCmd)
              ? t('commandPalette.projectSkillNotLoaded')
              : focusedDescription}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
