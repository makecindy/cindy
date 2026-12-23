// @vitest-environment jsdom
import { act, createElement, useEffect, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireLocalBack } from '@/session/localBackOwners';
import { useDetachedReadingBack } from '@/session/useDetachedReadingBack';

type BackPress = () => boolean | void;

const native = vi.hoisted(() => {
  const state = { os: 'android', focused: true };
  const subscriptions: Array<{ name: string; handler: BackPress }> = [];
  const removed: string[] = [];
  const add = (name: string, handler: BackPress) => {
    const subscription = { name, handler };
    subscriptions.push(subscription);
    return {
      remove: () => {
        removed.push(name);
        const index = subscriptions.indexOf(subscription);
        if (index !== -1) subscriptions.splice(index, 1);
      },
    };
  };
  return {
    state, subscriptions, removed, add,
    press: () => {
      const called: string[] = [];
      for (let index = subscriptions.length - 1; index >= 0; index--) {
        called.push(subscriptions[index].name);
        if (subscriptions[index].handler()) return called;
      }
      return called;
    },
  };
});

vi.mock('react-native', () => ({
  BackHandler: { addEventListener: (_event: string, handler: BackPress) => native.add('detached', handler) },
  Platform: { get OS() { return native.state.os; } },
}));
vi.mock('expo-router', () => ({ useIsFocused: () => native.state.focused }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const cleanups: Array<() => Promise<void>> = [];
const owners: Array<() => void> = [];
beforeEach(() => {
  native.state.os = 'android';
  native.state.focused = true;
  native.subscriptions.length = 0;
  native.removed.length = 0;
});
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
  owners.splice(0).forEach(release => release());
});

function openOverlay(handler?: BackPress) {
  const release = acquireLocalBack();
  owners.push(release);
  const subscription = native.add('overlay', handler ?? (() => true));
  return { close: () => { release(); subscription.remove(); } };
}

async function mount(element: () => ReactNode) {
  const root = createRoot(document.createElement('div'));
  let mounted = true;
  const unmount = async () => {
    if (!mounted) return;
    mounted = false;
    await act(async () => { root.unmount(); });
  };
  cleanups.push(unmount);
  const render = async () => { await act(async () => { root.render(element()); }); };
  await render();
  return { render, unmount };
}

type Props = { active: boolean; onExit?: () => void; enabled?: boolean };
function Guard({ active, onExit, enabled }: Props) { useDetachedReadingBack(active, onExit, enabled); return null; }

async function mountGuard(initial: Props) {
  let props = initial;
  const mounted = await mount(() => createElement(Guard, props));
  return {
    unmount: mounted.unmount,
    render: (patch: Partial<Props> = {}) => { props = { ...props, ...patch }; return mounted.render(); },
  };
}

const detached = () => native.subscriptions.filter(subscription => subscription.name === 'detached');

