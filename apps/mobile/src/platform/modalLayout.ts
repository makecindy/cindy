import { keyboardControlRegion, windowDivision, type WindowGeometry } from './windowGeometry';

export function modalLayout(window: WindowGeometry, keyboardHeight = 0, minFoldContentWidth = 0) {
  let region = keyboardControlRegion(window, keyboardHeight);
  const floating = window.width >= 600 || window.width > window.height;
  const margin = floating ? 20 : 0;
  if (minFoldContentWidth > 0 && region.width - margin * 2 < minFoldContentWidth) {
    const split = windowDivision(window);
    if (split?.axis === 'vertical') {
      const alternative = keyboardControlRegion({
        ...window,
        insets: { ...window.insets, right: window.width - split.first.x - split.first.width },
      }, keyboardHeight);
      if (alternative.width > Math.max(region.width, margin * 2) && alternative.height > margin * 2
        && alternative.height >= Math.min(region.height, 140)) region = alternative;
    }
  }
  if (!floating) return { floating, region };
  const width = Math.min(560, Math.max(0, region.width - margin * 2));
  const height = Math.min(640, Math.max(0, region.height - margin * 2));
  return { floating, region: {
    x: region.x + (region.width - width) / 2,
    y: region.y + (region.height - height) / 2,
    width, height,
  } };
}
