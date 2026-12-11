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
      ref={ref}
      type="button"
      disabled={disabled}
      data-theme-send-kind={action}
      data-theme-decor={currentAction === 'send' ? 'sendButton' : undefined}
      data-send-action={currentAction}
      data-companion={companionVoice ? 'true' : undefined}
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
            data-theme-send-face=""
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
