// @vitest-environment jsdom
import { act, type ReactNode, type Ref, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { AudioPlayerScrubber as IOSAudioPlayerScrubber } from '@/session/AudioPlayerScrubber.ios';
import { AudioPlayerScrubber as AndroidAudioPlayerScrubber } from '@/session/AudioPlayerScrubber.android';

type Layout = { nativeEvent: { width: number; height: number } };
const native = vi.hoisted(() => ({
  screenReader: false,
  edge: 800,
  committedWidth: 0,
  layout: undefined as ((event: Layout) => void) | undefined,
  slider: {} as {
    value: number;
    onValueChange(value: number): void;
    onEditingChanged(editing: boolean): void;
    onValueChangeFinished(): void;
  },
}));

vi.mock('@expo/ui/swift-ui', () => ({
  Host: ({ children }: { children: ReactNode }) => children,
  Slider: (props: typeof native.slider) => { native.slider = props; return null; },
}));
vi.mock('react-native', async () => {
  const { useImperativeHandle } = await import('react');
  return {
    Dimensions: { get: (key: string) => key === 'screen' ? { width: 1200, height: native.edge } : { width: 320, height: 480 } },
    View: ({ children, ref }: { children: ReactNode; ref: Ref<{ clientWidth: number }> }) => {
      useImperativeHandle(ref, () => ({ get clientWidth() { return native.committedWidth; } }));
      return children;
    },
  };
});
vi.mock('@expo/ui/jetpack-compose', async () => ({
  ...await import('@expo/ui/swift-ui'),
  Host: ({ children, onLayoutContent }: { children: ReactNode; onLayoutContent?: (event: Layout) => void }) => {
    native.layout = onLayoutContent;
    return children;
  },
}));
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  accessibilityLabel: vi.fn(), accessibilityValue: vi.fn(), disabled: vi.fn(), frame: vi.fn(), tint: vi.fn(),
}));
vi.mock('@expo/ui/jetpack-compose/modifiers', () => ({ fillMaxWidth: vi.fn(), semantics: vi.fn(), testID: vi.fn() }));
vi.mock('@/theme', async () => ({ useTheme: () => ({ mode: 'light', colors: {} }) }));
vi.mock('@/hooks/useScreenReaderEnabled', () => ({ useScreenReaderEnabled: () => native.screenReader }));

it.each([
  { name: 'iOS', Scrubber: IOSAudioPlayerScrubber, start: () => native.slider.onEditingChanged(true), finish: () => native.slider.onEditingChanged(false) },
  { name: 'Android', Scrubber: AndroidAudioPlayerScrubber, start: () => {}, finish: () => native.slider.onValueChangeFinished() },
])('seeks once after a native $name drag, using its final value', ({ Scrubber, start, finish }) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement('div'));
  const onPreview = vi.fn();
  const onSeek = vi.fn();
  try {
    act(() => root.render(<Scrubber enabled time={4} duration={10} label="Progress" valueText="04 / 10"
      onPreview={onPreview} onSeek={onSeek} />));
    act(() => {
      start();
      native.slider.onValueChange(8);
      native.slider.onValueChange(2);
    });
    expect(onPreview).toHaveBeenLastCalledWith(2);
    expect(onSeek).not.toHaveBeenCalled();
    act(finish);
    expect(onSeek).toHaveBeenCalledExactlyOnceWith(2);
    expect(onPreview).toHaveBeenLastCalledWith(null);
  } finally {
    act(() => root.unmount());
  }
});

it('does not send playback-position echoes back to the transport on iOS', () => {
  const root = createRoot(document.createElement('div'));
  const onSeek = vi.fn();
  const render = () => <IOSAudioPlayerScrubber enabled time={4} duration={10} label="Progress" valueText="04 / 10"
    onPreview={vi.fn()} onSeek={onSeek} />;
  try {
    act(() => root.render(render()));
    act(() => native.slider.onValueChange(3));
    expect(onSeek).not.toHaveBeenCalled();
    native.screenReader = true;
    act(() => root.render(render()));
    act(() => native.slider.onValueChange(5));
    expect(onSeek).toHaveBeenCalledExactlyOnceWith(5);
  } finally {
    native.screenReader = false;
    act(() => root.unmount());
  }
});

