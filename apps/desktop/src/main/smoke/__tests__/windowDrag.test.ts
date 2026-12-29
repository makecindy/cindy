import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import type { BrowserWindow, Screen } from 'electron';
import { it } from 'vitest';
import { verifyWindowDrag } from '../windowDrag.js';

const screenshot = fileURLToPath(import.meta.url);

function fixture(platform: NodeJS.Platform = 'win32', mode: 'foreground' | 'default' = 'foreground') {
  const target = { pid: process.pid, window_id: 123 };
  const handle = Buffer.alloc(8);
  handle.writeUInt32LE(target.window_id);
  const field = {
    value: '',
    selectionStart: 0,
    selectionEnd: 10,
    focus() {},
    setSelectionRange(start: number, end: number) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
    getBoundingClientRect: () => ({ toJSON: () => ({ x: 12, y: 20, width: 130, height: 35 }) }),
  };
  const document = { activeElement: field, getElementById: (id: string) => id === 'message' && field };
  const capture = {
    ...target,
    coordinate_frame: 'window',
    window_bounds: { x: -1306, y: 135, width: 900, height: 600 },
    screenshot_width: 600,
    screenshot_height: 400,
  };
  const screen = {
    dipToScreenRect: () => ({ x: -1300, y: 180 }),
    getDisplayMatching: () => ({ scaleFactor: 1.5 }),
  } as unknown as Screen;
  const options: { focused: boolean; initialEnd: number; ok: boolean; effect: string; end: number; hint?: string } =
    { focused: true, initialEnd: 0, ok: true, effect: 'unverifiable', end: 0 };
  const window = {
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => options.focused,
    getNativeWindowHandle: () => handle,
    getBounds: () => ({ x: 100, y: 50 }),
    getContentBounds: () => ({ x: 104, y: 80 }),
    webContents: {
      executeJavaScript: async (code: string) => runInNewContext(code, { document }),
      getZoomFactor: () => 1,
    },
  } as unknown as BrowserWindow;
  const calls: unknown[] = [];
  const call = async (name: string, args: Record<string, unknown>) => {
    calls.push([name, args]);
    if (name === 'get_window_state') {
      if (options.initialEnd) field.selectionEnd = options.initialEnd;
      return { ok: true, data: capture };
    }
    assert.equal(name, 'drag');
    assert.equal(field.selectionEnd, 0);
    field.selectionEnd = options.end;
    return { ok: options.ok, errorCode: options.ok ? undefined : 'background_unavailable', data: { effect: options.effect, hint: options.hint } };
  };
  return { run: () => verifyWindowDrag(window, target, call, screen, platform, { mode, screenshot }), options, calls, target, capture };
}

it('requires one window drag and a newly expanded selection at mixed DPI', async () => {
  const { run, options, target, calls } = fixture();
  options.end = 10;
  assert.equal((await run()).passed, true);
  assert.deepEqual(calls, [
    ['get_window_state', { ...target, include_screenshot: true }],
    ['drag', {
      ...target, from_x: 20, from_y: 60, to_x: 90, to_y: 60,
      duration_ms: 400, delivery_mode: 'foreground',
    }],
  ]);
});

it('rejects an acknowledged no-op or touch scroll that leaves the selection collapsed', async () => {
  for (const effect of ['unverifiable', 'confirmed']) {
    const { run, options, calls } = fixture();
    options.effect = effect;
    assert.equal((await run()).passed, false);
    assert.equal(calls.length, 2);
  }
});

it('fails before dispatch on a different PID, HWND, coordinate frame or invalid path', async () => {
  for (const mismatch of [{ pid: -1 }, { window_id: 456 }, { coordinate_frame: 'desktop' }, { screenshot_width: 1 }]) {
    const { run, capture, calls } = fixture();
    Object.assign(capture, mismatch);
    await assert.rejects(run, /matching window capture|outside the smoke fixture/);
    assert.equal(calls.length, 1);
  }
});

it('does not credit a selection that appeared before the drag', async () => {
  const { run, options, calls } = fixture();
  options.initialEnd = 10;
  await assert.rejects(run, /empty initial selection/);
  assert.equal(calls.length, 1);
});

it('never attempts input on an inactive Windows fixture', async () => {
  const { run, options, calls } = fixture();
  options.focused = false;
  await assert.rejects(run, /active smoke fixture/);
  assert.equal(calls.length, 0);
});

it('rejects failure or refusal even with a selection and never retries in the foreground', async () => {
  for (const platform of ['win32', 'darwin'] as const) {
    for (const ok of [true, false]) {
      const { run, options, calls } = fixture(platform);
      Object.assign(options, { ok, end: 10, effect: ok ? 'refused' : 'unverifiable' });
      assert.equal((await run()).passed, false);
      assert.equal(calls.length, 2);
    }
  }
});

it('accepts a touch-delivered Windows background drag only with foreground guidance', async () => {
  const hint = 'repeat the drag with delivery_mode:"foreground"';
  for (const [change, passed, advised] of [
    [{ hint }, false, true],
    [{}, false, false],
    [{ hint, ok: false }, false, false],
    [{ hint, effect: 'refused' }, false, false],
    [{ hint, end: 10 }, true, false],
  ] as const) {
    const { run, options, calls } = fixture('win32', 'default');
    Object.assign(options, change);
    const result = await run();
    assert.equal(result.passed, passed);
    assert.equal(result.advised, advised);
    assert.equal((calls[1] as [string, Record<string, unknown>])[1].delivery_mode, 'background');
    assert.equal(calls.length, 2);
  }
});

it('accepts only a refused macOS default drag with unchanged selection', async () => {
  for (const [ok, end] of [[false, 0], [true, 0], [false, 10]] as const) {
    const { run, options, calls, target } = fixture('darwin', 'default');
    Object.assign(options, { ok, end });
    assert.equal((await run()).refused, !ok && end === 0);
    assert.deepEqual(calls, [
      ['get_window_state', { ...target, include_screenshot: true, screenshot_out_file: screenshot }],
      ['drag', { ...target, from_x: 20, from_y: 60, to_x: 90, to_y: 60, duration_ms: 400 }],
    ]);
  }
});

it('uses explicit macOS foreground delivery and point coordinates', async () => {
  const { run, options, calls, target } = fixture('darwin');
  options.end = 10;
  assert.equal((await run()).passed, true);
  assert.deepEqual(calls, [
    ['get_window_state', { ...target, include_screenshot: true, screenshot_out_file: screenshot }],
    ['drag', { ...target, from_x: 20, from_y: 60, to_x: 90, to_y: 60, duration_ms: 400, delivery_mode: 'foreground' }],
  ]);
});

it('reports unsupported platforms as skipped without claiming a pass', async () => {
  const { run, calls } = fixture('linux');
  assert.deepEqual(await run(), { skipped: true });
  assert.equal(calls.length, 0);
});
