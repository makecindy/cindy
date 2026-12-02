// @vitest-environment jsdom
// Unit / PR #14940 (Codex P2): the automatic project icon read is decorative and must not
// occupy the device's foreground invoke slots. The mobile workspace panel can mount one row
// per search hit and each row issues its own `sidebar-settings:get-project-auto-icon` read;
// the device-link scheduler caps foreground work at 12 active / 128 queued per physical host,
// so a foreground read here starves unrelated foreground reads (session list, task headers).
//
// Protocol under test: DeviceLinkInvokeOptions.background is the outward contract the
// device-link scheduler reads to classify a request (resolveInvokePriority ->
// InvokeScheduler foreground/background pools). Losing it regresses every automatic icon
// read to the foreground class and re-introduces the saturation.
//
// Why a new file: apps/mobile/src/session/ProjectIcon.tsx has no existing mobile test file
// (the alias tests cover the alias mirror and the route title, not the icon read), and this
// module needs its own render environment plus react-native/lucide/theme mocks; folding it
// into an alias test would mix two unrelated modules.
//
// Minimal failing input: the invoke without `{ background: true }` (case 1) and a scheduler
// BACKPRESSURE rejection of that background read (case 2).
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
    [{ projectKey: 'local:/repo' }],
    { background: true },
  );
});

// The background class has its own smaller caps, so the read can now be rejected with
// BACKPRESSURE. The row must still fall back to the default icon instead of surfacing an
// error or an unhandled rejection.
it('falls back to the default icon when the background read is rejected', async () => {
  h.invoke.mockRejectedValue(new Error('BACKPRESSURE'));
  await act(async () => root.render(createElement(Probe, { projectKey: 'local:/other', deviceId: 'pc' })));
  await act(async () => {});
  expect(latest?.loading).toBe(false);
  expect(latest?.result ?? null).toBeNull();
});