function withAndroidScrubber(edge: number, run: (seek: ReturnType<typeof vi.fn>) => void) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.edge = edge;
  const root = createRoot(document.createElement('div'));
  const seek = vi.fn();
  function Player() {
    const [preview, setPreview] = useState<number | null>(null);
    const time = preview ?? 12;
    return <AndroidAudioPlayerScrubber enabled time={time} duration={120} label="Progress" valueText={String(time)}
      onPreview={setPreview} onSeek={seek} />;
  }
  try {
    act(() => root.render(<Player />));
    run(seek);
  } finally {
    act(() => root.unmount());
    native.edge = 800;
    native.committedWidth = 0;
  }
}

function layout(width: number, handler = native.layout) {
  act(() => handler?.({ nativeEvent: { width, height: 48 } }));
}

it('drops an unfinished tablet seek when the measured track narrows', () => {
  withAndroidScrubber(600, (seek) => {
    layout(368);
    act(() => native.slider.onValueChange(92));
    const old = native.slider;
    expect(old.value).toBe(92);
    layout(272);
    expect(native.slider.value).toBe(12);
    act(() => old.onValueChangeFinished());
    expect(seek).not.toHaveBeenCalled();
  });
});

it('ignores late changes, finishes and measurements from the interrupted host during a fresh drag', () => {
  withAndroidScrubber(800, (seek) => {
    layout(272);
    act(() => native.slider.onValueChange(50));
    const old = native.slider;
    const oldLayout = native.layout;
    layout(368);
    layout(368);
    act(() => native.slider.onValueChange(75));
    layout(272, oldLayout);
    act(() => {
      old.onValueChange(110);
      old.onValueChangeFinished();
    });
    expect(seek).not.toHaveBeenCalled();
    expect(native.slider.value).toBe(75);
    act(() => native.slider.onValueChangeFinished());
    expect(seek).toHaveBeenCalledExactlyOnceWith(75);
  });
});

it('keeps the first measurement, repeated widths and a finish preceding the resize', () => {
  withAndroidScrubber(800, (seek) => {
    act(() => native.slider.onValueChange(45));
    layout(368);
    layout(0);
    layout(368);
    act(() => native.slider.onValueChangeFinished());
    layout(272);
    expect(seek).toHaveBeenCalledExactlyOnceWith(45);
    act(() => native.slider.onValueChange(30));
    act(() => native.slider.onValueChangeFinished());
    expect(seek.mock.calls).toEqual([[45], [30]]);
  });
});

it('preserves phone seeks across a track width change', () => {
  withAndroidScrubber(599, (seek) => {
    layout(368);
    act(() => native.slider.onValueChange(45));
    layout(272);
    act(() => native.slider.onValueChangeFinished());
    expect(seek).toHaveBeenCalledExactlyOnceWith(45);
  });
});

it('checks the committed track if finish beats the posted Compose measurement', () => {
  withAndroidScrubber(800, (seek) => {
    native.committedWidth = 368;
    layout(368);
    act(() => native.slider.onValueChange(92));
    native.committedWidth = 272;
    act(() => native.slider.onValueChangeFinished());
    expect(seek).not.toHaveBeenCalled();
    expect(native.slider.value).toBe(12);
  });
});

it('keeps a new drag already started on the resized track before its layout callback', () => {
  withAndroidScrubber(800, (seek) => {
    native.committedWidth = 368;
    layout(368);
    act(() => native.slider.onValueChange(30));
    act(() => native.slider.onValueChangeFinished());
    native.committedWidth = 272;
    act(() => native.slider.onValueChange(46));
    layout(272);
    expect(native.slider.value).toBe(46);
    act(() => native.slider.onValueChangeFinished());
    expect(seek.mock.calls).toEqual([[30], [46]]);
  });
});
