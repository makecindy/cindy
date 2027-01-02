// @vitest-environment jsdom
import { act, useContext, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NavigationContext, useIsFocused } from 'expo-router/react-navigation';
import { HomePresentationFocus } from '@/session/HomePresentationFocus';

vi.mock('expo-router/react-navigation', async () => {
  const { createContext, useContext } = await import('react');
  const Navigation = createContext<unknown>(null);
  const Focused = createContext(true);
  return {
    NavigationContext: Navigation,
    useIsFocused: () => useContext(Focused),
    NavigationProvider: ({ route, navigation, children }: { route: { key?: string }; navigation: unknown; children: ReactNode }) =>
      <Navigation.Provider value={navigation}><Focused.Provider value={route.key === undefined}>{children}</Focused.Provider></Navigation.Provider>,
  };
});

let root: ReturnType<typeof createRoot>;
let committed: boolean;
let seen: boolean[];
const navigation = { isFocused: () => committed, addListener: () => () => {} } as never;
function List() { useContext(NavigationContext); seen.push(useIsFocused()); return null; }
const list = <List />;
const show = (active: boolean, screenFocused?: boolean) => act(() => {
  root.render(<NavigationContext.Provider value={navigation}>
    <HomePresentationFocus active={active} screenFocused={screenFocused}>{list}</HomePresentationFocus>
  </NavigationContext.Provider>);
  queueMicrotask(() => { committed = true; });
});

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  committed = false;
  seen = [];
  root = createRoot(document.createElement('div'));
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

it('draws the list once, already focused, on a screen that is still being entered', async () => {
  await show(true, true);
  expect(seen).toEqual([true]);
});

it('keeps the list unfocused while its column is hidden or its screen is covered', async () => {
  await show(false, true);
  await show(true, false);
  expect(new Set(seen)).toEqual(new Set([false]));
});