describe('useDetachedReadingBack', () => {
  it('does not subscribe while detached reading is closed', async () => {
    const hook = await mountGuard({ active: false, onExit: vi.fn() });
    await hook.render({ active: false });
    expect(detached()).toHaveLength(0);
    expect(native.press()).toEqual([]);
  });

  it('subscribes once when detached reading opens, exits it on back and claims the press before the route handler', async () => {
    const onExit = vi.fn();
    const routeBack = vi.fn(() => true);
    const hook = await mountGuard({ active: false, onExit });
    native.add('route', routeBack);
    expect(native.press()).toEqual(['route']);
    await hook.render({ active: true });
    expect(detached()).toHaveLength(1);
    expect(native.press()).toEqual(['detached']);
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(routeBack).toHaveBeenCalledTimes(1);
  });

  it('removes the subscription when detached reading closes', async () => {
    const onExit = vi.fn();
    const routeBack = vi.fn(() => true);
    const hook = await mountGuard({ active: true, onExit });
    native.add('route', routeBack);
    await hook.render({ active: false });
    expect(detached()).toHaveLength(0);
    expect(native.removed).toEqual(['detached']);
    native.press();
    expect(onExit).not.toHaveBeenCalled();
    expect(routeBack).toHaveBeenCalledTimes(1);
  });

  it('removes the subscription on unmount', async () => {
    const onExit = vi.fn();
    const hook = await mountGuard({ active: true, onExit });
    await hook.unmount();
    expect(detached()).toHaveLength(0);
    expect(native.removed).toEqual(['detached']);
    native.press();
    expect(onExit).not.toHaveBeenCalled();
  });

  it('never subscribes off Android', async () => {
    native.state.os = 'ios';
    await mountGuard({ active: true, onExit: vi.fn() });
    expect(detached()).toHaveLength(0);
  });

  it('keeps the subscription when only the exit callback changes', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const hook = await mountGuard({ active: true, onExit: first });
    await hook.render({ onExit: second });
    expect(detached()).toHaveLength(1);
    expect(native.removed).toEqual([]);
    native.press();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('does not subscribe without an exit callback and removes it when the callback goes away', async () => {
    const onExit = vi.fn();
    const hook = await mountGuard({ active: true });
    expect(detached()).toHaveLength(0);
    await hook.render({ onExit });
    expect(detached()).toHaveLength(1);
    await hook.render({ onExit: undefined });
    expect(detached()).toHaveLength(0);
    native.press();
    expect(onExit).not.toHaveBeenCalled();
  });

  it('does not subscribe while disabled and removes it when disabled', async () => {
    const onExit = vi.fn();
    const hook = await mountGuard({ active: true, onExit, enabled: false });
    expect(detached()).toHaveLength(0);
    await hook.render({ enabled: true });
    expect(detached()).toHaveLength(1);
    await hook.render({ enabled: false });
    expect(detached()).toHaveLength(0);
    native.press();
    expect(onExit).not.toHaveBeenCalled();
  });

  it('leaves the back press to the screen covering the session and takes it back on focus', async () => {
    const onExit = vi.fn();
    const coverBack = vi.fn(() => true);
    const hook = await mountGuard({ active: true, onExit });
    const cover = native.add('cover', coverBack);
    native.state.focused = false;
    await hook.render({ active: true });
    expect(detached()).toHaveLength(0);
    expect(native.press()).toEqual(['cover']);
    expect(coverBack).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();
    cover.remove();
    native.state.focused = true;
    await hook.render({ active: true });
    expect(detached()).toHaveLength(1);
    expect(native.press()).toEqual(['detached']);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('does not subscribe when detached reading opens under another screen', async () => {
    const onExit = vi.fn();
    const coverBack = vi.fn(() => true);
    native.state.focused = false;
    const hook = await mountGuard({ active: false, onExit });
    const cover = native.add('cover', coverBack);
    await hook.render({ active: true });
    expect(detached()).toHaveLength(0);
    expect(native.press()).toEqual(['cover']);
    cover.remove();
    native.state.focused = true;
    await hook.render({ active: true });
    expect(native.press()).toEqual(['detached']);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('is registered after the handlers the focus commit adds, so it stays newest when the screen regains focus', async () => {
    const onExit = vi.fn();
    const routeBack = vi.fn(() => true);
    native.state.focused = false;
    function Screen() { useDetachedReadingBack(true, onExit); return null; }
    function Frame() {
      const focused = native.state.focused;
      useEffect(() => {
        if (!focused) return;
        const subscription = native.add('route', routeBack);
        return () => subscription.remove();
      });
      return createElement(Screen);
    }
    const screen = await mount(() => createElement(Frame));
    expect(native.press()).toEqual([]);
    native.state.focused = true;
    await screen.render();
    expect(native.press()).toEqual(['detached']);
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(routeBack).not.toHaveBeenCalled();
    native.state.focused = false;
    await screen.render();
    expect(native.press()).toEqual([]);
  });

  it('leaves the back press to an overlay that already owned it when detached reading opened', async () => {
    const onExit = vi.fn();
    const overlayBack = vi.fn(() => true);
    const hook = await mountGuard({ active: false, onExit });
    const overlay = openOverlay(overlayBack);
    await hook.render({ active: true });
    expect(detached()).toHaveLength(1);
    expect(native.press()).toEqual(['detached', 'overlay']);
    expect(overlayBack).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();
    overlay.close();
    expect(native.press()).toEqual(['detached']);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('leaves the back press to an overlay opened after the guard registered, until the overlay closes', async () => {
    const onExit = vi.fn();
    const overlayBack = vi.fn(() => true);
    const hook = await mountGuard({ active: true, onExit });
    const overlay = openOverlay(overlayBack);
    expect(native.press()).toEqual(['overlay']);
    expect(overlayBack).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();
    overlay.close();
    expect(native.press()).toEqual(['detached']);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('leaves the back press to an overlay that is still open after the screen regains focus', async () => {
    const onExit = vi.fn();
    const overlayBack = vi.fn(() => true);
    const routeBack = vi.fn(() => false);
    native.state.focused = false;
    openOverlay(overlayBack);
    function Screen() { useDetachedReadingBack(true, onExit); return null; }
    function Frame() {
      const focused = native.state.focused;
      useEffect(() => {
        if (!focused) return;
        const subscription = native.add('route', routeBack);
        return () => subscription.remove();
      });
      return createElement(Screen);
    }
    const screen = await mount(() => createElement(Frame));
    expect(native.press()).toEqual(['overlay']);
    native.state.focused = true;
    await screen.render();
    expect(native.press()).toEqual(['detached', 'route', 'overlay']);
    expect(overlayBack).toHaveBeenCalledTimes(2);
    expect(routeBack).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();
  });
});
