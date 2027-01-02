// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScreenshotErrorBoundary } from '../ScreenshotErrorBoundary';
import { Magnifier } from '../Magnifier';
import { bitmapToImageData, cropOpaqueImageDataToBitmap, imageDataToBitmap, type RegionScreenshotOverlayBridge } from '../bridge';
import { dragOnDesktop, readEdits, changedEdits, type SharedEdits } from '../crossDisplay';
import { RegionScreenshotOverlay } from '../RegionScreenshotOverlay';
import type { RegionScreenshotHit } from '../../../../shared/regionScreenshot';
import type { RegionCaptureFrame } from '../../../../shared/regionCapture';
import { ScrollCaptureOverlay } from '../ScrollCaptureOverlay';

vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ default: { language: 'en' } }));
vi.mock('@/hooks/useTheme', () => ({ getInitialThemeVariant: () => ({ theme: 'default' }) }));
vi.mock('@/themes/theme-service', () => ({ themeService: { applyTheme: vi.fn() } }));
vi.mock('../ScreenshotToolbar', () => ({ TOOL_SHORTCUTS: {}, ScreenshotAiMenu: () => null, ScreenshotModeBar: () => null, ScreenshotStyleBar: () => null, ScreenshotToolbar: () => null }));
vi.mock('../LiveCapturePanel', () => ({ LiveCapturePanel: () => null }));
vi.mock('../ScreenshotEditorViewport', () => ({ ScreenshotEditorViewport: () => null }));

