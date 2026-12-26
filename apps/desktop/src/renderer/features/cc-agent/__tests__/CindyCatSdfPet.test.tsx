// @vitest-environment jsdom
import { StrictMode, useRef } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultLight } from '@/themes/builtin/default-light';
import { themeService } from '@/themes/theme-service';
import { publicToolPhase } from '../../../../shared/workingStatus';
import { BotAvatar, LIVE_BLACK_CAT_AVATAR } from '@/features/bots/BotAvatar';
import {
  companionPresenceKey,
  resetSidebarCompanionVisibilityForTest,
  setSidebarCompanionVisibleForTest,
  useIsCompanionVisibleInSidebar,
  useReportSidebarCompanionVisibility,
} from '@/features/bots/companionSidebarVisibility';
import { companionDragProps } from '@/features/bots/companionDragProps';
import { resolveCompanionCatState } from '@/features/bots/companionCatState';
import {
  clearComposerTypingActive,
  isCompanionTypingActive,
  isCompanionVoiceActive,
  pulseComposerTypingActive,
  setComposerVoiceInputActive,
  setMessageReadAloudVoiceActive,
  useCompanionTypingActiveIds,
  useCompanionVoiceActiveIds,
} from '@/features/bots/companionVoiceActivity';
import {
  CindyCatSdfPet,
  createCompanionDwellTracker,
  makeSpring,
  MAX_WEBGL_INSTANCES,
  resolveCompanionDwellState,
  stepSpring,
} from '../CindyCatSdfPet';

function mockWebGL() {
  vi.stubGlobal('OffscreenCanvas', class {
    private pixels = new Uint8ClampedArray(16);
    getContext() {
      const pixels = this.pixels;
      return {
        fillStyle: '',
        fillRect(index: number) {
          const hex = this.fillStyle.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/i);
          if (hex) pixels.set((hex[1] + (hex[2] ?? 'ff')).match(/../g)!.map(v => parseInt(v, 16)), index * 4);
        },
        getImageData: () => ({ data: pixels }),
      };
    }
  });
  const loseContext = vi.fn();
  const context = {
    createShader: () => ({}), createProgram: () => ({}), getShaderParameter: () => true,
    getProgramParameter: () => true, getParameter: () => '', getExtension: (name: string) => name === 'WEBGL_lose_context' ? { loseContext } : null,
    shaderSource: vi.fn(), compileShader: vi.fn(), attachShader: vi.fn(), linkProgram: vi.fn(),
    deleteShader: vi.fn(), useProgram: vi.fn(), createVertexArray: () => ({}), bindVertexArray: vi.fn(),
    getUniformLocation: (_program: unknown, name: string) => name, viewport: vi.fn(), deleteVertexArray: vi.fn(), deleteProgram: vi.fn(),
    clearColor: vi.fn(), clear: vi.fn(), uniform4f: vi.fn(), uniform2f: vi.fn(), uniform1f: vi.fn(), uniform1i: vi.fn(), drawArrays: vi.fn(),
  };
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockImplementation(() => context as unknown as WebGL2RenderingContext);
  return { context, getContext, loseContext };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetSidebarCompanionVisibilityForTest();
});

