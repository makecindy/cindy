import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { ChevronRight } from 'lucide-react';
import type { ModelSpeed } from '@cindy/maker-shared/agent-capabilities';
import { orderEffortsForDisplay } from '@cindy/model-providers/effort-resolution';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';

import { EffortSlider } from '@/components/ui/effort-slider';
import { TrackbarRow } from '@/components/ui/trackbar-row';
import { SegmentedControl, type SegmentedOption } from '@/components/ui/segmented-control';
import type { Effort } from '@/lib/userPreferences.types';
import { cn } from '@/lib/utils';
import { effortTierColor } from '@/themes/effortTierColors';

import { SpeedIcon } from './SpeedIcon';
import {
  useEffortScrubGesture,
  useEffortScrubPos,
  type EffortScrubOutcome,
  type EffortScrubPosChannel,
  type EffortWriteResult,
} from './useEffortScrubGesture';

type SpeedValue = boolean | 'ultrafast';
type SpeedKey = ModelSpeed;
type WriteResult = EffortWriteResult;

export interface EffortQuickMenuSpeed {
  value: SpeedValue;
  ultrafast: boolean;
  options?: readonly ModelSpeed[] | undefined;
  onChange: (value: SpeedValue) => WriteResult;
}

const speedKeyOf = (value: SpeedValue): SpeedKey =>
  value === 'ultrafast' ? 'ultrafast' : value ? 'fast' : 'standard';

export function hasCodexSubagentEffortDistinction(
  agent: string | null | undefined,
  efforts: readonly string[],
): boolean {
  return agent === 'codex' && (efforts.includes('ultra') || efforts.includes('persistent'));
}

export function codexEffortDescription(
  t: (key: string, options?: { defaultValue?: string }) => string,
  agent: string | null | undefined,
  efforts: readonly string[],
  effort: Effort,
): string | null {
  if (!hasCodexSubagentEffortDistinction(agent, efforts)) return null;
  const text = t(`effortLevelDescriptions.codex.${effort}`, { defaultValue: '' });
  return text ? text : null;
}

