import { forwardRef, useEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, AudioLines, Check, Clock } from 'lucide-react';

import { cn } from '@/lib/utils';

interface SendButtonProps {
  disabled: boolean;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  isStreaming?: boolean;
  highlighted?: boolean;
  ariaLabel?: string;
  action?: 'send' | 'save' | 'voice';
  companionVoice?: boolean;
  visualVariant?: 'default' | 'create-agent';
  alternateGlyph?: 'steer' | 'queue' | null;
}

export function CreateAgentSendIcon() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="currentColor">
      <path d="M2.6 3.35a1 1 0 0 1 1.08-.13l17.2 8a.88.88 0 0 1 0 1.56l-17.2 8A1 1 0 0 1 2.3 19.6l2.04-6.44L13 12 4.34 10.84 2.3 4.4a1 1 0 0 1 .3-1.05Z" />
    </svg>
  );
}

const DEFAULT_MOTION_BASE_MS = 200;
const SETTLE_MULTIPLIER = 3.5;
const LAUNCH_REEL_MULTIPLIER = 1.9;
const LAUNCH_REEL_BUFFER_MS = 20;

function readMotionBaseMs(element?: HTMLElement | null): number {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return DEFAULT_MOTION_BASE_MS;
  }
  const target = element ?? document.documentElement;
  const raw = window.getComputedStyle(target).getPropertyValue('--motion-base').trim();
  if (!raw) return DEFAULT_MOTION_BASE_MS;
  const match = /^(\d+(?:\.\d+)?)(ms|s)$/.exec(raw);
  if (!match) return DEFAULT_MOTION_BASE_MS;
  const value = Number(match[1]);
  return match[2] === 's' ? value * 1000 : value;
}

function isMotionReduced(element?: HTMLElement | null): boolean {
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    return true;
  }
  if (
    typeof document !== 'undefined' &&
    document.documentElement.dataset.cindyReducedMotion === 'true'
  ) {
    return true;
  }
  return readMotionBaseMs(element) <= 0;
}

