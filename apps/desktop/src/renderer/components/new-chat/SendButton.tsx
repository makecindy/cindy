import { forwardRef, useEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, AudioLines, Check, Clock } from 'lucide-react';

import { cn } from '@/lib/utils';

interface SendButtonProps {
  disabled: boolean;
  /** The event lets callers read modifier keys (modifier+click sends the other way). */
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  /** When true, renders the streaming Stop variant. */
  isStreaming?: boolean;
  /** Highlighted while voice long-press is hovering over this button as a release target. */
  highlighted?: boolean;
  /** Override for the accessible action name when Send visually means Queue. */
  ariaLabel?: string;
  /** Save reuses the send button shell while queue content is edited in the composer. */
  action?: 'send' | 'save' | 'voice';
  /** Companion call/send share one stationary 30px target; other composers stay unchanged. */
  companionVoice?: boolean;
  /** CREATE AGENT 首页按 Figma 185:2724 使用独立私有 token。 */
  visualVariant?: 'default' | 'create-agent';
  /**
   * 发送键上的投递提示（SendDeliveryTip）指向「另一种方式」时，纸飞机换成那种方式的图标：
   * steer 用 ↑（与排队消息上的「插话」同一个图标），queue 用时钟。
   */
  alternateGlyph?: 'steer' | 'queue' | null;
}

export function CreateAgentSendIcon() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="currentColor">
      <path d="M2.6 3.35a1 1 0 0 1 1.08-.13l17.2 8a.88.88 0 0 1 0 1.56l-17.2 8A1 1 0 0 1 2.3 19.6l2.04-6.44L13 12 4.34 10.84 2.3 4.4a1 1 0 0 1 .3-1.05Z" />
    </svg>
  );
}

/**
 * Covers the settle choreography in globals.css (`.composer-send[data-settling]`): the stop
 * square leaves, the plane glides back after --motion-instant, the button dims after
 * --motion-enter, and the working glow keeps turning while it fades out.
 */
const SETTLE_MS = 700;
/** Full 380ms plane-exit + brief ~55ms breath + Stop-square reel-in choreography in globals.css. */
const LAUNCH_REEL_MS = 400;
/** Max extra wait for slow send IPC before falling back to a plane return. */
const LAUNCH_STREAM_WAIT_MS = 650;
/** Kinetic plane reel-in from the left rim only when a send genuinely stays non-streaming. */
const LAUNCH_RETURN_MS = 260;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Send / Stop button — 30×30 circle (DESIGN.md §14.4「Desktop composer send / stop」).
 *
 * Hover draws the plane slightly back along its tail axis to telegraph spring-loaded readiness;
 * pressing draws it deeper; releasing launches it cleanly out the right rim with a faint
 * horizontal slipstream while the Stop square glides seamlessly into center from the left.
 */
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
  const isVoice = action === 'voice' && !isStreaming;
  const currentAction = isStreaming ? 'stop' : action;
  const pressedAction = useRef<typeof currentAction | null>(null);
  const showAlternate = Boolean(alternateGlyph) && action === 'send' && !isStreaming;
  // Keep the last glyph while its layer fades out, so it does not flip mid-transition.
  const lastAlternateGlyph = useRef<'steer' | 'queue'>('steer');
  if (alternateGlyph) lastAlternateGlyph.current = alternateGlyph;
  const canLaunch = currentAction === 'send' && !showAlternate;
  // Derived during render so data-settling / data-launch-phase land in the same commit
  // as isStreaming transitions (no 1-frame glow jump or stale launch after fast turns).
  const [prevStreaming, setPrevStreaming] = useState(isStreaming);
  const [prevCanLaunch, setPrevCanLaunch] = useState(canLaunch);
  const [settling, setSettling] = useState(false);
  const [launch, setLaunch] = useState<{
    phase: 'depart' | 'return';
    source: 'click' | 'stream';
    startedAt: number;
  } | null>(null);
  if (prevStreaming !== isStreaming) {
    setPrevStreaming(isStreaming);
    if (prevStreaming && !isStreaming) {
      setSettling(true);
      if (launch !== null) setLaunch(null);
    } else {
      setSettling(false);
      if (launch?.phase === 'return') {
        setLaunch(null);
      } else if (launch === null && prevCanLaunch && !prefersReducedMotion()) {
        setLaunch({ phase: 'depart', source: 'stream', startedAt: performance.now() });
      }
    }
  }
  if (prevCanLaunch !== canLaunch) {
    setPrevCanLaunch(canLaunch);
  }
  useEffect(() => {
    if (!launch) return undefined;
    if (launch.phase === 'depart') {
      const elapsed = performance.now() - launch.startedAt;
      if (isStreaming) {
        const timer = window.setTimeout(
          () => setLaunch(null),
          Math.max(0, LAUNCH_REEL_MS - elapsed),
        );
        return () => window.clearTimeout(timer);
      }
      const timer = window.setTimeout(
        () => setLaunch({ phase: 'return', source: launch.source, startedAt: performance.now() }),
        Math.max(0, LAUNCH_STREAM_WAIT_MS - elapsed),
      );
      return () => window.clearTimeout(timer);
    }
    const timer = window.setTimeout(() => setLaunch(null), LAUNCH_RETURN_MS);
    return () => window.clearTimeout(timer);
  }, [launch, isStreaming]);
  useEffect(() => {
    if (!settling) return undefined;
    const timer = window.setTimeout(() => setSettling(false), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [settling]);
  const iconTransition =
    'transition-[opacity,transform] duration-[var(--motion-enter)] ease-[var(--motion-ease-move)] motion-reduce:transform-none';
  const hiddenIcon = 'scale-[0.55] opacity-0';
  return (
    <button
      ref={ref}
      type="button"
      disabled={disabled}
      data-send-action={currentAction}
      data-companion={companionVoice ? 'true' : undefined}
      data-launch-phase={launch?.phase}
      data-launch-source={launch?.source}
      data-settling={settling ? 'true' : undefined}
      data-release={highlighted && !disabled && !isStreaming ? 'true' : undefined}
      data-send-alternate={showAlternate ? 'true' : undefined}
      // A draft can change between press and release (ASR, attachments, keyboard or
      // the turn ending). Never turn that press into a different action, such as
      // Stop -> Send or Send -> Start call.
      onPointerDown={() => {
        pressedAction.current = currentAction;
      }}
      onPointerCancel={() => {
        pressedAction.current = null;
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          // Holding Enter across a successful send must not fire the action the shared button
          // turns into (start a call, or Stop a turn the press just started or queued) when
          // the composer state changes the focused button's action under the key.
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
        if (canLaunch && !prefersReducedMotion()) {
          setSettling(false);
          setLaunch(
            (prev) => prev ?? { phase: 'depart', source: 'click', startedAt: performance.now() },
          );
        }
        onClick(event);
      }}
      className={cn(
        'composer-send relative flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--chat-input-bg)]',
        companionVoice && 'group/composer-action',
        disabled && 'cursor-not-allowed',
        disabled && !isStreaming && !launch && 'opacity-40',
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
        // Constant-diameter circular fill; press deforms only the plane glyph.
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
            // design: intrinsic-geometry — the stop glyph's softened corner, not a control frame
            data-send-icon="stop"
            className="col-start-1 row-start-1 block h-[10px] w-[10px] rounded-[1.5px] bg-[var(--send-btn-icon)]"
          />
        </span>
      </span>
    </button>
  );
});
