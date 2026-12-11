import { useCallback, useLayoutEffect, useRef, useState } from 'react';

import { useWideChatWidth } from './useChatLayoutPreference';

const MAX_MESSAGE_WIDTH = 1200;
const SHORT_TABLE_FIT_PANE_WIDTH = 1600;
const INPUT_OUTSET = 20;
const DEFAULT_MESSAGE_PAD = 50;
const COMPACT_MESSAGE_PAD = 20;
const AUTO_COMPACT_THRESHOLD = 700;
const ROOMY_PADDING_THRESHOLD = 820;
const COMPACT_COLUMN_WIDTH = AUTO_COMPACT_THRESHOLD - 2 * COMPACT_MESSAGE_PAD;

export const STANDARD_CHAT_MESSAGE_WIDTH = 914;

export function getChatColumnWidths(containerWidth: number, standardCap: number, widePercent: number | null, compact = false) {
  const paddingProgress = compact ? 0 : Math.min(1, Math.max(0,
    (containerWidth - AUTO_COMPACT_THRESHOLD) / (ROOMY_PADDING_THRESHOLD - AUTO_COMPACT_THRESHOLD),
  ));
  const messagePad = COMPACT_MESSAGE_PAD + (DEFAULT_MESSAGE_PAD - COMPACT_MESSAGE_PAD) * paddingProgress;
  const available = Math.max(0, containerWidth - messagePad * 2);
  const standardWidth = Math.min(standardCap, available);
  const messageWidth = widePercent === null
    ? standardWidth
    : Math.min(available, Math.max(COMPACT_COLUMN_WIDTH, available * widePercent / 100));
  return {
    messageWidth,
    inputWidth: messageWidth + INPUT_OUTSET,
    inputPad: messagePad - INPUT_OUTSET / 2,
    widerThanStandard: messageWidth > standardWidth,
  };
}

export interface UseProportionalWidthOptions {
  compact?: boolean;
  minWidth?: number;
  responsiveBreakpoints?: readonly number[];
}

export function useProportionalWidth(maxWidth?: number, opts: UseProportionalWidthOptions = {}) {
  const wideWidthPercent = useWideChatWidth();
  const containerRef = useRef<HTMLDivElement>(null);
  const messageWidthRef = useRef(0);
  const [responsiveState, setResponsiveState] = useState(() => ({
    isCompact: !!opts.compact,
    inputWidthBand: opts.responsiveBreakpoints?.length ?? 0,
  }));

  const compute = useCallback(
    (containerWidth: number) => {
      if (containerWidth <= 0) return;
      const useCompact = opts.compact || containerWidth < AUTO_COMPACT_THRESHOLD;
      const baseCap = maxWidth && maxWidth > 0 ? maxWidth : MAX_MESSAGE_WIDTH;
      const widths = getChatColumnWidths(containerWidth, baseCap, wideWidthPercent, opts.compact);
      let nextInput = widths.inputWidth;
      if (opts.minWidth && opts.minWidth > nextInput) {
        nextInput = Math.min(opts.minWidth, containerWidth);
      }
      messageWidthRef.current = widths.messageWidth;

      const el = containerRef.current;
      if (el) {
        el.style.setProperty('--cindy-message-width', `${widths.messageWidth}px`);
        el.style.setProperty(
          '--cindy-markdown-table-width',
          containerWidth >= SHORT_TABLE_FIT_PANE_WIDTH || widths.widerThanStandard
            ? 'fit-content' : '100%',
        );
        el.style.setProperty('--cindy-input-width', `${nextInput}px`);
        el.style.setProperty('--cindy-input-pad', `${widths.inputPad}px`);
        el.style.setProperty(
          '--cindy-input-half-width',
          `${Math.max(0, (nextInput - 16) * 0.5)}px`,
        );
      }

      const nextBand = opts.responsiveBreakpoints?.findIndex((limit) => nextInput < limit) ?? -1;
      const resolvedBand = nextBand === -1 ? (opts.responsiveBreakpoints?.length ?? 0) : nextBand;
      setResponsiveState((current) =>
        current.isCompact === useCompact && current.inputWidthBand === resolvedBand
          ? current
          : { isCompact: useCompact, inputWidthBand: resolvedBand },
      );
    },
    [maxWidth, opts.compact, opts.minWidth, opts.responsiveBreakpoints, wideWidthPercent],
  );

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    compute(el.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      compute(entries[0].contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [compute]);

  const getMessageWidth = useCallback(() => messageWidthRef.current, []);

  return {
    containerRef,
    messageWidth: 'var(--cindy-message-width)',
    inputWidth: 'var(--cindy-input-width)',
    inputPad: 'var(--cindy-input-pad)',
    inputHalfWidth: 'var(--cindy-input-half-width)',
    isCompact: responsiveState.isCompact,
    inputWidthBand: responsiveState.inputWidthBand,
    getMessageWidth,
  };
}
