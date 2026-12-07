import { forwardRef, useId, type CSSProperties } from 'react';
import type { LucideIcon, LucideProps } from 'lucide-react';

import { cn } from '@/lib/utils';

const CLIP_BOUNDS = 'M-4 -8H28V30H-4Z';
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
          <clipPath id={clipTier1Id}>
            <path className="db-tier db-tier-1" clipRule="evenodd" d={`${CLIP_BOUNDS} ${TIER_1_SILHOUETTE}`} />
          </clipPath>
        </defs>

        <g
          className="db-tier-2-layer"
          style={{ '--db-tier-1-clip': `url(#${clipTier1Id})` } as CSSProperties}
        >
          <g className="db-tier db-tier-2">
            <ellipse className="db-inner-rim" cx={12} cy={12} rx={9} ry={3} opacity={0} />
            <path d="M3 12V19A9 3 0 0 0 21 19V12" />
          </g>
        </g>

        <g className="db-tier db-tier-1">
          <ellipse cx={12} cy={5} rx={9} ry={3} />
          <path d="M3 5V12A9 3 0 0 0 21 12V5" />
        </g>
      </svg>
    );
  },
);
