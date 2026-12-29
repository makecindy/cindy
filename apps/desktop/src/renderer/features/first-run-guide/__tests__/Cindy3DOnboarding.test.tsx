// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Cindy3DOnboarding, type Cindy3DOnboardingCopy } from '../Cindy3DOnboarding';

const stage = vi.hoisted(() => ({ draw: vi.fn(), resize: vi.fn(), dispose: vi.fn() }));
vi.mock('../cindy-3d/stage.js', () => ({ createStage: async () => stage }));
vi.mock('@radix-ui/react-dialog', () => ({
  Title: ({ children }: { children: React.ReactNode }) => children,
}));

const copy: Cindy3DOnboardingCopy = {
  pages: [1, 2, 3, 4].map((page) => ({
    title: `Page ${page}`,
    description: `Description ${page}`,
  })),
  themeToLight: 'Light',
  themeToDark: 'Dark',
  skip: 'Skip',
  pagesLabel: 'Pages',
  navigationLabel: 'Navigation',
  pageLabel: (page, title) => `${page}: ${title}`,
  next: 'Next',
  start: 'Start',
  demo: 'Demo',
  stopDemo: 'Stop demo',
  back: 'Back',
};

let frames: Map<number, FrameRequestCallback>;
let query: EventTarget & { matches: boolean };
let hidden: boolean;
let clock: number;
let frameId: number;

beforeEach(() => {
  frames = new Map();
  query = Object.assign(new EventTarget(), { matches: true });
  hidden = false;
  clock = 100;
  frameId = 0;
  vi.stubGlobal('WebGL2RenderingContext', function WebGL2RenderingContext() {});
  vi.stubGlobal('matchMedia', () => query);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++frameId;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function advanceFrame() {
  clock += 80;
  act(() => {
    const pending = [...frames.entries()];
    for (const [id, callback] of pending) {
      frames.delete(id);
      callback(clock);
    }
  });
}

function setReduced(matches: boolean) {
  act(() => {
    query.matches = matches;
    query.dispatchEvent(new Event('change'));
  });
}

function setHidden(value: boolean) {
  act(() => {
    hidden = value;
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

async function showGuide() {
  const view = render(<Cindy3DOnboarding copy={copy} onSkip={vi.fn()} onComplete={vi.fn()} />);
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  expect(view.container.querySelector('[data-render="webgl"]')).toBeTruthy();
  advanceFrame();
  return view;
}

it('draws reduced scenes on demand and settles after each interaction', async () => {
  await showGuide();
  expect(stage.draw).toHaveBeenLastCalledWith(0, 0, true, true);
  expect(frames.size).toBe(0);
  const count = stage.draw.mock.calls.length;
  advanceFrame();
  expect(stage.draw).toHaveBeenCalledTimes(count);
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  advanceFrame();
  expect(stage.draw).toHaveBeenLastCalledWith(1, 0, true, true);
  expect(frames.size).toBe(0);
  fireEvent.keyDown(window, { key: 'ArrowLeft' });
  advanceFrame();
  expect(stage.draw).toHaveBeenLastCalledWith(0, 0, true, true);
  fireEvent.click(screen.getByRole('button', { name: 'Light' }));
  advanceFrame();
  expect(stage.draw).toHaveBeenLastCalledWith(0, 0, false, true);
  fireEvent(window, new Event('resize'));
  advanceFrame();
  expect(stage.draw).toHaveBeenCalledTimes(count + 4);
  expect(frames.size).toBe(0);
});

it('runs the reduced demo clock but draws only its changed pages', async () => {
  await showGuide();
  stage.draw.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Demo' }));
  for (let i = 0; i < 100; i++) advanceFrame();
  expect(stage.draw.mock.calls.map(([position]) => position)).toEqual([0, 1, 2, 3]);
  expect(screen.getByRole('button', { name: 'Start' })).toBeTruthy();
  expect(frames.size).toBe(0);
});

it('wakes normal motion, settles when reduced is selected mid-transition, and redraws on visibility recovery', async () => {
  await showGuide();
  setReduced(false);
  advanceFrame();
  advanceFrame();
  expect(stage.draw).toHaveBeenLastCalledWith(0, expect.any(Number), true, false);
  expect(frames.size).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  advanceFrame();
  expect(stage.draw.mock.lastCall?.[0]).toBeGreaterThan(0);
  expect(stage.draw.mock.lastCall?.[0]).toBeLessThan(1);
  setReduced(true);
  advanceFrame();
  expect(stage.draw).toHaveBeenLastCalledWith(1, 0, true, true);
  expect(frames.size).toBe(0);
  setHidden(true);
  const count = stage.draw.mock.calls.length;
  fireEvent(window, new Event('resize'));
  advanceFrame();
  expect(stage.draw).toHaveBeenCalledTimes(count);
  setHidden(false);
  advanceFrame();
  expect(stage.draw).toHaveBeenCalledTimes(count + 1);
  expect(frames.size).toBe(0);
});

it('cancels the pending frame on unmount', async () => {
  query.matches = false;
  const view = await showGuide();
  expect(frames.size).toBe(1);
  const count = stage.draw.mock.calls.length;
  view.unmount();
  expect(frames.size).toBe(0);
  advanceFrame();
  expect(stage.draw).toHaveBeenCalledTimes(count);
});