export function EffortQuickMenu({
  efforts,
  effort,
  recommended = null,
  recommendedLabel,
  unselectedLabel = null,
  canCommitCurrent,
  labelOf,
  descriptionOf,
  onEffortChange,
  speed,
  hint = null,
  resetAction = null,
  action = null,
  disabled = false,
  externalDragPos = null,
  externalDragChannel = null,
  className,
}: {
  efforts: readonly Effort[];
  effort: Effort | null;
  recommended?: Effort | null;
  recommendedLabel?: string;
  unselectedLabel?: string | null;
  canCommitCurrent?: boolean;
  labelOf: (effort: Effort) => string;
  descriptionOf?: (effort: Effort) => string | null;
  onEffortChange: (effort: Effort) => WriteResult;
  speed: EffortQuickMenuSpeed | null;
  hint?: string | null;
  resetAction?: { label: string; onClick: () => void } | null;
  action?: { label: string; onClick: () => void } | null;
  disabled?: boolean;
  externalDragPos?: number | null;
  externalDragChannel?: EffortScrubPosChannel | null;
  className?: string;
}) {
  const { t } = useTranslation();
  const orderedEfforts = useMemo(() => orderEffortsForDisplay(efforts), [efforts]);
  const channelDragPos = useEffortScrubPos(externalDragChannel);
  const resolvedExternalDragPos = externalDragPos ?? channelDragPos;
  const [preview, setPreview] = useState<Effort | null>(null);
  const [pendingEffort, setPendingEffort] = useState<{ base: Effort | null; next: Effort } | null>(null);
  const [pendingSpeed, setPendingSpeed] = useState<{ base: SpeedValue; next: SpeedValue } | null>(null);
  useEffect(() => {
    setPendingEffort((current) => (current && current.base !== effort ? null : current));
  }, [effort]);
  const speedValue = speed?.value ?? false;
  useEffect(() => {
    setPendingSpeed((current) => (current && current.base !== speedValue ? null : current));
  }, [speedValue]);

  const shownEffort = pendingEffort && pendingEffort.base === effort ? pendingEffort.next : effort;
  const shownSpeed = pendingSpeed && pendingSpeed.base === speedValue ? pendingSpeed.next : speedValue;
  const showSlider = orderedEfforts.length > 1 && (shownEffort !== null || !!unselectedLabel);
  const externalPreview =
    !disabled && resolvedExternalDragPos !== null && orderedEfforts.length > 0
      ? orderedEfforts[Math.min(orderedEfforts.length - 1, Math.max(0, Math.round(resolvedExternalDragPos)))] ?? null
      : null;
  const labelEffort = preview ?? externalPreview ?? shownEffort;
  const activeDescription = descriptionOf && labelEffort ? (descriptionOf(labelEffort) ?? '') : '';
  const reservedDescriptions = descriptionOf
    ? Array.from(
        new Set(
          orderedEfforts
            .map((item) => descriptionOf(item) ?? '')
            .filter((text) => text.length > 0 && text !== activeDescription),
        ),
      )
    : [];
  const showDescription = Boolean(descriptionOf && (activeDescription || reservedDescriptions.length > 0));

  const settle = <T,>(result: WriteResult, pending: T, clear: (match: (current: T | null) => T | null) => void) => {
    const drop = () => clear((current) => (current === pending ? null : current));
    void Promise.resolve(result).then((applied) => {
      if (applied === false) drop();
    }, drop);
  };

  const speedOptions: SegmentedOption<SpeedKey>[] = (
    speed?.options ?? (speed?.ultrafast ? (['standard', 'fast', 'ultrafast'] as const) : (['standard', 'fast'] as const))
  ).map((key) => ({
    value: key,
    label: (
      <>
        {key !== 'standard' && <SpeedIcon mode={key === 'ultrafast' ? 'ultrafast' : true} size={11} />}
        {t(`newChat.modelSelector.speed.${key}`)}
      </>
    ),
  }));

  return (
    <div data-effort-quick-menu className={cn('flex max-w-full flex-col', className ?? 'w-[244px]')}>
      {showSlider && (
        <div>
          <TrackbarRow
            label={<span className="text-[var(--text-tertiary)]">{t('newChat.modelSelector.effortLabel')}</span>}
            value={labelEffort ? (
              <span
                data-effort-quick-value={labelEffort}
                className="flex min-w-0 items-center justify-end gap-1.5 font-medium text-[var(--text-primary)]"
              >
                <span
                  aria-hidden
                  className="h-1.5 w-1.5 shrink-0 rounded-full transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]"
                  style={{ backgroundColor: effortTierColor(labelEffort) }}
                />
                <span className="truncate">{labelOf(labelEffort)}</span>
                {recommended === labelEffort && (
                  <span className="shrink-0 font-normal text-[var(--text-tertiary)]">
                    · {recommendedLabel ?? t('newChat.modelSelector.unified.recommended')}
                  </span>
                )}
              </span>
            ) : unselectedLabel ? (
              <span
                data-effort-quick-value="custom"
                className="flex min-w-0 items-center justify-end gap-1.5 font-medium text-[var(--text-secondary)]"
              >
                <span
                  aria-hidden
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--text-tertiary)]"
                />
                <span className="truncate">{unselectedLabel}</span>
              </span>
            ) : null}
          >
            <EffortSlider
              className="mt-0.5 pb-3"
              stops={orderedEfforts}
              value={shownEffort}
              recommended={recommended}
              unselectedLabel={unselectedLabel}
              canCommitCurrent={canCommitCurrent}
              labelOf={labelOf}
              showBubble={false}
              endLabels="always"
              externalDragPos={resolvedExternalDragPos}
              onPreviewChange={setPreview}
              onChange={(next) => {
                const pending = { base: effort, next };
                if (next !== shownEffort) setPendingEffort(pending);
                settle(onEffortChange(next), pending, setPendingEffort);
              }}
              disabled={disabled}
            />
          </TrackbarRow>
          {showDescription && (
            <div
              data-effort-quick-description-slot
              className="mt-2 grid grid-cols-1 text-11 leading-[1.45] text-[var(--text-secondary)]"
            >
              {reservedDescriptions.map((text) => (
                <span
                  key={text}
                  aria-hidden="true"
                  data-effort-quick-description-sizer
                  className="pointer-events-none invisible col-start-1 row-start-1 min-w-0 select-none"
                >
                  {text}
                </span>
              ))}
              <p
                data-effort-quick-description
                className="col-start-1 row-start-1 min-w-0"
              >
                {activeDescription}
              </p>
            </div>
          )}
          {resetAction && (
            <div className="mt-1 flex items-center justify-end">
              <button
                type="button"
                data-effort-quick-reset
                disabled={disabled}
                onClick={() => {
                  setPendingEffort(null);
                  resetAction.onClick();
                }}
                className={cn(
                  'inline-flex items-center rounded text-11 font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]',
                  'disabled:cursor-not-allowed disabled:opacity-50',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                )}
              >
                {resetAction.label}
              </button>
            </div>
          )}
        </div>
      )}
      {speed && (
        <div
          className={cn(
            'flex items-center justify-between gap-3',
            showSlider && 'mt-2.5 border-t border-[var(--model-dropdown-border)] pt-2.5',
          )}
        >
          <span className="shrink-0 text-12 leading-[1.333] text-[var(--text-tertiary)]">
            {t('newChat.modelSelector.speed.label')}
          </span>
          <SegmentedControl
            density="sm"
            aria-label={t('newChat.modelSelector.speed.label')}
            value={speedKeyOf(shownSpeed)}
            options={speedOptions}
            disabled={disabled}
            optionClassName="px-2.5"
            onValueChange={(key) => {
              if (key === speedKeyOf(shownSpeed)) return;
              const next: SpeedValue = key === 'ultrafast' ? 'ultrafast' : key === 'fast';
              const pending = { base: speedValue, next };
              setPendingSpeed(pending);
              settle(speed.onChange(next), pending, setPendingSpeed);
            }}
          />
        </div>
      )}
      {(hint || action) && (
        <div
          className={cn(
            'flex items-center justify-between gap-2 text-11 leading-[1.4]',
            (showSlider || speed) && 'mt-2 border-t border-[var(--model-dropdown-border)] pt-2',
          )}
        >
          {hint && (
            <span data-effort-quick-hint className="min-w-0 truncate text-[var(--text-tertiary)]">
              {hint}
            </span>
          )}
          {action && (
            <button
              type="button"
              data-effort-quick-action
              onClick={action.onClick}
              className={cn(
                'inline-flex shrink-0 items-center gap-0.5 rounded font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                !hint && 'w-full shrink justify-between text-left',
              )}
            >
              <span className="min-w-0">{action.label}</span>
              <ChevronRight size={12} aria-hidden className="shrink-0 opacity-70" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export const EFFORT_QUICK_MENU_SURFACE_CLASS = cn(
  'w-auto rounded-xl border p-3 shadow-[shadow:var(--shadow-menu)]',
  'border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)]',
);

export function EffortQuickMenuPopover({
  anchor,
  label,
  className,
  scrubbing = false,
  scrubbingRef,
  onClose,
  children,
}: {
  anchor: HTMLElement;
  label: string;
  className?: string | undefined;
  scrubbing?: boolean;
  scrubbingRef?: RefObject<boolean>;
  onClose: () => void;
  children: ReactNode;
}) {
  const liveScrubbingRef = useRef(scrubbing);
  liveScrubbingRef.current = scrubbing;
  const isScrubbingNow = () => Boolean(scrubbingRef?.current || liveScrubbingRef.current);

  return (
    <Popover
      modal={false}
      open
      onOpenChange={(next) => {
        if (!next && !isScrubbingNow()) onClose();
      }}
    >
      <PopoverAnchor virtualRef={{ current: anchor }} />
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={6}
        collisionPadding={8}
        data-row-quick-menu
        aria-label={label}
        className={cn(EFFORT_QUICK_MENU_SURFACE_CLASS, className)}
        onOpenAutoFocus={(event) => {
          if (isScrubbingNow()) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (isScrubbingNow()) {
            event.preventDefault();
            return;
          }
          const node = event.target;
          if (node instanceof Node && anchor.contains(node)) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (anchor.isConnected) anchor.focus({ preventScroll: true });
        }}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}

const EMPTY_EFFORTS: readonly Effort[] = [];
const noopEffortChange = () => {};

export interface RowEffortScrubConfig {
  efforts: readonly Effort[];
  effort: Effort | null;
  recommended?: Effort | null;
  canCommitCurrent?: boolean;
  onEffortChange: (effort: Effort) => WriteResult;
  onScrubStart: (element: HTMLElement, initialPos: number) => void;
  onScrubMove: (pos: number) => void;
  onScrubEnd: (outcome: EffortScrubOutcome) => void;
}

export interface RowQuickConfigRenderState {
  displayEffort: Effort | null;
  isScrubbing: boolean;
}

export function RowQuickConfigButton({
  open,
  effortScrub,
  className,
  children,
  disabled,
  onClick,
  onPointerDown,
  ...props
}: {
  open: boolean;
  effortScrub?: RowEffortScrubConfig | null;
  children: ReactNode | ((state: RowQuickConfigRenderState) => ReactNode);
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'>) {
  const scrubEnabled = Boolean(effortScrub && effortScrub.efforts.length >= 2 && !disabled);
  const {
    isScrubbing,
    displayEffort,
    handlePointerDown,
    consumeSuppressedClick,
  } = useEffortScrubGesture({
    efforts: effortScrub?.efforts ?? EMPTY_EFFORTS,
    effort: effortScrub?.effort ?? null,
    recommended: effortScrub?.recommended ?? null,
    canCommitCurrent: effortScrub?.canCommitCurrent ?? false,
    disabled: !scrubEnabled,
    onEffortChange: effortScrub?.onEffortChange ?? noopEffortChange,
    onScrubStart: effortScrub?.onScrubStart,
    onScrubMove: effortScrub?.onScrubMove,
    onScrubEnd: effortScrub?.onScrubEnd,
  });

  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-expanded={open}
      disabled={disabled}
      data-row-quick-config
      data-scrubbing={isScrubbing ? 'true' : undefined}
      {...props}
      onPointerDown={(event) => {
        onPointerDown?.(event);
        if (scrubEnabled) handlePointerDown(event);
      }}
      onClick={(event) => {
        if (consumeSuppressedClick(event)) return;
        onClick?.(event);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      className={cn(
        '-mx-1.5 flex h-6 max-w-[130px] shrink-0 items-center gap-1 rounded-full px-1.5 text-12 font-normal text-[var(--text-tertiary)]',
        'transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
        'group-hover/row:bg-[var(--row-quick-config-rest)] group-hover/row:text-[var(--text-secondary)]',
        'hover:!bg-[var(--row-quick-config-hover)] hover:!text-[var(--text-primary)]',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        'disabled:cursor-not-allowed',
        scrubEnabled && 'touch-pan-y select-none',
        isScrubbing && 'touch-none cursor-ew-resize',
        (open || isScrubbing) && '!bg-[var(--row-quick-config-hover)] !text-[var(--text-primary)]',
        className,
      )}
      style={{
        '--row-quick-config-rest': 'color-mix(in srgb, var(--text-primary) 6%, transparent)',
        '--row-quick-config-hover': 'color-mix(in srgb, var(--text-primary) 12%, transparent)',
      } as CSSProperties}
    >
      {typeof children === 'function' ? children({ displayEffort, isScrubbing }) : children}
    </button>
  );
}
