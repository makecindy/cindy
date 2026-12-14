import { controlRegion, windowDivision, type WindowGeometry } from '@/platform/windowGeometry';

export function foldDesktopRegion(g: WindowGeometry) {
  if (g.width >= g.height) return null;
  const split = windowDivision(g);
  return split?.axis === 'horizontal' && split.first.width >= 160 && split.second.width >= 160
    && split.first.height >= 160 && split.second.height >= 160 ? split : null;
}

export function foldDesktopHardware(g: WindowGeometry) {
  const split = foldDesktopRegion(g);
  const seam = split
    ? (split.first.y + split.first.height + split.second.y) / 2
    : 0;
  return {
    media: { x: 0, y: 0, width: g.width, height: seam },
    controls: { x: 0, y: seam, width: g.width, height: g.height - seam },
  };
}

export function foldDesktopLayout(g: WindowGeometry, keyboardBottom: number, panelHeight: number, keyboard: boolean) {
  const split = foldDesktopRegion(g);
  if (!split) return null;
  const bottom = g.height - Math.max(0, keyboardBottom);
  let controls = controlRegion(g);
  controls = { ...controls, height: Math.max(0, Math.min(controls.height, bottom - controls.y)) };
  const panel = keyboard ? Math.min(Math.max(0, panelHeight), controls.height) : 0;
  const panelTop = controls.y + controls.height - panel;
  const overlappingColumns = controls.x < split.first.x + split.first.width && controls.x + controls.width > split.first.x;
  const mediaBottom = keyboard && overlappingColumns ? Math.min(bottom, panelTop) : bottom;
  const media = { ...split.first, height: Math.max(1, Math.min(split.first.height, mediaBottom - split.first.y)) };
  return { media, controls };
}

export function foldDesktopPanelBounds(g: WindowGeometry, landscape: boolean, toolbar: { width: number; height: number }) {
  const split = windowDivision(g);
  if (!split) return;
  const { first, second } = split;
  if (split.axis === 'vertical') {
    const edge = g.width - (landscape ? toolbar.width : g.insets.right);
    const rightEnd = Math.min(edge, second.x + second.width);
    const rightWidth = rightEnd - second.x;
    const leftEnd = Math.min(edge, first.x + first.width);
    const leftWidth = leftEnd - first.x;
    const useLeft = rightWidth < 280 && leftWidth > rightWidth;
    const right = edge - (useLeft ? leftEnd : rightEnd);
    const width = Math.max(0, useLeft ? leftWidth : rightWidth);
    return landscape
      ? { right, minWidth: Math.min(280, width), maxWidth: Math.min(360, width) }
      : { right, left: (useLeft ? first.x : second.x) - first.x };
  }

  const edge = g.height - (landscape ? 0 : toolbar.height);
  const bottomEnd = foldDesktopRegion(g)
    ? second.y + second.height - toolbar.height
    : Math.min(edge, second.y + second.height);
  const topEnd = Math.min(edge, first.y + first.height);
  const useTop = bottomEnd - second.y < 160 && topEnd - first.y > bottomEnd - second.y;
  const top = useTop ? first.y : second.y;
  const end = useTop ? topEnd : bottomEnd;
  const bottom = edge - end;
  return landscape ? { top, bottom } : { maxHeight: Math.max(0, end - top), bottom };
}
