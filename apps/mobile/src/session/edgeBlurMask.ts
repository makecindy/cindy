import { spacing } from '@/theme/tokens';

export const EDGE_BLUR_FADE_INSIDE = spacing.xl;
export const EDGE_BLUR_FADE_OUTSIDE = spacing.lg;

const FADE_STOP_COUNT = 9;
const FADE_STOPS = Array.from({ length: FADE_STOP_COUNT }, (_, index) => {
  const t = index / (FADE_STOP_COUNT - 1);
  const opacity = 1 - t * t * (3 - 2 * t);
  return `rgba(0, 0, 0, ${opacity.toFixed(3)})`;
});

export interface EdgeBlurMask {
  height: number;
  colors: string[];
  startPoint: { x: number; y: number };
  endPoint: { x: number; y: number };
}

export function edgeBlurMask(chromeHeight: number, edge: 'top' | 'bottom', fadeInside: number = EDGE_BLUR_FADE_INSIDE): EdgeBlurMask {
  const height = chromeHeight + EDGE_BLUR_FADE_OUTSIDE;
  const fadeLength = Math.min(fadeInside, chromeHeight / 2) + EDGE_BLUR_FADE_OUTSIDE;
  const fadeFraction = fadeLength / height;
  return edge === 'top'
    ? {
      height,
      colors: FADE_STOPS,
      startPoint: { x: 0.5, y: 1 - fadeFraction },
      endPoint: { x: 0.5, y: 1 },
    }
    : {
      height,
      colors: [...FADE_STOPS].reverse(),
      startPoint: { x: 0.5, y: 0 },
      endPoint: { x: 0.5, y: fadeFraction },
    };
}

export const HEADER_BLUR_FADE_OUTSIDE = spacing.xl;
export const HEADER_BLUR_LAYER_INTENSITY = 32;
const HEADER_BLUR_LAYER_REACH = [1 / 3, 2 / 3, 1] as const;

export function headerBlurLayers(chromeHeight: number, fadeInside: number = EDGE_BLUR_FADE_INSIDE): EdgeBlurMask[] {
  const height = chromeHeight + HEADER_BLUR_FADE_OUTSIDE;
  const fadeLength = Math.min(fadeInside, chromeHeight / 2) + HEADER_BLUR_FADE_OUTSIDE;
  const start = 1 - fadeLength / height;
  return HEADER_BLUR_LAYER_REACH.map((reach) => ({
    height,
    colors: FADE_STOPS,
    startPoint: { x: 0.5, y: start },
    endPoint: { x: 0.5, y: start + reach * fadeLength / height },
  }));
}
