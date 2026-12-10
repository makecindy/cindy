import type { Rectangle } from 'electron';

export const TRAY_CARD_GAP = 4;

export function placeTrayCard({ anchor, area, width, height }: {
  anchor: Rectangle; area: Rectangle; width: number; height: number;
}): Rectangle {
  const clamp = (n: number, start: number, end: number) => Math.max(start, Math.min(n, end));
  const centreX = anchor.x + anchor.width / 2;
  const below = anchor.y + anchor.height / 2 < area.y + area.height / 2;
  return {
    x: Math.round(clamp(centreX - width / 2, area.x, area.x + area.width - width)),
    y: Math.round(clamp(below ? anchor.y + anchor.height + TRAY_CARD_GAP : anchor.y - height - TRAY_CARD_GAP,
      area.y, area.y + area.height - height)),
    width, height,
  };
}
