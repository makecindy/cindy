interface PiMarkProps {
  size?: number;
  className?: string;
  variant?: 'mono' | 'brand';
}

export function PiMark({ size = 14, className }: PiMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden
      data-ink-icon=""
    >
      <g
        fill="none"
        stroke="currentColor"
        strokeWidth={2.4}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M3.6 6.6h16.8" />
        <path d="M8.4 6.6v11.8" />
        <path d="M15.6 6.6v9.6c0 1.5.9 2.2 2.4 2.2" />
      </g>
    </svg>
  );
}
