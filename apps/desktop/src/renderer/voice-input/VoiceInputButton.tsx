import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { Mic } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { VoiceInputState } from '@cindy/voice-input-core';

import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { ComposerRecordingBars, type RecordingSamplesRef } from './ComposerRecordingBars';
import { useVoiceProcessingIndicator } from './useVoiceProcessingIndicator';

export const VOICE_INPUT_LONG_PRESS_MS = 450;

function isPointInsideElement(
  element: HTMLElement | null,
  clientX: number,
  clientY: number,
  padding = 0,
): boolean {
  if (!element) return false;
  const rect = element.getBoundingClientRect();
  return (
    clientX >= rect.left - padding &&
    clientX <= rect.right + padding &&
    clientY >= rect.top - padding &&
    clientY <= rect.bottom + padding
  );
}

export interface VoiceInputButtonProps {
  samplesRef?: RecordingSamplesRef;
  state: VoiceInputState;
  disabled?: boolean;
  shortcutLabel?: string;
  emptyComposer?: boolean;
  starting?: boolean;
  onStart: () => boolean | Promise<boolean | void> | void;
  onStop: () => Promise<void> | void;
  onHoldChange?: (holding: boolean) => void;
  onStopAndSend?: () => Promise<void> | void;
  sendTargetRef?: RefObject<HTMLElement | null>;
  canReleaseToSend?: boolean;
  releaseToSendActive?: boolean;
  onReleaseToSendChange?: (active: boolean) => void;
  stopPropagation?: boolean;
  ariaLabel?: string;
  tipSide?: 'top' | 'right' | 'bottom' | 'left';
  testId?: string;
  className?: string;
}

