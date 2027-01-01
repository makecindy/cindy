// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const reachability = vi.hoisted(() => new Set<() => void>());
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  return {
    View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  };
});
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/device-link/MobileDeviceIcon', () => ({ MobileDeviceIcon: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('@/device-link/agentNetRuntime', () => ({
  subscribeMobileAgentNetReachability: (listener: () => void) => {
    reachability.add(listener);
    return () => { reachability.delete(listener); };
  },
}));

import { DeviceSectionContextHeader } from '@/session/DeviceSectionContextHeader';
import { useSlowDeviceIds } from '@/device-link/useSlowDeviceIds';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  expect(reachability.size).toBe(0);
  vi.unstubAllGlobals();
});

it('replaces the offline wording with the slow wording only while the computer is listed online', () => {
  const header = (online: boolean, slow: boolean) => {
    act(() => root.render(<DeviceSectionContextHeader deviceId="studio" deviceName="Studio" online={online} slow={slow} />));
    return host.textContent;
  };
  expect(header(true, true)).toContain('deviceLink.slow.title');
  expect(header(true, true)).not.toContain('status.offline');
  expect(header(true, false)).toContain('devices.glance.online');
  expect(header(false, true)).toContain('status.offline');
  expect(header(false, true)).not.toContain('deviceLink.slow.title');
});

it('says the app is not running only for a computer that is online and reachable', () => {
  const header = (online: boolean, slow: boolean) => {
    act(() => root.render(<DeviceSectionContextHeader appNotRunning deviceId="studio" deviceName="Studio" online={online} slow={slow} />));
    return host.textContent;
  };
  expect(header(true, false)).toContain('status.appNotRunning');
  expect(header(true, false)).not.toContain('devices.glance.online');
  expect(header(true, true)).not.toContain('status.appNotRunning');
  expect(header(false, false)).not.toContain('status.appNotRunning');
});

it('updates the list of slow computers as connection attempts change, without new results for unrelated changes', () => {
  const slow = new Set<string>();
  const isSlow = (id: string) => slow.has(id);
  const ids = ['studio', 'mini'];
  const seen: Array<ReadonlySet<string>> = [];
  function Probe() {
    seen.push(useSlowDeviceIds(ids, isSlow));
    return null;
  }
  const notify = () => act(() => { for (const listener of reachability) listener(); });
  act(() => root.render(<Probe />));
  expect([...seen.at(-1)!]).toEqual([]);
  slow.add('studio');
  notify();
  expect([...seen.at(-1)!]).toEqual(['studio']);
  const renders = seen.length;
  slow.add('other');
  notify();
  expect(seen).toHaveLength(renders);
  slow.clear();
  notify();
  expect([...seen.at(-1)!]).toEqual([]);
});
