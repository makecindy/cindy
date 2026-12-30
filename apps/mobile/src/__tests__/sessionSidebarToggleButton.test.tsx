// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  View: ({ pointerEvents, children }: any) => <div data-touch={pointerEvents}>{children}</div>,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), iconSize: {}, iconStroke: {} }));
vi.mock('lucide-react-native', () => ({
  PanelLeftClose: () => <i data-icon="close" />,
  PanelLeftOpen: () => <i data-icon="open" />,
}));
vi.mock('@/session/HomeHeaderGlassButton', () => ({
  HomeHeaderGlassButton: ({ children }: any) => <button>{children}</button>,
}));

import { SessionSidebarToggleButton } from '@/session/SessionSidebarToggleButton';

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => { container = document.createElement('div'); root = createRoot(container); });
afterEach(() => act(async () => root.unmount()));

const show = (collapsed: boolean) => act(async () => root.render(<SessionSidebarToggleButton collapsed={collapsed} onPress={() => undefined} />));
const touched = () => {
  let node = container.querySelector('[data-icon]')!;
  for (let at: Element | null = node; at; at = at.parentElement) if (at.getAttribute('data-touch') === 'none') node = at.parentElement!;
  return node;
};

it('keeps the pressed view mounted when toggling swaps the icon', async () => {
  await show(true);
  const pressed = touched();
  await show(false);
  expect(container.querySelector('[data-icon]')!.getAttribute('data-icon')).toBe('close');
  expect(container.contains(pressed)).toBe(true);
});
