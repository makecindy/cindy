import { forwardRef, useId } from 'react';
import type { LucideIcon, LucideProps } from 'lucide-react';

import { cn } from '@/lib/utils';

/**
 * 三层等高扁圆柱数据库图标（纯线性零填色、轻盈透气的比例）。
 * ---------------------------------------------------------------------------
 * 严格拆分为上 / 中 / 下三个完整等高闭口扁圆柱（rx=8.5, ry=2.2, 壁高 5）：
 *   - 略扁的椭圆弧与轻盈线宽为三层留出清晰内部留白，与同栏图标视觉重量一致；
 *   - 通过动态 SVG <mask> 实现逐帧同步的前后遮挡，悬停时底层稳固不动，
 *     上方两层依次轻盈向上跃起并优雅回落，灵动克制。
 */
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
    const maskTier2Id = `${uid}-db-mask-2`;
    const maskTier3Id = `${uid}-db-mask-3`;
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
          {/* 中层遮罩：被上层完整圆柱（db-tier-1）实心轮廓实时遮挡 */}
          <mask
            id={maskTier2Id}
            maskUnits="userSpaceOnUse"
            x={-8}
            y={-8}
            width={40}
            height={40}
          >
            <rect x={-8} y={-8} width={40} height={40} fill="white" stroke="none" />
            <g className="db-tier db-tier-1">
              <path
                d="M3.5 4.5A8.5 2.2 0 0 1 20.5 4.5V9.5A8.5 2.2 0 0 1 3.5 9.5Z"
                fill="black"
                stroke="none"
              />
            </g>
          </mask>

          {/* 下层遮罩：被中层（db-tier-2）与上层（db-tier-1）完整圆柱轮廓实时遮挡 */}
          <mask
            id={maskTier3Id}
            maskUnits="userSpaceOnUse"
            x={-8}
            y={-8}
            width={40}
            height={40}
          >
            <rect x={-8} y={-8} width={40} height={40} fill="white" stroke="none" />
            <g className="db-tier db-tier-2">
              <path
                d="M3.5 9.5A8.5 2.2 0 0 1 20.5 9.5V14.5A8.5 2.2 0 0 1 3.5 14.5Z"
                fill="black"
                stroke="none"
              />
            </g>
            <g className="db-tier db-tier-1">
              <path
                d="M3.5 4.5A8.5 2.2 0 0 1 20.5 4.5V9.5A8.5 2.2 0 0 1 3.5 9.5Z"
                fill="black"
                stroke="none"
              />
            </g>
          </mask>
        </defs>

        {/* 下层完整圆柱（y=14.5..19.5） */}
        <g mask={`url(#${maskTier3Id})`}>
          <g className="db-tier db-tier-3">
            <ellipse className="db-inner-rim" cx={12} cy={14.5} rx={8.5} ry={2.2} opacity={0} />
            <path d="M3.5 14.5V19.5A8.5 2.2 0 0 0 20.5 19.5V14.5" />
          </g>
        </g>

        {/* 中层完整圆柱（y=9.5..14.5） */}
        <g mask={`url(#${maskTier2Id})`}>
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
