// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  focused: true,
  online: false,
  pending: true,
  read: vi.fn(),
}));
vi.mock('expo-router', () => ({ useIsFocused: () => h.focused }));
vi.mock('@/session/HomeRosterContext', () => ({
  useHomeRosterReader: (active: boolean) => {
    h.read(active);
    return { roster: { isOnline: () => h.online, isHostPending: () => h.pending } };
  },
}));
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ accessibilityRole, children }: { accessibilityRole?: string; children?: import('react').ReactNode }) =>
    createElement('div', { role: accessibilityRole }, children),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({ Text: 'span' }));
vi.mock('@/theme', () => ({ lineHeight: {}, radius: {}, spacing: {}, typeScale: {}, useThemedStyles: () => ({}) }));
vi.mock('@/session/CompanionCardButton', () => ({
  CompanionCardButton: ({ onPress }: { onPress(): void }) => createElement('button', { onClick: onPress }),
}));

import { PendingCloudHomeNotice } from '@/session/CloudHomeUnreachableNotice';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  h.focused = true;
  h.online = false;
  h.pending = true;
  h.read.mockClear();
});

function mount() {
  const container = document.createElement('div');
  const onSwitch = vi.fn();
  root = createRoot(container);
  const render = () => act(() => root!.render(createElement(PendingCloudHomeNotice, {
    host: { deviceId: 'home', deviceName: 'Home' },
    sessionReady: false,
    networkAvailable: true,
    sendUnreachable: false,
    onSwitch,
  })));
  return { container, onSwitch, render };
}

it('offers cloud history after the cached entry settles offline without an outgoing message', () => {
  const { container, onSwitch, render } = mount();
  render();
  expect(container.querySelector('button')).toBeNull();

  h.pending = false;
  render();
  expect(container.textContent).toContain('devices.cloudCompanion.homeUnreachable');
  act(() => container.querySelector('button')!.click());
  expect(onSwitch).toHaveBeenCalledOnce();

  h.focused = false;
  render();
  expect(h.read).toHaveBeenLastCalledWith(false);
  expect(container.querySelector('button')).toBeNull();
});

it('releases the entry watch once the host answers and keeps the live chat on later disconnects', () => {
  const { container, render } = mount();
  render();
  expect(h.read).toHaveBeenLastCalledWith(true);

  h.online = true;
  h.pending = false;
  render();
  expect(h.read).toHaveBeenLastCalledWith(false);

  h.online = false;
  render();
  expect(container.querySelector('button')).toBeNull();
});
