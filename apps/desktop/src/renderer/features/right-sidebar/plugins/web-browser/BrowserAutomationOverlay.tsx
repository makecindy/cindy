import { type CSSProperties, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import type { RsbBrowserAutomationCursorEvent } from '../../../../../shared/rsbBrowserBridge';
import { cn } from '@/lib/utils';

export interface BrowserAutomationOverlayProps {
  visible: boolean;
  controlled: boolean;
  cursor: RsbBrowserAutomationCursorEvent | null;
  slotRef?: RefObject<HTMLDivElement | null>;
  nativeSurface?: boolean;
}

function clampCoordinate(value: number, maxSize: number): number {
  const safe = Number.isFinite(value) ? Math.max(0, value) : 0;
  if (maxSize > 0) return Math.min(safe, maxSize);
  return safe;
}

export function BrowserAutomationOverlay({
  visible,
  controlled,
  cursor,
  slotRef,
  nativeSurface = false,
}: BrowserAutomationOverlayProps) {
  const { t } = useTranslation();

  if (!visible || !controlled) return null;

  if (nativeSurface) {
    return (
      <span className="sr-only" role="status" aria-live="polite">
        {t('rightSidebar.browser.agentControlling')}
      </span>
    );
  }

  const slotWidth = slotRef?.current?.clientWidth ?? 0;
  const slotHeight = slotRef?.current?.clientHeight ?? 0;
  const cursorX = cursor ? clampCoordinate(cursor.x, slotWidth) : 0;
  const cursorY = cursor ? clampCoordinate(cursor.y, slotHeight) : 0;
  const showImpactRing =
    cursor !== null && (cursor.action === 'click' || cursor.action === 'drag');
  const cursorStyle: CSSProperties | undefined = cursor
    ? {
        transform: `translate3d(${cursorX.toFixed(1)}px, ${cursorY.toFixed(1)}px, 0)`,
      }
    : undefined;

  return (
    <>
      <span className="sr-only" role="status" aria-live="polite">
        {t('rightSidebar.browser.agentControlling')}
      </span>
      <div
        aria-hidden="true"
        data-testid="browser-agent-control-glow"
        data-agent-controlling="true"
        className="rsb-browser-control-glow pointer-events-none absolute inset-0 z-raised select-none"
      />
      {cursor && (
        <div
          aria-hidden="true"
          data-testid="browser-agent-cursor-layer"
          className="pointer-events-none absolute inset-0 z-raised overflow-hidden select-none"
        >
          <div
            data-testid="browser-agent-cursor"
            data-cursor-action={cursor.action}
            data-cursor-pressed={cursor.pressed ? 'true' : 'false'}
            data-cursor-x={Math.round(cursorX)}
            data-cursor-y={Math.round(cursorY)}
            className={cn(
              'rsb-browser-agent-cursor pointer-events-none absolute left-0 top-0 select-none',
              cursor.pressed && 'rsb-browser-agent-cursor--pressed',
            )}
            style={cursorStyle}
          >
            {showImpactRing && (
              <span
                key={`ring-${cursor.seq}`}
                data-testid="browser-agent-cursor-ring"
                className="rsb-browser-agent-cursor-ring pointer-events-none"
              />
            )}
            <svg
              width={32}
              height={32}
              viewBox="0 0 32 32"
              fill="none"
              aria-hidden="true"
              className="rsb-browser-agent-cursor-pointer pointer-events-none block"
            >
              <path
                d="M2.5 2.5L11.2 28.2L15.1 18.6L24.8 14.8L2.5 2.5Z"
                className="rsb-browser-agent-cursor-outline"
              />
              <path
                d="M2.5 2.5L11.2 28.2L15.1 18.6L24.8 14.8L2.5 2.5Z"
                className="rsb-browser-agent-cursor-shape"
              />
            </svg>
          </div>
        </div>
      )}
    </>
  );
}