describe('resolveCompanionCatState & MCP/plugin tool classification', () => {
  it('holds an unanswered choice through completion while preserving error and offline states', () => {
    for (const phase of ['running', 'completed', 'idle']) {
      expect(resolveCompanionCatState({ hasPendingChoice: true, activity: { phase } })).toBe('awaiting');
    }
    expect(resolveCompanionCatState({ hasPendingChoice: true, activity: { phase: 'error' } })).toBe('error');
    expect(resolveCompanionCatState({ hasPendingChoice: true, online: false })).toBe('offline');
    expect(resolveCompanionCatState({ hasPendingChoice: false, activity: { phase: 'running' } })).toBe('thinking');
  });

  it('maps companion roster status, workingPhase, tool processing, and online state accurately', () => {
    expect(resolveCompanionCatState({ status: 'idle', online: false })).toBe('offline');
    expect(resolveCompanionCatState({ status: 'awaiting' })).toBe('awaiting');
    expect(resolveCompanionCatState({ activity: { phase: 'needs-interaction' } })).toBe('awaiting');
    expect(resolveCompanionCatState({ status: 'error' })).toBe('error');
    expect(resolveCompanionCatState({ activity: { phase: 'error' } })).toBe('error');
    expect(resolveCompanionCatState({ status: 'running', workingPhase: 'thinking' })).toBe('thinking');
    expect(resolveCompanionCatState({ status: 'running', workingPhase: 'replying' })).toBe('replying');
    expect(resolveCompanionCatState({ status: 'running', workingPhase: 'replying', voiceActive: false })).toBe('replying');
    expect(resolveCompanionCatState({ status: 'idle', voiceActive: true })).toBe('voice');
    expect(resolveCompanionCatState({ status: 'running', workingPhase: 'replying', voiceActive: true })).toBe('voice');
    expect(resolveCompanionCatState({ status: 'running', workingPhase: 'searching' })).toBe('searching');
    expect(resolveCompanionCatState({ status: 'running', workingPhase: 'reading-file' })).toBe('searching');
    expect(resolveCompanionCatState({ status: 'running', workingPhase: 'saving-file' })).toBe('working');
    expect(resolveCompanionCatState({ status: 'running', workingPhase: 'testing' })).toBe('working');
    expect(resolveCompanionCatState({ status: 'running', workingPhase: 'processing' })).toBe('working');
    expect(
      resolveCompanionCatState({
        status: 'running',
        workingPhase: 'processing',
        activity: { phase: 'running', detail: '搜索飞书文档', detailSource: 'tool' },
      }),
    ).toBe('searching');
    expect(
      resolveCompanionCatState({
        status: 'running',
        workingPhase: 'processing',
        activity: { phase: 'running', detail: '运行构建命令', detailSource: 'tool' },
      }),
    ).toBe('working');
    expect(resolveCompanionCatState({ status: 'idle', typingActive: true })).toBe('listening');
    expect(resolveCompanionCatState({ status: 'done', typingActive: true })).toBe('listening');
    expect(resolveCompanionCatState({ status: 'running', workingPhase: 'thinking', typingActive: true })).toBe('thinking');
    expect(resolveCompanionCatState({ status: 'unread' })).toBe('unread');
    expect(resolveCompanionCatState({ status: 'done' })).toBe('done');
    expect(resolveCompanionCatState({ status: 'idle' })).toBe('idle');
  });

  it('classifies MCP/plugin read-search and write-check tools without breaking exec/memory contracts', () => {
    expect(publicToolPhase('mcp__cindy_docs__run_tool', { name: 'search_docs' })).toBe('searching');
    expect(publicToolPhase('mcp__cindy_feishu_bot__run_tool', { name: 'list_messages' })).toBe('searching-files');
    expect(publicToolPhase('mcp__cindy_exec__Write', { file_path: '/tmp/a.ts' })).toBe('saving-file');
    expect(publicToolPhase('mcp__cindy_exec__Edit', { file_path: '/tmp/a.ts' })).toBe('saving-file');
    expect(publicToolPhase('mcp__cindy_browser__call_tool', { name: 'navigate' })).toBe('reading-web');
    expect(publicToolPhase('mcp__cindy_ghost__ghost_call', { tool: 'findMessages' })).toBe('searching-files');
    expect(publicToolPhase('mcp__cindy_helper__call_tool', { name: 'get_settings_link' })).toBe('searching-files');
    expect(publicToolPhase('mcp__cindy_plugin__send_message', {})).toBe('processing');
    expect(publicToolPhase('mcp__cindy_plugin__typecheck', {})).toBe('checking');
    expect(publicToolPhase('exec', { command: 'memory_write' })).toBe('processing');
    expect(publicToolPhase('untrusted_memory_write', {})).toBe('processing');
  });

  it('tracks real composer dictation, typing listening, and TTS read-aloud without false positives', () => {
    let activeIds: ReadonlySet<string> = new Set();
    let typingIds: ReadonlySet<string> = new Set();
    function Probe() {
      activeIds = useCompanionVoiceActiveIds();
      typingIds = useCompanionTypingActiveIds();
      return null;
    }
    render(<Probe />);
    expect(isCompanionVoiceActive(activeIds, 'sess-1', 'bot-1')).toBe(false);
    expect(isCompanionTypingActive(typingIds, 'sess-1')).toBe(false);

    act(() => setComposerVoiceInputActive('sess-1', true));
    expect(isCompanionVoiceActive(activeIds, 'sess-1', 'bot-1')).toBe(true);
    expect(isCompanionVoiceActive(activeIds, 'sess-2', 'bot-2')).toBe(false);
    act(() => setComposerVoiceInputActive('sess-1', false));
    expect(isCompanionVoiceActive(activeIds, 'sess-1', 'bot-1')).toBe(false);

    act(() => setMessageReadAloudVoiceActive('sess-1', 'bot-1', true));
    expect(isCompanionVoiceActive(activeIds, 'sess-1', 'bot-1')).toBe(true);
    act(() => setMessageReadAloudVoiceActive('sess-1', 'bot-1', false));
    expect(isCompanionVoiceActive(activeIds, 'sess-1', 'bot-1')).toBe(false);

    act(() => pulseComposerTypingActive('sess-1'));
    expect(isCompanionTypingActive(typingIds, 'sess-1')).toBe(true);
    act(() => clearComposerTypingActive('sess-1'));
    expect(isCompanionTypingActive(typingIds, 'sess-1')).toBe(false);
  });
});

