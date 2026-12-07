import { forwardRef, useId, type CSSProperties } from 'react';
import type { LucideIcon, LucideProps } from 'lucide-react';

import { cn } from '@/lib/utils';

export const FolderOpenMotionIcon: LucideIcon = forwardRef<SVGSVGElement, LucideProps>(
  function FolderOpenMotionIcon(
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
          <path
            className="folder-back"
            d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"
          />
        </g>

        <path
          className="folder-front"
          d="M4.6 20H18a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2H4.6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2Z"
          opacity={0}
        />
      </svg>
    );
  },
);
