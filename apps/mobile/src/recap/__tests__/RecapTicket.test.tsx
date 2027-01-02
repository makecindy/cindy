// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { RecapTicket } from '../RecapTicket';
import { refreshLibrary } from '../library';

const h = vi.hoisted(() => ({ listeners: new Set<(state: string) => void>() }));

vi.mock('react-native', () => ({
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      h.listeners.add(listener);
      return {
        remove: () => {
          h.listeners.delete(listener);
        },
      };
    },
  },
  Platform: { OS: 'ios' },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  View: ({ children }: { children: ReactNode }) => children,
  Pressable: ({
    children,
    disabled,
  }: {
    children: ReactNode;
    disabled: boolean;
  }) => <button disabled={disabled}>{children}</button>,
  Image: () => null,
  ActivityIndicator: () => <span data-icon="spinner" />,
}));
vi.mock('lucide-react-native', () => ({
  Play: () => <span data-icon="play" />,
  X: () => null,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null },
}));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({
    isAuthenticated: true,
    accountGeneration: 1,
    user: { id: 'owner' },
  }),
}));
vi.mock('@/device-link/useDeviceLinkActions', () => ({
  useDeviceLinkActions: () => ({}),
}));
vi.mock('@/device-link/deviceLinkStateStore', () => ({
  useDeviceLinkAvailabilityState: () => null,
}));
vi.mock('../library', () => ({
  digest: (value: string) => value,
  refreshLibrary: vi.fn(),
}));

const sixDays = {
  online: [],
  partial: false,
  snapshots: [
    {
      id: 'a',
      synced: 1,
      rows: [10, 12, 14, 16, 18, 20].map((date) => ({
        day: '2026-12-' + date,
        tokens: 10,
        cacheReadTokens: 0,
        model: 'test',
        agentKind: 'pi',
      })),
    },
  ],
};
const empty = { online: [], partial: false, snapshots: [] };
const never = () => new Promise<never>(() => {});
let host: HTMLDivElement;
let root: Root;

async function mount(element: ReactNode) {
  await act(async () => root.render(element));
}
async function appState(...states: string[]) {
  for (const state of states) {
    await act(async () => {
      for (const listener of h.listeners) listener(state);
    });
  }
}
const ticket = () => host.querySelector('button');

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2027, 0, 2) });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('require', (asset: string) => {
    if (asset.endsWith('.png')) return 1;
    throw new Error('Unexpected native asset');
  });
  setMobileAuthOwner('owner');
  h.listeners.clear();
  vi.mocked(refreshLibrary).mockReset();
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  setMobileAuthOwner(null);
  expect(h.listeners.size).toBe(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('recap ticket foreground refresh', () => {
  it('does not sync again after a transient inactive then active blip', async () => {
    vi.mocked(refreshLibrary).mockResolvedValue(sixDays);
    await mount(<RecapTicket />);
    expect(refreshLibrary).toHaveBeenCalledTimes(1);
    expect(ticket()?.textContent).toContain('devices.recap.daysTogether');
    await appState('inactive', 'active');
    expect(refreshLibrary).toHaveBeenCalledTimes(1);
    expect(ticket()?.textContent).toContain('devices.recap.daysTogether');
  });

  it('syncs again when the calendar day changed while away', async () => {
    vi.mocked(refreshLibrary).mockResolvedValue(sixDays);
    await mount(<RecapTicket />);
    vi.setSystemTime(new Date(2027, 0, 3));
    await appState('inactive', 'active');
    expect(refreshLibrary).toHaveBeenCalledTimes(2);
  });

  it('still syncs again on the explicit refresh prop', async () => {
    vi.mocked(refreshLibrary).mockResolvedValueOnce(empty).mockResolvedValueOnce(sixDays);
    await mount(<RecapTicket refresh={0} />);
    expect(ticket()?.textContent).toContain('devices.recap.empty');
    await mount(<RecapTicket refresh={1} />);
    expect(refreshLibrary).toHaveBeenCalledTimes(2);
    expect(ticket()?.textContent).toContain('devices.recap.daysTogether');
  });

  it('stays busy on the first load while there is nothing to show', async () => {
    vi.mocked(refreshLibrary).mockImplementation(never);
    await mount(<RecapTicket />);
    expect(ticket()?.textContent).toContain('shared.syncing');
    expect(ticket()?.disabled).toBe(true);
    expect(host.querySelector('[data-icon="spinner"]')).not.toBeNull();
  });

  it('refreshes quietly through the refresh prop while data is shown', async () => {
    vi.mocked(refreshLibrary).mockResolvedValueOnce(sixDays).mockImplementation(never);
    await mount(<RecapTicket refresh={0} />);
    await mount(<RecapTicket refresh={1} />);
    expect(refreshLibrary).toHaveBeenCalledTimes(2);
    expect(ticket()?.textContent).toContain('devices.recap.daysTogether');
    expect(ticket()?.textContent).not.toContain('shared.syncing');
    expect(ticket()?.disabled).toBe(false);
    expect(host.querySelector('[data-icon="spinner"]')).toBeNull();
    expect(host.querySelector('[data-icon="play"]')).not.toBeNull();
  });

  it('refreshes without flipping to syncing after a real return from background', async () => {
    vi.mocked(refreshLibrary).mockResolvedValueOnce(sixDays).mockImplementation(never);
    await mount(<RecapTicket />);
    await appState('background', 'active');
    expect(refreshLibrary).toHaveBeenCalledTimes(2);
    expect(ticket()?.textContent).toContain('devices.recap.daysTogether');
    expect(ticket()?.textContent).not.toContain('shared.syncing');
    expect(ticket()?.disabled).toBe(false);
    expect(host.querySelector('[data-icon="spinner"]')).toBeNull();
    expect(host.querySelector('[data-icon="play"]')).not.toBeNull();
  });

  it('refreshes once per real return from background', async () => {
    vi.mocked(refreshLibrary).mockResolvedValue(sixDays);
    await mount(<RecapTicket />);
    await appState('background', 'inactive', 'active');
    expect(refreshLibrary).toHaveBeenCalledTimes(2);
    await appState('inactive', 'active');
    expect(refreshLibrary).toHaveBeenCalledTimes(2);
    await appState('background', 'active');
    expect(refreshLibrary).toHaveBeenCalledTimes(3);
  });
});
