import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: {}, BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] } }));
vi.mock('../logger', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));

import { findHostIpcEntry, HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { WAVE4_IM_REGIONAL_REGISTRATION_IPC } from '../../../../../packages/maker-shared/src/hostIpcStaged/wave4ImRegionalRegistration';
import { claimProxiedChannels, registerHostDelegatedIpc } from '../host-delegation.js';
import { registerHostIpcProxies } from '../host-ipc-proxy.js';
import { domesticImChannels } from '../im/domesticImOperationsCore.js';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const STAGED = WAVE4_IM_REGIONAL_REGISTRATION_IPC.map(entry => entry.channel);

function attachedClientMode() {
  const handlers = new Map<string, Handler>();
  const ipcMain = {
    handle(channel: string, listener: unknown) { handlers.set(channel, listener as Handler); },
    removeHandler(channel: string) { handlers.delete(channel); },
    on(_channel: string, _listener: unknown) { return ipcMain; },
    removeAllListeners(_channel: string) {},
  };
  const handoverRequired = Object.assign(new Error('[UNAVAILABLE] IM_REGIONAL_HANDOVER_REQUIRED'),
    { code: 'UNAVAILABLE' });
  const proxy = { invoke: vi.fn(async () => { throw handoverRequired; }), captureEvent: vi.fn() };
  const request = vi.fn(async () => { throw handoverRequired; });
  const admit = () => undefined;
  const early = new Map(STAGED.slice(0, 4).map(channel => [channel, vi.fn(async () => ({ local: channel }))]));
  for (const [channel, local] of early) ipcMain.handle(channel, local);
  const negotiated = ['ghosts:composer-list'];
  const delegated = registerHostDelegatedIpc({ client: { request }, ipcMain, deferChannels: negotiated });
  const routed = registerHostIpcProxies({
    ipcMain, proxy: proxy as never,
    admit: { 'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit },
  });
  const dropped: string[] = [];
  claimProxiedChannels(ipcMain, channel => dropped.push(channel), routed, negotiated);
  const late = new Map(STAGED.slice(4).map(channel => [channel, vi.fn(async () => ({ local: channel }))]));
  for (const [channel, local] of late) ipcMain.handle(channel, local);
  return { handlers, proxy, request, delegated, routed, dropped, locals: new Map([...early, ...late]) };
}

describe('WeCom registration before the Desktop regional handover ships', () => {
  it('keeps all 9 WeCom keys on Desktop in attached Host-client mode: not forwarded, never IM_REGIONAL_HANDOVER_REQUIRED', async () => {
    expect(STAGED).toHaveLength(9);
    for (const channel of STAGED.filter(name => name.startsWith('wecomBot:'))) {
      expect(domesticImChannels[channel as keyof typeof domesticImChannels], channel).toBe('wecom');
    }

    const mode = attachedClientMode();
    for (const channel of STAGED) {
      expect(mode.routed, channel).not.toContain(channel);
      expect(mode.delegated, channel).not.toContain(channel);
      expect(mode.dropped, channel).not.toContain(channel);
      expect(mode.handlers.get(channel), channel).toBe(mode.locals.get(channel));
      await expect(mode.handlers.get(channel)!({ sender: {} }, { botId: 'fixture-bot' })).resolves.toEqual({ local: channel });
    }
    expect(mode.proxy.invoke).not.toHaveBeenCalled();
    expect(mode.request).not.toHaveBeenCalled();
    for (const channel of STAGED) {
      expect(findHostIpcEntry(channel), channel).toBeUndefined();
      expect(HOST_IPC_ENTRIES.some(entry => entry.channel === channel), channel).toBe(false);
    }
  });
});