describe('screenshot rendering recovery', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it('keeps Shift square across vertically stacked displays', () => {
    expect(dragOnDesktop({ kind: 'select', anchor: { x: 50, y: 100 }, moved: true }, { x: 120, y: -20 },
      { x: 0, y: -3000, width: 4000, height: 6000 }, true)).toEqual({ x: 50, y: -20, width: 120, height: 120 });
  });
  it('translates annotations and history between screens without repeating prior undo entries', () => {
    const offset = { x: -600, y: 20 };
    const pen = { id: 'a', kind: 'pen', color: 'red', size: 1, points: [{ x: 590, y: 100 }, { x: 620, y: 150 }] } as const;
    const stroke = { ...pen, points: [...pen.points] };
    const initial = { annotations: [stroke], undoStack: [[]], redoStack: [] } as unknown as SharedEdits;
    const next = { ...initial, annotations: [], undoStack: [...initial.undoStack, initial.annotations] };
    const data = changedEdits(initial, next)!;
    expect(JSON.parse(data).undoStack).toEqual({ keep: 1, append: [[stroke]] });
    expect(readEdits(data, offset, initial)?.undoStack).toEqual([[], [{ ...stroke, points: [{ x: -10, y: 120 }, { x: 20, y: 170 }] }]]);
    expect(readEdits(data, offset, null)).toBeNull();
    expect(readEdits('{"tool":"invalid"}', offset, initial)).toBeNull();
    expect(changedEdits(next, next)).toBeNull();
  });

  async function renderSelectionOverlay(displays: 'single' | 'dual') {
    vi.stubGlobal('PointerEvent', MouseEvent);
    vi.stubGlobal('ImageData', class {
      data = new Uint8ClampedArray(4);
      constructor(readonly width: number, readonly height: number) {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    let begin!: Parameters<RegionScreenshotOverlayBridge['onBegin']>[0];
    let preview!: Parameters<RegionScreenshotOverlayBridge['onCrossPreview']>[0];
    const crossDisplay = vi.fn<RegionScreenshotOverlayBridge['crossDisplay']>(async () => true);
    const bridge = {
      onBegin: (callback: typeof begin) => { begin = callback; return () => {}; },
      onCrossPreview: (callback: typeof preview) => { preview = callback; return () => {}; },
      onEnd: () => () => {}, onClear: () => () => {}, crossDisplay,
      shellReady() {}, abandon() {}, painted() {}, focused() {}, selectionStarted: vi.fn(),
    } as unknown as RegionScreenshotOverlayBridge;
    const { container } = render(<RegionScreenshotOverlay bridge={bridge} />);
    const root = Object.assign(container.firstElementChild!, { setPointerCapture: vi.fn(), hasPointerCapture: () => false });
    const viewport = { width: 600, height: 500 };
    await act(async () => begin({
      token: 'shot', locale: 'en', viewport,
      displayBounds: displays === 'dual' ? { ...viewport, x: -600, y: 0 } : undefined,
      desktopBounds: displays === 'dual' ? { x: 0, y: 0, width: 1200, height: 500 } : undefined,
      safeArea: { ...viewport, x: 0, y: 0 }, scaleFactor: 1,
      frame: { width: 1, height: 1, data: new Uint8Array(4) }, windows: [], cursor: null, lastRegion: null,
    }));
    return { root, bridge, crossDisplay, preview };
  }

  it('keeps a square selection when Shift is released before the mouse on a single display', async () => {
    const { root, crossDisplay } = await renderSelectionOverlay('single');
    const end = { clientX: 300, clientY: 160 };
    fireEvent.pointerDown(root, { clientX: 100, clientY: 100 });
    fireEvent.pointerMove(root, { ...end, shiftKey: true });
    expect(screen.getByText('200 × 200')).toBeTruthy();
    fireEvent.pointerUp(root, end);
    expect(screen.getByText('200 × 200')).toBeTruthy();
    expect(crossDisplay).not.toHaveBeenCalled();
  });

  it('keeps the selection on a stationary handle click but uses a new release point without a move event', async () => {
    const { root, crossDisplay } = await renderSelectionOverlay('dual');
    const end = { clientX: 300, clientY: 200 };
    const handle = { clientX: 297, clientY: 150 };
    fireEvent.pointerDown(root, { clientX: 100, clientY: 100 });
    fireEvent.pointerMove(root, end);
    fireEvent.pointerUp(root, end);
    fireEvent.pointerDown(root, handle);
    fireEvent.pointerUp(root, handle);
    expect(screen.getByText('200 × 100')).toBeTruthy();
    fireEvent.pointerDown(root, handle);
    fireEvent.pointerUp(root, { ...handle, clientX: 330 });
    expect(screen.getByText('230 × 100')).toBeTruthy();
    expect(crossDisplay).not.toHaveBeenCalled();
  });

  it('shows the size only while the moving selection intersects the original screen', async () => {
    const { root, crossDisplay } = await renderSelectionOverlay('dual');
    fireEvent.pointerDown(root, { clientX: 200, clientY: 50 });
    fireEvent.pointerMove(root, { clientX: 400, clientY: 150 });
    fireEvent.pointerUp(root, { clientX: 400, clientY: 150 });
    fireEvent.pointerDown(root, { clientX: 300, clientY: 100 });
    fireEvent.pointerMove(root, { clientX: 700, clientY: 100 });
    expect(crossDisplay).toHaveBeenLastCalledWith('shot', {
      kind: 'preview', rect: { x: 600, y: 50, width: 200, height: 100 },
    });
    expect(screen.queryByText('200 × 100')).toBeNull();
    fireEvent.pointerMove(root, { clientX: 699, clientY: 100 });
    expect(screen.getByText('200 × 100')).toBeTruthy();
  });

  it('tracks a captured pointer across the boundary, clears on return and commits at the release point', async () => {
    const { root, bridge, crossDisplay, preview } = await renderSelectionOverlay('dual');
    fireEvent.pointerDown(root, { clientX: 560, clientY: 50, screenX: -40, screenY: 50 });
    const outside = { clientX: 625, clientY: 100, screenX: 25, screenY: 100 };
    fireEvent.pointerMove(root, { clientX: 625, clientY: 100 });
    const anchor = { x: 560, y: 50 };
    expect(crossDisplay).toHaveBeenLastCalledWith('shot', { kind: 'preview', rect: { ...anchor, width: 65, height: 50 } });
    act(() => preview({ token: 'shot', local: true, controls: true, kind: 'preview', rect: { ...anchor, width: 65, height: 50 }, size: { width: 130, height: 100 } }));
    expect(screen.getByText('130 × 100')).toBeTruthy();
    fireEvent.pointerMove(root, { clientX: 590, clientY: 95, screenX: -10, screenY: 95 });
    expect(crossDisplay).toHaveBeenLastCalledWith('shot', { kind: 'clear' });
    expect(screen.getByText('30 × 45')).toBeTruthy();
    fireEvent.pointerMove(root, outside);
    fireEvent.pointerUp(root, { ...outside, screenX: 40, shiftKey: true });
    expect(crossDisplay).toHaveBeenLastCalledWith('shot', { kind: 'select', rect: { ...anchor, width: 80, height: 80 }, data: expect.any(String) });
    act(() => preview({ token: 'shot', kind: 'select', local: true, controls: true,
      rect: { ...anchor, width: 80, height: 80 }, size: { width: 80, height: 80 } }));
    expect(root.querySelectorAll('span.rounded-full')).toHaveLength(8);
    fireEvent.pointerDown(root, { clientX: 560, clientY: 90 });
    fireEvent.pointerMove(root, { clientX: 500, clientY: 90 });
    fireEvent.pointerUp(root, { clientX: 500, clientY: 90 });
    expect(crossDisplay).toHaveBeenLastCalledWith('shot', { kind: 'select', rect: { x: 500, y: 50, width: 140, height: 80 }, data: expect.any(String) });
    expect(bridge.selectionStarted).toHaveBeenCalledTimes(1);
    fireEvent.contextMenu(root, { clientX: 560, clientY: 70 });
    expect(crossDisplay).toHaveBeenLastCalledWith('shot', { kind: 'clear' });
    fireEvent.pointerDown(root, { clientX: 420, clientY: 40 });
    fireEvent.pointerMove(root, { clientX: 550, clientY: 120 });
    fireEvent.pointerUp(root, { clientX: 550, clientY: 120 });
    fireEvent.pointerDown(root, { clientX: 550, clientY: 80 });
    fireEvent.pointerMove(root, { clientX: 650, clientY: 80 });
    fireEvent.pointerUp(root, { clientX: 650, clientY: 80 });
    expect(crossDisplay).toHaveBeenLastCalledWith('shot', { kind: 'select', rect: { x: 420, y: 40, width: 230, height: 80 }, data: expect.any(String) });
  });

  it('restores the mask and undo history on a newly participating display without echoing the snapshot', async () => {
    const { root, crossDisplay, preview } = await renderSelectionOverlay('dual');
    fireEvent.pointerDown(root, { clientX: 440, clientY: 60 });
    fireEvent.pointerMove(root, { clientX: 700, clientY: 240 });
    fireEvent.pointerUp(root, { clientX: 700, clientY: 240 });
    const selection = crossDisplay.mock.calls.at(-1)![1];
    if (selection.kind !== 'select') throw new Error('Expected a committed selection');
    const mask = { id: 'a', kind: 'mosaic', color: 'red', size: 1, from: { x: 1190, y: 90 }, to: { x: 1240, y: 130 } };
    const data = JSON.stringify({
      ...JSON.parse(selection.data), annotations: [mask], undoStack: { keep: 0, append: [[]] },
    });
    expect(readEdits(JSON.stringify({ ...JSON.parse(data), undoStack: { keep: 1, append: [] } }), { x: 0, y: 0 }, null)).toBeNull();
    crossDisplay.mockClear();
    act(() => preview({ token: 'shot', kind: 'select', local: false, controls: true, rect: selection.rect,
      size: { width: 260, height: 180 }, data, offset: { x: -600, y: 10 } }));
    expect(crossDisplay).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true });
    const translated = { ...mask, from: { x: 590, y: 100 }, to: { x: 640, y: 140 } };
    expect(crossDisplay.mock.calls.map(([, update]) => update.kind === 'edits' && JSON.parse(update.data).annotations))
      .toEqual([[], [translated]]);
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    const moved = crossDisplay.mock.calls.at(-1)![1];
    expect(moved.kind === 'select' && JSON.parse(moved.data)).toMatchObject({
      annotations: [translated], undoStack: { keep: 0, append: [[]] },
    });
  });

  it('keeps point-specific hits current and selects the corrected target', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('PointerEvent', MouseEvent);
    vi.stubGlobal('ImageData', class {
      data: Uint8ClampedArray;
      constructor(readonly width: number, readonly height: number) { this.data = new Uint8ClampedArray(width * height * 4); }
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    let begin!: Parameters<RegionScreenshotOverlayBridge['onBegin']>[0];
    const replies: ((hit: RegionScreenshotHit) => void)[] = [];
    const bridge = {
      onBegin: (callback: typeof begin) => { begin = callback; return () => {}; },
      onEnd: () => () => {}, onClear: () => () => {},
      shellReady() {}, abandon() {}, painted: vi.fn(), focused() {}, selectionStarted() {},
      elementsAt: vi.fn(() => new Promise<RegionScreenshotHit>((resolve) => replies.push(resolve))),
    } as unknown as RegionScreenshotOverlayBridge;
    const { container } = render(<RegionScreenshotOverlay bridge={bridge} />);
    const root = container.firstElementChild!;
    const outer = { id: 0, rect: { x: 0, y: 0, width: 500, height: 400 } };
    const corrected = { id: 1, rect: { x: 20, y: 20, width: 300, height: 300 } };
    const front = { id: 2, rect: { x: 200, y: 100, width: 50, height: 40 } };
    await act(async () => {
      begin({ token: 'one', locale: 'en', viewport: { width: 600, height: 500 }, safeArea: { x: 0, y: 0, width: 600, height: 500 }, scaleFactor: 1, frame: { width: 1, height: 1, data: new Uint8Array(4) }, windows: [front, outer, corrected], cursor: { x: 10, y: 10 }, lastRegion: null });
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
      expect(bridge.painted).not.toHaveBeenCalled();
    });
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
    expect(bridge.painted).toHaveBeenCalledWith('one');
    expect(screen.getByText('500 × 400')).toBeTruthy();
    fireEvent.pointerMove(root, { clientX: 40, clientY: 40 });
    await act(async () => replies[0]({ window: outer, rects: [{ x: 0, y: 0, width: 200, height: 200 }] }));
    expect(screen.getByText('500 × 400')).toBeTruthy();
    expect(bridge.elementsAt).toHaveBeenLastCalledWith('one', 0, 40, 40);
    const content = { x: 25, y: 25, width: 250, height: 200 };
    await act(async () => replies[1]({ window: corrected, rects: [{ x: 30, y: 30, width: 80, height: 60 }, content], preferredRect: content }));
    expect(screen.getByText('250 × 200')).toBeTruthy();
    fireEvent.wheel(root, { deltaY: 120 });
    expect(screen.getByText('80 × 60')).toBeTruthy();
    fireEvent.pointerMove(root, { clientX: 150, clientY: 150 });
    expect(screen.getByText('250 × 200')).toBeTruthy();
    await act(async () => replies[2]({ window: corrected, rects: [] }));
    expect(screen.getByText('250 × 200')).toBeTruthy();
    fireEvent.pointerMove(root, { clientX: 160, clientY: 150 });
    expect(screen.getByText('250 × 200')).toBeTruthy();
    await act(async () => replies[3]({ window: outer, rects: [] }));
    expect(screen.getByText('500 × 400')).toBeTruthy();
    fireEvent.pointerMove(root, { clientX: 180, clientY: 150 });
    await act(async () => replies[4]({ window: corrected, rects: [], preferredRect: content }));
    expect(screen.getByText('250 × 200')).toBeTruthy();
    fireEvent.pointerMove(root, { clientX: 450, clientY: 350 });
    expect(screen.getByText('500 × 400')).toBeTruthy();
    fireEvent.pointerMove(root, { clientX: 220, clientY: 120 });
    expect(screen.getByText('50 × 40')).toBeTruthy();
    fireEvent.pointerMove(root, { clientX: 200, clientY: 150 });
    expect(screen.getByText('250 × 200')).toBeTruthy();
    fireEvent.keyDown(window, { key: ' ' });
    fireEvent.pointerMove(root, { clientX: 451, clientY: 351 });
    await act(async () => replies[5]({ window: outer, rects: [] }));
    expect(bridge.elementsAt).toHaveBeenLastCalledWith('one', outer.id, 200, 150);
    expect(screen.getByText('250 × 200')).toBeTruthy();
    await act(async () => replies[6]({ window: corrected, rects: [] }));
    fireEvent.pointerMove(root, { clientX: 450, clientY: 350 });
    expect(screen.getByText('300 × 300')).toBeTruthy();
    expect(bridge.elementsAt).toHaveBeenCalledTimes(7);
  });
  it('retains a confirmed unknown occluder while a new point is pending', async () => {
    vi.stubGlobal('PointerEvent', MouseEvent);
    vi.stubGlobal('ImageData', class {
      data = new Uint8ClampedArray(4);
      constructor(readonly width: number, readonly height: number) {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    let begin!: Parameters<RegionScreenshotOverlayBridge['onBegin']>[0];
    const replies: ((hit: RegionScreenshotHit) => void)[] = [];
    const bridge = {
      onBegin: (callback: typeof begin) => { begin = callback; return () => {}; },
      onEnd: () => () => {}, onClear: () => () => {},
      shellReady() {}, abandon() {}, painted() {}, focused() {}, selectionStarted() {},
      elementsAt: vi.fn(() => new Promise<RegionScreenshotHit>((resolve) => replies.push(resolve))),
    } as unknown as RegionScreenshotOverlayBridge;
    const outer = { id: 0, rect: { x: 0, y: 0, width: 500, height: 400 } };
    const front = { id: 1, rect: { x: 400, y: 100, width: 100, height: 100 } };
    const { container } = render(<RegionScreenshotOverlay bridge={bridge} />);
    const root = container.firstElementChild!;
    await act(async () => begin({ token: 'occluded', locale: 'en', viewport: { width: 600, height: 500 }, safeArea: { x: 0, y: 0, width: 600, height: 500 }, scaleFactor: 1, frame: { width: 1, height: 1, data: new Uint8Array(4) }, windows: [front, outer], cursor: { x: 50, y: 80 }, lastRegion: null }));
    await act(async () => replies[0]({ window: null, rects: [] }));
    expect(screen.getByText('600 × 500')).toBeTruthy();
    for (const x of [100, 200]) {
      fireEvent.pointerMove(root, { clientX: x, clientY: 80 });
      expect(screen.getByText('600 × 500')).toBeTruthy();
    }
    await act(async () => replies[1]({ window: outer, rects: [] }));
    expect(screen.getByText('600 × 500')).toBeTruthy();
    expect(bridge.elementsAt).toHaveBeenLastCalledWith('occluded', 0, 200, 80);
    await act(async () => replies[2]({ window: null, rects: [] }));
    fireEvent.pointerMove(root, { clientX: 250, clientY: 80 });
    expect(screen.getByText('600 × 500')).toBeTruthy();
    await act(async () => replies[3]({ window: outer, rects: [] }));
    expect(screen.getByText('500 × 400')).toBeTruthy();
    fireEvent.pointerMove(root, { clientX: 300, clientY: 80 });
    await act(async () => replies[4]({ window: null, rects: [] }));
    fireEvent.pointerMove(root, { clientX: 450, clientY: 150 });
    expect(screen.getByText('100 × 100')).toBeTruthy();
    await act(async () => replies[5]({ window: front, rects: [] }));
    expect(bridge.elementsAt).toHaveBeenCalledTimes(6);
  });
  it.each([true, false])('keeps the default outline stable during pending queries (snapshot=%s)', async (snapshot) => {
    vi.stubGlobal('PointerEvent', MouseEvent);
    vi.stubGlobal('ImageData', class {
      data = new Uint8ClampedArray(4);
      constructor(readonly width: number, readonly height: number) {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    let begin!: Parameters<RegionScreenshotOverlayBridge['onBegin']>[0];
    const replies: ((hit: RegionScreenshotHit) => void)[] = [];
    const bridge = {
      onBegin: (callback: typeof begin) => { begin = callback; return () => {}; },
      onEnd: () => () => {}, onClear: () => () => {},
      shellReady() {}, abandon() {}, painted() {}, focused() {}, selectionStarted() {},
      elementsAt: vi.fn(() => new Promise<RegionScreenshotHit>((resolve) => replies.push(resolve))),
    } as unknown as RegionScreenshotOverlayBridge;
    const content = { x: 0, y: 50, width: 500, height: 350 };
    const outer = { id: 0, rect: { x: 0, y: 0, width: 500, height: 400 }, ...(snapshot ? { snapRects: [content] } : {}) };
    const front = { id: 1, rect: { x: 400, y: 100, width: 100, height: 100 }, snapRects: [] };
    const { container } = render(<RegionScreenshotOverlay bridge={bridge} />);
    const root = container.firstElementChild!;
    const payload = { token: 'stable', locale: 'en', viewport: { width: 600, height: 500 }, safeArea: { x: 0, y: 0, width: 600, height: 500 }, scaleFactor: 1, frame: { width: 1, height: 1, data: new Uint8Array(4) }, windows: [front, outer], cursor: { x: 50, y: 80 }, lastRegion: null };
    await act(async () => begin(payload));
    if (snapshot) expect(screen.getByText('500 × 350')).toBeTruthy();
    await act(async () => replies[0]({ window: outer, rects: [], preferredRect: content }));
    for (const x of [100, 200]) {
      fireEvent.pointerMove(root, { clientX: x, clientY: 80 });
      expect(screen.getByText('500 × 350')).toBeTruthy();
    }
    await act(async () => replies[1]({ window: outer, rects: [], preferredRect: outer.rect }));
    fireEvent.pointerMove(root, { clientX: 250, clientY: 80 });
    expect(screen.getByText('500 × 350')).toBeTruthy();
    await act(async () => replies[2]({ window: outer, rects: [], preferredRect: outer.rect }));
    await act(async () => replies[3]({ window: outer, rects: [{ x: 230, y: 60, width: 80, height: 60 }], preferredRect: content }));
    expect(screen.getByText('500 × 350')).toBeTruthy();
    fireEvent.wheel(root, { deltaY: 120 });
    expect(screen.getByText('80 × 60')).toBeTruthy();
    fireEvent.pointerMove(root, { clientX: 250, clientY: 81 });
    await act(async () => replies[4]({ window: outer, rects: [], preferredRect: outer.rect }));
    expect(screen.getByText('500 × 350')).toBeTruthy();
    fireEvent.pointerMove(root, { clientX: 250, clientY: 20 });
    expect(screen.getByText('500 × 400')).toBeTruthy();
    fireEvent.pointerMove(root, { clientX: 450, clientY: 150 });
    expect(screen.getByText('100 × 100')).toBeTruthy();
    fireEvent.pointerMove(root, { clientX: 250, clientY: 80 });
    expect(screen.getByText('500 × 350')).toBeTruthy();
    fireEvent.keyDown(window, { key: snapshot ? ' ' : 'Enter' });
    if (snapshot) {
      await act(async () => replies[5]({ window: front, rects: [] }));
      await act(async () => replies[6]({ window: outer, rects: [], preferredRect: content }));
    }
    fireEvent.pointerMove(root, { clientX: 550, clientY: 450 });
    expect(screen.getByText(snapshot ? '500 × 400' : '500 × 350')).toBeTruthy();
    await act(async () => begin({ ...payload, token: 'next', windows: [{ ...outer, snapRects: [] }] }));
    await act(async () => replies[5]({ window: outer, rects: [], preferredRect: content }));
    expect(screen.getByText('500 × 400')).toBeTruthy();
  });
  it('ignores a pre-start frame but reports a fresh automatic scrolling failure', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('ImageData', class {
      data: Uint8ClampedArray;
      constructor(readonly width: number, readonly height: number) {
        this.data = new Uint8ClampedArray(width * height * 4);
      }
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      putImageData: vi.fn(), drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const image = { width: 64, height: 64, data: new Uint8Array(64 * 64 * 4) };
    let resolveFrame!: (frame: RegionCaptureFrame) => void;
    const liveFrame = vi.fn(() => new Promise<RegionCaptureFrame>(resolve => { resolveFrame = resolve; }));
    const bridge = {
      liveFrame, autoScroll: vi.fn(async () => true), holdCapture: vi.fn(async () => {}),
    } as unknown as RegionScreenshotOverlayBridge;
    render(<ScrollCaptureOverlay token="capture" bridge={bridge} onEdit={vi.fn()} begin={{
      mode: 'scroll', first: image, selection: { x: 10, y: 10, width: 64, height: 64 },
      scrollLayout: {
        viewport: { width: 800, height: 600 }, preview: { x: 100, y: 10, width: 64, height: 128 },
        actions: { x: 100, y: 150, width: 128, height: 32 }, auto: { x: 10, y: 90, width: 128, height: 32 },
      },
    }} />);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(liveFrame).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'regionScreenshot.live.autoScroll' })); });
    expect(screen.getByRole('button', { name: 'regionScreenshot.live.stopScroll' })).toBeTruthy();
    await act(async () => { resolveFrame({ image, autoScrolling: false, keys: null, cursor: null }); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'regionScreenshot.live.stopScroll' })).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(200));
    await act(async () => { resolveFrame({ image, autoScrolling: false, keys: null, cursor: null }); });
    expect(screen.getByRole('alert').textContent).toBe('regionScreenshot.live.autoUnavailable');
    expect(screen.getByRole('button', { name: 'regionScreenshot.live.autoScroll' })).toBeTruthy();
  });
  it('hides the auto-scroll button when capabilities report autoScroll unavailable', () => {
    vi.stubGlobal('ImageData', class {
      data: Uint8ClampedArray;
      constructor(readonly width: number, readonly height: number) {
        this.data = new Uint8ClampedArray(width * height * 4);
      }
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      putImageData: vi.fn(), drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const image = { width: 64, height: 64, data: new Uint8Array(64 * 64 * 4) };
    const bridge = {
      liveFrame: vi.fn(() => new Promise<RegionCaptureFrame>(() => {})),
      autoScroll: vi.fn(async () => false),
      holdCapture: vi.fn(async () => {}),
    } as unknown as RegionScreenshotOverlayBridge;
    render(<ScrollCaptureOverlay token="capture" bridge={bridge} onEdit={vi.fn()} begin={{
      mode: 'scroll', first: image, selection: { x: 10, y: 10, width: 64, height: 64 },
      capabilities: { autoScroll: false, keys: false },
      scrollLayout: {
        viewport: { width: 800, height: 600 }, preview: { x: 100, y: 10, width: 64, height: 128 },
        actions: { x: 100, y: 150, width: 128, height: 32 }, auto: { x: 10, y: 90, width: 128, height: 32 },
      },
    }} />);
    expect(screen.queryByRole('button', { name: 'regionScreenshot.live.autoScroll' })).toBeNull();
    expect(screen.getByRole('button', { name: 'regionScreenshot.live.finish' })).toBeTruthy();
  });
  it.each([0, 1])('round-trips screenshot pixels with byte offset %s', (offset) => {
    vi.stubGlobal('ImageData', class {
      data: Uint8ClampedArray;
      constructor(readonly width: number, readonly height: number) {
        this.data = new Uint8ClampedArray(width * height * 4);
      }
    });
    const bytes = [9, 17, 33, 127, 100, 201, 255, 0];
    const data = new Uint8Array(new ArrayBuffer(bytes.length + offset), offset);
    data.set(bytes);
    const bitmap = { width: 2, height: 1, data };
    const image = bitmapToImageData(bitmap);
    expect(Array.from(image.data)).toEqual([33, 17, 9, 127, 255, 201, 100, 0]);
    expect(bitmapToImageData(bitmap, image)).toBe(image);
    expect(Array.from(data)).toEqual(bytes);
    expect(Array.from(imageDataToBitmap(image).data)).toEqual(bytes);
    expect(bitmapToImageData({ width: 1, height: 2, data }, image)).not.toBe(image);
  });
  it('copies only the selected opaque pixels and preserves the frozen image for retries', () => {
    const data = new Uint8ClampedArray(new ArrayBuffer(4 + 3 * 2 * 4), 4);
    data.set([1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255, 13, 14, 15, 255, 16, 17, 18, 255]);
    const image = { width: 3, height: 2, data } as ImageData;
    const before = data.slice();
    const crop = { x: 1, y: 0, width: 2, height: 2 };
    const result = cropOpaqueImageDataToBitmap(image, crop)!;
    expect(result).toEqual({ width: 2, height: 2, data: new Uint8Array([6, 5, 4, 255, 9, 8, 7, 255, 15, 14, 13, 255, 18, 17, 16, 255]) });
    expect(data).toEqual(before);
    expect(cropOpaqueImageDataToBitmap(image, crop)).toEqual(result);
    result.data.fill(0);
    expect(data).toEqual(before);
    data[3] = 0;
    expect(cropOpaqueImageDataToBitmap(image, crop)).not.toBeNull();
    data[19] = 127;
    expect(cropOpaqueImageDataToBitmap(image, crop)).toBeNull();
    expect(cropOpaqueImageDataToBitmap(image, { ...crop, x: 0.5 })).toBeNull();
    expect(cropOpaqueImageDataToBitmap(image, { ...crop, x: 2 })).toBeNull();
  });
  it('releases the screen when a child crashes instead of showing the application crash page', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fail = vi.fn();
    function Broken(): never {
      throw new Error('broken overlay');
    }
    const { container } = render(
      <ScreenshotErrorBoundary onFailure={fail}>
        <Broken />
      </ScreenshotErrorBoundary>,
    );
    expect(fail).toHaveBeenCalledTimes(1);
    expect(container.childElementCount).toBe(0);
  });
  it.each([1.25, 2])(
    'shows physical screen coordinates at %sx independently of capture resolution',
    (scaleFactor) => {
      render(
        <Magnifier
          frame={null}
          frameSize={{ width: 300, height: 300 }}
          viewport={{ width: 100, height: 100 }}
          point={{ x: 20, y: 40 }}
          color={null}
          scaleFactor={scaleFactor}
        />,
      );
      expect(screen.getByText(`${20 * scaleFactor}, ${40 * scaleFactor}`)).toBeTruthy();
    },
  );
});
