// @vitest-environment jsdom
import { act, createElement as el, forwardRef, useImperativeHandle, type ReactNode } from 'react';
import { createHash } from 'node:crypto';
import { createRoot, type Root } from 'react-dom/client';
import { expect, vi, it, beforeEach, afterEach } from 'vitest';
import * as client from '@/plugins/pluginClient';
import { PluginPage } from '@/plugins/PluginPage';

type PageProps = { onMessage(event: { nativeEvent: { data: string } }): Promise<void> };
const h = vi.hoisted(() => ({
  state: 'active', listeners: new Set<(state: string) => void>(),
  invoke: vi.fn(), post: vi.fn(), props: null as PageProps | null, owner: {}, preview: null as null | { reconnecting?: boolean; readPreview: (...args: any[]) => Promise<unknown> },
}));

vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => h.owner, isMobileAuthOwnerCurrent: (owner: unknown) => owner === h.owner,
}));
vi.mock('react-native', () => {
  const box = ({ children }: { children: ReactNode }) => el('div', null, children);
  return {
    AppState: {
      get currentState() { return h.state; },
      addEventListener: (_event: string, listener: (state: string) => void) => {
        h.listeners.add(listener);
        return { remove: () => h.listeners.delete(listener) };
      },
    },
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
vi.mock('@/plugins/PluginNativeIntent', () => ({ PluginNativeIntent: (props: any) => { h.preview = props; return el('article'); } }));
vi.mock('../../modules/cindy-html-preview/src/CindyHtmlPreviewModule', () => ({ default: { retainsPreviewOnBackground: true } }));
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
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  container = document.createElement('div');
  root = createRoot(container);
  h.props = null;
  h.preview = null;
  h.state = 'active';
  h.invoke.mockReset();
  h.post.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const html = '<html><body>panel</body></html>';
const file = { path: 'panel.html', mime: 'text/html', size: html.length };
const page = { pageId: 'a', entry: file.path, surface: 'panel', pluginId: 'example', title: 'Panel', channels: [], files: [file] };
const show = (visible: boolean, onLoaded?: () => void, deviceId = 'device', tappedAt?: number) => act(async () => root.render(el(PluginPage, {
  visible, deviceId, pluginId: 'example', surface: 'panel', onTask: vi.fn(), onLoaded, tappedAt,
})));
const changeAppState = (state: string) => act(async () => {
  h.state = state;
  h.listeners.forEach(listener => listener(state));
});
const ready = (pageId: string) => act(async () => {
  await h.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready', pageId }) } });
});

it('asks for a new page on every open and keeps asset hints out of the WebView', async () => {
  const previous = h.owner;
  h.owner = { accountKey: 'fixture', generation: 2 };
  const data = [btoa(html)];
  const revision = createHash('sha256').update(JSON.stringify([page.entry, page.files, data])).digest('hex');
  const opens: unknown[] = [];
  const polls: string[] = [];
  const surfaces: string[] = [];
  h.invoke.mockImplementation(async (_device, _channel, [action], options) => {
    options?.preSend?.();
    if (action.actionId === 'open:panel') {
      opens.push(action.input);
      const assetBundle = { version: 1, revision, ...(opens.length === 1 ? { data } : {}) };
      return { result: { ...page, pageId: String(opens.length), assetBundle, unreadAt: opens.length * 20,
        badgeUpdates: true, badgeAlerts: true, nativeOnlyData: "not-in-document" } };
    }
    if (action.actionId === 'poll') {
      polls.push(action.input.pageId);
      return { result: { events: [], confirms: [] } };
    }
    if (action.actionId === 'asset') surfaces.push(action.input.path);
    return { result: {} };
  });
  const loaded = vi.fn();
  try {
    await show(true, loaded, 'device', 300001);
    await ready('1');
    await act(async () => root.render(null));
    await show(true, loaded, 'device', 900007);
    await ready('1');
    await ready('2');
    const first = { modelPickerRemoteSources: true, assetBundleVersion: 1, multiChunkAssets: 1, gzipAssets: 1, firstEvents: 1 };
    expect(opens).toEqual([first, { ...first, cachedAssetRevision: revision }]);
    expect(loaded).toHaveBeenCalledTimes(2);
    expect(surfaces).toEqual([]);
    expect(polls).toEqual(['1', '2']);
    const props = h.props as unknown as { source: { html: string } };
    expect(props.source.html).toContain('"tappedAt":900007');
    expect(props.source.html).not.toContain('"tappedAt":300001');
    expect(props.source.html).toContain(data[0]);
    expect(props.source.html).not.toContain(revision);
    expect(props.source.html).not.toContain('assetBundle');
    expect(props.source.html).not.toContain('not-in-document');
    expect(props.source.html).not.toContain('"badgeAlerts"');
    expect(props.source.html).not.toContain('"badgeUpdates"');
    expect(props.source.html).toContain('"unreadAt":40');
    expect(props.source.html).not.toContain('"unreadAt":20');
  } finally {
    await act(async () => root.render(null));
    h.owner = previous;
  }
});

it('preserves a covered plugin preview without polling under notification center and releases it on blur', async () => {
  const intent = { id: 'preview', kind: 'preview', url: 'https://example.test/' };
  const actions: string[] = [];
  h.invoke.mockImplementation(async (_device, _channel, [action], options) => {
    options?.preSend?.();
    actions.push(action.actionId);
    if (action.actionId === 'open:panel') return { result: page };
    if (action.actionId === 'asset') return { result: { mime: file.mime, base64: btoa(html) } };
    if (action.actionId === 'poll') return { result: { events: [], confirms: [], intents: [intent] } };
    return { result: {} };
  });
  await show(true);
  await ready(page.pageId);
  const preview = container.querySelector('article');
  expect(preview).not.toBeNull();
  actions.length = 0;
  await changeAppState('inactive');
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(actions).toEqual([]);
  await changeAppState('active');
  expect(actions).toEqual(['poll']);
  expect(container.querySelector('article')).toBe(preview);
  expect(h.post.mock.calls.map(([data]) => JSON.parse(data)).filter(value => value.type === 'lifecycle').at(-1)?.active).toBe(false);
  const stale = Promise.withResolvers<unknown>();
  h.invoke.mockImplementationOnce(() => stale.promise);
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  await changeAppState('inactive');
  await changeAppState('background');
  expect(container.querySelector('article')).toBe(preview);
  await changeAppState('active');
  await act(async () => stale.reject(new Error('Disconnected')));
  expect(container.querySelector('article')).toBe(preview);
  await changeAppState('background');
  await show(false);
  expect(actions).toEqual(['poll', 'poll', 'suspend']);
  expect(container.querySelector('article')).toBeNull();
});

it('waits silently for active before fetching a plugin page preview resource requested during inactive', async () => {
  const intent = { id: 'preview', kind: 'preview', url: 'https://example.test/' };
  h.invoke.mockImplementation(async (_device, _channel, [action], options) => {
    options?.preSend?.();
    if (action.actionId === 'open:panel') return { result: page };
    if (action.actionId === 'asset') return { result: { mime: file.mime, base64: btoa(html) } };
    if (action.actionId === 'poll') return { result: { events: [], confirms: [], intents: [intent] } };
    if (action.actionId === 'preview:fetch') return { result: { status: 200, mime: 'text/plain', base64: '', revision: 'rev-1' } };
    return { result: {} };
  });
  await show(true);
  await ready(page.pageId);
  await changeAppState('inactive');
  expect(h.preview?.reconnecting).toBe(false);
  const pending = h.preview!.readPreview(intent.url, 0);
  const settled = vi.fn();
  void pending.then(settled, settled);
  await act(async () => { await Promise.resolve(); });
  expect(settled).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalledWith('device', expect.any(String), [expect.objectContaining({ actionId: 'preview:fetch' })], expect.anything());
  await changeAppState('active');
  await pending;
  expect(h.invoke).toHaveBeenCalledWith('device', expect.any(String), [expect.objectContaining({
    actionId: 'preview:fetch',
    input: expect.objectContaining({ pageId: 'a', intentId: 'preview', url: intent.url, offset: 0 }),
  })], expect.anything());
});

it('keeps a retained plugin preview when its resume confirmation poll fails once', async () => {
  const intent = { id: 'preview', kind: 'preview', url: 'https://example.test/' };
  let failPoll = false;
  h.invoke.mockImplementation(async (_device, _channel, [action], options) => {
    options?.preSend?.();
    if (action.actionId === 'open:panel') return { result: page };
    if (action.actionId === 'asset') return { result: { mime: file.mime, base64: btoa(html) } };
    if (action.actionId === 'poll') {
      if (failPoll) { failPoll = false; throw new Error('Disconnected'); }
      return { result: { events: [], confirms: [], intents: [intent] } };
    }
    return { result: {} };
  });
  await show(true);
  await ready(page.pageId);
  const preview = container.querySelector('article');
  expect(preview).not.toBeNull();
  await changeAppState('inactive');
  await changeAppState('background');
  failPoll = true;
  await changeAppState('active');
  expect(container.querySelector('article')).toBe(preview);
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(container.querySelector('article')).toBe(preview);
});

it('keeps a plugin preview when an in-flight poll fails as the app goes to the background', async () => {
  const intent = { id: 'preview', kind: 'preview', url: 'https://example.test/' };
  const stale = Promise.withResolvers<unknown>();
  let holdPoll = false;
  h.invoke.mockImplementation(async (_device, _channel, [action], options) => {
    options?.preSend?.();
    if (action.actionId === 'open:panel') return { result: page };
    if (action.actionId === 'asset') return { result: { mime: file.mime, base64: btoa(html) } };
    if (action.actionId === 'poll') {
      if (holdPoll) { holdPoll = false; return stale.promise; }
      return { result: { events: [], confirms: [], intents: [intent] } };
    }
    return { result: {} };
  });
  await show(true);
  await ready(page.pageId);
  const preview = container.querySelector('article');
  expect(preview).not.toBeNull();
  holdPoll = true;
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  await act(async () => {
    h.state = 'background';
    h.listeners.forEach(listener => listener('background'));
    stale.reject(new Error('Disconnected'));
    await stale.promise.catch(() => undefined);
  });
  expect(container.querySelector('article')).toBe(preview);
});

it('reopens after 121 seconds in the background before the first asset request', async () => {
  const opening = Promise.withResolvers<void>();
  const opened = new Map<string, number>();
  const reads: string[] = [];
  const closed: string[] = [];
  const loaded = vi.fn();
  h.invoke.mockImplementation(async (_device, _channel, [action], options) => {
    options?.preSend?.();
    if (action.actionId === 'open:panel') {
      const pageId = String(opened.size);
      opened.set(pageId, Date.now());
      if (pageId === '0') await opening.promise;
      return { result: { ...page, pageId } };
    }
    const { pageId } = action.input;
    if (action.actionId === 'close') closed.push(pageId);
    if (action.actionId === 'asset') {
      reads.push(pageId);
      if (Date.now() - opened.get(pageId)! > 120_000) throw new Error('NOT_FOUND');
      return { result: { mime: file.mime, base64: btoa(html) } };
    }
    return { result: {} };
  });
  await show(true, loaded);
  await changeAppState('background');
  await act(async () => { opening.resolve(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(121_000); });
  expect(reads).toEqual([]);
  expect(opened.size).toBe(1);
  await changeAppState('active');
  expect(reads).toEqual(['1']);
  expect(closed).toEqual(['0']);
  expect(loaded).toHaveBeenCalledTimes(1);
});

it('restarts at offset zero after details hide a load and ignores late chunks from the closed page', async () => {
  const pending = Promise.withResolvers<void>();
  const loaded = vi.fn();
  const reads: [string, number][] = [];
  const closed: string[] = [];
  const poll = vi.fn();
  let opens = 0;
  const chunk = 48 * 1024;
  const data = ' '.repeat(chunk) + html;
  h.invoke.mockImplementation(async (_device, _channel, [action], options) => {
    options?.preSend?.();
    if (action.actionId === 'open:panel') {
      return { result: { ...page, pageId: String(++opens), files: [{ ...file, size: data.length }] } };
    }
    const { pageId, offset } = action.input;
    if (action.actionId === 'close') closed.push(pageId);
    if (action.actionId === 'asset') {
      reads.push([pageId, offset]);
      if (pageId === '1' && offset === chunk) await pending.promise;
      return { result: { mime: file.mime, base64: btoa(data.slice(offset, offset + chunk)) } };
    }
    if (action.actionId === 'poll') {
      poll(pageId);
      return { result: { events: [], confirms: [] } };
    }
    return { result: {} };
  });
  await show(true, loaded);
  await show(false, loaded);
  await show(true, loaded);
  expect(reads).toEqual([['1', 0], ['1', chunk], ['2', 0], ['2', chunk]]);
  await act(async () => { pending.resolve(); });
  expect(closed).toEqual(['1']);
  expect(loaded).toHaveBeenCalledTimes(1);
  await ready('1');
  expect(poll).not.toHaveBeenCalled();
  await ready('2');
  expect(poll).toHaveBeenCalledWith('2');
});

it('does not publish an already assembled document after the device changes', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof client.loadPluginPageAssets>>>();
  vi.spyOn(client, 'loadPluginPageAssets').mockReturnValueOnce(pending.promise);
  const loaded = vi.fn();
  const asset = { mime: file.mime, base64: btoa(html) };
  const poll = vi.fn();
  h.invoke.mockImplementation(async (device, _channel, [action], options) => {
    options?.preSend?.();
    if (action.actionId === 'open:panel') return { result: { ...page, pageId: device } };
    if (action.actionId === 'asset') return { result: asset };
    if (action.actionId === 'poll') {
      poll(device);
      return { result: { events: [], confirms: [] } };
    }
    return { result: {} };
  });
  await show(true, loaded, 'old');
  await show(true, loaded, 'new');
  expect(loaded).toHaveBeenCalledTimes(1);
  await act(async () => { pending.resolve({ [file.path]: asset }); });
  expect(loaded).toHaveBeenCalledTimes(1);
  await ready('old');
  expect(poll).not.toHaveBeenCalled();
  await ready('new');
  expect(poll).toHaveBeenCalledWith('new');
});

it('records ready under details and resumes once without accepting a different page', async () => {
  let unreadAt: number | undefined;
  const poll = vi.fn(() => ({ events: [], confirms: [], unreadAt }));
  h.invoke.mockImplementation(async (_device, _channel, [action], options) => {
    options?.preSend?.();
    if (action.actionId === 'open:panel') return { result: page };
    if (action.actionId === 'asset') return { result: { mime: file.mime, base64: btoa(html) } };
    if (action.actionId === 'poll') return { result: poll() };
    return { result: {} };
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
