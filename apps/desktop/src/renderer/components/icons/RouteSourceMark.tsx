import type { ReactNode } from 'react';

/** lucide Sparkle 的主星(24 单位画布)：细长直臂、小圆腰。 */
const STAR_PATH =
  'M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962'
  + 'L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0'
  + 'L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964'
  + 'L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z';

/**
 * 线宽按屏幕 px 定，再按角标边长换算进 24 单位画布，角标变大时线不跟着变粗。
 * 主星再粗，镂空会在 9px 的角标里糊成实心；再细，1× 屏上会发灰。
 */
const STAR_LINE = 0.6;
const SPARK_LINE = 0.5;

/**
 * 右上、右下各一颗「+」小星，都落在角标自己的方框里：中心到角标右缘、到上(下)缘的距离与臂长，px。
 * 取 .25 / .75 是让 0.5px 的线在 2× 屏上正好占一行设备像素；1× 屏上它们淡成两个灰点，主星照常可读。
 * lucide Sparkles 的第二颗小星在左下，那里是品牌图形的右上角，会压在图形上，所以放到右下。
 */
const SPARKS = [
  { inset: 1.25, edge: 1.75, arm: 1.25, fromBottom: false },
  { inset: 1.25, edge: 2.25, arm: 0.75, fromBottom: true },
];

const round = (value: number) => Math.round(value * 1000) / 1000;

function sparksPath(unit: number): string {
  return SPARKS.map(({ inset, edge, arm, fromBottom }) => {
    const cx = 24 - inset * unit;
    const cy = fromBottom ? 24 - edge * unit : edge * unit;
    const reach = arm * unit;
    return `M${round(cx)} ${round(cy - reach)}V${round(cy + reach)}M${round(cx - reach)} ${round(cy)}H${round(cx + reach)}`;
  }).join('');
}

/**
 * 「这一格是合并了几个供应商的路由」的标识：品牌图形右上角外侧叠一枚缩小的智能路由图形——
 * 细线空心四角星，右侧带两颗细小星。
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
        <path d={sparksPath(unit)} strokeWidth={round(SPARK_LINE * unit)} />
      </svg>
    </span>
  );
}
