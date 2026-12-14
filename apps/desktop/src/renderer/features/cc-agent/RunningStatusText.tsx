import { InkStatusText } from './InkStatusText';
import { useMemo, type CSSProperties, type ReactNode } from 'react';

import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';
import {
  useMatrixColorPreference,
  useSparkleColorPreference,
  type RunningIndicatorStyle,
} from '@/hooks/useRunningIndicatorPreference';
import { resolveAccentColor } from './lib/runningIndicatorPalette';

export type RunningTextState = 'active' | 'done';

export function runningTextClass(style: RunningIndicatorStyle, state: RunningTextState): string | undefined {
  if (style === 'orb') return state === 'active' ? 'status-text-sweep' : 'text-[var(--text-primary)]';
  if (style === 'matrix') return 'text-[var(--status-bar-accent)]';
  if (style === 'cat') return 'status-text-cat';
  return undefined;
}

export function useIndicatorAccent(style: RunningIndicatorStyle): CSSProperties | undefined {
  const isDark = useIsDarkMode();
  const { color: sparkleColor } = useSparkleColorPreference();
  const { color: matrixColor } = useMatrixColorPreference();
  return useMemo(() => {
    const choice = style === 'sparkle' ? sparkleColor : style === 'matrix' ? matrixColor : null;
    const accent = choice ? resolveAccentColor(choice, isDark) : null;
    return accent ? ({ '--status-bar-accent': accent } as CSSProperties) : undefined;
  }, [style, sparkleColor, matrixColor, isDark]);
}

export function RunningText({
  style,
  state,
  text,
  still = false,
}: {
  style: RunningIndicatorStyle;
  state: RunningTextState | null;
  text: string;
  still?: boolean;
}): ReactNode {
  if (style === 'ink' && state) return <InkStatusText text={text} still={still} done={state === 'done'} />;
  if (style === 'orb' && state === 'active') {
    return (
      <>
        {text}
        <span className="status-text-sweep-sheen" data-label={text} aria-hidden />
      </>
    );
  }
  const ellipsis = (style === 'cat' || style === 'matrix') && state === 'active' ? /(?:\.{3}|…)$/.exec(text) : null;
  if (!ellipsis) return text;
  return (
    <>
      {text.slice(0, ellipsis.index)}
      <span className="status-dots-hop" aria-hidden>
        <i>.</i>
        <i>.</i>
        <i>.</i>
      </span>
    </>
  );
}
