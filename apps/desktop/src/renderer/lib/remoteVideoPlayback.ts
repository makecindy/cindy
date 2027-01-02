export const FIRST_FRAME_TIMEOUT_MS = 8_000;

export function releaseMediaElement(el: HTMLMediaElement | null): void {
  if (!el || (!el.hasAttribute('src') && !el.srcObject)) return;
  try {
    el.pause();
  } catch {
  }
  if (el.srcObject) el.srcObject = null;
  el.removeAttribute('src');
  el.load();
}
