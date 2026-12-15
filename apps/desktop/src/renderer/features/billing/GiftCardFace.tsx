import { useState } from 'react';
import type { GiftCardFaceStyle } from '@cindy/maker-shared/gift-card';
import {
  GIFT_CARD_VIEW_BOX,
  bundledGiftCardAmountLayout,
  giftCardAmountArtForLayout,
  giftCardAmountLabel,
  type GiftCardAmountLayout,
} from '@cindy/maker-shared/gift-card-amount';

import bellFace from '@/assets/gift-cards/bell.webp';
import catFace from '@/assets/gift-cards/cat.webp';
import cindyFace from '@/assets/gift-cards/cindy.webp';
import leapFace from '@/assets/gift-cards/leap.webp';
import { cn } from '@/lib/utils';

const BUNDLED_FACES: Record<string, string> = {
  cindy: cindyFace,
  cat: catFace,
  bell: bellFace,
  leap: leapFace,
};
const DEFAULT_FACE = 'cindy';

interface GiftCardFaceProps {
  faceCode: string;
  face?: GiftCardFaceStyle | null;
  amount?: string;
  currency?: string;
  label?: string;
  className?: string;
}

function bundledFace(faceCode: string): { image: string; layout: GiftCardAmountLayout } {
  const code = Object.hasOwn(BUNDLED_FACES, faceCode) ? faceCode : DEFAULT_FACE;
  return { image: BUNDLED_FACES[code], layout: bundledGiftCardAmountLayout(code)! };
}

function serverFace(faceCode: string, face: GiftCardFaceStyle | null | undefined) {
  return face && face.code === faceCode ? face : null;
}

export function giftCardFaceShowsAmount(
  faceCode: string,
  amount: string,
  currency: string,
  face?: GiftCardFaceStyle | null,
) {
  const label = giftCardAmountLabel(amount, currency);
  const layout = serverFace(faceCode, face)?.amount ?? bundledFace(faceCode).layout;
  return Boolean(label && giftCardAmountArtForLayout(layout, label));
}

export function GiftCardFace({ faceCode, face, amount, currency, label, className }: GiftCardFaceProps) {
  const remote = serverFace(faceCode, face);
  const [image, setImage] = useState<{ url: string; state: 'loaded' | 'failed' } | null>(null);
  const remoteState = remote ? (image?.url === remote.imageUrl ? image.state : 'loading') : 'failed';
  const fallback = bundledFace(faceCode);
  const showFallback =
    remoteState === 'failed' || (remoteState === 'loading' && Object.hasOwn(BUNDLED_FACES, faceCode));
  const layout = remoteState === 'loaded' ? remote!.amount : showFallback ? fallback.layout : null;
  const amountLabel = amount && currency ? giftCardAmountLabel(amount, currency) : null;
  const art = amountLabel && layout ? giftCardAmountArtForLayout(layout, amountLabel) : null;
  return (
    <div
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-gift-card-face={remoteState === 'loaded' ? remote!.code : showFallback ? 'bundled' : 'loading'}
      className={cn(
        'relative aspect-[1200/757] w-full select-none overflow-hidden rounded-xl border border-[var(--border-default)]',
        !showFallback && remoteState !== 'loaded' && 'bg-[var(--surface-hover)]',
        className,
      )}
    >
      {showFallback && (
        <img src={fallback.image} alt="" draggable={false} className="absolute inset-0 block size-full object-cover" />
      )}
      {remote && remoteState !== 'failed' && (
        <img
          src={remote.imageUrl}
          alt=""
          draggable={false}
          referrerPolicy="no-referrer"
          onLoad={() => setImage({ url: remote.imageUrl, state: 'loaded' })}
          onError={() => setImage({ url: remote.imageUrl, state: 'failed' })}
          className={cn('absolute inset-0 block size-full object-cover', remoteState !== 'loaded' && 'opacity-0')}
        />
      )}
      {art && (
        <svg
          viewBox={GIFT_CARD_VIEW_BOX}
          aria-hidden="true"
          data-gift-card-amount={amountLabel}
          className="absolute inset-0 size-full"
        >
          <g transform={art.transform} fill={art.fill}>
            {art.glyphs.map((glyph, index) => (
              <path key={index} d={glyph.d} transform={`translate(${glyph.x} 0)`} />
            ))}
          </g>
        </svg>
      )}
    </div>
  );
}
