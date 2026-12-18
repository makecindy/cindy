import type { MobileVoiceHistoryViewport, MobileVoiceOverlayRect } from './mobileVoiceOverlayStore';

function valid(rect: MobileVoiceOverlayRect): boolean {
  return [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width > 0 && rect.height > 0;
}

export function voiceHistoryTouchShields(
  root: MobileVoiceOverlayRect | null,
  viewport: MobileVoiceHistoryViewport | null,
  windowWidth: number,
  windowHeight: number,
  controlsHeight: number,
): MobileVoiceOverlayRect[] | null {
  if (!root || !viewport || !valid(root) || !valid(viewport.frame) || !Number.isFinite(controlsHeight) || controlsHeight <= 0
    || !Number.isFinite(windowWidth) || !Number.isFinite(windowHeight)
    || Math.abs(viewport.windowWidth - windowWidth) >= 1 || Math.abs(viewport.windowHeight - windowHeight) >= 1) return null;
  const x = Math.max(0, viewport.frame.x - root.x);
  const y = Math.max(0, viewport.frame.y - root.y, viewport.topInset);
  const right = Math.min(root.width, viewport.frame.x + viewport.frame.width - root.x);
  const bottom = Math.min(root.height - Math.max(controlsHeight, viewport.bottomInset), viewport.frame.y + viewport.frame.height - root.y);
  if (right <= x || bottom <= y) return null;
  return [
    { x: 0, y: 0, width: root.width, height: y },
    { x: 0, y: bottom, width: root.width, height: root.height - bottom },
    { x: 0, y, width: x, height: bottom - y },
    { x: right, y, width: root.width - right, height: bottom - y },
  ].filter(valid);
}
