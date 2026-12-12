import { useId } from 'react';

import { CODEX_FLOWER_OUTLINE, CODEX_PROMPT_GLYPHS } from '../../../shared/brandMarkPaths';

interface CodexMarkProps {
  size?: number;
  className?: string;
  variant?: 'mono' | 'brand';
}

export function CodexMark({ size = 14, className, variant = 'mono' }: CodexMarkProps) {
  const gradientId = useId();
  const monoStrokeWidth = size <= 14 ? 2 : 1.6;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden
    >
      {variant === 'brand' ? (
        <>
          <path fill={`url(#${gradientId})`} d={`${CODEX_FLOWER_OUTLINE}m3.482 10.565a.637.637 0 0 0 0 1.272h3.636a.637.637 0 1 0 0-1.272zM8.462 9.23a.637.637 0 0 0-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 1 0 1.095.649l1.454-2.455a.64.64 0 0 0 .005-.64z`} />
          <defs>
            <linearGradient
              id={gradientId}
              x1="12"
              x2="12"
              y1="3"
              y2="21"
              gradientUnits="userSpaceOnUse"
            >
              <stop stopColor="#b1a7ff" />
              <stop offset=".5" stopColor="#7a9dff" />
              <stop offset="1" stopColor="#3941ff" />
            </linearGradient>
          </defs>
        </>
      ) : (
        <g transform="translate(12 12) scale(1.1) translate(-12 -12)">
          <path
            fill="none"
            stroke="currentColor"
            strokeWidth={monoStrokeWidth}
            strokeLinejoin="round"
            d={`${CODEX_FLOWER_OUTLINE}z`}
          />
          <path
            fill="currentColor"
            stroke="currentColor"
            strokeWidth="0.5"
            strokeLinejoin="round"
            d={CODEX_PROMPT_GLYPHS}
          />
        </g>
      )}
    </svg>
  );
}
