import { forwardRef, useId, type CSSProperties } from 'react';
import type { LucideIcon, LucideProps } from 'lucide-react';

import { cn } from '@/lib/utils';

/**
 * 悬停分层跃起的数据库图标（静息态与原生 Lucide Database 逐像素一致）。
 * ---------------------------------------------------------------------------
 * 严格沿用原生 Lucide Database 的双层圆柱几何（rx=9, ry=3, 顶圆 cy=5, 中弧 y=12, 底弧 y=19）
 * 与原始线宽（默认 size=24, strokeWidth=2）：
 *   - 静息态与减弱动效态不挂裁剪且内部顶缘保持 opacity={0}，在侧栏、右侧栏页签、菜单等
 *     所有消费面与原生 Lucide Database 完全一致；
 *   - 动效播放期间（sidebar-icon-motion.css 读取 --db-tier-1-clip），上层圆柱沿垂直方向轻盈
 *     跃起并回落，同时通过随上层同步移动的 <clipPath> 几何裁剪自然露出下层圆柱顶缘，零离屏遮罩开销。
 */
/** 裁剪外框，与图标画布余量一致；上层跃起后仍完整覆盖下方内容。 */
const CLIP_BOUNDS = 'M-4 -8H28V30H-4Z';
/** 上层圆柱的实心轮廓（与 Lucide Database 上半圆柱 y=5..12 完全重合）：落在轮廓内的下层线条被遮住。 */
const TIER_1_SILHOUETTE = 'M3 5A9 3 0 0 1 21 5V12A9 3 0 0 1 3 12Z';

export const DatabaseStackIcon: LucideIcon = forwardRef<SVGSVGElement, LucideProps>(
  function DatabaseStackIcon(
    {
      size = 24,
      strokeWidth = 2,
      absoluteStrokeWidth,
      color = 'currentColor',
      className,
      'aria-hidden': ariaHidden = true,
      ...rest
    },
    ref,
  ) {
    const uid = useId();
    const clipTier1Id = `${uid}-db-clip-1`;
    const numericSize = Number(size);
    const hasNumericSize = Number.isFinite(numericSize) && numericSize > 0;
    const numericStroke = Number(strokeWidth);
    const computedStroke = absoluteStrokeWidth
      ? (numericStroke * 24) / (hasNumericSize ? numericSize : 24)
      : numericStroke;

    return (
      <svg
        ref={ref}
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke={color}
        strokeWidth={computedStroke}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden={ariaHidden}
        className={cn('lucide lucide-database', className)}
        {...rest}
      >
        <defs>
          {/* 遮挡用几何裁剪：大矩形减去上层圆柱实心轮廓（evenodd 挖洞），仅在播放期由 CSS 挂载。 */}
          <clipPath id={clipTier1Id}>
            <path className="db-tier db-tier-1" clipRule="evenodd" d={`${CLIP_BOUNDS} ${TIER_1_SILHOUETTE}`} />
          </clipPath>
        </defs>

        {/* 下层圆柱（y=12..19）：静息稳固不动，播放期挂载 --db-tier-1-clip 并在上层跃起时露出内顶缘 */}
        <g
          className="db-tier-2-layer"
          style={{ '--db-tier-1-clip': `url(#${clipTier1Id})` } as CSSProperties}
        >
          <g className="db-tier db-tier-2">
            <ellipse className="db-inner-rim" cx={12} cy={12} rx={9} ry={3} opacity={0} />
            <path d="M3 12V19A9 3 0 0 0 21 19V12" />
          </g>
        </g>

        {/* 上层圆柱（y=5..12）：与原生 Lucide Database 顶圆及中弧完全重合 */}
        <g className="db-tier db-tier-1">
          <ellipse cx={12} cy={5} rx={9} ry={3} />
          <path d="M3 5V12A9 3 0 0 0 21 12V5" />
        </g>
      </svg>
    );
  },
);
