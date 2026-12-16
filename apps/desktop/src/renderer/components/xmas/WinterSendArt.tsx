import './winter-send.css';

import cookieSnapSprite from './assets/winter-cookie-snap.webp';
import giftSprite from './assets/winter-gift-layers.webp';
import sendSprite from './assets/winter-send-layers.webp';
import starGiftSprite from './assets/winter-star-gift.webp';
import { WinterStarGift } from './WinterSendExtras';

let warmSprites: HTMLImageElement[] | null = null;

export function warmWinterSendArt() {
  if (warmSprites || typeof Image === 'undefined') return;
  warmSprites = [sendSprite, giftSprite, starGiftSprite, cookieSnapSprite].map(src => {
    const img = new Image();
    img.decoding = 'async';
    img.src = src;
    img.decode?.().catch(() => undefined);
    return img;
  });
}

export const winterGlyphs = ['cookie', 'wreath', 'gift', 'star-gift'] as const;
export type WinterGlyph = (typeof winterGlyphs)[number];

export function WinterSendArt({ glyph }: { glyph: WinterGlyph }) {
  return (
    <span className="winter-send-art" data-winter-glyph={glyph} aria-hidden="true">
      {glyph === 'cookie' ? (
        <>
          <span className="ws-cookie">
            <span className="ws-cookie-head">
              <span className="ws-icing-eyes" />
            </span>
          </span>
          <i className="ws-snap-half ws-snap-left" />
          <i className="ws-snap-half ws-snap-right" />
        </>
      ) : glyph === 'wreath' ? (
        <span className="ws-wreath">
          <span className="ws-bow" />
        </span>
      ) : glyph === 'gift' ? (
        <span className="ws-gift">
          <span className="ws-gift-mouth" />
          <span className="ws-gift-lid" />
          {['pink', 'pearl', 'gold', 'blue', 'flower', 'parcel'].map(sweet => (
            <span key={sweet} className={`ws-sweet ws-${sweet}`} />
          ))}
          <span className="ws-gift-front" />
        </span>
      ) : (
        <WinterStarGift />
      )}
    </span>
  );
}