describe('minimum dwell, read-safe completion celebration, and low-FPS spring stability', () => {
  it('celebrates a newly mounted done avatar once, including an immediately read completion', () => {
    for (const raw of ['done', 'idle'] as const) {
      const tracker = createCompanionDwellTracker('done', 5000);
      expect(resolveCompanionDwellState(tracker, 'done', 5000)).toBe('done');
      expect(resolveCompanionDwellState(tracker, raw, 7799)).toBe('done');
      expect(resolveCompanionDwellState(tracker, raw, 7800)).toBe('idle');
      expect(resolveCompanionDwellState(tracker, raw, 7900)).toBe('idle');
    }
  });

  it('holds short working/searching states long enough to be seen, preempts immediately on urgent states, and celebrates done even when read', () => {
    const tracker = createCompanionDwellTracker('idle', 0);
    expect(resolveCompanionDwellState(tracker, 'working', 100)).toBe('working');
    expect(resolveCompanionDwellState(tracker, 'thinking', 400)).toBe('working');
    expect(resolveCompanionDwellState(tracker, 'idle', 1800)).toBe('done');
    expect(resolveCompanionDwellState(tracker, 'idle', 3200)).toBe('done');
    expect(resolveCompanionDwellState(tracker, 'idle', 4700)).toBe('idle');

    expect(resolveCompanionDwellState(tracker, 'working', 5000)).toBe('working');
    expect(resolveCompanionDwellState(tracker, 'voice', 5100)).toBe('voice');
    expect(resolveCompanionDwellState(tracker, 'awaiting', 5150)).toBe('awaiting');
    expect(resolveCompanionDwellState(tracker, 'error', 5200)).toBe('error');
  });

  it('integrates stiff eyelid springs smoothly at 15fps and 30fps without numerical blow-up or jitter', () => {
    for (const dt of [1 / 60, 1 / 30, 1 / 15]) {
      const sp = makeSpring(1.0, 24.0, 0.96);
      sp.t = 0.05;
      let maxVal = -Infinity;
      let minVal = Infinity;
      for (let i = 0; i < 40; i++) {
        const x = stepSpring(sp, dt);
        expect(Number.isFinite(x)).toBe(true);
        maxVal = Math.max(maxVal, x);
        minVal = Math.min(minVal, x);
      }
      expect(maxVal).toBeLessThanOrEqual(1.05);
      expect(minVal).toBeGreaterThanOrEqual(0.0);
      expect(Math.abs(sp.x - 0.05)).toBeLessThan(0.02);
    }
  });
});

