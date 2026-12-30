// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LiveCapturePanel } from '../LiveCapturePanel';
import { RecordingPreview, type RecordingPreviewBridge } from '../RecordingPreview';
import { RegionScreenshotOverlay } from '../RegionScreenshotOverlay';
import { nativeAudioStream } from '../../remote-desktop/nativeAudioStream';
import { CaptureRecorder } from '../captureRecorder';
import type { RegionScreenshotOverlayBridge } from '../bridge';
import type { RegionCaptureBegin } from '../../../../shared/regionCapture';
import type { RegionScreenshotBegin } from '../../../../shared/regionScreenshot';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ default: { language: 'en' } }));
vi.mock('@/hooks/useTheme', () => ({ getInitialThemeVariant: () => ({ theme: 'default' }) }));
vi.mock('@/themes/theme-service', () => ({ themeService: { applyTheme: vi.fn() } }));
vi.mock('../ScreenshotToolbar', () => ({
  TOOL_SHORTCUTS: {},
  ScreenshotAiMenu: () => null,
  ScreenshotModeBar: ({ onMode }: { onMode: (mode: 'image' | 'scroll' | 'video') => void }) => (
    <button type="button" onClick={() => onMode('video')}>mode-video</button>
  ),
  ScreenshotStyleBar: () => null,
  ScreenshotToolbar: () => null,
}));
vi.mock('../ScreenshotEditorViewport', () => ({ ScreenshotEditorViewport: () => null }));
vi.mock('../../remote-desktop/nativeAudioStream', () => ({ nativeAudioStream: vi.fn() }));
vi.mock('../captureRecorder', () => ({ CaptureRecorder: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}
const button = (name: string) => screen.getByRole('button', { name: `regionScreenshot.live.${name}` });
const click = async (name: string) => act(async () => { fireEvent.click(button(name)); });

type Frame = Awaited<ReturnType<RegionScreenshotOverlayBridge['liveFrame']>>;

async function setup(mode: 'video' | 'gif' = 'video', firstFrame?: Promise<Frame>) {
  vi.useFakeTimers();
  vi.stubGlobal('ImageData', class {
    data: Uint8ClampedArray;
    constructor(readonly width: number, readonly height: number) { this.data = new Uint8ClampedArray(width * height * 4); }
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ putImageData: vi.fn() } as unknown as CanvasRenderingContext2D);
  const audio = { track: {} as MediaStreamTrack, pause: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn() };
  vi.mocked(nativeAudioStream).mockResolvedValue(audio);
  const recorder = { add: vi.fn(async () => {}), pause: vi.fn(), resume: vi.fn(), dispose: vi.fn(), finish: vi.fn(async () => new Uint8Array([1])) };
  vi.mocked(CaptureRecorder).mockImplementation(function () { return recorder as unknown as CaptureRecorder; });
  const image = { width: 2, height: 2, data: new Uint8Array(16) };
  const bridge = {
    startAudio: vi.fn<RegionScreenshotOverlayBridge['startAudio']>(async () => null),
    stopAudio: vi.fn(async () => {}), readAudio: vi.fn(async () => new Uint8Array(0)),
    holdCapture: vi.fn(async () => {}), liveFrame: vi.fn<RegionScreenshotOverlayBridge['liveFrame']>(async () => ({ image, cursor: null, keys: null })),
    previewRecording: vi.fn(async () => true),
    cancel: vi.fn(),
  };
  if (firstFrame) bridge.liveFrame.mockReturnValueOnce(firstFrame);
  const begin: RegionCaptureBegin = { mode, first: image, selection: { x: 0, y: 0, width: 2, height: 2 }, recordingLayout: { viewport: { width: 800, height: 600 }, controls: { x: 0, y: 10, width: 340, height: 80 } } };
  const view = render(<LiveCapturePanel begin={begin} token="recording" bridge={bridge as unknown as RegionScreenshotOverlayBridge} audioOptions={{ system: true, microphone: false }} />);
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(firstFrame ? 3200 : 3600); });
  if (!firstFrame) expect(recorder.add).toHaveBeenCalled();
  return { audio, recorder, bridge, ...view };
}

const liveImage = { width: 2, height: 2, data: new Uint8Array(16).fill(255) };