export function VoiceInputButton({
  samplesRef,
  state,
  onHoldChange,
  emptyComposer = false,
  disabled = false,
  starting = false,
  shortcutLabel = '',
  onStart,
  onStop,
  onStopAndSend,
  sendTargetRef,
  canReleaseToSend = false,
  releaseToSendActive = false,
  onReleaseToSendChange,
  stopPropagation = false,
  ariaLabel,
  tipSide = 'top',
  testId,
  className,
}: VoiceInputButtonProps) {
  const { t } = useTranslation();
  const [longPressActive, setLongPressActive] = useState(false);
  useEffect(() => {
    onHoldChange?.(longPressActive);
    return () => onHoldChange?.(false);
  }, [longPressActive, onHoldChange]);

  const timerRef = useRef<number | null>(null);
  const pointerIdRef = useRef<number | null>(null);
  const lastPointerPointRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const longPressStartedRef = useRef(false);
  const pointerStartedRecordingRef = useRef(false);
  const suppressNextClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const releaseToSendActiveRef = useRef(false);

  const listening = state === 'listening';
  const refining = state === 'refining';
  const busy = state === 'submitting' || state === 'refining';
  const showProcessing = useVoiceProcessingIndicator(state);
  const stopping = busy && !showProcessing;
  const activeRecording = listening || longPressActive;
  const disabledOrBusy = disabled || busy;

  const [recSeconds, setRecSeconds] = useState(0);
  const pillLabelRef = useRef<HTMLSpanElement>(null);
  const [pillWidth, setPillWidth] = useState<number | null>(null);
  const expanded = activeRecording || stopping;
  const minuteDigits = String(Math.floor(recSeconds / 60)).length;

  useEffect(() => {
    if (!activeRecording) return;
    setRecSeconds(0);
    const id = window.setInterval(() => setRecSeconds((s) => s + 1), 1000);
    return () => window.clearInterval(id);
  }, [activeRecording]);

  useLayoutEffect(() => {
    if (!expanded) {
      setPillWidth(null);
      return;
    }
    const measured = pillLabelRef.current?.scrollWidth ?? 0;
    setPillWidth(measured > 0 ? 28 + measured + 2 : null);
  }, [expanded, activeRecording, minuteDigits]);

  const recTimeText = `${Math.floor(recSeconds / 60)}:${String(recSeconds % 60).padStart(2, '0')}`;
  const pillTransition =
    'width var(--motion-base) var(--motion-ease-move), background-color var(--motion-fast) var(--motion-ease-out), color var(--motion-fast) var(--motion-ease-out), border-color var(--motion-fast) var(--motion-ease-out)';
  const iconLayer =
    'col-start-1 row-start-1 flex items-center justify-center transition-[opacity,transform] duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] motion-reduce:transform-none';
  const iconShown = 'scale-100 opacity-100';
  const iconHidden = 'scale-[0.55] opacity-0';
  const showBars = (activeRecording || stopping) && !showProcessing;
  const showSpinner = showProcessing;

  let label = t('newChat.chatInput.voiceInput.start');
  if (longPressActive) {
    label = t('newChat.chatInput.voiceInput.releaseToStop');
  } else if (refining) {
    label = t('newChat.chatInput.voiceInput.refining');
  } else if (state === 'submitting') {
    label = t('voiceInputOverlay.status.submitting');
  } else if (activeRecording) {
    label = t('newChat.chatInput.voiceInput.stop');
  }
  const effectiveAriaLabel = ariaLabel ?? label;
  const hintLabel =
    emptyComposer && activeRecording
      ? t(
          longPressActive
            ? 'newChat.chatInput.voiceInput.speakRelease'
            : 'newChat.chatInput.voiceInput.speakPressAgain',
        )
      : label;
  const tooltipText =
    shortcutLabel && !activeRecording && !busy ? `${hintLabel} · ${shortcutLabel}` : hintLabel;
  const controlledTooltipOpen = busy
    ? showProcessing
    : longPressActive
      ? !releaseToSendActive
      : undefined;

  const clearLongPressTimer = useCallback(() => {
    if (timerRef.current === null) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const clearSuppressClickTimer = useCallback(() => {
    if (suppressClickTimerRef.current === null) return;
    window.clearTimeout(suppressClickTimerRef.current);
    suppressClickTimerRef.current = null;
  }, []);

  const clearSuppressNextClick = useCallback(() => {
    clearSuppressClickTimer();
    suppressNextClickRef.current = false;
  }, [clearSuppressClickTimer]);

  const armSuppressNextClick = useCallback(() => {
    clearSuppressClickTimer();
    suppressNextClickRef.current = true;
    suppressClickTimerRef.current = window.setTimeout(() => {
      suppressNextClickRef.current = false;
      suppressClickTimerRef.current = null;
    }, 250);
  }, [clearSuppressClickTimer]);

  const setReleaseToSendActive = useCallback(
    (active: boolean) => {
      if (releaseToSendActiveRef.current === active) return;
      releaseToSendActiveRef.current = active;
      onReleaseToSendChange?.(active);
    },
    [onReleaseToSendChange],
  );

  const canDragToSend = Boolean(canReleaseToSend && onStopAndSend && sendTargetRef);

  const updateReleaseToSendTarget = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      lastPointerPointRef.current = { clientX: event.clientX, clientY: event.clientY };
      if (!longPressStartedRef.current) return;
      setReleaseToSendActive(
        canDragToSend &&
          isPointInsideElement(sendTargetRef?.current ?? null, event.clientX, event.clientY, 10),
      );
    },
    [canDragToSend, sendTargetRef, setReleaseToSendActive],
  );

  useEffect(() => {
    if (!longPressActive) {
      setReleaseToSendActive(false);
      return;
    }
    const point = lastPointerPointRef.current;
    if (!point) return;
    setReleaseToSendActive(
      canDragToSend &&
        isPointInsideElement(sendTargetRef?.current ?? null, point.clientX, point.clientY, 10),
    );
  }, [canDragToSend, longPressActive, sendTargetRef, setReleaseToSendActive]);

  const finishLongPress = useCallback(
    (send: boolean, cancelStartedRecording = false) => {
      clearLongPressTimer();
      pointerIdRef.current = null;
      const longPressStarted = longPressStartedRef.current;
      longPressStartedRef.current = false;
      const pointerStartedRecording = pointerStartedRecordingRef.current;
      pointerStartedRecordingRef.current = false;
      if (pointerStartedRecording) {
        armSuppressNextClick();
      }
      if (!longPressStarted) {
        if (cancelStartedRecording && pointerStartedRecording) {
          void onStop();
        }
        return;
      }
      setLongPressActive(false);
      setReleaseToSendActive(false);
      void (send && onStopAndSend ? onStopAndSend() : onStop());
    },
    [armSuppressNextClick, clearLongPressTimer, onStop, onStopAndSend, setReleaseToSendActive],
  );

  useEffect(() => {
    return () => {
      clearLongPressTimer();
      clearSuppressNextClick();
      longPressStartedRef.current = false;
      pointerStartedRecordingRef.current = false;
      setReleaseToSendActive(false);
    };
  }, [clearLongPressTimer, clearSuppressNextClick, setReleaseToSendActive]);

  return (
    <Tip
      text={tooltipText}
      side={tipSide}
      controlledOpen={controlledTooltipOpen}
      resetHoverOnControlChange
      contentClassName="data-[state=closed]:hidden"
    >
      <button
        type="button"
        data-testid={testId}
        data-composer-mark="circle"
        data-voice-input-button=""
        className={cn(
          'flex shrink-0 items-center rounded-full',
          'h-[30px] justify-start overflow-hidden p-0',
          'bg-[var(--composer-pill-bg)] border border-[var(--border-default)] text-[var(--composer-pill-icon)]',
          'hover:bg-[var(--model-trigger-hover)]',
          (activeRecording || stopping) &&
            'bg-[var(--surface-chip)] text-[var(--text-primary)] hover:bg-[var(--surface-chip)]',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          disabledOrBusy && 'cursor-not-allowed',
          disabled && 'opacity-40',
          className,
        )}
        style={{ width: pillWidth ?? (expanded ? undefined : 30), minWidth: 30, transition: pillTransition }}
        disabled={disabledOrBusy}
        aria-label={effectiveAriaLabel}
        aria-pressed={activeRecording}
        aria-busy={starting || busy}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          if (stopPropagation) event.stopPropagation();
          clearSuppressNextClick();
          event.preventDefault();
          event.currentTarget.blur();
          if (disabledOrBusy || listening) return;
          const started = onStart();
          if (started === false) return;
          pointerIdRef.current = event.pointerId;
          lastPointerPointRef.current = { clientX: event.clientX, clientY: event.clientY };
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
          }
          clearLongPressTimer();
          longPressStartedRef.current = false;
          pointerStartedRecordingRef.current = true;
          setReleaseToSendActive(false);
          timerRef.current = window.setTimeout(() => {
            timerRef.current = null;
            longPressStartedRef.current = true;
            setLongPressActive(true);
          }, VOICE_INPUT_LONG_PRESS_MS);
        }}
        onPointerMove={updateReleaseToSendTarget}
        onPointerUp={(event) => {
          if (pointerIdRef.current !== event.pointerId) return;
          updateReleaseToSendTarget(event);
          const shouldSend =
            canDragToSend &&
            isPointInsideElement(sendTargetRef?.current ?? null, event.clientX, event.clientY, 10);
          if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
          finishLongPress(shouldSend);
        }}
        onPointerCancel={() => finishLongPress(false, true)}
        onClick={(event) => {
          if (stopPropagation) event.stopPropagation();
          if (suppressNextClickRef.current) {
            clearSuppressNextClick();
            return;
          }
          void (listening ? onStop() : onStart());
        }}
      >
        <span className="grid h-[28px] w-[28px] shrink-0 place-items-center" aria-hidden>
          <span className={cn(iconLayer, !showBars && !showSpinner ? iconShown : iconHidden)}>
            <span data-theme-icon="composer-mic" className="inline-flex shrink-0 items-center justify-center">
              <Mic size={15} />
            </span>
          </span>
          <span className={cn(iconLayer, 'h-4 gap-0.5', showBars ? iconShown : iconHidden)}>
            <ComposerRecordingBars samplesRef={listening ? samplesRef : undefined} />
          </span>
          <span className={cn(iconLayer, showSpinner ? iconShown : iconHidden)}>
            <Spinner size={15} spinning={showSpinner} />
          </span>
        </span>
        <span
          ref={pillLabelRef}
          className={cn(
            'whitespace-nowrap pr-3 text-12 tabular-nums',
            '-translate-x-1 opacity-0 transition-[opacity,transform] duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
            expanded && 'translate-x-0 opacity-100',
            'motion-reduce:transition-none',
          )}
        >
          {activeRecording || stopping ? recTimeText : ''}
        </span>
      </button>
    </Tip>
  );
}
