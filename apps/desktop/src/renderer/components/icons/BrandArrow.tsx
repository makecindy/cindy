import { BRAND_ARROW_PATH } from '@cindy/model-providers/branding';

interface BrandArrowProps {
  size?: number;
  className?: string;
}

export function BrandArrow({ size = 12, className }: BrandArrowProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden
    >
      <path d={BRAND_ARROW_PATH} fill="currentColor" />
    </svg>
  );
}
