import { Badge } from '@/components/ui/badge';

export interface UnifiedRowPriceDisplay {
  kind: 'free' | 'tier';
  tier?: 1 | 2 | 3;
  symbol?: string;
  paidPct?: number;
  discountPct?: number;
  title?: string;
}

export function PriceTierMarks({
  priceDisplay,
  symbol,
  tier,
  litOf,
  formatClipPct,
  exposeLit,
}: {
  priceDisplay: UnifiedRowPriceDisplay;
  symbol: string;
  tier: 1 | 2 | 3;
  litOf: (paidPct: number, tier: 1 | 2 | 3) => number;
  formatClipPct: (pct: number) => string;
  exposeLit: boolean;
}) {
  const marks = symbol.repeat(tier);
  const { paidPct, discountPct } = priceDisplay;
  return (
    <span
      data-price-tier
      className="flex shrink-0 items-center gap-1"
      {...(priceDisplay.title ? { title: priceDisplay.title } : {})}
    >
      {paidPct !== undefined && discountPct !== undefined ? (
        (() => {
          const lit = litOf(paidPct, tier);
          return (
            <>
              <span
                aria-hidden
                className="relative inline-block text-11 font-semibold leading-none tracking-[0.5px]"
              >
                <span className="invisible">{marks}</span>
                <span className="absolute inset-0 text-[var(--text-disabled)]">
                  {marks}
                </span>
                <span
                  {...(exposeLit ? { 'data-price-lit': lit.toFixed(2) } : {})}
                  className="absolute inset-0"
                  style={{
                    color: 'var(--text-secondary)',
                    clipPath: `inset(0 ${formatClipPct(100 - (lit / tier) * 100)}% 0 0)`,
                  }}
                >
                  {marks}
                </span>
              </span>
              <Badge
                data-discount-badge
                size="xs"
              >
                {`↓${discountPct}%`}
              </Badge>
            </>
          );
        })()
      ) : (
        <span
          className="text-11 font-semibold leading-none tracking-[0.5px]"
          style={{ color: 'var(--text-secondary)' }}
        >
          {marks}
        </span>
      )}
    </span>
  );
}

export const litWholeMarks = (paidPct: number, tier: 1 | 2 | 3): number =>
  Math.min(tier, Math.max(1, Math.round((paidPct / 100) * tier)));

export const litFractionalMarks = (paidPct: number, tier: 1 | 2 | 3): number =>
  Math.min(tier, Math.max(0.5, (paidPct / 100) * tier));

export function PriceFreeBadge({ label }: { label: string }) {
  return (
    <Badge size="xs" data-price-free>
      {label}
    </Badge>
  );
}