it.each([
  ['video', 'Escape', 'mp4'],
  ['gif', 'finish', 'gif'],
] as const)('keeps the first pending %s frame when ending with %s', async (mode, action, format) => {
  const first = deferred<Frame>();
  try {
    const h = await setup(mode, first.promise);
    expect(h.bridge.liveFrame).toHaveBeenCalledOnce();
    expect(h.recorder.add).not.toHaveBeenCalled();
    if (action === 'finish') {
      await click('finish');
      fireEvent.keyDown(window, { key: 'Escape' });
    } else fireEvent.keyDown(window, { key: 'Escape' });
    expect(h.bridge.cancel).not.toHaveBeenCalled();
    expect(h.bridge.previewRecording).not.toHaveBeenCalled();
    await act(async () => { first.resolve({ image: liveImage, cursor: null, keys: null }); });
    expect(h.recorder.add).toHaveBeenCalledExactlyOnceWith(0, true);
    expect(h.recorder.finish).toHaveBeenCalledOnce();
    expect(h.bridge.previewRecording).toHaveBeenCalledExactlyOnceWith('recording', new Uint8Array([1]), format);
    expect(screen.queryByRole('alert')).toBeNull();
  } finally {
    cleanup();
    first.resolve(null);
    await first.promise;
  }
});

it.each(['missing', 'timeout', 'unmount', 'encode failure'] as const)('does not preview a stale first frame on %s', async (reason) => {
  const first = deferred<Frame>();
  try {
    const h = await setup('video', first.promise);
    await click('finish');
    if (reason === 'unmount') h.unmount();
    if (reason === 'encode failure') h.recorder.add.mockRejectedValueOnce(new Error('first frame failed'));
    if (reason === 'timeout') {
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(screen.getByRole('alert').textContent).toBe('regionScreenshot.live.captureFailed');
    }
    await act(async () => { first.resolve(reason === 'missing' ? null : { image: liveImage, cursor: null, keys: null }); });
    if (reason !== 'unmount') expect(screen.getByRole('alert').textContent).toBe('regionScreenshot.live.captureFailed');
    if (reason === 'encode failure') expect(h.recorder.dispose).toHaveBeenCalledOnce();
    else expect(h.recorder.add).not.toHaveBeenCalled();
    expect(h.bridge.previewRecording).not.toHaveBeenCalled();
    expect(h.audio.stop).toHaveBeenCalledOnce();
  } finally {
    cleanup();
    first.resolve(null);
    await first.promise;
  }
});

it('releases audio on pause and waits for reacquisition before resuming recording', async () => {
  const h = await setup();
  const stopped = deferred<void>();
  h.bridge.stopAudio.mockReturnValueOnce(stopped.promise);
  await click('pause');
  expect(h.audio.pause).toHaveBeenCalledOnce();
  expect(h.bridge.stopAudio).toHaveBeenCalledWith('recording');
  expect((button('resume') as HTMLButtonElement).disabled).toBe(true);
  expect(h.audio.stop).not.toHaveBeenCalled();
  await act(async () => { stopped.resolve(); });
  const started = deferred<null>();
  h.bridge.startAudio.mockReturnValueOnce(started.promise);
  const frames = h.bridge.liveFrame.mock.calls.length;
  await click('resume');
  await click('resume');
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(h.bridge.startAudio).toHaveBeenCalledTimes(2);
  expect(h.bridge.liveFrame).toHaveBeenCalledTimes(frames);
  expect(h.recorder.resume).not.toHaveBeenCalled();
  await act(async () => { started.resolve(null); });
  expect(h.audio.resume).toHaveBeenCalledOnce();
  expect(h.recorder.resume).toHaveBeenCalledOnce();
  expect(button('pause')).toBeTruthy();
});

it('keeps the paused recording available when reacquiring audio fails and allows retry', async () => {
  const h = await setup();
  await click('pause');
  h.bridge.startAudio.mockResolvedValueOnce('systemAudioFailed');
  await click('resume');
  expect(screen.getByRole('alert').textContent).toBe('regionScreenshot.live.systemAudioFailed');
  expect(h.audio.resume).not.toHaveBeenCalled();
  expect(h.recorder.resume).not.toHaveBeenCalled();
  expect((button('resume') as HTMLButtonElement).disabled).toBe(false);
  await click('resume');
  expect(h.recorder.resume).toHaveBeenCalledOnce();
});

it.each(['finish', 'unmount'] as const)('releases a late audio start after %s without restarting the recording', async (end) => {
  const h = await setup();
  await click('pause');
  const started = deferred<null>();
  h.bridge.startAudio.mockReturnValueOnce(started.promise);
  await click('resume');
  if (end === 'finish') await click('finish');
  else h.unmount();
  const stops = h.bridge.stopAudio.mock.calls.length;
  await act(async () => { started.resolve(null); });
  expect(h.bridge.stopAudio).toHaveBeenCalledTimes(stops + 1);
  expect(h.audio.resume).not.toHaveBeenCalled();
  expect(h.recorder.resume).not.toHaveBeenCalled();
  if (end === 'finish') expect(h.bridge.previewRecording).toHaveBeenCalled();
});

