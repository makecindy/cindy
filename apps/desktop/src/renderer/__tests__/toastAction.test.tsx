// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Toast } from '../components/ui/toast/Toast';
import { QuotaResetConfetti } from '../components/status/QuotaResetConfetti';
import { computeConfettiCanvasBounds, runConfettiAnimation } from '../components/ui/confettiEngine';
import { getToastSnapshot, toast } from '../lib/toast';
import { showGithubStarPrompt } from '../lib/githubStarPrompt';

vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));

interface FakeWorkerInstance {
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onmessageerror: ((event: Event) => void) | null;
  posted: Array<{ data: unknown; transfer?: Transferable[] }>;
  terminated: boolean;
  postMessage: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
}

const workerMock = vi.hoisted(() => ({
  instances: [] as FakeWorkerInstance[],
  throwOnConstruct: false,
}));

vi.mock('../components/ui/confetti.worker?worker&inline', () => ({
  default: class FakeConfettiWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onmessageerror: ((event: Event) => void) | null = null;
    posted: Array<{ data: unknown; transfer?: Transferable[] }> = [];
    terminated = false;
    postMessage = vi.fn((data: unknown, transfer?: Transferable[]) => {
      this.posted.push({ data, transfer });
    });
    terminate = vi.fn(() => {
      this.terminated = true;
    });

    constructor() {
      if (workerMock.throwOnConstruct) throw new Error('worker blocked');
      workerMock.instances.push(this);
    }
  },
}));

