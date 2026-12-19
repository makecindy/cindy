import { expect, it, vi } from 'vitest';

const loadSdk = vi.hoisted(() => vi.fn());

vi.mock('@larksuiteoapi/node-sdk', () => {
  loadSdk();
  return {};
});

it('defers the Feishu SDK until start and honors stop during its import', async () => {
  const im = await import('@cindy/im');
  expect(im.createIM).toBeTypeOf('function');
  expect(loadSdk).not.toHaveBeenCalled();
  const wsClient = await import('../feishu/wsClient.js');
  const starting = wsClient.start({ appId: 'cli_test', appSecret: 'test', service: 'feishu' });
  await wsClient.stop({ announceOffline: false, keepStatus: true });
  await expect(starting).resolves.toBe('error');
  expect(loadSdk).toHaveBeenCalledOnce();
  expect(wsClient.getCurrentStatus()).toBe('idle');
});
