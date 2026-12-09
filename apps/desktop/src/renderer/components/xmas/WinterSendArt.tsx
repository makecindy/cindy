import './winter-send.css';

import { WinterStarGift } from './WinterSendExtras';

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
