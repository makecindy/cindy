import { COMPANION_CLOUD_CAPS_CHANNEL, COMPANION_LIVE_CHANNEL, DeviceLinkClient, PROTOCOL_VERSION } from '@cindy/device-link';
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
process.on('message', async (operation: { id: number; request: { kind: string } }) => {
  const { id, request } = operation;
  const respond = (payload: object) => { if (process.connected) process.send?.({ id, ...payload }); };
  try {
    if (request.kind === 'reconnect') {
      controller.closeLink('host', 'user', 'outbound');
      await open();
      respond({ reconnected: true });
      return;
    }
    const caps = request.kind === 'caps';
    const result = await controller.invoke('host', {
      channel: caps ? COMPANION_CLOUD_CAPS_CHANNEL : COMPANION_LIVE_CHANNEL, args: caps ? [] : [request],
    }, 8000);
    respond(result.ok ? { result: result.result } : { error: result.error.message });
  } catch (error) {
    respond({ error: error instanceof Error ? error.message : 'unexpected' });
  }
});
process.send({ ready: process.pid });