it('also releases audio when a frame error pauses recording', async () => {
  const h = await setup();
  h.bridge.liveFrame.mockRejectedValueOnce(new Error('capture unavailable'));
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(screen.getByRole('alert').textContent).toBe('regionScreenshot.live.captureFailed');
  expect(h.audio.pause).toHaveBeenCalledOnce();
  expect(h.bridge.stopAudio).toHaveBeenCalledOnce();
  expect(h.bridge.holdCapture).toHaveBeenCalledOnce();
  expect(button('finish')).toBeTruthy();
});

it('cancels on Escape during countdown before recording starts', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('ImageData', class {
    data: Uint8ClampedArray;
    constructor(readonly width: number, readonly height: number) { this.data = new Uint8ClampedArray(width * height * 4); }
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ putImageData: vi.fn() } as unknown as CanvasRenderingContext2D);
  const image = { width: 2, height: 2, data: new Uint8Array(16) };
  const bridge = {
    startAudio: vi.fn<RegionScreenshotOverlayBridge['startAudio']>(async () => null),
    stopAudio: vi.fn(async () => {}),
    readAudio: vi.fn(async () => new Uint8Array(0)),
    holdCapture: vi.fn(async () => {}),
    liveFrame: vi.fn(async () => ({ image, cursor: null })),
    previewRecording: vi.fn(async () => true),
    cancel: vi.fn(),
  };
  const begin: RegionCaptureBegin = {
    mode: 'gif',
    first: image,
    selection: { x: 0, y: 0, width: 2, height: 2 },
    recordingLayout: { viewport: { width: 800, height: 600 }, controls: { x: 0, y: 10, width: 340, height: 80 } },
  };
  render(
    <LiveCapturePanel
      begin={begin}
      token="recording"
      bridge={bridge as unknown as RegionScreenshotOverlayBridge}
      audioOptions={{ system: false, microphone: false }}
    />,
  );
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
  expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith('recording');
  expect(bridge.previewRecording).not.toHaveBeenCalled();
});

it('finishes into preview instead of cancelling when Escape is pressed while recording or paused', async () => {
  const capturing = await setup();
  await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
  expect(capturing.bridge.cancel).not.toHaveBeenCalled();
  expect(capturing.recorder.finish).toHaveBeenCalledOnce();
  expect(capturing.bridge.previewRecording).toHaveBeenCalledExactlyOnceWith('recording', new Uint8Array([1]), 'mp4');
  capturing.unmount();

  const paused = await setup();
  await click('pause');
  await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
  expect(paused.bridge.cancel).not.toHaveBeenCalled();
  expect(paused.recorder.finish).toHaveBeenCalledOnce();
  expect(paused.bridge.previewRecording).toHaveBeenCalledExactlyOnceWith('recording', new Uint8Array([1]), 'mp4');
  paused.unmount();

  const finishing = await setup();
  const encoded = deferred<Uint8Array<ArrayBuffer>>();
  finishing.recorder.finish.mockReturnValueOnce(encoded.promise);
  finishing.bridge.previewRecording.mockResolvedValueOnce(false);
  await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
  await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
  expect(finishing.bridge.cancel).not.toHaveBeenCalled();
  await act(async () => { encoded.resolve(new Uint8Array([2])); });
  await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
  expect(finishing.bridge.cancel).not.toHaveBeenCalled();
  expect(finishing.bridge.previewRecording).toHaveBeenCalledExactlyOnceWith('recording', new Uint8Array([2]), 'mp4');
});

