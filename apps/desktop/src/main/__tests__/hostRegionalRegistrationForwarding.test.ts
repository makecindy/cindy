import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: {}, BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] } }));
vi.mock('../logger', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));

import { findHostIpcEntry, HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { claimProxiedChannels, registerHostDelegatedIpc } from '../host-delegation.js';
import { registerHostIpcProxies } from '../host-ipc-proxy.js';
import { domesticImChannels } from '../im/domesticImOperationsCore.js';
import { isRegionalClientChannel } from '../im/regionalClientProduction.js';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const REGISTRATION = HOST_IPC_FAMILIES['wave4-im-regional-registration'].map(entry => entry.channel);

function attachedClientMode() {
  const handlers = new Map<string, Handler>();
  const ipcMain = {
    handle(channel: string, listener: unknown) { handlers.set(channel, listener as Handler); },
    removeHandler(channel: string) { handlers.delete(channel); },
    on(_channel: string, _listener: unknown) { return ipcMain; },
    removeAllListeners(_channel: string) {},
  };
  const proxy = { invoke: vi.fn(async () => ({ host: true })), captureEvent: vi.fn() };
  const request = vi.fn(async () => ({ host: true }));
  const admit = () => undefined;
  const early = new Map(REGISTRATION.slice(0, 4).map(channel => [channel, vi.fn(async () => ({ local: channel }))]));
  for (const [channel, local] of early) ipcMain.handle(channel, local);
  const negotiated = ['ghosts:composer-list'];
  const delegated = registerHostDelegatedIpc({ client: { request }, ipcMain, deferChannels: negotiated });
  const routed = registerHostIpcProxies({
    ipcMain, proxy: proxy as never,
    admit: { 'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit },
  });
  const dropped: string[] = [];
  claimProxiedChannels(ipcMain, channel => dropped.push(channel), routed, negotiated);
  const late = new Map(REGISTRATION.slice(4).map(channel => [channel, vi.fn(async () => ({ local: channel }))]));
  for (const [channel, local] of late) ipcMain.handle(channel, local);
  return { handlers, delegated, routed, dropped, early, late };
}

describe('regional WeCom and WeChat registration in attached Host-client mode', () => {
  it('forwards all 12 keys to the Host proxy and drops every local Desktop handler', () => {
    expect(REGISTRATION).toHaveLength(12);
    expect(REGISTRATION).toContain('wechatBot:authorize');
    expect(REGISTRATION).toContain('wechatBot:cancel-authorization');
    expect(REGISTRATION).toContain('wechatBot:set-working-directory');
    expect(domesticImChannels['wechatBot:set-working-directory']).toBe('wechat');
    for (const channel of REGISTRATION.filter(name => name.startsWith('wecomBot:'))) {
      expect(domesticImChannels[channel as keyof typeof domesticImChannels], channel).toBe('wecom');
    }

    const mode = attachedClientMode();
    for (const channel of REGISTRATION) {
      expect(findHostIpcEntry(channel)?.nativeOnly, channel).toBe(true);
      expect(isRegionalClientChannel(channel), channel).toBe(true);
      expect(mode.routed, channel).toContain(channel);
      expect(mode.delegated, channel).not.toContain(channel);
      expect(mode.handlers.get(channel), channel).toBeTypeOf('function');
      expect(mode.handlers.get(channel), channel).not.toBe(mode.early.get(channel) ?? mode.late.get(channel));
    }
    expect([...mode.late.keys()].every(channel => mode.dropped.includes(channel))).toBe(true);
  });
});
