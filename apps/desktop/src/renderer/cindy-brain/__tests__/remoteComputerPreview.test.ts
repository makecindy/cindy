import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PLUGIN_PREVIEW_OPEN_CHANNEL, sharedTaskHostPeer } from '@cindy/device-link';

const fence = vi.hoisted(() => ({ current: true }));
vi.mock('@/lib/remoteDataOwnerPushFence', () => ({ isDeviceLinkRemotePushCurrent: () => fence.current }));
const sidebar = vi.hoisted(() => ({
  open: vi.fn<typeof import('@/features/right-sidebar/lib/openInSidebarBrowser').openPluginPreviewInSidebar>(),
}));
vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({ openPluginPreviewInSidebar: sidebar.open }));
vi.mock('../useRemoteCardIdentity', () => ({ readRemoteCardIdentity: async () => null }));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getToastSnapshot, toast } from '@/lib/toast';
import { handleRemotePreviewPush } from '../remoteComputerPreview';

const url = 'http://localhost:8792/_studio/?game=1';
const event = { sessionId: 'task-1', pluginId: 'taptap-play', name: 'TapTap Play', preview: { url, slot: 'studio', reuseExisting: true, pauseWhenHidden: true } };
const push = (over: object = {}) => ({ deviceId: 'studio', channel: PLUGIN_PREVIEW_OPEN_CHANNEL, payload: event, ...over });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const openWebPage = vi.fn();

beforeEach(() => {
  fence.current = true;
  toast.dismissAll();
  setDataOwnerGeneration('owner', 2);
  sidebar.open.mockReset().mockResolvedValue('opened');
  openWebPage.mockReset().mockResolvedValue({ url: 'http://cindy-1.localhost:5/open', pageUrl: 'http://cindy-1.localhost:5/page' });
  vi.stubGlobal('window', { electronAPI: { deviceLink: { openWebPage } } });
  vi.stubGlobal('document', { documentElement: { lang: 'en' } });
});
afterEach(() => vi.unstubAllGlobals());

it('opens a preview started from this computer like a local one', async () => {
  handleRemotePreviewPush(push());
  await flush();
  expect(openWebPage).toHaveBeenCalledExactlyOnceWith({ deviceId: 'studio', sessionId: 'task-1', url, pluginPreview: true });
  expect(sidebar.open).toHaveBeenCalledExactlyOnceWith('task-1', 'http://cindy-1.localhost:5/open', {
    instanceId: 'taptap-play', ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 2 },
    reuseExisting: true, slot: 'studio', pauseWhenHidden: true, pageUrl: 'http://cindy-1.localhost:5/page',
  }, { isCurrent: expect.any(Function) });
  expect(getToastSnapshot()).toEqual([expect.objectContaining({ variant: 'info', source: { name: 'TapTap Play' } })]);
});

it('opens a public page directly', async () => {
  handleRemotePreviewPush(push({ payload: { ...event, preview: { url: 'https://demo.example.dev/' } } }));
  await flush();
  expect(openWebPage).not.toHaveBeenCalled();
  expect(sidebar.open.mock.calls[0]![1]).toBe('https://demo.example.dev/');
});

it.each(['localhost', '127.0.0.1', '127.0.0.2', '[::1]', 'preview.localhost'])('does not open an untunnelled HTTPS preview at %s', async (host) => {
  handleRemotePreviewPush(push({ payload: { ...event, preview: { url: `https://${host}:4310/` } } }));
  await flush();
  expect(openWebPage).not.toHaveBeenCalled();
  expect(sidebar.open).not.toHaveBeenCalled();
  expect(getToastSnapshot().filter(({ variant }) => variant === 'error')).toHaveLength(1);
});

it('explains a page that cannot be reached instead of opening a local address', async () => {
  openWebPage.mockRejectedValue(new Error('offline'));
  handleRemotePreviewPush(push());
  await flush();
  expect(sidebar.open).not.toHaveBeenCalled();
  expect(getToastSnapshot().filter(({ variant }) => variant === 'error')).toHaveLength(1);
});

it.each([
  ['another channel', push({ channel: 'maker:event' })],
  ['a shared task', push({ deviceId: sharedTaskHostPeer('share', 'host') })],
  ['an address on the network', push({ payload: { ...event, preview: { url: 'http://192.0.2.10/' } } })],
  ['a file', push({ payload: { ...event, preview: { url: 'file:///etc/hosts' } } })],
  ['a malformed payload', push({ payload: { ...event, sessionId: '../x' } })],
])('does not open %s', async (_name, raw) => {
  handleRemotePreviewPush(raw);
  await flush();
  expect(openWebPage).not.toHaveBeenCalled();
  expect(sidebar.open).not.toHaveBeenCalled();
});

it('ignores a push of a previous account', async () => {
  fence.current = false;
  handleRemotePreviewPush(push());
  await flush();
  expect(openWebPage).not.toHaveBeenCalled();
});
