import { forwardRef, useId } from 'react';
import type { LucideIcon, LucideProps } from 'lucide-react';

import { cn } from '@/lib/utils';

/**
 * 带山脊遮罩的日出图片图标（静息态与原生 Lucide Image 逐像素一致）。
 * ---------------------------------------------------------------------------
 * 用山脊以上的天空 <clipPath> 裁剪太阳 <circle className="image-sun">，
 * 并把山脊线条绘制在太阳之上：悬停时太阳自山后缓缓升至高空并轻落归位，
 * 全程零描边重叠、零变形，减弱动效态与静息态完全一致。
 */
export const ImageSunriseIcon: LucideIcon = forwardRef<SVGSVGElement, LucideProps>(
  function ImageSunriseIcon(
    {
      size = 15,
      strokeWidth = 1.8,
      absoluteStrokeWidth,
      color = 'currentColor',
      className,
      'aria-hidden': ariaHidden = true,
      ...rest
    },
    ref,
  ) {
    const uid = useId();
    const skyClipId = `${uid}-image-sky-clip`;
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
        className={cn('lucide lucide-image', className)}
        {...rest}
      >
        <defs>
          {/* 天空区域裁剪：严格位于画框内壁与山脊线之上，太阳自山后升起时自然被山体遮挡 */}
          <clipPath id={skyClipId}>
            <path d="M4 4H20V14L17.914 11.914A2 2 0 0 0 15.086 11.914L6.5 20.5H4Z" />
          </clipPath>
        </defs>
        <rect width={18} height={18} x={3} y={3} rx={2} ry={2} />
        <g clipPath={`url(#${skyClipId})`}>
          <circle className="image-sun" cx={9} cy={9} r={2} />
        </g>
        <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
      </svg>
    );
  },
);
