import { forwardRef, useId, type CSSProperties } from 'react';
import type { LucideIcon, LucideProps } from 'lucide-react';

import { cn } from '@/lib/utils';

/**
 * 悬停立体开盖的文件夹图标（静息态与原生 Lucide Folder 逐像素一致）。
 * ---------------------------------------------------------------------------
 * 静息与减弱动效态仅显示原始闭合外框（.folder-back），完全不改变原始形态；
 * 悬停时通过实时同步的 SVG <mask> 遮挡后壁，前盖沿底边轴线向前倾开成 3D 透视
 * 开口形态，随后平滑合拢归位，不滞留变形，纯单色零填色、明暗主题通配。
 * 遮罩只在动效播放期间挂上（sidebar-icon-motion.css 读取 --folder-front-mask）：
 * 静息时遮罩全白、不改变画面，不挂可省去每次重绘的离屏合成。
 */
export const FolderOpenMotionIcon: LucideIcon = forwardRef<SVGSVGElement, LucideProps>(
  function FolderOpenMotionIcon(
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
    const frontMaskId = `${uid}-folder-front-mask`;
    const numericSize = Number(size);
    const hasNumericSize = Number.isFinite(numericSize);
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
        className={cn('lucide lucide-folder lucide-folder-open-motion', className)}
        {...rest}
      >
        <defs>
          {/* 前盖实时遮罩：悬停开盖时遮住前盖内部及右下方后壁区域，保留右侧立体错层且整体尺寸前后几乎不变 */}
          <mask
            id={frontMaskId}
            maskUnits="userSpaceOnUse"
            x={-4}
            y={-4}
            width={34}
            height={32}
          >
            <rect x={-4} y={-4} width={34} height={32} fill="white" stroke="none" />
            <path
              className="folder-mask-cut"
              d="M4.6 20H25V9H20a2 2 0 0 0-2-2H4.6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2Z"
              fill="black"
              stroke="black"
              strokeWidth={1.3}
              opacity={0}
            />
          </mask>
        </defs>

        <g
          className="folder-back-layer"
          style={{ '--folder-front-mask': `url(#${frontMaskId})` } as CSSProperties}
        >
          {/* 原始闭合 Lucide Folder 外框（静息态 100% 原样；悬停时极轻微收 7% 留出右侧立体阶梯层差） */}
          <path
            className="folder-back"
            d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"
          />
        </g>

        {/* 前盖：静息不可见，悬停时沿底边铰链向前 3D 倾开，右侧清晰探出且整体总宽与闭合态基本持平 */}
        <path
          className="folder-front"
          d="M4.6 20H18a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2H4.6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2Z"
          opacity={0}
        />
      </svg>
    );
  },
);
