// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PROJECT_AUTO_ICON_CHANNEL } from '@cindy/maker-shared/project-alias-sync';

const h = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('react-native', () => ({
  Image: () => null,
  View: ({ children }: any) => createElement('div', null, children),
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock('lucide-react-native', () => ({
  Folder: () => null,
  createLucideIcon: () => () => null,
}));
vi.mock('react-native-svg', () => ({
  Defs: () => null,
  LinearGradient: () => null,
  Stop: () => null,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: any) => createElement('span', null, children),
}));
vi.mock('@/theme', async () => ({
  ...await import('@/theme/tokens'),
  useTheme: () => ({ colors: {}, mode: 'light' }),
  useThemedStyles: (factory: (colors: object) => unknown) => factory({}),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: h.invoke }) }));

import { useAutomaticProjectIcon } from '@/session/ProjectIcon';

type IconState = { result: unknown; loading: boolean };
let latest: IconState | null = null;
let root: Root;
let container: HTMLDivElement;

function Probe({ projectKey, deviceId }: { projectKey: string; deviceId: string }) {
  latest = useAutomaticProjectIcon(projectKey, deviceId, true);
  return null;
}

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  h.invoke.mockReset();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  latest = null;
});

it('reads the automatic project icon as a background invoke', async () => {
  h.invoke.mockResolvedValue({ image: null, source: 'local', kind: 'none', candidate: false });
  await act(async () => root.render(createElement(Probe, { projectKey: 'local:/repo', deviceId: 'pc' })));
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.invoke).toHaveBeenCalledWith(
    'pc',
    PROJECT_AUTO_ICON_CHANNEL,
    [{ projectKey: 'local:/repo', format: 'webp', maxSize: 96 }],
    { background: true },
  );
});

it('falls back to the default icon when the background read is rejected', async () => {
  h.invoke.mockRejectedValue(new Error('BACKPRESSURE'));
  await act(async () => root.render(createElement(Probe, { projectKey: 'local:/other', deviceId: 'pc' })));
  await act(async () => {});
  expect(latest?.loading).toBe(false);
  expect(latest?.result ?? null).toBeNull();
});
