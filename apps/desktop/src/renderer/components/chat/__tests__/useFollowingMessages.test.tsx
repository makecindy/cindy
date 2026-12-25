// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  MAX_JUMP_FOLLOWING_ROUNDS,
  useFollowingMessages,
  type FollowingMessagesRequest,
  type FollowingMessagesResult,
} from '../useFollowingMessages';

const VIEWPORT = 600;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

function stream({ targetAt = 900, height = 1000, rowHeight = 200, section = {} as object | null } = {}) {
  const content = { height, top: 0 };
  const root = document.createElement('div');
  const target = document.createElement('div');
  root.append(target);
  document.body.append(root);
  Object.defineProperties(root, {
    clientHeight: { get: () => VIEWPORT },
    scrollHeight: { get: () => content.height },
    scrollTop: {
      get: () => content.top,
      set: (value: number) => { content.top = Math.max(0, Math.min(value, content.height - VIEWPORT)); },
    },
  });
  root.getBoundingClientRect = () => ({ top: 0, bottom: VIEWPORT, height: VIEWPORT } as DOMRect);
  target.getBoundingClientRect = () => ({
    top: targetAt - content.top, bottom: targetAt - content.top + 100, height: 100,
  } as DOMRect);
  root.scrollTop = targetAt - 12;
  let items: readonly unknown[] = [];
  const append = () => {
    content.height += rowHeight;
    items = [...items, content.height];
  };
  const load = vi.fn(async (_request: FollowingMessagesRequest): Promise<FollowingMessagesResult> => {
    append();
    return 'extended';
  });
  const props = () => ({
    section,
    scrollRef: { current: root },
    renderedItems: items,
    windowCoversEnd: true,
    load,
    findTarget: () => target,
    syncViewport: () => {},
    writeScrollTop: (element: HTMLElement, top: number) => { element.scrollTop = top; },
    growWindow: vi.fn(),
    holdWindow: vi.fn(),
    beforeExit: vi.fn(),
  });
  const hook = renderHook((value: ReturnType<typeof props>) => useFollowingMessages(value), { initialProps: props() });
  const settle = async () => {
    for (let index = 0; index < 60; index++) {
      await act(async () => { await vi.advanceTimersToNextFrame(); });
      hook.rerender(props());
    }
  };
  return { hook, root, content, load, settle, append, props };
}

const top = { clientId: 'target', place: 'top', offset: 12 } as const;

it('loads following messages until the target can reach the top, then aligns it', async () => {
  const { hook, root, load, settle } = stream();
  expect(root.scrollTop).toBe(400);
  act(() => hook.result.current.alignJump(top));
  await settle();
  expect(load).toHaveBeenCalledTimes(3);
  expect(root.scrollTop).toBe(888);
  expect(hook.result.current.needsManualLoad).toBe(false);
});

it('centers a search hit once enough content follows it', async () => {
  const { hook, root, load, settle } = stream();
  act(() => hook.result.current.alignJump({ clientId: 'target', place: 'center' }));
  await settle();
  expect(load).toHaveBeenCalled();
  expect(root.scrollTop).toBe(650);
});

it('stops at the round limit and offers the manual button', async () => {
  const { hook, load, settle } = stream({ rowHeight: 1 });
  act(() => hook.result.current.alignJump(top));
  await settle();
  expect(load).toHaveBeenCalledTimes(MAX_JUMP_FOLLOWING_ROUNDS);
  expect(hook.result.current.needsManualLoad).toBe(true);
});

it('offers the manual button after a failure and does not retry on further scrolling', async () => {
  const { hook, root, load, settle } = stream();
  load.mockResolvedValue('failed');
  act(() => hook.result.current.alignJump(top));
  await settle();
  root.scrollTop = 10_000;
  await act(async () => { hook.result.current.loadOnScrollDown(); });
  expect(load).toHaveBeenCalledTimes(1);
  expect(hook.result.current.needsManualLoad).toBe(true);
  load.mockResolvedValue('extended');
  await act(async () => { await hook.result.current.loadFollowing(); });
  expect(hook.result.current.needsManualLoad).toBe(false);
});

it('does not pull the reader back after they scroll', async () => {
  const { hook, root, load, settle, append } = stream();
  load.mockImplementation(async () => {
    hook.result.current.cancelAlignment();
    append();
    return 'extended';
  });
  act(() => hook.result.current.alignJump(top));
  await settle();
  expect(load).toHaveBeenCalledTimes(1);
  expect(root.scrollTop).toBe(400);
});

it('loads once per approach to the bottom and marks a superseded load as stale', async () => {
  const { hook, root, load } = stream({ height: 3000, targetAt: 100 });
  root.scrollTop = 0;
  act(() => hook.result.current.loadOnScrollDown());
  expect(load).not.toHaveBeenCalled();
  let release!: (result: FollowingMessagesResult) => void;
  load.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  root.scrollTop = 10_000;
  act(() => {
    hook.result.current.loadOnScrollDown();
    hook.result.current.loadOnScrollDown();
  });
  expect(load).toHaveBeenCalledTimes(1);
  expect(load.mock.calls[0][0].isCurrent()).toBe(true);
  act(() => hook.result.current.cancelJump());
  expect(load.mock.calls[0][0].isCurrent()).toBe(false);
  await act(async () => release('stale'));
  expect(hook.result.current.needsManualLoad).toBe(false);
});

it.each(['another section', 'a newer jump'] as const)(
  'is not blocked by a request that never returns after moving to %s', async change => {
    const { hook, root, load, props } = stream({ height: 3000, targetAt: 100 });
    load.mockImplementationOnce(() => new Promise(() => {}));
    root.scrollTop = 10_000;
    act(() => hook.result.current.loadOnScrollDown());
    act(() => hook.result.current.loadOnScrollDown());
    expect(load).toHaveBeenCalledTimes(1);
    if (change === 'another section') hook.rerender({ ...props(), section: {} });
    else act(() => hook.result.current.cancelJump());
    await act(async () => { hook.result.current.loadOnScrollDown(); });
    expect(load).toHaveBeenCalledTimes(2);
    expect(hook.result.current.loading).toBe(false);
  });

it('does nothing outside a reading section beyond settling on the latest message', async () => {
  const { hook, root, load, settle } = stream({ section: null });
  act(() => hook.result.current.alignJump(top));
  await settle();
  expect(load).not.toHaveBeenCalled();
  expect(root.scrollTop).toBe(400);
});
