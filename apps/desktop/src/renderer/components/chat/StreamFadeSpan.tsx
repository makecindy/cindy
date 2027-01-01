import type {
  AnimationEvent as ReactAnimationEvent,
  ComponentPropsWithoutRef,
  CSSProperties,
} from 'react';
import { useCallback } from 'react';
import type { Element } from 'hast';

import {
  isWordFadeSettled,
  markWordFadeSettled,
  scheduleWordFadeSegment,
  type WordFadeState,
} from './rehypeStreamWordFade';

interface StreamFadeSpanProps extends ComponentPropsWithoutRef<'span'> {
  node?: Element;
  wordFadeState: WordFadeState | null;
}

interface StreamFadeListItemProps extends ComponentPropsWithoutRef<'li'> {
  node?: Element;
  wordFadeState: WordFadeState | null;
}

function readWordFadeKey(node?: Element): string | undefined {
  const rawWordFadeKey = node?.properties?.dataWfKey;
  return typeof rawWordFadeKey === 'string' ? rawWordFadeKey : undefined;
}

const WORD_FADE_ANIMATIONS = new Set(['stream-word-in', 'stream-code-in']);

function removeStreamWordClass(className?: string): string | undefined {
  if (!className) return className;
  const next = className
    .split(/\s+/)
    .filter((name) => name && name !== 'stream-word' && name !== 'stream-word-code')
    .join(' ');
  return next || undefined;
}

function withoutWordFadeDelay(style: CSSProperties | undefined, key?: string): CSSProperties | undefined {
  if (!key || !style) return style;
  const { ['--wf-delay']: _delay, ...rest } = style as CSSProperties & { '--wf-delay'?: string };
  return Object.keys(rest).length > 0 ? rest : undefined;
}

export function StreamFadeSpan({
  children,
  node,
  onAnimationEnd,
  wordFadeState,
  ...props
}: StreamFadeSpanProps) {
  const wordFadeKey = readWordFadeKey(node);
  const settled = Boolean(
    wordFadeState && wordFadeKey && isWordFadeSettled(wordFadeState, wordFadeKey),
  );
  const attachSpan = useCallback(
    (element: HTMLSpanElement | null) => {
      if (element && wordFadeState && wordFadeKey && !settled) {
        scheduleWordFadeSegment(wordFadeState, wordFadeKey, element);
      }
    },
    [settled, wordFadeKey, wordFadeState],
  );
  const handleAnimationEnd = (event: ReactAnimationEvent<HTMLSpanElement>) => {
    onAnimationEnd?.(event);
    if (
      !wordFadeState ||
      !wordFadeKey ||
      event.target !== event.currentTarget ||
      !WORD_FADE_ANIMATIONS.has(event.animationName)
    ) {
      return;
    }
    markWordFadeSettled(wordFadeState, wordFadeKey);
    event.currentTarget.classList.remove('stream-word', 'stream-word-code');
  };

  return (
    <span
      key={wordFadeKey}
      ref={attachSpan}
      {...props}
      className={settled ? removeStreamWordClass(props.className) : props.className}
      style={withoutWordFadeDelay(props.style, wordFadeKey)}
      data-wf-key={wordFadeKey}
      onAnimationEnd={handleAnimationEnd}
    >
      {children}
    </span>
  );
}

export function StreamFadeListItem({
  children,
  node,
  onAnimationEnd,
  wordFadeState,
  ...props
}: StreamFadeListItemProps) {
  const wordFadeKey = readWordFadeKey(node);
  const settled = Boolean(
    wordFadeState && wordFadeKey && isWordFadeSettled(wordFadeState, wordFadeKey),
  );
  const attachListItem = useCallback(
    (element: HTMLLIElement | null) => {
      if (element && wordFadeState && wordFadeKey && !settled) {
        scheduleWordFadeSegment(wordFadeState, wordFadeKey, element);
      }
    },
    [settled, wordFadeKey, wordFadeState],
  );
  const handleAnimationEnd = (event: ReactAnimationEvent<HTMLLIElement>) => {
    onAnimationEnd?.(event);
    if (
      !wordFadeState ||
      !wordFadeKey ||
      event.target !== event.currentTarget ||
      event.animationName !== 'stream-marker-in'
    ) {
      return;
    }
    markWordFadeSettled(wordFadeState, wordFadeKey);
    event.currentTarget.removeAttribute('data-stream-marker');
  };
  const markerProps = props as typeof props & { 'data-stream-marker'?: boolean };

  return (
    <li
      ref={attachListItem}
      {...markerProps}
      data-stream-marker={settled ? undefined : markerProps['data-stream-marker']}
      style={withoutWordFadeDelay(props.style, wordFadeKey)}
      data-wf-key={wordFadeKey}
      onAnimationEnd={handleAnimationEnd}
    >
      {children}
    </li>
  );
}
