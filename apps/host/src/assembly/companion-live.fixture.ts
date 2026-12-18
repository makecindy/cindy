import { COMPANION_LIVE_CHANNEL, DeviceLinkClient, PROTOCOL_VERSION } from '@cindy/device-link';
import WebSocket from 'ws';

const url = new URL(process.argv[2]!);
if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || !process.send) throw new Error('Expected isolated test relay');
const controller = new DeviceLinkClient({
  getWsUrl: () => url.href,
  getToken: async () => 'synthetic-phone',
  getHello: () => ({ deviceName: 'phone', platform: 'ios', appVersion: 'fixture', remoteControlEnabled: false, busy: false }),
  createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
});
const open = () => controller.openLink('host', { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: 'fixture' });
controller.start();
await controller.waitUntilOnline(8000);
await open();
process.on('disconnect', () => controller.stop());
process.on('message', async request => {
  try {
    const result = await controller.invoke('host', {
      channel: COMPANION_LIVE_CHANNEL, args: [request],
    }, 8000);
    process.send?.(result.ok ? { result: result.result } : { error: result.error.message });
  } catch (error) {
    process.send?.({ error: error instanceof Error ? error.message : 'unexpected' });
  }
});
process.send({ ready: process.pid });
