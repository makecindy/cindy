import { forwardRef, useEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, AudioLines, Check, Clock } from 'lucide-react';

import { cn } from '@/lib/utils';
import { useActiveLimitedAppearance } from '@/hooks/useLimitedAppearancePreference';
import { WinterSendArt, winterGlyphs, type WinterGlyph } from '../xmas/WinterSendArt';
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
  const christmasActive = useActiveLimitedAppearance() === 'christmas';
  const [winterGlyph, setWinterGlyph] = useState<WinterGlyph>(winterGlyphs[0]);
  const nextGlyph = useRef(0);
  const [giftOpen, setGiftOpen] = useState(false);
  const giftInput = useRef<'hover' | 'keyboard' | 'touch'>('hover');
  useEffect(() => {
    if (!giftOpen) return;
    const close = () => setGiftOpen(false);
    const timer = giftInput.current === 'touch' ? window.setTimeout(close, 1660) : undefined;
    window.addEventListener('blur', close);
    return () => { window.clearTimeout(timer); window.removeEventListener('blur', close); };
  }, [giftOpen]);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  function setButtonNode(node: HTMLButtonElement | null) {
    buttonRef.current = node;
    const input = christmasActive && node ? claimStarGiftSlot(node) : null;
    if (input) startStarGift(input);
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  }
  const [cookieBroken, setCookieBroken] = useState(false);
  useEffect(() => {
    if (!cookieBroken) return;
    const close = () => setCookieBroken(false);
    const timer = giftInput.current === 'touch' ? window.setTimeout(close, COOKIE_SNAP_MS) : undefined;
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const el = buttonRef.current;
      if (!el) return close();
      const r = el.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX >= r.right || event.clientY < r.top || event.clientY >= r.bottom) {
        close();
      }
    };
    window.addEventListener('blur', close);
    document.addEventListener('pointermove', onPointerMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', close);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('blur', close);
      document.removeEventListener('pointermove', onPointerMove);
      document.documentElement.removeEventListener('pointerleave', close);
    };
  }, [cookieBroken]);
  const plainSend = christmasActive && action === 'send' && !isStreaming && !alternateGlyph && !highlighted;
  const eligible = plainSend && !disabled;
  const [wreathHeld, setWreathHeld] = useState(false);
  useEffect(() => {
    if (!christmasActive) {
      setGiftOpen(false);
      setCookieBroken(false);
      setWreathHeld(false);
      setStarPose('closed');
    }
  }, [christmasActive]);
  useEffect(() => {
    if (!wreathHeld) return;
    const close = () => setWreathHeld(false);
    const timer = giftInput.current === 'touch' ? window.setTimeout(close, WREATH_FALL_MS + WREATH_REST_MS) : undefined;
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const el = buttonRef.current;
      if (!el) return close();
      const r = el.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX >= r.right || event.clientY < r.top || event.clientY >= r.bottom) {
        close();
      }
    };
    window.addEventListener('blur', close);
    document.addEventListener('pointermove', onPointerMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', close);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('blur', close);
      document.removeEventListener('pointermove', onPointerMove);
      document.documentElement.removeEventListener('pointerleave', close);
    };
  }, [wreathHeld]);
  const [starPose, setStarPose] = useState<'closed' | 'opening' | 'spraying' | 'away' | 'restored'>('closed');
  const [wasEligible, setWasEligible] = useState(eligible);
  if (wasEligible !== eligible) setWasEligible(eligible);
  if (starPose !== 'closed' && (!plainSend || (!wasEligible && eligible))) {
    setStarPose('closed');
  }
  if (!plainSend && (giftOpen || cookieBroken || wreathHeld)) {
    setGiftOpen(false);
    setCookieBroken(false);
    setWreathHeld(false);
  }
  function startStarGift(input: StarGiftInput) {
    giftInput.current = input;
    setStarPose(input === 'hover' ? 'spraying' : 'opening');
  }
  function hideStarGift() {
    setStarPose(pose => pose === 'closed' || !plainSend ? 'closed' : 'away');
  }
  function chooseWinterGlyph() {
    if (!christmasActive) return;
    if (starPose !== 'closed') {
      if (starPose === 'away') setStarPose('restored');
      return;
    }
    if (!eligible || settling || giftOpen || cookieBroken || wreathHeld) return;
    setWinterGlyph(winterGlyphs[nextGlyph.current]!);
    nextGlyph.current = (nextGlyph.current + 1) % winterGlyphs.length;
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
      data-gift-open={giftOpen || undefined}
      data-cookie-broken={cookieBroken || undefined}
      data-wreath-held={wreathHeld || undefined}
      onPointerEnter={chooseWinterGlyph}
      onPointerLeave={event => {
        if (event.pointerType === 'touch') return;
        setGiftOpen(false);
        hideStarGift();
        setCookieBroken(false);
        setWreathHeld(false);
      }}
      onFocus={event => { if (event.currentTarget.matches(':focus-visible') && !event.currentTarget.matches(':hover')) chooseWinterGlyph(); }}
      data-companion={companionVoice ? 'true' : undefined}
      data-settling={settling ? 'true' : undefined}
      data-release={highlighted && !disabled && !isStreaming ? 'true' : undefined}
      data-send-alternate={showAlternate ? 'true' : undefined}
      onPointerDown={(event) => {
        giftInput.current = event.pointerType === 'touch' ? 'touch' : 'hover';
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
        if (giftInput.current === 'keyboard') {
          setGiftOpen(false);
          hideStarGift();
          setCookieBroken(false);
          setWreathHeld(false);
        }
        pressedAction.current = null;
      }}
      onClick={(event) => {
        const initialAction = pressedAction.current;
        pressedAction.current = null;
        if (initialAction !== null && initialAction !== currentAction) return;
        if (eligible && !settling) {
          if (winterGlyph === 'cookie' && !cookieBroken) {
            if (event.detail === 0) giftInput.current = 'keyboard';
            finishCookieSnapIfComposerReplaced(event.currentTarget, giftInput.current === 'hover');
            setCookieBroken(true);
          } else if (winterGlyph === 'wreath' && !wreathHeld) {
            if (event.detail === 0) giftInput.current = 'keyboard';
            if (playWinterWreathRibbons(event.currentTarget)) setWreathHeld(true);
          } else if (winterGlyph === 'gift' && !giftOpen) {
            if (event.detail === 0) giftInput.current = 'keyboard';
            finishGiftIfComposerReplaced(event.currentTarget, giftInput.current === 'hover');
            setGiftOpen(true);
          } else if (winterGlyph === 'star-gift' && starPose === 'closed') {
            if (event.detail === 0) giftInput.current = 'keyboard';
            rememberStarGiftSlot(event.currentTarget, giftInput.current);
            startStarGift(giftInput.current);
          }
        }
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
      {plainSend && (starPose !== 'closed' ? (
        starPose !== 'away' && <i className="ws-star-click" data-spray={starPose === 'spraying' || undefined} data-restored={starPose === 'restored' || undefined} aria-hidden="true" />
      ) : (giftOpen || cookieBroken || wreathHeld || (!settling && !disabled)) && <WinterSendArt glyph={winterGlyph} />)}
      <span className="relative grid h-4 w-4 place-items-center" aria-hidden>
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
