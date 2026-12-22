import { useEffect, useState, type CSSProperties } from 'react';
import cindyPortrait from '@/assets/bot-presets/cindy.png';
import gallery from '../../../../../resources/teammate-portrait-gallery.png';

export const BOT_PORTRAIT_COUNT = 26;
export const PORTRAIT_GALLERY_COLUMNS = 5;
export const PORTRAIT_EXPORT_SIZE = 256;

function assertPortraitIndex(index: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= BOT_PORTRAIT_COUNT) {
    throw new Error('Unknown portrait');
  }
}

export async function galleryPortrait(index: number): Promise<string> {
  assertPortraitIndex(index);
  const image = new Image();
  image.src = index === 0 ? cindyPortrait : gallery;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = PORTRAIT_EXPORT_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Portrait unavailable');
  const cell = index - 1;
  ctx.drawImage(
    image,
    index === 0 ? 0 : ((cell % PORTRAIT_GALLERY_COLUMNS) * image.width) / PORTRAIT_GALLERY_COLUMNS,
    index === 0 ? 0 : (Math.floor(cell / PORTRAIT_GALLERY_COLUMNS) * image.height) / PORTRAIT_GALLERY_COLUMNS,
    index === 0 ? image.width : image.width / PORTRAIT_GALLERY_COLUMNS,
    index === 0 ? image.height : image.height / PORTRAIT_GALLERY_COLUMNS,
    0,
    0,
    PORTRAIT_EXPORT_SIZE,
    PORTRAIT_EXPORT_SIZE,
  );
  return canvas.toDataURL('image/png');
}

export function portraitTileStyle(index: number): CSSProperties {
  assertPortraitIndex(index);
  if (index === 0) {
    return { backgroundImage: `url(${cindyPortrait})`, backgroundSize: 'cover', backgroundPosition: 'center' };
  }
  const cell = index - 1;
  const step = 100 / (PORTRAIT_GALLERY_COLUMNS - 1);
  return {
    backgroundImage: `url(${gallery})`,
    backgroundSize: `${PORTRAIT_GALLERY_COLUMNS * 100}% ${PORTRAIT_GALLERY_COLUMNS * 100}%`,
    backgroundPosition: `${(cell % PORTRAIT_GALLERY_COLUMNS) * step}% ${Math.floor(cell / PORTRAIT_GALLERY_COLUMNS) * step}%`,
  };
}

const portraitArt = new Map<number, Promise<string | null>>();
const settledPortraitArt = new Map<number, string | null>();

function loadPortraitArt(index: number): Promise<string | null> {
  const known = portraitArt.get(index);
  if (known) return known;
  const pending = (index === 0 ? Promise.resolve(cindyPortrait) : galleryPortrait(index))
    .catch(() => null)
    .then((art) => {
      if (art === null) {
        // Drop failed results so a later remount can retry the gallery decode.
        portraitArt.delete(index);
        settledPortraitArt.delete(index);
      } else {
        settledPortraitArt.set(index, art);
      }
      return art;
    });
  portraitArt.set(index, pending);
  return pending;
}

export function useCompanionPortraitArt(index: number | null): string | null {
  const [art, setArt] = useState<string | null>(() => (index === null ? null : (settledPortraitArt.get(index) ?? null)));
  useEffect(() => {
    if (index === null) {
      setArt(null);
      return;
    }
    let active = true;
    setArt(settledPortraitArt.get(index) ?? null);
    void loadPortraitArt(index).then((next) => {
      if (active) setArt(next);
    });
    return () => {
      active = false;
    };
  }, [index]);
  return art;
}

export function resetCompanionPortraitArtForTests(): void {
  portraitArt.clear();
  settledPortraitArt.clear();
}