afterEach(() => {
  cleanup();
  toast.dismissAll();
  if (vi.isFakeTimers()) vi.runOnlyPendingTimers();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('Toast action', () => {
  it('renders an inline close control on a titleless persistent toast and replaces a single slot by id', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    toast.error('Save failed 1', { duration: 0 });
    toast.error('Save failed 2', { duration: 0 });
    const firstId = toast.info('2 remote providers pending', {
      id: 'provider-share-invitations',
      duration: 0,
      dismissLabel: 'Dismiss',
      action: { label: 'Review', onClick: vi.fn() },
      onClose,
    });
    const secondId = toast.info('3 remote providers pending', {
      id: 'provider-share-invitations',
      duration: 0,
      dismissLabel: 'Dismiss',
      action: { label: 'Review', onClick: vi.fn() },
      onClose,
    });
    const thirdId = toast.info('4 remote providers pending', {
      id: 'provider-share-invitations',
      duration: 0,
      dismissLabel: 'Dismiss',
      action: { label: 'Review', onClick: vi.fn() },
      onClose,
    });
    expect(firstId).toBe('provider-share-invitations');
    expect(secondId).toBe('provider-share-invitations');
    expect(thirdId).toBe('provider-share-invitations');
    expect(getToastSnapshot()).toHaveLength(3);
    expect(getToastSnapshot().filter((item) => item.id === 'provider-share-invitations')).toHaveLength(1);
    expect(getToastSnapshot().find((item) => item.id === 'provider-share-invitations')?.message).toBe('4 remote providers pending');

    const item = getToastSnapshot().find((candidate) => candidate.id === 'provider-share-invitations')!;
    render(<Toast item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(getToastSnapshot().find((candidate) => candidate.id === 'provider-share-invitations')?.exiting).toBe(true);

    toast.info('5 remote providers pending', {
      id: 'provider-share-invitations',
      duration: 0,
      dismissLabel: 'Dismiss',
      action: { label: 'Review', onClick: vi.fn() },
    });
    vi.advanceTimersByTime(400);
    expect(onClose).toHaveBeenCalledOnce();
    const revived = getToastSnapshot().find((candidate) => candidate.id === 'provider-share-invitations');
    expect(revived?.exiting).toBe(false);
    expect(revived?.message).toBe('5 remote providers pending');
  });

  it('blocks disabled recovery actions and enables them when the operation finishes', () => {
    const onClick = vi.fn();
    const id = toast.info('Saved changes', { duration: 0, action: { label: 'Restore', onClick, disabled: true } });
    const view = render(<Toast item={getToastSnapshot().find(item => item.id === id)!} />);
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    expect(onClick).not.toHaveBeenCalled();
    toast.update(id, 'Saved changes', { action: { label: 'Restore', onClick, disabled: false } });
    view.rerender(<Toast item={getToastSnapshot().find(item => item.id === id)!} />);
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it.each(['pointer', 'keyboard'])('captures the %s activation point before updating the toast', mode => {
    const onClick = vi.fn();
    render(<Toast item={{ id: 'point', variant: 'info', message: 'Star', duration: 0, createdAt: 0, exiting: false,
      action: { label: 'Star', onClick, keepOpen: true } }} />);
    const button = screen.getByRole('button', { name: 'Star' });
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue({ left: 100, top: 60, width: 120, height: 40 } as DOMRect);
    fireEvent.click(button, mode === 'pointer' ? { detail: 1, clientX: 115, clientY: 75 } : { detail: 0 });
    expect(onClick).toHaveBeenCalledWith(mode === 'pointer' ? { x: 115, y: 75 } : { x: 160, y: 80 });
  });
  it.each(['mouse-first', 'focus-first'])('waits for both pause reasons to clear (%s)', (order) => {
    vi.useFakeTimers();
    const id = toast.error('Connection lost', { action: { label: 'Recover', onClick: vi.fn() } });
    const item = getToastSnapshot().find(candidate => candidate.id === id)!;
    render(<Toast item={item} />);
    const panel = screen.getByRole('alert');
    const action = screen.getByRole('button', { name: 'Recover' });
    if (order === 'mouse-first') { fireEvent.mouseEnter(panel); fireEvent.focus(action); }
    else { fireEvent.focus(action); fireEvent.mouseEnter(panel); }
    vi.advanceTimersByTime(9000);
    expect(getToastSnapshot().find(candidate => candidate.id === id)?.exiting).toBe(false);
    if (order === 'mouse-first') fireEvent.mouseLeave(panel);
    else fireEvent.blur(action, { relatedTarget: document.body });
    vi.advanceTimersByTime(9000);
    expect(getToastSnapshot().find(candidate => candidate.id === id)?.exiting).toBe(false);
    if (order === 'mouse-first') fireEvent.blur(action, { relatedTarget: document.body });
    else fireEvent.mouseLeave(panel);
    vi.advanceTimersByTime(8000);
    expect(getToastSnapshot().find(candidate => candidate.id === id)?.exiting).toBe(true);
  });
  it.each(['button', 'icon'])('keeps async actions open and dismisses with the %s', (kind) => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const id = toast.info('Support the project', {
      title: 'Enjoying Cindy?', icon: 'star', duration: 0, dismissLabel: 'Dismiss', onClose,
      action: { label: 'Star', keepOpen: true, onClick: vi.fn() },
    });
    render(<Toast item={getToastSnapshot().find(item => item.id === id)!} />);
    fireEvent.click(screen.getByRole('button', { name: 'Star' }));
    expect(getToastSnapshot().find(item => item.id === id)?.exiting).toBe(false);
    fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[kind === 'icon' ? 0 : 1]);
    vi.advanceTimersByTime(300);
    expect(onClose).toHaveBeenCalledOnce();
  });
  it('updates the same notification and starts its completion timeout', () => {
    vi.useFakeTimers();
    const id = toast.info('Invitation', { duration: 0 });
    toast.update(id, 'Thanks', { variant: 'success', duration: 5000 });
    vi.advanceTimersByTime(4999);
    expect(getToastSnapshot().find(item => item.id === id)?.exiting).toBe(false);
    vi.advanceTimersByTime(1);
    expect(getToastSnapshot().find(item => item.id === id)?.exiting).toBe(true);
  });
  it('renders one action, runs it, and dismisses the toast', () => {
    const onClick = vi.fn();
    const id = toast.error('Model not switched', {
      action: { label: 'Open Settings', onClick },
    });
    const item = getToastSnapshot().find((candidate) => candidate.id === id);
    expect(item?.action?.label).toBe('Open Settings');

    render(<Toast item={item!} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));

    expect(onClick).toHaveBeenCalledOnce();
    expect(getToastSnapshot().find((candidate) => candidate.id === id)?.exiting).toBe(true);
  });
});

describe('Toast celebration', () => {
  const originalTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
  const originalWorker = globalThis.Worker;
  let transferredOffscreen: Record<string, unknown>;

  beforeEach(() => {
    workerMock.instances.length = 0;
    workerMock.throwOnConstruct = false;
    transferredOffscreen = { width: 0, height: 0 };
    vi.stubGlobal('Worker', class StubWorker {});
    HTMLCanvasElement.prototype.transferControlToOffscreen = vi.fn(
      () => transferredOffscreen as unknown as OffscreenCanvas,
    );
  });

  afterEach(() => {
    HTMLCanvasElement.prototype.transferControlToOffscreen = originalTransfer;
    if (originalWorker === undefined) {
      delete (globalThis as Record<string, unknown>).Worker;
    } else {
      globalThis.Worker = originalWorker;
    }
    vi.unstubAllGlobals();
  });

  it('dismisses the Star acknowledgement after five seconds despite hovering', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    const close = showGithubStarPrompt(() => {}, () => true, {
      star: async () => true, open: async () => ({ success: true }),
    });
    const invitation = getToastSnapshot().find(item => item.icon === 'star')!;
    const view = render(<Toast item={invitation} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'githubStar.action' })); });
    view.rerender(<Toast item={getToastSnapshot().find(item => item.id === invitation.id)!} />);
    const panel = screen.getByRole('status');
    fireEvent.mouseEnter(panel);
    vi.advanceTimersByTime(2500);
    fireEvent.mouseLeave(panel);
    fireEvent.mouseEnter(panel);
    vi.advanceTimersByTime(2499);
    expect(getToastSnapshot().find(item => item.id === invitation.id)?.exiting).toBe(false);
    vi.advanceTimersByTime(1);
    expect(getToastSnapshot().find(item => item.id === invitation.id)?.exiting).toBe(true);
    vi.advanceTimersByTime(300);
    expect(getToastSnapshot().some(item => item.id === invitation.id)).toBe(false);
    close();
  });

  it.each([false, true])('celebrates an explicit success once via off-thread worker, respecting reduced motion (%s)', async reduced => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: reduced })));
    const item = { id: 'burst', variant: 'success' as const, message: 'Thanks', duration: 0, createdAt: 0, exiting: false };
    const view = render(<Toast item={item} />);
    expect(document.querySelector('[data-confetti-burst]')).toBeNull();
    view.rerender(<Toast item={{ ...item, celebrate: true }} />);
    if (reduced) {
      await act(async () => {});
      expect(workerMock.instances).toHaveLength(0);
      expect(document.querySelector('[data-confetti-burst]')).toBeNull();
      return;
    }
    await waitFor(() => expect(workerMock.instances[0]?.posted.length).toBeGreaterThan(0));
    const worker = workerMock.instances[0]!;
    expect(worker.posted[0]?.data).toEqual(expect.objectContaining({
      type: 'start',
      canvas: transferredOffscreen,
      config: expect.objectContaining({ preset: 'star' }),
    }));
    expect(worker.posted[0]?.transfer).toEqual([transferredOffscreen]);
    await act(async () => {
      worker.onmessage?.({ data: { type: 'done' } } as MessageEvent);
    });
    expect(worker.terminated).toBe(true);
    expect(document.querySelector('[data-confetti-burst]')).toBeNull();
    view.rerender(<Toast item={{ ...item, message: 'Still thanks', celebrate: true }} />);
    expect(workerMock.instances).toHaveLength(1);
  });

  it('defers worker start until the next animation frame and cancels cleanly if unmounted early', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })));
    const queued: FrameRequestCallback[] = [];
    const cancelRaf = vi.fn();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      queued.push(cb);
      return queued.length;
    });
    vi.stubGlobal('cancelAnimationFrame', cancelRaf);

    const item = { id: 'early-unmount', variant: 'success' as const, message: 'Thanks', duration: 0, createdAt: 0, exiting: false, celebrate: true };
    const view = render(<Toast item={item} />);
    expect(workerMock.instances).toHaveLength(1);
    const worker = workerMock.instances[0]!;
    expect(worker.posted).toHaveLength(0);
    expect(queued).toHaveLength(1);

    view.rerender(<Toast item={{ ...item, exiting: true }} />);
    expect(cancelRaf).toHaveBeenCalledWith(1);
    expect(worker.posted.some(entry => (entry.data as { type?: string }).type === 'start')).toBe(false);
    expect(worker.terminated).toBe(true);
  });

  it('cancels and terminates an in-flight worker burst when the toast is dismissed', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })));
    const item = { id: 'burst', variant: 'success' as const, message: 'Thanks', duration: 0, createdAt: 0, exiting: false, celebrate: true };
    const view = render(<Toast item={item} />);
    await waitFor(() => expect(workerMock.instances).toHaveLength(1));
    const worker = workerMock.instances[0]!;
    view.rerender(<Toast item={{ ...item, exiting: true }} />);
    expect(document.querySelector('[data-confetti-burst]')).toBeNull();
    expect(worker.posted.some(entry => (entry.data as { type?: string }).type === 'stop')).toBe(true);
    expect(worker.terminated).toBe(true);
  });

  it('terminates an in-flight worker burst when the window becomes hidden', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })));
    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    try {
      render(<Toast item={{ id: 'hide', variant: 'success', message: 'Thanks', duration: 0, createdAt: 0, exiting: false, celebrate: true }} />);
      await waitFor(() => expect(workerMock.instances).toHaveLength(1));
      const worker = workerMock.instances[0]!;
      hiddenSpy.mockReturnValue(true);
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(worker.terminated).toBe(true);
      expect(document.querySelector('[data-confetti-burst]')).toBeNull();
    } finally {
      hiddenSpy.mockRestore();
    }
  });

  it.each([
    { x: 210, y: 100, expectedOrigin: { x: 210, y: 100 } },
    { x: 1500, y: -100, expectedOrigin: { x: 500, y: 0 } },
  ])(
    'clamps saved click origin to a tight bounded canvas after resize ($x, $y)',
    async ({ x, y, expectedOrigin }) => {
      vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })));
      vi.stubGlobal('innerWidth', 800);
      vi.stubGlobal('innerHeight', 400);
      render(<Toast item={{ id: 'origin', variant: 'success', message: 'Thanks', duration: 0, createdAt: 0,
        exiting: false, celebrate: true, celebrationOrigin: { x, y } }} />);
      await waitFor(() => expect(workerMock.instances[0]?.posted.length).toBeGreaterThan(0));
      const start = workerMock.instances[0]!.posted[0]!.data as {
        config: { originX: number; originY: number; width: number; height: number };
      };
      expect({ x: start.config.originX, y: start.config.originY }).toEqual(expectedOrigin);
      expect(start.config.width).toBeLessThanOrEqual(800);
      expect(start.config.height).toBeLessThanOrEqual(400);
    },
  );

  it.each([false, true])('shares the off-thread engine for quota with a compact themed canvas (%s)', async reduced => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: reduced })));
    vi.stubGlobal('innerWidth', 1600);
    vi.stubGlobal('innerHeight', 1000);
    const tokens = ['--card-status-done', '--card-status-awaiting', '--warning-accent', '--card-status-error'];
    const colors = ['#2aae5b', '#19d2c1', '#ea6b17', '#d91f37'];
    const previous = tokens.map(token => document.documentElement.style.getPropertyValue(token));
    tokens.forEach((token, index) => document.documentElement.style.setProperty(token, colors[index]!));
    const anchor = document.createElement('span');
    document.body.append(anchor);
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue({ left: 400, top: 800, width: 80, height: 20 } as DOMRect);
    const onDone = vi.fn();
    try {
      render(<QuotaResetConfetti anchor={anchor} onDone={onDone} />);
      if (reduced) {
        await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
        expect(workerMock.instances).toHaveLength(0);
      } else {
        await waitFor(() => expect(workerMock.instances[0]?.posted.length).toBeGreaterThan(0));
        const worker = workerMock.instances[0]!;
        const start = worker.posted[0]!.data as {
          config: { preset: string; colors: string[]; width: number; height: number; originX: number; originY: number };
        };
        expect(start.config.preset).toBe('quota');
        expect(start.config.colors).toEqual(colors);
        expect(start.config.width).toBeLessThanOrEqual(240);
        expect(start.config.height).toBeLessThanOrEqual(240);
        expect(start.config.originX).toBe(120);
        expect(start.config.originY).toBe(110);
        await act(async () => {
          worker.onmessage?.({ data: { type: 'done' } } as MessageEvent);
        });
        expect(onDone).toHaveBeenCalledOnce();
      }
    } finally {
      anchor.remove();
      tokens.forEach((token, index) => previous[index]
        ? document.documentElement.style.setProperty(token, previous[index]!)
        : document.documentElement.style.removeProperty(token));
    }
  });

  it('batches particle drawing by color and finishes deterministically in the shared engine', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const fills: string[] = [];
    const clearCalls: Array<[number, number, number, number]> = [];
    const fakeCtx = {
      globalAlpha: 1,
      fillStyle: '',
      setTransform: vi.fn(),
      clearRect: vi.fn((x: number, y: number, w: number, h: number) => clearCalls.push([x, y, w, h])),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      ellipse: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(() => fills.push(fakeCtx.fillStyle)),
    };
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => fakeCtx),
    } as unknown as OffscreenCanvas;
    const onDone = vi.fn();

    const bounds = computeConfettiCanvasBounds({ x: 500, y: 400 }, { width: 1200, height: 800 }, 'star');
    expect(bounds.width).toBe(1000);
    expect(bounds.left).toBe(0);

    runConfettiAnimation(
      fakeCanvas,
      { width: bounds.width, height: bounds.height, dpr: 2, originX: bounds.originX, originY: bounds.originY, preset: 'star' },
      onDone,
      () => 0.25,
    );

    expect(fakeCanvas.width).toBe(2000);
    expect(fakeCanvas.height).toBe(1480);

    frames.shift()!(0);
    expect(fills.length).toBeGreaterThan(0);
    expect(fills.length).toBeLessThanOrEqual(7);
    expect(onDone).not.toHaveBeenCalled();

    frames.shift()!(8.33);
    expect(clearCalls).toHaveLength(1);
    const [, , cw, ch] = clearCalls[0]!;
    expect(cw * ch).toBeLessThan(bounds.width * bounds.height * 0.25);

    frames.shift()!(2400);
    expect(onDone).toHaveBeenCalledOnce();
  });
});
