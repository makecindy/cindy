import { forwardRef, useId } from 'react';
import type { LucideIcon, LucideProps } from 'lucide-react';

import { cn } from '@/lib/utils';

/**
 * 三层等高扁圆柱数据库图标（纯线性零填色、轻盈透气的比例）。
 * ---------------------------------------------------------------------------
 * 严格拆分为上 / 中 / 下三个完整等高闭口扁圆柱（rx=8.5, ry=2.2, 壁高 5）：
 *   - 略扁的椭圆弧与轻盈线宽为三层留出清晰内部留白，与同栏图标视觉重量一致；
 *   - 通过随层同步移动的 SVG <clipPath> 几何裁剪实现前后遮挡，悬停时底层稳固不动，
 *     上方两层依次轻盈向上跃起并优雅回落，灵动克制。
 */
/** 裁剪外框，与图标画布余量一致；层跃起后仍完整覆盖下方内容。 */
const CLIP_BOUNDS = 'M-8 -8H32V32H-8Z';
/** 上层 / 中层圆柱的实心轮廓：落在轮廓内的下层线条被遮住。 */
const TIER_1_SILHOUETTE = 'M3.5 4.5A8.5 2.2 0 0 1 20.5 4.5V9.5A8.5 2.2 0 0 1 3.5 9.5Z';
const TIER_2_SILHOUETTE = 'M3.5 9.5A8.5 2.2 0 0 1 20.5 9.5V14.5A8.5 2.2 0 0 1 3.5 14.5Z';

export const DatabaseStackIcon: LucideIcon = forwardRef<SVGSVGElement, LucideProps>(
  function DatabaseStackIcon(
    {
      size = 15,
      strokeWidth = 1.8,
      absoluteStrokeWidth,
      color = 'currentColor',
      className,
      style,
      'aria-hidden': ariaHidden = true,
      ...rest
    },
    ref,
  ) {
    const uid = useId();
    const clipTier1Id = `${uid}-db-clip-1`;
    const clipTier2Id = `${uid}-db-clip-2`;
    const numericSize = Number(size);
    const hasNumericSize = Number.isFinite(numericSize);
    // 上下各预留 6 单位画布余量（viewBox="0 -6 24 36"），并通过对称负 marginBlock 保持
    // 外部布局占位与 24×24 图标逐像素一致，避免 Chromium 合成层对向上跃起的顶层做 y=0 裁切。
    const expandedHeight = hasNumericSize ? numericSize * 1.5 : `calc(${size} * 1.5)`;
    const verticalBleed = hasNumericSize ? `${-numericSize * 0.25}px` : `calc(${size} * -0.25)`;
    const numericStroke = Number(strokeWidth);
    const baseStroke = absoluteStrokeWidth
      ? (numericStroke * 24) / (hasNumericSize ? numericSize : 24)
      : numericStroke;
    const lightStroke = Number((baseStroke * 0.92).toFixed(2));

    return (
      <svg
        ref={ref}
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={expandedHeight}
        viewBox="0 -6 24 36"
        fill="none"
        stroke={color}
        strokeWidth={lightStroke}
        strokeLinecap="round"
        strokeLinejoin="round"
        overflow="visible"
        aria-hidden={ariaHidden}
        className={cn('lucide lucide-database', className)}
        style={{ marginBlock: verticalBleed, overflow: 'visible', ...style }}
        {...rest}
      >
        <defs>
          {/* 遮挡用几何裁剪：大矩形减去上层圆柱的实心轮廓（evenodd 挖洞）。轮廓路径带
              db-tier-* 类，与对应层同步跃起；几何裁剪不像遮罩那样需要逐帧离屏合成。 */}
          <clipPath id={clipTier1Id}>
            <path className="db-tier db-tier-1" clipRule="evenodd" d={`${CLIP_BOUNDS} ${TIER_1_SILHOUETTE}`} />
          </clipPath>
          <clipPath id={clipTier2Id}>
            <path className="db-tier db-tier-2" clipRule="evenodd" d={`${CLIP_BOUNDS} ${TIER_2_SILHOUETTE}`} />
          </clipPath>
        </defs>

        {/* 下层完整圆柱（y=14.5..19.5）：同时被中层与上层轮廓遮挡（两层裁剪取交集） */}
        <g clipPath={`url(#${clipTier1Id})`}>
          <g clipPath={`url(#${clipTier2Id})`}>
            <g className="db-tier db-tier-3">
              <ellipse className="db-inner-rim" cx={12} cy={14.5} rx={8.5} ry={2.2} opacity={0} />
              <path d="M3.5 14.5V19.5A8.5 2.2 0 0 0 20.5 19.5V14.5" />
            </g>
          </g>
        </g>

        {/* 中层完整圆柱（y=9.5..14.5）：被上层轮廓遮挡 */}
        <g clipPath={`url(#${clipTier1Id})`}>
          <g className="db-tier db-tier-2">
            <ellipse className="db-inner-rim" cx={12} cy={9.5} rx={8.5} ry={2.2} opacity={0} />
            <path d="M3.5 9.5V14.5A8.5 2.2 0 0 0 20.5 14.5V9.5" />
          </g>
        </g>

        {/* 上层完整圆柱（y=4.5..9.5） */}
        <g className="db-tier db-tier-1">
          <ellipse cx={12} cy={4.5} rx={8.5} ry={2.2} />
          <path d="M3.5 4.5V9.5A8.5 2.2 0 0 0 20.5 9.5V4.5" />
        </g>
      </svg>
    );
  },
);
