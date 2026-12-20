import { stat } from 'node:fs/promises';
import type { BrowserWindow, Rectangle, Screen } from 'electron';

type SmokeCall = (name: string, args: Record<string, unknown>) => Promise<{
  ok?: boolean;
  errorCode?: string;
  outcome?: unknown;
  data?: {
    pid?: number;
    window_id?: number;
    coordinate_frame?: string;
    window_bounds?: Rectangle;
    screenshot_width?: number;
    screenshot_height?: number;
    effect?: string;
    hint?: string;
  };
}>;

export async function verifyWindowDrag(
  window: BrowserWindow,
  target: { pid: number; window_id: number },
  call: SmokeCall,
  screen: Pick<Screen, 'dipToScreenRect' | 'getDisplayMatching'>,
  platform: NodeJS.Platform,
  options: { mode: 'default' | 'foreground'; screenshot: string },
) {
  const windows = platform === 'win32';
  if (!windows && platform !== 'darwin') return { skipped: true } as const;
  const checkTarget = () => {
    if (
      window.isDestroyed() ||
      target.pid !== process.pid ||
      (windows && (
        !window.isVisible() ||
        !window.isFocused() ||
        window.getNativeWindowHandle().readUInt32LE() !== target.window_id
      ))
    ) throw new Error('Window drag requires the active smoke fixture');
  };

  checkTarget();
  await window.webContents.executeJavaScript(
    '(()=>{const e=document.getElementById("message");e.focus();e.value="abcdefghijklmno";e.setSelectionRange(0,0)})()',
  );
  checkTarget();
  const state = await call('get_window_state', {
    ...target,
    include_screenshot: true,
    ...(!windows ? { screenshot_out_file: options.screenshot } : {}),
  });
  if (!state.ok || (!windows && !(await stat(options.screenshot)).size)) throw new Error('Window drag observation failed');
  checkTarget();
  const rect: Rectangle | null = await window.webContents.executeJavaScript(
    '(()=>{const e=document.getElementById("message");return document.activeElement===e&&e.selectionStart===0&&e.selectionEnd===0?e.getBoundingClientRect().toJSON():null})()',
  );
  if (!rect) throw new Error('Window drag requires an empty initial selection');
  checkTarget();
  const bounds = window.getBounds();
  const content = window.getContentBounds();
  let fromX = content.x - bounds.x + rect.x + 4;
  let fromY = content.y - bounds.y + rect.y + 10;
  let toX = fromX + 70;
  if (windows) {
    const data = state.data;
    const frame = data?.window_bounds;
    const width = data?.screenshot_width;
    const height = data?.screenshot_height;
    if (
      data?.pid !== target.pid || data.window_id !== target.window_id ||
      data.coordinate_frame !== 'window' || !frame || !width || !height ||
      frame.width <= 0 || frame.height <= 0
    ) throw new Error('Missing matching window capture for drag');
    const pixels = screen.dipToScreenRect(window, content);
    const scale = window.webContents.getZoomFactor() * screen.getDisplayMatching(content).scaleFactor;
    const x = (offset: number) =>
      Math.round((pixels.x - frame.x + (rect.x + offset) * scale) * width / frame.width);
    fromX = x(4);
    toX = x(74);
    fromY = Math.round((pixels.y - frame.y + (rect.y + 10) * scale) * height / frame.height);
    if (!(
      rect.width > 74 && rect.height > 10 && fromX >= 0 && fromX < toX && toX < width &&
      fromY >= 0 && fromY < height
    )) throw new Error('Drag is outside the smoke fixture');
  }

  const drag = await call('drag', {
    ...target,
    from_x: fromX,
    from_y: fromY,
    to_x: toX,
    to_y: fromY,
    duration_ms: 400,
    ...(options.mode === 'foreground'
      ? { delivery_mode: 'foreground' }
      : windows ? { delivery_mode: 'background' } : {}),
  });
  checkTarget();
  if (!windows && options.mode === 'default') {
    const unchanged = await window.webContents.executeJavaScript(
      '(()=>{const e=document.getElementById("message");return e.selectionStart===0&&e.selectionEnd===0})()',
    );
    return { refused: drag.ok === false && drag.errorCode === 'background_unavailable' && unchanged === true };
  }
  const selected = await window.webContents.executeJavaScript(
    '(()=>{const e=document.getElementById("message");return document.activeElement===e&&e.value==="abcdefghijklmno"&&e.selectionEnd>e.selectionStart})()',
  );
  const delivered = drag.ok === true && drag.data?.effect !== 'refused';
  return {
    passed: delivered && selected === true,
    advised: options.mode === 'default' && delivered && selected !== true
      && drag.data?.hint?.includes('delivery_mode:"foreground"') === true,
    effect: drag.data?.effect,
    outcome: drag.outcome,
  };
}
