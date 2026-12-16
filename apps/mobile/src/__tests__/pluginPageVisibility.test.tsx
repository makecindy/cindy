// @vitest-environment jsdom
import { act, createElement as el, forwardRef, useImperativeHandle, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { expect, vi, it, beforeEach, afterEach } from 'vitest';
import { PluginPage } from '@/plugins/PluginPage';

type PageProps = { onMessage(event: { nativeEvent: { data: string } }): Promise<void> };
const h = vi.hoisted(() => ({ invoke: vi.fn(), post: vi.fn(), props: null as PageProps | null, owner: {} }));

vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => h.owner, isMobileAuthOwnerCurrent: (owner: unknown) => owner === h.owner,
}));
vi.mock('react-native', () => {
  const box = ({ children }: { children: ReactNode }) => el('div', null, children);
  return {
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    View: box, Pressable: box, Modal: () => null, ActivityIndicator: () => null, Alert: {}, Linking: {},
    StyleSheet: { create: (styles: unknown) => styles },
  };
});
vi.mock('@/components/AppText', () => ({ Text: () => null }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: h.invoke, status: 'online' }) }));
vi.mock('expo-router', () => ({ useIsFocused: () => true }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ mode: 'light', colors: {} }), useThemedStyles: () => ({}),
  fontWeight: {}, lineHeight: {}, radius: {}, spacing: {}, typeScale: {},
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => {} },
}));
vi.mock('@/plugins/PluginNativeIntent', () => ({ PluginNativeIntent: () => null }));
vi.mock('@/plugins/PluginDirectoryPicker', () => ({ PluginDirectoryPicker: () => null }));
vi.mock('@/plugins/PluginModelPicker', () => ({ PluginModelPicker: () => null }));
vi.mock('react-native-webview', () => ({
  default: forwardRef<unknown, PageProps>((props, ref) => {
    h.props = props;
    useImperativeHandle(ref, () => ({ postMessage: h.post }));
    return null;
  }),
}));

let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  root = createRoot(document.createElement('div'));
  h.invoke.mockReset();
  h.post.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it('records ready under details and resumes once without accepting a different page', async () => {
  const html = '<html><body>panel</body></html>';
  const file = { path: 'panel.html', mime: 'text/html', size: html.length };
  const page = { pageId: 'a', entry: file.path, surface: 'panel', pluginId: 'example', title: 'Panel', channels: [], files: [file] };
  let unreadAt: number | undefined;
  const poll = vi.fn(() => ({ events: [], confirms: [], unreadAt }));
  h.invoke.mockImplementation(async (_device, _channel, [action], options) => {
    options?.preSend?.();
    if (action.actionId === 'open:panel') return { result: page };
    if (action.actionId === 'asset') return { result: { mime: file.mime, base64: btoa(html) } };
    if (action.actionId === 'poll') return { result: poll() };
    return { result: {} };
  });
  const show = (visible: boolean) => act(async () => root.render(el(PluginPage, {
    visible, deviceId: 'device', pluginId: 'example', surface: 'panel', onTask: vi.fn(),
  })));
  const ready = (pageId: string) => act(async () => {
    await h.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready', pageId }) } });
  });
  await show(true);
  await show(false);
  await ready('other');
  await show(true);
  expect(poll).not.toHaveBeenCalled();
  await show(false);
  await ready('a');
  expect(poll).not.toHaveBeenCalled();
  await show(true);
  expect(poll).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
  expect(poll).toHaveBeenCalledTimes(3);
  expect(h.post.mock.calls.filter(([data]) => JSON.parse(data).type === 'events')).toHaveLength(1);
  unreadAt = 1;
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(h.post.mock.calls.map(([data]) => JSON.parse(data)).filter(value => value.type === 'events').at(-1)?.unreadAt).toBe(1);
  await show(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
  expect(poll).toHaveBeenCalledTimes(4);
});