it('cancels on Escape in overlay selection and countdown, and finishes into preview when recording', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('ImageData', class {
    data: Uint8ClampedArray;
    constructor(readonly width: number, readonly height: number) { this.data = new Uint8ClampedArray(width * height * 4); }
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    new Proxy({}, { get: () => vi.fn() }) as unknown as CanvasRenderingContext2D,
  );
  const recorder = { add: vi.fn(async () => {}), pause: vi.fn(), resume: vi.fn(), dispose: vi.fn(), finish: vi.fn(async () => new Uint8Array([9])) };
  vi.mocked(CaptureRecorder).mockImplementation(function () { return recorder as unknown as CaptureRecorder; });
  const image = { width: 2, height: 2, data: new Uint8Array(16) };
  const liveBegin: RegionCaptureBegin = {
    mode: 'video',
    first: image,
    selection: { x: 0, y: 0, width: 100, height: 100 },
    recordingLayout: { viewport: { width: 800, height: 600 }, controls: { x: 0, y: 120, width: 340, height: 80 } },
  };
  let onBegin!: (payload: RegionScreenshotBegin) => void;
  const bridge = {
    onBegin: (callback: typeof onBegin) => { onBegin = callback; return () => {}; },
    onEnd: () => () => {},
    onClear: () => () => {},
    shellReady: vi.fn(),
    abandon: vi.fn(),
    painted: vi.fn(),
    focused: vi.fn(),
    selectionStarted: vi.fn(),
    startLive: vi.fn(async () => liveBegin),
    startAudio: vi.fn<RegionScreenshotOverlayBridge['startAudio']>(async () => null),
    stopAudio: vi.fn(async () => {}),
    readAudio: vi.fn(async () => new Uint8Array(0)),
    holdCapture: vi.fn(async () => {}),
    liveFrame: vi.fn(async () => ({ image, cursor: null })),
    previewRecording: vi.fn(async () => true),
    cancel: vi.fn(),
  };
  render(<RegionScreenshotOverlay bridge={bridge as unknown as RegionScreenshotOverlayBridge} />);
  await act(async () => {
    onBegin({
      token: 'session-1',
      locale: 'en',
      viewport: { width: 800, height: 600 },
      safeArea: { x: 0, y: 0, width: 800, height: 600 },
      scaleFactor: 1,
      frame: image,
      windows: [],
      cursor: { x: 10, y: 10 },
      lastRegion: { x: 0, y: 0, width: 100, height: 100 },
    });
  });

  await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
  expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith('session-1');
  bridge.cancel.mockClear();

  await act(async () => { fireEvent.keyDown(window, { key: 'r' }); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'mode-video' })); });
  await act(async () => { fireEvent.click(button('start')); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
  expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith('session-1');
  bridge.cancel.mockClear();

  await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
  expect(recorder.add).toHaveBeenCalled();
  await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
  expect(bridge.cancel).not.toHaveBeenCalled();
  expect(recorder.finish).toHaveBeenCalledOnce();
  expect(bridge.previewRecording).toHaveBeenCalledExactlyOnceWith('session-1', new Uint8Array([9]), 'mp4');
});

it('ignores auto-repeated Escape in live capture', async () => {
  const h = await setup();
  await act(async () => { fireEvent.keyDown(window, { key: 'Escape', repeat: true }); });
  expect(h.bridge.cancel).not.toHaveBeenCalled();
  expect(h.recorder.finish).not.toHaveBeenCalled();
});

it('keeps recording preview open when held Escape repeats across finish handoff', async () => {
  const h = await setup();
  const encoded = deferred<Uint8Array<ArrayBuffer>>();
  h.recorder.finish.mockReturnValueOnce(encoded.promise);
  await act(async () => { fireEvent.keyDown(window, { key: 'Escape', repeat: false }); });
  await act(async () => { fireEvent.keyDown(window, { key: 'Escape', repeat: true }); });
  expect(h.bridge.cancel).not.toHaveBeenCalled();
  expect(h.recorder.finish).toHaveBeenCalledOnce();

  const clipBytes = new Uint8Array([7]);
  await act(async () => { encoded.resolve(clipBytes); });
  expect(h.bridge.previewRecording).toHaveBeenCalledExactlyOnceWith('recording', clipBytes, 'mp4');
  h.unmount();

  const createObjectURL = URL.createObjectURL;
  const revokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:recording-preview');
  URL.revokeObjectURL = vi.fn();
  let previewView: ReturnType<typeof render> | null = null;
  try {
    const previewBridge: RecordingPreviewBridge = {
      ready: vi.fn(),
      failed: vi.fn(),
      onBegin: () => () => {},
      onEnd: () => () => {},
      painted: vi.fn(),
      close: vi.fn(),
      minimize: vi.fn(),
      save: vi.fn(async () => true),
      copy: vi.fn(async () => true),
    };
    previewView = render(
      <RecordingPreview
        document={{ token: 'preview-1', locale: 'en', bytes: clipBytes, format: 'mp4' }}
        bridge={previewBridge}
      />,
    );
    await act(async () => { fireEvent.keyDown(window, { key: 'Escape', repeat: true }); });
    await act(async () => { fireEvent.keyDown(window, { key: 'Escape', repeat: true }); });
    expect(previewBridge.close).not.toHaveBeenCalled();

    await act(async () => { fireEvent.keyDown(window, { key: 'Escape', repeat: false }); });
    expect(previewBridge.close).toHaveBeenCalledExactlyOnceWith('preview-1');
  } finally {
    previewView?.unmount();
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
  }
});
