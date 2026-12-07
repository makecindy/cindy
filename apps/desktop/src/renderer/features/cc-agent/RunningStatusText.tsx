/**
 * RunningStatusText — 运行状态栏文字随「状态动画」样式的配色与动画(DESIGN.md §2 Orb / Pixel Cat
 * status palette)。运行状态栏与设置里的预览共用。
 *
 * - 闪光:文字与星星都取 --status-bar-accent;选了闪光颜色时 useIndicatorAccent 改写这个变量,
 *   呼吸(.status-bar-shimmer)与完成(.status-bar-done)自然跟着换色。
 * - 光球:运行中 65% 主文字色 + 主文字色扫光(.status-text-sweep);完成时实色主文字色。
 * - 点阵:文字与点同色(同样改写 --status-bar-accent),始终实色不扫光;运行中末尾省略号拆成三个依次
 *   小跳的点(与像素猫同一套 .status-dots-hop)。
 * - 像素猫:奶油琥珀(.status-text-cat);运行中末尾省略号拆成三个依次小跳的点。
 */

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

/** 闪光 / 点阵颜色:改写 --status-bar-accent 的 style;默认思考橙或其它样式时返回 undefined。 */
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

/**
 * 像素猫 / 点阵运行中的文字:末尾省略号拆成三个依次小跳的点(.status-dots-hop);
 * 光球运行中的文字:叠加 compositor-only 扫光层(.status-text-sweep-sheen),
 * 用 transform + mask-image 替代非合成层 background-position 动画,消除 60Hz 主线程重绘;
 * 其它情况原样显示。
 */
export function RunningText({
  style,
  state,
  text,
}: {
  style: RunningIndicatorStyle;
  state: RunningTextState | null;
  text: string;
}): ReactNode {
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
