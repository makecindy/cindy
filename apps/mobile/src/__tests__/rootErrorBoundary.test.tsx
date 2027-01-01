// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RootErrorBoundary } from '@/components/RootErrorBoundary';
import { consumeRenderErrorBoundary, RenderDiagnosticBoundary } from '@/debug/renderErrorBoundary';

const mock = vi.hoisted(() => ({ settled: true, record: vi.fn(), recordLaunch: vi.fn() }));
vi.mock('@/debug/jsErrorGuard', () => ({
  launchSettled: () => mock.settled,
  recordJsError: mock.record,
  recordLaunchJsError: mock.recordLaunch,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let broken: boolean;
const boom = new TypeError('render failed');
function Screen() {
  if (broken) throw boom;
  return createElement('p', null, 'business tree');
}
function EffectCrashScreen({ error }: { error: Error }) {
  useEffect(() => {
    throw error;
  }, [error]);
  return createElement('p', null, 'mounted');
}
function tree() {
  return createElement(RootErrorBoundary, {
    fallback: (retry: () => void) => createElement('button', { onClick: retry }, 'retry'),
    children: createElement(Screen),
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  mock.settled = true; broken = true;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  container = document.createElement('div'); document.body.append(container);
});
afterEach(() => { container.remove(); consumeRenderErrorBoundary(boom); vi.restoreAllMocks(); });

it('shows the retry page after the launch window and remounts the tree on retry', async () => {
  const uncaught = vi.fn();
  const root = createRoot(container, { onUncaughtError: uncaught });
  await act(async () => { root.render(tree()); });
  expect(container.textContent).toBe('retry');
  expect(mock.record).toHaveBeenCalledExactlyOnceWith('render', boom);
  expect(uncaught).not.toHaveBeenCalled();
  broken = false;
  await act(async () => { container.querySelector('button')!.click(); });
  expect(container.textContent).toBe('business tree');
  await act(async () => { root.unmount(); });
});

it('tags render errors with the innermost nested diagnostic boundary without altering RootErrorBoundary recovery', async () => {
  const uncaught = vi.fn();
  const root = createRoot(container, { onUncaughtError: uncaught });
  const nested = createElement(RootErrorBoundary, {
    fallback: (retry: () => void) => createElement('button', { onClick: retry }, 'retry'),
    children: createElement(
      RenderDiagnosticBoundary,
      { name: 'session-root', children: createElement(
        RenderDiagnosticBoundary,
        { name: 'session-messages', children: createElement(
          RenderDiagnosticBoundary,
          { name: 'session-interaction', children: createElement(Screen) },
        ) },
      ) },
    ),
  });
  await act(async () => { root.render(nested); });
  expect(container.textContent).toBe('retry');
  expect(mock.record).toHaveBeenCalledExactlyOnceWith('render', boom);
  expect(consumeRenderErrorBoundary(boom)).toBe('session-interaction');
  broken = false;
  await act(async () => { container.querySelector('button')!.click(); });
  expect(container.textContent).toBe('business tree');
  await act(async () => { root.unmount(); });
});

it('tags passive effect throws with the enclosing diagnostic boundary', async () => {
  const effectBoom = new RangeError('Invalid time value');
  const uncaught = vi.fn();
  const root = createRoot(container, { onUncaughtError: uncaught });
  const nested = createElement(RootErrorBoundary, {
    fallback: (retry: () => void) => createElement('button', { onClick: retry }, 'retry'),
    children: createElement(
      RenderDiagnosticBoundary,
      { name: 'session-root', children: createElement(
        RenderDiagnosticBoundary,
        { name: 'session-composer', children: createElement(EffectCrashScreen, { error: effectBoom }) },
      ) },
    ),
  });
  await act(async () => { root.render(nested); });
  expect(container.textContent).toBe('retry');
  expect(mock.record).toHaveBeenCalledExactlyOnceWith('render', effectBoom);
  expect(consumeRenderErrorBoundary(effectBoom)).toBe('session-composer');
  await act(async () => { root.unmount(); });
});

it('persists launch-window render crashes before rethrowing uncaught while preserving the boundary tag', async () => {
  mock.settled = false;
  const uncaught = vi.fn();
  const root = createRoot(container, { onUncaughtError: uncaught });
  const nested = createElement(RootErrorBoundary, {
    fallback: (retry: () => void) => createElement('button', { onClick: retry }, 'retry'),
    children: createElement(
      RenderDiagnosticBoundary,
      { name: 'session-messages', children: createElement(Screen) },
    ),
  });
  let thrown: unknown;
  try { await act(async () => { root.render(nested); }); } catch (error) { thrown = error; }
  expect(thrown ?? uncaught.mock.calls[0]?.[0]).toBe(boom);
  expect(container.textContent).toBe('');
  expect(mock.record).not.toHaveBeenCalled();
  expect(mock.recordLaunch).toHaveBeenCalledExactlyOnceWith('render', boom);
  expect(consumeRenderErrorBoundary(boom)).toBe('session-messages');
});
