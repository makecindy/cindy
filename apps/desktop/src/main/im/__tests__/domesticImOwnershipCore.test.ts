import { EventEmitter } from 'node:events';
import { createWecomIM } from '@cindy/im';
import { host } from '../wechat/__tests__/wechatFixtures.js';
import { describe, expect, it, vi } from 'vitest';
import { captureDomesticImOwnership, type DomesticRuntimeLease } from '../domesticImOwnershipCore.js';

function fixture() {
  const state = { owner: 'A:1', hold: 3 };
  const controller = new AbortController();
  const lease: DomesticRuntimeLease = { owner: 'A:1', holder: 'desktop', platform: 'wecom', bot: 'X',
    signal: controller.signal, assertCurrent: vi.fn() };
  const source = { owner: () => state.owner, profileHoldGeneration: () => state.hold, captureLease: () => lease };
  return { source, lease, controller, state };
}

describe('exclusive domestic IM ownership', () => {
  it('rejects another process, bot, or platform before using its transport', () => {
    const { source } = fixture();
    expect(() => captureDomesticImOwnership(source, 'host', 'wecom', 'X')).toThrow('UNSUPPORTED_CAPABILITY');
    expect(() => captureDomesticImOwnership(source, 'desktop', 'wecom', 'Y')).toThrow('UNSUPPORTED_CAPABILITY');
    expect(() => captureDomesticImOwnership(source, 'desktop', 'wechat', 'X')).toThrow('UNSUPPORTED_CAPABILITY');
  });
  it.each(['owner', 'hold', 'lease'])('rechecks %s on the original grant', change => {
    const { source, lease, controller, state } = fixture();
    const scope = captureDomesticImOwnership(source, 'desktop', 'wecom', 'X');
    scope.assertCurrent();
    expect(lease.assertCurrent).toHaveBeenCalledTimes(2);
    if (change === 'owner') state.owner = 'A:3';
    if (change === 'hold') state.hold += 2;
    if (change === 'lease') controller.abort();
    expect(scope.assertCurrent).toThrow('PRECONDITION_FAILED');
  });
});

it('does not commit staged credentials if ownership ends at the socket open event', async () => {
  const authority = fixture();
  const scope = captureDomesticImOwnership(authority.source, 'desktop', 'wecom', 'X');
  const imHost = host();
  const socket = Object.assign(new EventEmitter(), { connect: vi.fn(), disconnect: vi.fn() });
  socket.once('connected', () => authority.controller.abort());
  const im = createWecomIM(imHost, { ipc: false, clientFactory: () => socket as never, captureOwnership: () => scope });
  const save = im.setConfig({ botId: 'X', secret: 'fixture-only' });
  const settled = save.then(() => 'saved', () => 'declined');
  expect(socket.connect).toHaveBeenCalledTimes(1);
  socket.emit('connected');
  await settled;
  expect(imHost.secrets.write).not.toHaveBeenCalled();
  expect(socket.disconnect).toHaveBeenCalledTimes(1);
});

it('retains the offline Desktop save and waits for socket open on the leased path', async () => {
  for (const leased of [false, true]) {
    const authority = fixture();
    const scope = captureDomesticImOwnership(authority.source, 'desktop', 'wecom', 'X');
    const imHost = host();
    const socket = Object.assign(new EventEmitter(), { connect: vi.fn(), disconnect: vi.fn() });
    const im = createWecomIM(imHost, { ipc: false, clientFactory: () => socket as never,
      ...(leased ? { captureOwnership: () => scope } : {}) });
    const result = im.setConfig({ botId: 'X', secret: 'test-secret' });
    if (leased) {
      expect(imHost.secrets.write).not.toHaveBeenCalled();
      socket.emit('connected');
    }
    expect(await result).toMatchObject({ botId: 'X', status: { kind: 'connecting' } });
    expect(imHost.secrets.write).toHaveBeenCalledTimes(2);
    await im.dispose();
  }
});

it('rejects a late WeCom registration result when the original hold changes', async () => {
  vi.useFakeTimers();
  try {
    const authority = fixture();
    const scope = captureDomesticImOwnership(authority.source, 'desktop', 'wecom', 'X');
    const imHost = host();
    const commands = new Map<string, (payload?: unknown) => unknown>();
    imHost.ipc.handle = (name, run) => { commands.set(name, run); };
    imHost.httpGetJson = vi.fn().mockResolvedValueOnce({ status: 200,
      body: { data: { scode: 'test-code', auth_url: 'https://work.weixin.qq.com/qr' } } })
      .mockImplementationOnce(async () => {
        authority.state.hold++;
        return { status: 200, body: { data: { status: 'success', bot_info: { botid: 'X', secret: 'test-secret' } } } };
      });
    const socket = Object.assign(new EventEmitter(), { connect: vi.fn(), disconnect: vi.fn() });
    const im = createWecomIM(imHost, { clientFactory: () => socket as never, captureOwnership: () => scope });
    const save = vi.spyOn(im, 'setConfig');
    im.registerIpc();
    expect(await commands.get('wecomBot:registration-begin')!()).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(3100);
    expect(imHost.httpGetJson).toHaveBeenCalledTimes(2);
    expect(save).not.toHaveBeenCalled();
    expect(imHost.secrets.write).not.toHaveBeenCalled();
    expect(socket.connect).not.toHaveBeenCalled();
    await im.dispose();
  } finally { vi.useRealTimers(); }
});
