import { forwardRef, useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, AudioLines, Check, Clock } from 'lucide-react';

import { cn } from '@/lib/utils';
import { useActiveLimitedAppearance } from '@/hooks/useLimitedAppearancePreference';
import { WinterSendArt, warmWinterSendArt, winterGlyphs, type WinterGlyph } from '../xmas/WinterSendArt';
import { finishGiftIfComposerReplaced } from '../xmas/playWinterGift';
import { claimStarGiftSlot, rememberStarGiftSlot, type StarGiftInput } from '../xmas/playWinterStarGift';
import { COOKIE_SNAP_MS, finishCookieSnapIfComposerReplaced } from '../xmas/playWinterCookieSnap';
import { playWinterWreathRibbons, WREATH_FALL_MS, WREATH_REST_MS } from '../xmas/playWinterWreathRibbons';

interface SendButtonProps {
  disabled: boolean;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  isStreaming?: boolean;
  highlighted?: boolean;
  ariaLabel?: string;
  label?: string;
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

const SETTLE_MS = 700;
const WINTER_FADE_MS = 180;
const WINTER_TOUCH_HOLD_MS: Record<WinterGlyph, number> = {
  cookie: COOKIE_SNAP_MS,
  wreath: WREATH_FALL_MS + WREATH_REST_MS,
  gift: 1660,
  'star-gift': 1500,
};

export const SendButton = forwardRef<HTMLButtonElement, SendButtonProps>(function SendButton(
  {
    disabled,
    onClick,
    isStreaming = false,
    highlighted = false,
    ariaLabel,
    label,
    action = 'send',
    companionVoice = false,
    alternateGlyph = null,
  },
  ref,
) {
  const { t } = useTranslation();
  const christmasActive = useActiveLimitedAppearance() === 'christmas';
  const [winterGlyph, setWinterGlyph] = useState<WinterGlyph>(winterGlyphs[0]);
  const nextGlyph = useRef(0);
  const [winterOpen, setWinterOpen] = useState(false);
  const winterInput = useRef<StarGiftInput>('hover');
  const winterOpenedAt = useRef(0);
  const [starPose, setStarPose] = useState<'closed' | 'opening' | 'spraying' | 'away' | 'restored'>('closed');
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const startStarGift = useCallback((input: StarGiftInput) => {
    winterInput.current = input;
    winterOpenedAt.current = performance.now();
    setStarPose(input === 'hover' ? 'spraying' : 'opening');
  }, []);
  const setButtonNode = useCallback((node: HTMLButtonElement | null) => {
    buttonRef.current = node;
    const input = christmasActive && node ? claimStarGiftSlot(node) : null;
    if (input) startStarGift(input);
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  }, [christmasActive, ref, startStarGift]);
  useEffect(() => {
    if (christmasActive) warmWinterSendArt();
  }, [christmasActive]);
  const plainSend = christmasActive && action === 'send' && !label && !isStreaming && !alternateGlyph && !highlighted;
  const finishing = (winterOpen || starPose !== 'closed') && !plainSend;
  useEffect(() => {
    if (!winterOpen) return;
    const close = () => setWinterOpen(false);
    const rect = buttonRef.current?.getBoundingClientRect();
    const timer = winterInput.current === 'touch' ? window.setTimeout(close, WINTER_TOUCH_HOLD_MS[winterGlyph]) : undefined;
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      if (!rect || event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom) close();
    };
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, { capture: true, passive: true });
    document.addEventListener('pointermove', onPointerMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', close);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
      document.removeEventListener('pointermove', onPointerMove);
      document.documentElement.removeEventListener('pointerleave', close);
    };
  }, [winterOpen, winterGlyph]);
  useEffect(() => {
    const button = buttonRef.current;
    if (!finishing || !button) return;
    const hold = WINTER_TOUCH_HOLD_MS[starPose !== 'closed' ? 'star-gift' : winterGlyph];
    const remaining = Math.max(0, winterOpenedAt.current + hold - performance.now());
    button.style.setProperty('--winter-finish-in', `${Math.max(0, remaining - WINTER_FADE_MS)}ms`);
    button.dataset.winterFinishing = '';
    const timer = window.setTimeout(() => {
      setWinterOpen(false);
      setStarPose('closed');
    }, remaining);
    return () => {
      window.clearTimeout(timer);
      button.style.removeProperty('--winter-finish-in');
      delete button.dataset.winterFinishing;
    };
  }, [finishing]);
  const eligible = plainSend && !disabled;
  const [wasEligible, setWasEligible] = useState(eligible);
  if (wasEligible !== eligible) setWasEligible(eligible);
  if (starPose !== 'closed' && (!christmasActive || (starPose === 'away' && !plainSend) || (!wasEligible && eligible))) setStarPose('closed');
  if (!christmasActive && winterOpen) setWinterOpen(false);
  function closeWinter() {
    setWinterOpen(false);
    setStarPose(pose => pose === 'closed' || !plainSend ? 'closed' : 'away');
  }
  function chooseWinterGlyph() {
    if (!christmasActive) return;
    if (starPose !== 'closed') {
      if (starPose === 'away') setStarPose('restored');
      return;
    }
    if (!eligible || settling || winterOpen) return;
    setWinterGlyph(winterGlyphs[nextGlyph.current]!);
    nextGlyph.current = (nextGlyph.current + 1) % winterGlyphs.length;
  }
  function openWinter(button: HTMLButtonElement, keyboard: boolean) {
    if (keyboard) winterInput.current = 'keyboard';
    const fromHover = winterInput.current === 'hover';
    if (winterGlyph === 'star-gift') {
      rememberStarGiftSlot(button, winterInput.current);
      startStarGift(winterInput.current);
      return;
    }
    if (winterGlyph === 'cookie') finishCookieSnapIfComposerReplaced(button);
    else if (winterGlyph === 'gift') finishGiftIfComposerReplaced(button, fromHover);
    else if (!playWinterWreathRibbons(button)) return;
    winterOpenedAt.current = performance.now();
    setWinterOpen(true);
  }
  const isVoice = action === 'voice' && !isStreaming;
  const currentAction = isStreaming ? 'stop' : action;
  const pressedAction = useRef<typeof currentAction | null>(null);
  const showAlternate = Boolean(alternateGlyph) && action === 'send' && !isStreaming;
  const lastAlternateGlyph = useRef<'steer' | 'queue'>('steer');
  if (alternateGlyph) lastAlternateGlyph.current = alternateGlyph;
  const [prevStreaming, setPrevStreaming] = useState(isStreaming);
  const [settling, setSettling] = useState(false);
  if (prevStreaming !== isStreaming) {
    setPrevStreaming(isStreaming);
    setSettling(prevStreaming && !isStreaming);
  }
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
      ref={setButtonNode}
      type="button"
      disabled={disabled}
      data-send-action={currentAction}
      data-gift-open={(winterOpen && winterGlyph === 'gift') || undefined}
      data-cookie-broken={(winterOpen && winterGlyph === 'cookie') || undefined}
      data-wreath-held={(winterOpen && winterGlyph === 'wreath') || undefined}
      onPointerEnter={chooseWinterGlyph}
      onPointerLeave={event => { if (event.pointerType !== 'touch') closeWinter(); }}
      onFocus={event => { if (event.currentTarget.matches(':focus-visible') && !event.currentTarget.matches(':hover')) chooseWinterGlyph(); }}
      data-companion={companionVoice ? 'true' : undefined}
      data-settling={settling ? 'true' : undefined}
      data-release={highlighted && !disabled && !isStreaming ? 'true' : undefined}
      data-send-alternate={showAlternate ? 'true' : undefined}
      onPointerDown={(event) => {
        winterInput.current = event.pointerType === 'touch' ? 'touch' : 'hover';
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
        if (winterInput.current === 'keyboard') closeWinter();
        pressedAction.current = null;
      }}
      onClick={(event) => {
        const initialAction = pressedAction.current;
        pressedAction.current = null;
        if (initialAction !== null && initialAction !== currentAction) return;
        if (eligible && !settling && !winterOpen && starPose === 'closed') openWinter(event.currentTarget, event.detail === 0);
        onClick(event);
      }}
      className={cn(
        'composer-send relative flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--chat-input-bg)]',
        label && 'w-auto whitespace-nowrap px-3 text-12',
        companionVoice && 'group/composer-action',
        disabled && 'cursor-not-allowed',
        disabled && !isStreaming && 'opacity-40',
      )}
      aria-label={
        ariaLabel ?? label ??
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
      {(plainSend || winterOpen || starPose !== 'closed') && (starPose !== 'closed' ? (
        starPose !== 'away' && <i className="ws-star-click" data-spray={starPose === 'spraying' || undefined} data-restored={starPose === 'restored' || undefined} aria-hidden="true" />
      ) : (winterOpen || (!settling && !disabled)) && <WinterSendArt glyph={winterGlyph} />)}
      {label && <span className="relative text-[var(--send-btn-icon)]">{label}</span>}
      <span className={cn('relative grid h-4 w-4 place-items-center', label && 'hidden')} aria-hidden>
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
    </button>
  );
});
