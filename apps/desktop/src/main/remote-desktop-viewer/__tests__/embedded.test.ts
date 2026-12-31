import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { RemoteDesktopRequest } from '@cindy/device-link';
import { LIVE_SCREEN_EMBED } from '../../../shared/remoteDesktopViewer';
import { EmbeddedLiveScreens } from '../embedded';

vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: () => null } }));

function fixture() {
  const sent: [string, unknown][] = [];
  const sender = Object.assign(new EventEmitter(), {
    id: 7,
    isDestroyed: () => false,
    send: (channel: string, payload: unknown) => void sent.push([channel, payload]),
  });
  const request = vi.fn(async (_device: string, message: RemoteDesktopRequest) =>
    message.op === 'capabilities'
      ? { version: 1, enabled: true, liveScreens: true, displays: [] }
      : { lease: 'lease-s', controlling: true, display: { id: 'live-screen:sim' } },
  );
  const ice = vi.fn(async () => ({ kind: 'stun' as const }));
  const screens = new EmbeddedLiveScreens({
    owner: () => 'account-a:1',
    available: () => true,
    selfDeviceId: () => 'this-computer',
    request,
    ice,
  });
  return { screens, sender: sender as never, events: sender, request, sent, ice };
}
const screen = { plugin: 'cindy-simulator', id: 'sim', name: 'iPhone' };
const target = { deviceId: 'computer-a', name: 'Computer', screen };

it('serves only the device screen a panel was opened for and returns its lease when the page goes away', async () => {
  const { screens, sender, events, request, sent } = fixture();
  for (const bad of [
    { deviceId: 'computer-a', name: 'Computer' },
    { ...target, handoff: 'req1' },
    { ...target, deviceId: 'this-computer' },
    { ...target, screen: { plugin: 'bad plugin', id: 'sim' } },
  ])
    expect(() => screens.open(sender, 'panel-1', bad)).toThrow();
  expect(() => screens.open(sender, 'bad id!', target)).toThrow();
  const { generation, active } = screens.open(sender, 'panel-1', target);
  expect(active).toBe(true);
  await screens.request(sender, 'panel-1', generation, { op: 'capabilities' });
  for (const start of [
    { op: 'start', displayId: '1' },
    { op: 'start', displayId: 'live-screen', screen: { plugin: screen.plugin, id: 'other' } },
  ])
    await expect(screens.request(sender, 'panel-1', generation, start)).rejects.toThrow();
  const start = {
    op: 'start',
    displayId: 'live-screen',
    screen: { plugin: screen.plugin, id: 'sim' },
  };
  await screens.request(sender, 'panel-1', generation, start);
  expect(request).toHaveBeenLastCalledWith('computer-a', start, expect.any(Function));
  await expect(screens.request(sender, 'panel-2', generation, start)).rejects.toThrow();
  events.emit('did-start-navigation', {}, 'https://elsewhere.test/', false, true);
  await vi.waitFor(() =>
    expect(request).toHaveBeenLastCalledWith(
      'computer-a',
      { op: 'stop', lease: 'lease-s' },
      expect.any(Function),
    ),
  );
  await expect(
    screens.request(sender, 'panel-1', generation, { op: 'heartbeat', lease: 'lease-s' }),
  ).rejects.toThrow();
  const first = screens.open(sender, 'panel-2', target);
  await screens.request(sender, 'panel-2', first.generation, { op: 'capabilities' });
  await screens.request(sender, 'panel-2', first.generation, start);
  request.mockClear();
  const second = screens.open(sender, 'panel-3', target);
  await expect(
    screens.request(sender, 'panel-2', first.generation, { op: 'heartbeat', lease: 'lease-s' }),
  ).rejects.toThrow();
  await screens.request(sender, 'panel-3', second.generation, start);
  expect(request.mock.calls.map(([, message]) => message.op)).toEqual(['stop', 'start']);
  screens.endAll();
  expect(sent.at(-1)).toEqual([
    LIVE_SCREEN_EMBED.ACTIVE,
    { embedId: 'panel-3', state: expect.objectContaining({ active: false }) },
  ]);
});

it('authorizes direct embedded media attempts without calling deps.ice', async () => {
  const { screens, sender, ice } = fixture();
  const { generation } = screens.open(sender, 'panel-d', target);
  await screens.request(sender, 'panel-d', generation, { op: 'capabilities' });
  await screens.request(sender, 'panel-d', generation, {
    op: 'start',
    displayId: 'live-screen',
    screen: { plugin: screen.plugin, id: 'sim' },
  });
  await expect(screens.ice(sender, 'panel-d', generation, 'd1', 'bad')).rejects.toThrow();
  await expect(screens.ice(sender, 'panel-d', generation, 'd1', true)).resolves.toEqual({
    kind: 'stun',
  });
  expect(ice).not.toHaveBeenCalled();
  await expect(
    screens.request(
      sender,
      'panel-d',
      generation,
      { op: 'offer', lease: 'lease-s', sdp: 'offer', iceRoute: 'direct' },
      'd1',
    ),
  ).resolves.toBeDefined();
});

it('reports an embedded request still pending when its panel closes as ended', async () => {
  const { screens, sender, request } = fixture();
  const { generation } = screens.open(sender, 'panel-e', target);
  await screens.request(sender, 'panel-e', generation, { op: 'capabilities' });
  await screens.request(sender, 'panel-e', generation, {
    op: 'start',
    displayId: 'live-screen',
    screen: { plugin: screen.plugin, id: 'sim' },
  });
  const heartbeat = () =>
    screens.request(sender, 'panel-e', generation, { op: 'heartbeat', lease: 'lease-s' });
  request.mockRejectedValueOnce(new Error('INVOKE_TIMEOUT'));
  await expect(heartbeat()).rejects.toThrow('INVOKE_TIMEOUT');
  const pending = heartbeat();
  screens.close(sender, 'panel-e');
  await expect(pending).resolves.toEqual({ ended: 'DESKTOP_STOPPED' });
  expect(() =>
    screens.channelReply(sender, 'panel-e', generation, `${generation}-1`, { kind: 'relay' }),
  ).not.toThrow();
  const reopened = screens.open(sender, 'panel-e', target);
  expect(
    screens.channelReply(sender, 'panel-e', reopened.generation, 'settled', { kind: 'relay' }),
  ).toBe(false);
  expect(() =>
    screens.channelReply(sender, 'panel-e', reopened.generation, 7, { kind: 'relay' }),
  ).toThrow('DESKTOP_STOPPED');
});