export const SendButton = forwardRef<HTMLButtonElement, SendButtonProps>(function SendButton(
  {
    disabled,
    onClick,
    isStreaming = false,
    highlighted = false,
    ariaLabel,
    action = 'send',
    companionVoice = false,
    alternateGlyph = null,
  },
  ref,
) {
  const { t } = useTranslation();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const setButtonRef = (node: HTMLButtonElement | null) => {
    buttonRef.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  };
  const isVoice = action === 'voice' && !isStreaming;
  const currentAction = isStreaming ? 'stop' : action;
  const pressedAction = useRef<typeof currentAction | null>(null);
  const showAlternate = Boolean(alternateGlyph) && action === 'send' && !isStreaming;
  const lastAlternateGlyph = useRef<'steer' | 'queue'>('steer');
  if (alternateGlyph) lastAlternateGlyph.current = alternateGlyph;
  const canLaunch = currentAction === 'send' && !showAlternate;
  const [prevStreaming, setPrevStreaming] = useState(isStreaming);
  const [prevCanLaunch, setPrevCanLaunch] = useState(canLaunch);
  const [settling, setSettling] = useState(false);
  const [launching, setLaunching] = useState(false);
  if (prevStreaming !== isStreaming) {
    setPrevStreaming(isStreaming);
    if (prevStreaming && !isStreaming) {
      setSettling(true);
      if (launching) setLaunching(false);
    } else {
      setSettling(false);
      if (prevCanLaunch && !isMotionReduced(buttonRef.current)) {
        setLaunching(true);
      }
    }
  }
  if (prevCanLaunch !== canLaunch) {
    setPrevCanLaunch(canLaunch);
  }
  useEffect(() => {
    if (!launching) return undefined;
    const motionBaseMs = readMotionBaseMs(buttonRef.current);
    const reelMs =
      motionBaseMs <= 0
        ? 0
        : Math.ceil(motionBaseMs * LAUNCH_REEL_MULTIPLIER) + LAUNCH_REEL_BUFFER_MS;
    const timer = window.setTimeout(() => setLaunching(false), reelMs);
    return () => window.clearTimeout(timer);
  }, [launching]);
  useEffect(() => {
    if (!settling) return undefined;
    const motionBaseMs = readMotionBaseMs(buttonRef.current);
    const settleMs = motionBaseMs <= 0 ? 0 : Math.ceil(motionBaseMs * SETTLE_MULTIPLIER);
    const timer = window.setTimeout(() => setSettling(false), settleMs);
    return () => window.clearTimeout(timer);
  }, [settling]);
  const iconTransition =
    'transition-[opacity,transform] duration-[var(--motion-enter)] ease-[var(--motion-ease-move)] motion-reduce:transform-none';
  const hiddenIcon = 'scale-[0.55] opacity-0';
  return (
    <button
      ref={setButtonRef}
      type="button"
      disabled={disabled}
      data-send-action={currentAction}
      data-companion={companionVoice ? 'true' : undefined}
      data-launch-phase={launching ? 'depart' : undefined}
      data-settling={settling ? 'true' : undefined}
      data-release={highlighted && !disabled && !isStreaming ? 'true' : undefined}
      data-send-alternate={showAlternate ? 'true' : undefined}
      onPointerDown={() => {
        pressedAction.current = currentAction;
      }}
      onPointerCancel={() => {
        pressedAction.current = null;
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          if (event.repeat) {
            event.preventDefault();
            return;
          }
          pressedAction.current = currentAction;
        }
      }}
      onBlur={() => {
        pressedAction.current = null;
      }}
      onClick={(event) => {
        const initialAction = pressedAction.current;
        pressedAction.current = null;
        if (initialAction !== null && initialAction !== currentAction) return;
        onClick(event);
      }}
      className={cn(
        'composer-send relative flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--chat-input-bg)]',
        companionVoice && 'group/composer-action',
        disabled && 'cursor-not-allowed',
        disabled && !isStreaming && 'opacity-40',
      )}
      aria-label={
        ariaLabel ??
        (isStreaming
          ? t('newChat.sendButton.stop')
          : isVoice
            ? t('bots.voiceMode.startConversation')
            : t('newChat.sendButton.send'))
      }
    >
      {companionVoice ? (
        <>
          <span
            aria-hidden
            className={cn(
              'pointer-events-none absolute inset-0 rounded-full border border-[var(--border-default)] bg-[var(--composer-pill-bg)]',
              'transition-opacity duration-[var(--motion-enter)] ease-[var(--motion-ease-move)]',
              !disabled && 'group-hover/composer-action:bg-[var(--model-trigger-hover)]',
              isVoice ? 'opacity-100' : 'opacity-0',
            )}
          />
          <span
            aria-hidden
            className={cn(
              'pointer-events-none absolute inset-0 rounded-full bg-[var(--send-btn-bg)]',
              'transition-opacity duration-[var(--motion-enter)] ease-[var(--motion-ease-move)]',
              !disabled &&
                'group-hover/composer-action:bg-[var(--send-btn-hover-bg)] group-active/composer-action:bg-[var(--send-btn-pressed-bg)]',
              isVoice ? 'opacity-0' : 'opacity-100',
            )}
          />
        </>
      ) : (
        <span aria-hidden className="composer-send-face" />
      )}
      <span aria-hidden className="composer-send-beam" data-active={isStreaming ? 'true' : undefined}>
        <span className="composer-send-beam-rotor" />
      </span>
      <span aria-hidden className="composer-send-ring" />
      <span
        aria-hidden
        className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden rounded-full text-[var(--send-btn-icon)]"
      >
        <span className="composer-send-wake composer-send-wake--a" />
        <span className="composer-send-wake composer-send-wake--b" />
        <span className="relative grid h-4 w-4 place-items-center">
          {companionVoice && (
            <span
              className={cn(
                'col-start-1 row-start-1 flex items-center justify-center text-[var(--composer-pill-icon)]',
                iconTransition,
                isVoice ? 'scale-100 opacity-100' : hiddenIcon,
              )}
            >
              <AudioLines size={15} />
            </span>
          )}
          <span
            data-send-icon="plane"
            className="col-start-1 row-start-1 flex items-center justify-center text-[var(--send-btn-icon)]"
          >
            {action === 'save' ? (
              <Check className="h-4 w-4" strokeWidth={2.4} />
            ) : (
              <CreateAgentSendIcon />
            )}
          </span>
          <span
            data-send-icon="alternate"
            className="col-start-1 row-start-1 flex items-center justify-center text-[var(--send-btn-icon)]"
          >
            {lastAlternateGlyph.current === 'queue' ? (
              <Clock className="h-4 w-4" strokeWidth={2.4} />
            ) : (
              <ArrowUp className="h-4 w-4" strokeWidth={2.4} />
            )}
          </span>
          <span
            data-send-icon="stop"
            onAnimationEnd={(event) => {
              if (launching && event.animationName === 'composer-send-stop-reel-in') {
                setLaunching(false);
              }
            }}
            // design: intrinsic-geometry — the stop glyph's softened corner, not a control frame
            className="col-start-1 row-start-1 block h-[10px] w-[10px] rounded-[1.5px] bg-[var(--send-btn-icon)]"
          />
        </span>
      </span>
    </button>
  );
});