describe('CindyCatSdfPet, per-companion live avatar selection, and drag isolation', () => {
  it('gracefully falls back to the black-cat SVG silhouette in companion mode when WebGL2 is unavailable', () => {
    const { getByTestId, rerender } = render(
      <CindyCatSdfPet size={44} companionState="idle" testId="companion-cat" />,
    );
    expect(getByTestId('companion-cat').querySelector('svg')).not.toBeNull();

    rerender(<CindyCatSdfPet size={44} companionState="working" testId="companion-cat" />);
    expect(getByTestId('companion-cat').querySelector('svg')).not.toBeNull();

    rerender(<CindyCatSdfPet size={44} companionState="listening" testId="companion-cat" />);
    expect(getByTestId('companion-cat').querySelector('svg')).not.toBeNull();

    rerender(<CindyCatSdfPet size={44} companionState="error" testId="companion-cat" />);
    expect(getByTestId('companion-cat').querySelector('svg')).not.toBeNull();
  });

  it('refreshes the desktop palette on the existing canvas without a theme service event', () => {
    const { context, getContext } = mockWebGL();
    const scene = render(<CindyCatSdfPet still paletteKey="first" />);
    const canvas = scene.container.querySelector('canvas')!;
    context.uniform4f.mockClear();
    canvas.style.setProperty('--companion-black-cat-body', '#00ff00');
    scene.rerender(<CindyCatSdfPet still paletteKey="second" />);
    expect(context.uniform4f).toHaveBeenCalledWith('u_body', 0, 1, 0, 1);
    expect(scene.container.querySelector('canvas')).toBe(canvas);
    expect(getContext).toHaveBeenCalledTimes(1);
    context.uniform4f.mockClear();
    scene.rerender(<CindyCatSdfPet still paletteKey="second" />);
    expect(context.uniform4f).not.toHaveBeenCalled();
  });

  it('updates all four shader colors when switching themes within the same light mode', () => {
    const { context, getContext } = mockWebGL();
    const previous = themeService.getCurrentTheme() ?? defaultLight;
    const first = { ...defaultLight, id: 'cat-palette-a', colors: {
      'companion-black-cat-body': '#ff0000', 'companion-black-cat-collar': '#00ff00',
      'companion-black-cat-eyes': '#0000ff', 'companion-black-cat-outline': '#ffffff',
    } };
    try {
      themeService.applyTheme(first);
      const { unmount } = render(<CindyCatSdfPet still />);
      expect(context.uniform4f.mock.calls).toEqual([
        ['u_body', 1, 0, 0, 1], ['u_collar', 0, 1, 0, 1],
        ['u_eyes', 0, 0, 1, 1], ['u_outline', 1, 1, 1, 1],
      ]);
      context.uniform4f.mockClear();
      context.drawArrays.mockClear();
      act(() => themeService.applyTheme({ ...first, id: 'cat-palette-b', colors: {
        'companion-black-cat-body': '#00ff00', 'companion-black-cat-collar': '#0000ff',
        'companion-black-cat-eyes': '#ffffff', 'companion-black-cat-outline': '#ff000080',
      } }));
      expect(context.uniform4f.mock.calls).toEqual([
        ['u_body', 0, 1, 0, 1], ['u_collar', 0, 0, 1, 1],
        ['u_eyes', 1, 1, 1, 1], ['u_outline', 128 / 255, 0, 0, 128 / 255],
      ]);
      expect(context.drawArrays).toHaveBeenCalledTimes(1);
      expect(getContext).toHaveBeenCalledTimes(1);
      unmount();
    } finally {
      act(() => themeService.applyTheme(previous));
    }
  });

  it.each([false, true])('pauses WebGL offscreen and resumes with still mode %s', (still) => {
    const { context, getContext } = mockWebGL();
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = ++nextFrame;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    let setVisible: (visible: boolean) => void = () => { throw new Error('Expected an intersection observer'); };
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) {
        setVisible = (visible) => {
          callback([{ isIntersecting: visible } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        };
      }
      observe() {}
      disconnect() {}
    });
    const runFrame = () => {
      const scheduled = [...frames.values()];
      frames.clear();
      scheduled.forEach(callback => callback(performance.now() + 16));
    };

    const { rerender } = render(<CindyCatSdfPet still={still} />);
    act(runFrame);
    expect(context.drawArrays).toHaveBeenCalled();
    context.drawArrays.mockClear();

    act(() => setVisible(false));
    rerender(<CindyCatSdfPet still={still} companionState="working" />);
    vi.advanceTimersByTime(75);
    expect(frames.size).toBe(0);
    act(runFrame);
    expect(context.drawArrays).not.toHaveBeenCalled();

    act(() => setVisible(true));
    act(runFrame);
    expect(context.drawArrays).toHaveBeenCalledTimes(1);
    expect(getContext).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(75);
    expect(frames.size).toBe(still ? 0 : 1);
  });

  it('loses the context once on ordinary unmount, ignoring its own context-loss event', () => {
    const { loseContext } = mockWebGL();
    const { container, unmount } = render(<CindyCatSdfPet still />);
    const canvas = container.querySelector('canvas')!;
    const event = new Event('webglcontextlost', { cancelable: true });
    loseContext.mockImplementation(() => canvas.dispatchEvent(event));
    unmount();
    expect(loseContext).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(false);
  });

  it('permanently falls back on browser loss without opting into restoration of the detached canvas', () => {
    const { getContext, loseContext } = mockWebGL();
    const { container, unmount } = render(<CindyCatSdfPet still />);
    const canvas = container.querySelector('canvas')!;
    const loss = new Event('webglcontextlost', { cancelable: true });
    act(() => { canvas.dispatchEvent(loss); });
    expect(loss.defaultPrevented).toBe(false);
    expect(canvas.isConnected).toBe(false);
    act(() => { canvas.dispatchEvent(new Event('webglcontextrestored')); });
    expect(container.querySelector('svg')).toBeTruthy();
    unmount();
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(loseContext).not.toHaveBeenCalled();
  });

  it('uses a fresh canvas after a Strict Mode effect restart or a size change', () => {
    const { getContext, loseContext } = mockWebGL();
    const avatar = (size: number) => <StrictMode><CindyCatSdfPet size={size} still /></StrictMode>;
    const { container, rerender, unmount } = render(avatar(32));
    const previous = container.querySelector('canvas');
    rerender(avatar(48));
    expect(container.querySelector('canvas')).toBeTruthy();
    expect(container.querySelector('canvas')).not.toBe(previous);
    expect(new Set(getContext.mock.contexts).size).toBe(getContext.mock.calls.length);
    unmount();
    expect(loseContext.mock.calls.length).toBe(getContext.mock.calls.length);
  });

  it.each(['idle', 'done'] as const)('renders the current still pose when working ends early in %s', (next) => {
    const { context } = mockWebGL();
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const { rerender } = render(<CindyCatSdfPet still companionState="working" />);
    expect(context.uniform1f).toHaveBeenCalledWith('u_pawShow', 1);
    context.uniform1f.mockClear();
    now.mockReturnValue(1100);
    rerender(<CindyCatSdfPet still companionState={next} />);
    expect(context.uniform1f).toHaveBeenCalledWith('u_pawShow', 0);
    expect(context.uniform1f).toHaveBeenCalledWith('u_happy', next === 'done' ? 1 : 0);
  });

  it.each([true, false])('keeps state poses after two taps with still mode initially %s', (initiallyStill) => {
    const { context } = mockWebGL();
    const avatar = (still: boolean, state: 'idle' | 'working' | 'error') =>
      <CindyCatSdfPet still={still} interactive companionState={state} />;
    const { container, rerender } = render(avatar(initiallyStill, 'idle'));
    const canvas = container.querySelector('canvas')!;
    for (let i = 0; i < 2; i++) {
      for (const type of ['pointerdown', 'pointerup']) {
        fireEvent(canvas, new MouseEvent(type, { bubbles: true, button: 0, clientX: 4, clientY: 4 }));
      }
    }
    context.uniform1f.mockClear();
    rerender(avatar(true, 'error'));
    expect(context.uniform1f).toHaveBeenCalledWith('u_angry', 1);
    context.uniform1f.mockClear();
    rerender(avatar(true, 'working'));
    expect(context.uniform1f).toHaveBeenCalledWith('u_pawShow', 1);
  });

  it('gives a freed slot to a visible waiter after an offscreen high-priority cat is evicted', () => {
    mockWebGL();
    const visibility = new Map<Element, (visible: boolean) => void>();
    class Observer {
      constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe(element: Element) {
        visibility.set(element, visible => this.callback([{ isIntersecting: visible }]));
      }
      disconnect() {}
    }
    vi.stubGlobal('IntersectionObserver', Observer);
    try {
      const ids = Array.from({ length: MAX_WEBGL_INSTANCES }, (_, i) => i);
      const renderCats = (cats: number[]) => cats.map(id =>
        <CindyCatSdfPet key={id} testId={String(id)} priority={id === 0 ? 'high' : 'normal'} still />);
      const { getByTestId, rerender } = render(renderCats(ids));
      act(() => visibility.get(getByTestId('0').parentElement!)!(false));
      const newcomer = MAX_WEBGL_INSTANCES;
      const waiter = newcomer + 1;
      rerender(renderCats([...ids, newcomer]));
      expect(getByTestId('0').querySelector('svg')).toBeTruthy();
      rerender(renderCats([...ids, newcomer, waiter]));
      expect(getByTestId(String(waiter)).querySelector('svg')).toBeTruthy();
      rerender(renderCats([...ids, waiter]));
      expect(getByTestId('0').querySelector('svg')).toBeTruthy();
      expect(getByTestId(String(waiter)).tagName).toBe('CANVAS');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('queues a demoted visible cat at its current priority after eviction', () => {
    mockWebGL();
    const ids = Array.from({ length: MAX_WEBGL_INSTANCES + 1 }, (_, id) => id);
    const cats = (demoted: boolean, extra: boolean) => <>
      {ids.map(id => <CindyCatSdfPet key={id} testId={String(id)}
        priority={id === 0 && !demoted ? 'high' : 'normal'} still />)}
      {extra && <CindyCatSdfPet key="extra" priority="high" still />}
    </>;
    const { getByTestId, rerender } = render(cats(false, false));
    const waiter = String(MAX_WEBGL_INSTANCES);
    expect(getByTestId(waiter).querySelector('svg')).toBeTruthy();
    rerender(cats(true, false));
    rerender(cats(true, true));
    expect(getByTestId('0').querySelector('svg')).toBeTruthy();
    rerender(cats(true, false));
    expect(getByTestId(waiter).tagName).toBe('CANVAS');
    expect(getByTestId('0').querySelector('svg')).toBeTruthy();
  });

  it('reserves scarce WebGL slots for visible high-priority cats and restores a waiting avatar', () => {
    const { getContext } = mockWebGL();
    const avatars = (high: boolean) => <>
      {Array.from({ length: MAX_WEBGL_INSTANCES + 1 }, (_, i) =>
        <CindyCatSdfPet key={i} testId={`normal-${i}`} />)}
      {high && <CindyCatSdfPet key="selected" priority="high" testId="selected" />}
    </>;
    try {
      const { container, getByTestId, rerender } = render(avatars(false));
      expect(container.querySelectorAll('canvas')).toHaveLength(MAX_WEBGL_INSTANCES);
      expect(getByTestId(`normal-${MAX_WEBGL_INSTANCES}`).querySelector('svg')).toBeTruthy();
      rerender(avatars(true));
      expect(getByTestId('selected').tagName).toBe('CANVAS');
      expect(container.querySelectorAll('canvas')).toHaveLength(MAX_WEBGL_INSTANCES);
      rerender(avatars(false));
      expect(getByTestId(`normal-${MAX_WEBGL_INSTANCES}`).tagName).toBe('CANVAS');
      expect(container.querySelectorAll('canvas')).toHaveLength(MAX_WEBGL_INSTANCES);
    } finally {
      cleanup();
      getContext.mockRestore();
    }
  });

  it('renders live black cat ONLY for companions who picked LIVE_BLACK_CAT_AVATAR by default, keeping other avatars intact', () => {
    const { container, rerender } = render(
      <BotAvatar bot={{ name: 'BlackCat', avatar: LIVE_BLACK_CAT_AVATAR, avatarColor: 'violet' }} size="row" liveState="working" interactive />,
    );
    const liveWrap = container.querySelector('[data-companion-live-cat="working"]');
    expect(liveWrap).not.toBeNull();
    expect(liveWrap?.getAttribute('data-companion-cat-interactive')).toBe('true');

    rerender(<BotAvatar bot={{ name: 'BlackCat', avatar: LIVE_BLACK_CAT_AVATAR, avatarColor: 'violet' }} size="sm" />);
    expect(container.querySelector('[data-companion-live-cat]')).toBeNull();
    expect(container.querySelector('[data-companion-static-cat="true"]')).not.toBeNull();
    expect(container.querySelector('canvas')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();

    rerender(<BotAvatar bot={{ name: 'NormalBot', avatar: '🐱', avatarColor: 'violet' }} size="row" liveState="working" />);
    expect(container.querySelector('[data-companion-live-cat]')).toBeNull();
    expect(container.textContent).toBe('🐱');
  });

  it('blocks native HTML5 sidebar row drag when drag originates on an interactive live cat avatar', () => {
    const dragProps = companionDragProps('/bots/bot-1', 'BlackCat');
    const { container } = render(
      <button type="button" {...dragProps}>
        <BotAvatar bot={{ name: 'BlackCat', avatar: LIVE_BLACK_CAT_AVATAR }} size="row" liveState="idle" interactive />
      </button>,
    );
    const catWrap = container.querySelector('[data-companion-cat-interactive="true"]')!;
    const dragEvent = new Event('dragstart', { bubbles: true, cancelable: true });
    Object.defineProperty(dragEvent, 'dataTransfer', {
      value: { setData: vi.fn(), effectAllowed: 'none' },
    });
    fireEvent(catWrap, dragEvent);
    expect(dragEvent.defaultPrevented).toBe(true);
  });

  it('hands off the live avatar to a fixed peek drawer inside the zero-width sidebar wrapper', async () => {
    const key = companionPresenceKey('peek-cat');
    let avatarTop = 35;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.pluginUiElement === 'sidebar') return new DOMRect(0, 0, 0, 400);
      if (this.tagName === 'ASIDE') return new DOMRect(0, 0, 260, 400);
      if (this.dataset.testid === 'scroll-area') return new DOMRect(0, 25, 260, 300);
      return new DOMRect(20, avatarTop, 40, 40);
    });
    function SidebarAvatar() {
      const ref = useRef<HTMLSpanElement>(null);
      const visible = useReportSidebarCompanionVisibility(key, ref);
      return <span ref={ref} style={{ opacity: 1 }} data-testid={visible ? 'sidebar-live-cat' : 'sidebar-static-cat'} />;
    }
    function HeaderAvatar() {
      const inSidebar = useIsCompanionVisibleInSidebar(key);
      return inSidebar ? null : <span data-testid="header-live-cat" />;
    }
    function Avatars({ peek }: { peek: boolean }) {
      return <>
        <div data-plugin-ui-element="sidebar" style={{ overflow: 'visible', opacity: 1 }}>
          <aside style={{ position: 'fixed', overflowX: 'hidden', overflowY: 'hidden', opacity: 1 }} hidden={!peek}>
            <div data-testid="scroll-area" style={{ overflowY: 'auto', opacity: 1 }}>
              <SidebarAvatar />
            </div>
          </aside>
        </div>
        <HeaderAvatar />
      </>;
    }
    const { getByTestId, queryByTestId, rerender } = render(<Avatars peek={false} />);
    expect(getByTestId('header-live-cat')).toBeTruthy();

    await act(async () => { rerender(<Avatars peek />); });
    expect(getByTestId('sidebar-live-cat')).toBeTruthy();
    expect(queryByTestId('header-live-cat')).toBeNull();

    avatarTop = 330;
    fireEvent.scroll(getByTestId('scroll-area'));
    expect(getByTestId('header-live-cat')).toBeTruthy();
    expect(queryByTestId('sidebar-live-cat')).toBeNull();
  });

  it('tracks sidebar companion visibility reactively so header only mounts one live cat when sidebar hides or scrolls past it', () => {
    const key = companionPresenceKey('bot-live');
    let visible = false;
    function Probe() {
      visible = useIsCompanionVisibleInSidebar(key);
      return null;
    }
    render(<Probe />);
    expect(visible).toBe(false);

    act(() => setSidebarCompanionVisibleForTest(key, true));
    expect(visible).toBe(true);

    act(() => setSidebarCompanionVisibleForTest(key, false));
    expect(visible).toBe(false);
  });
});
