import type { ReactNode } from 'react';

/** lucide Sparkle 的主星(24 单位画布)：细长直臂、小圆腰。 */
const STAR_PATH =
  'M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962'
  + 'L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0'
  + 'L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964'
  + 'L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z';

/**
 * 线宽按屏幕 px 定，再按角标边长换算进 24 单位画布，角标变大时线不跟着变粗。
 * 再粗，镂空会在 9px 的角标里糊成实心；再细，1× 屏上会发灰。
 */
const STAR_LINE = 0.6;

const round = (value: number) => Math.round(value * 1000) / 1000;

/**
 * 「这一格是合并了几个供应商的路由」的标识：品牌图形右上角外侧叠一颗细线空心四角星。
 * 只画主星：试过在右侧再加两颗细小星，用户看过对照后决定不要(设计决策史 2026-12-04)。
 * 不画实心星：Google Gemini 的品牌图形本身是一颗实心四角星，实心角标叠在旁边像第二个 Gemini。
 * 与 RemoteSourceMark(右上角的信号波纹 = 在另一台电脑上)同一个位置、同一种读法，两者不同时出现：
 * 合并后的条目列在任务所在电脑的目录里，它的成员在哪里由路由决定。
 * 父级不能裁剪溢出；颜色跟随 currentColor。
 */
export function RouteSourceMark({ markSize = 16, compact = false, className, children }: {
  /** children 的原生边长，px；决定角标大小。 */
  markSize?: number;
  /** 24px Worker pills may use an 8px mark; all other surfaces keep the 9px floor. */
  compact?: boolean;
  className?: string;
  /** 品牌图形(ProviderMark 等，不要带外边距)。 */
  children: ReactNode;
}) {
  // 空心星比同一位置的实心星大 1px 才看得出镂空。多出的 1px 只向上、向左长：右缘不动，
  // 不会更靠近右侧紧挨着的名称。
  const anchor = Math.max(compact ? 7 : 8, Math.round(markSize * 0.56));
  const size = anchor + 1;
  const unit = 24 / size;
  return (
    <span aria-hidden data-route-source-mark className={className ? `relative inline-flex shrink-0 ${className}` : 'relative inline-flex shrink-0'}>
      {children}
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        className="pointer-events-none absolute"
        style={{ right: -Math.round(anchor * 0.65), top: -(Math.round(anchor * 0.45) + 1) }}
      >
        <path d={STAR_PATH} strokeWidth={round(STAR_LINE * unit)} strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}
