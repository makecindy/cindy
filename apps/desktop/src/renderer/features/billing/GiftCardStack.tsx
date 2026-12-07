import type { GiftCardFaceStyle } from '@cindy/maker-shared/gift-card';

import { cn } from '@/lib/utils';

import { GiftCardFace } from './GiftCardFace';

interface GiftCardStackProps {
  faceCode: string;
  face?: GiftCardFaceStyle | null;
  amount: string;
  currency: string;
  count: number;
  label: string;
  className?: string;
}

export function GiftCardStack({ faceCode, face, amount, currency, count, label, className }: GiftCardStackProps) {
  const stacked = count > 1;
  return (
    <div className={cn('relative', stacked && 'pb-3', className)}>
      {stacked && (
        <div aria-hidden="true" className="absolute inset-x-[6%] bottom-0">
          <GiftCardFace faceCode={faceCode} face={face} amount={amount} currency={currency} />
        </div>
      )}
      <div className="relative">
        <GiftCardFace faceCode={faceCode} face={face} amount={amount} currency={currency} label={label} />
      </div>
    </div>
  );
}
