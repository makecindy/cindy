import { EventEmitter } from 'node:events';
import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { HOST_IPC_ENTRIES, type HostIpcEntry, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { PROVIDER_SHARE_IPC as HOST_SHARE_CONTRACT } from '@cindy/maker-shared/provider-share-host-contract';
import { PROVIDER_GROUP_IPC } from '../../../shared/providerGroup';
import { PROVIDER_SHARE_IPC } from '../../../shared/providerShare';
import { createProviderShareLegacyControl } from '../../device-link/providerShareLegacyControlCore';
import { claimProxiedChannels } from '../../host-delegation';
import { registerHostIpcProxies } from '../../host-ipc-proxy';
import { createProviderShareCutover, providerShareHostDeclaresCommand } from '../providerShareCutoverCore';
import { createProviderShareHostProxy } from '../providerShareHostProxyCore';

vi.mock('electron', () => ({ BrowserWindow: {} }));

const NOW = Date.parse('2026-12-25T00:00:00.000Z');
const OWNER = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
const LINK = `https://cindy.example/provider-share/join#${'B'.repeat(43)}`;
const CREATE = { action: 'create-link', providerId: 'anthropic' };
const ROSTER = {
  providerId: 'anthropic', generation: 'share-runtime:1', membership: '[["m-1"]]',
  rows: [{ shareId: 's-1', memberId: 'm-1', displayName: 'Mia', note: '', status: 'active' }],
};
const SHARE_CHANNELS: string[] = [PROVIDER_SHARE_IPC.COMMAND, PROVIDER_SHARE_IPC.EXPORT_ROSTER];
const BEFORE_SHARE_MOVED = HOST_IPC_ENTRIES.filter(entry => !SHARE_CHANNELS.includes(entry.channel));
const requested = (seq: number) => ({
  v: 1, epoch: 'e-1', seq,
  event: {
    request: { requestId: `r-${seq}`, displayName: 'Guest', avatarUrl: null, region: 'cn', pairingCode: '1', createdAt: '', expiresAt: '' },
    share: { shareId: 's-1', providerId: 'anthropic', providerLabel: 'Claude' },
  },
  notice: { kind: 'request', name: 'Guest', provider: 'Claude', providerId: 'anthropic' },
});

type Win = { name: string; webContents: { send(...args: unknown[]): void } };
type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

function electronLikeIpcMain() {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    handle(channel: string, handler: Handler) {
      if (handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`);
      handlers.set(channel, handler);
    },
    removeHandler(channel: string) { handlers.delete(channel); },
    on() { return this; },
    removeListener() { return this; },
  };
}

function boot(options: { hostClientMode: boolean; entries: readonly HostIpcEntry[]; control?: ReturnType<typeof createProviderShareLegacyControl> }) {
  const order: string[] = [];
  const control = options.control ?? createProviderShareLegacyControl();
  const legacy = {
    isActive: () => control.isActive(),
    retire: () => { order.push('legacy-retired'); return control.retire(); },
  };
  const owner = { current: OWNER as HostIpcOwnerStamp | null };
  const sent: unknown[][] = [];
  const main: Win = { name: 'main', webContents: { send: (...args) => { sent.push(args); } } };
  const notify = vi.fn();
  const rememberIssued = vi.fn();
  const cutover = createProviderShareCutover<Win, ReturnType<typeof createProviderShareHostProxy<IpcMainInvokeEvent, Win>>>({
    hostClientMode: options.hostClientMode,
    entries: options.entries,
    legacy,
    currentOwner: () => owner.current,
    windows: {
      windows: () => [main],
      role: () => 'app',
      focusMain: () => main,
      notify,
      translate: key => key,
      notesChanged: () => false,
      rememberIssued,
      now: () => NOW,
    },
    proxy: ports => createProviderShareHostProxy<IpcMainInvokeEvent, Win>({
      ...ports,
      assertTrusted: () => undefined,
      window: () => main,
      pickFile: async () => null,
      now: () => NOW,
    }),
  });
  order.push(`cutover-built active=${control.isActive()}`);
  const ipcMain = electronLikeIpcMain();
  const host = vi.fn(async (entry: HostIpcEntry, _args: readonly unknown[]) =>
    entry.channel === PROVIDER_SHARE_IPC.COMMAND ? { linkId: 'l-1', link: LINK, expiresAt: new Date(NOW + 60_000).toISOString() } : ROSTER);
  let routed: string[] = [];
  if (options.hostClientMode) {
    const admit = () => undefined;
    routed = registerHostIpcProxies({
      ipcMain: ipcMain as never,
      entries: options.entries,
      proxy: { invoke: host, captureEvent: () => async () => {}, invalidate: () => {} },
      admit: { 'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit },
      invoke: (event, entry, args, document) => cutover.handles(entry.channel)
        ? cutover.proxy.invoke(event, entry.channel, args, document, wire => host(entry, wire))
        : host(entry, args),
    });
    claimProxiedChannels(ipcMain, () => undefined, routed);
    order.push('host-proxies-registered');
  }
  const legacyCommand = vi.fn(async () => 'legacy');
  const registerLegacyShareIpc = (legacyRetired: boolean) => {
    if (legacyRetired) void control.retire();
    if (!control.isActive()) return;
    for (const channel of SHARE_CHANNELS) ipcMain.handle(channel, legacyCommand);
  };
  registerLegacyShareIpc(cutover.legacyRetired);
  order.push('legacy-ipc-registered');
  const legacyStarts = { count: 0 };
  if (control.isActive()) legacyStarts.count += 1;
  const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false });
  const event = { sender, senderFrame: { url: 'app://cindy/', parent: null } } as unknown as IpcMainInvokeEvent;
  return {
    cutover, control, owner, order, routed, ipcMain, host, legacyCommand, legacyStarts, notify, rememberIssued, sent,
    invoke: (channel: string, ...args: unknown[]) => Promise.resolve(ipcMain.handlers.get(channel)?.(event, ...args)),
  };
}

const MODES = [
  { name: 'client mode with the contract that ships today', hostClientMode: true, entries: HOST_IPC_ENTRIES, cutover: true },
  { name: 'transitional client mode without it', hostClientMode: true, entries: [] as readonly HostIpcEntry[], cutover: false },
  { name: 'client mode with the contract from before sharing moved', hostClientMode: true, entries: BEFORE_SHARE_MOVED, cutover: false },
  { name: 'standalone desktop', hostClientMode: false, entries: HOST_IPC_ENTRIES, cutover: false },
  { name: 'standalone desktop without it', hostClientMode: false, entries: [] as readonly HostIpcEntry[], cutover: false },
];

describe('provider share desktop cutover', () => {
  it('retires the legacy runtime before any share channel is registered and leaves both channels to the Host', async () => {
    const b = boot({ hostClientMode: true, entries: HOST_IPC_ENTRIES });
    expect(b.order).toEqual(['legacy-retired', 'cutover-built active=false', 'host-proxies-registered', 'legacy-ipc-registered']);
    expect(b.legacyStarts.count).toBe(0);
    await expect(b.invoke(PROVIDER_SHARE_IPC.COMMAND, CREATE)).resolves.toMatchObject({ link: LINK });
    await expect(b.invoke(PROVIDER_SHARE_IPC.EXPORT_ROSTER, 'anthropic', OWNER)).resolves.toBeUndefined();
    expect(b.host.mock.calls.map(([entry, args]) => [entry.channel, args])).toEqual([
      [PROVIDER_SHARE_IPC.COMMAND, [CREATE]], [PROVIDER_SHARE_IPC.EXPORT_ROSTER, ['anthropic', OWNER]],
    ]);
    expect(b.legacyCommand).not.toHaveBeenCalled();
    expect(b.rememberIssued).toHaveBeenCalledOnce();
  });

  it('keeps the Host route when a late legacy registration still tries to claim the share channels', async () => {
    const b = boot({ hostClientMode: true, entries: HOST_IPC_ENTRIES });
    const late = vi.fn();
    for (const channel of SHARE_CHANNELS) expect(() => b.ipcMain.handle(channel, late)).not.toThrow();
    await b.invoke(PROVIDER_SHARE_IPC.COMMAND, CREATE);
    expect(late).not.toHaveBeenCalled();
    expect(b.host).toHaveBeenCalledOnce();
  });

  it.each(MODES.filter(mode => !mode.cutover))('leaves the legacy runtime and its handlers unchanged in $name', async (mode) => {
    const b = boot(mode);
    expect(b.cutover.legacyRetired).toBe(false);
    expect(b.control.isActive()).toBe(true);
    expect(b.legacyStarts.count).toBe(1);
    expect(b.order).not.toContain('legacy-retired');
    await expect(b.invoke(PROVIDER_SHARE_IPC.COMMAND, CREATE)).resolves.toBe('legacy');
    expect(b.host).not.toHaveBeenCalled();
    expect(b.rememberIssued).not.toHaveBeenCalled();
    expect(b.cutover.windows.claims(PROVIDER_SHARE_IPC.REQUESTED)).toBe(false);
    expect(b.cutover.windows.route(PROVIDER_SHARE_IPC.REQUESTED, requested(1), OWNER)).toBe(false);
    expect(b.notify).not.toHaveBeenCalled();
  });

  it.each(MODES)('never claims provider group changes in $name', (mode) => {
    const b = boot(mode);
    expect(b.cutover.windows.claims(PROVIDER_GROUP_IPC.CHANGED)).toBe(false);
    expect(b.cutover.windows.route(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'anthropic' }, OWNER)).toBe(false);
    expect(b.sent.filter(([channel]) => channel === PROVIDER_GROUP_IPC.CHANGED)).toEqual([]);
  });

  it.each(MODES)('routes the share command to the Host exactly when it owns share events in $name', async (mode) => {
    const b = boot(mode);
    const routedCommand = b.routed.includes(PROVIDER_SHARE_IPC.COMMAND);
    expect(routedCommand).toBe(mode.cutover);
    expect(b.cutover.hostOwnsShareEvents()).toBe(routedCommand);
    await b.control.retire();
    expect(b.cutover.hostOwnsShareEvents()).toBe(routedCommand);
    b.owner.current = null;
    expect(b.cutover.hostOwnsShareEvents()).toBe(routedCommand);
  });

  it('announces each Host share event once and the retired legacy runtime never announces', () => {
    const b = boot({ hostClientMode: true, entries: HOST_IPC_ENTRIES });
    expect(b.cutover.windows.route(PROVIDER_SHARE_IPC.REQUESTED, requested(1), OWNER)).toBe(true);
    expect(b.cutover.windows.route(PROVIDER_SHARE_IPC.REQUESTED, requested(1), OWNER)).toBe(true);
    expect(b.cutover.windows.route(PROVIDER_SHARE_IPC.REQUESTED, requested(2), OWNER)).toBe(true);
    expect(b.notify).toHaveBeenCalledTimes(2);
    expect(b.sent.filter(([channel]) => channel === PROVIDER_SHARE_IPC.REQUESTED)).toHaveLength(2);
    expect(b.legacyStarts.count).toBe(0);
    expect(b.control.isActive()).toBe(false);
  });

  it('refuses the old writer at the switch, including a write that was already running and one that arrives later', async () => {
    const control = createProviderShareLegacyControl();
    const written: string[] = [];
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const running = control.guardCommand(async (assertCurrent) => {
      entered.resolve();
      await release.promise;
      assertCurrent();
      written.push('running');
    });
    const captured = control.capture();
    await entered.promise;
    const b = boot({ hostClientMode: true, entries: HOST_IPC_ENTRIES, control });
    release.resolve();
    await expect(running).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(captured).toThrow(/managed by Host/);
    await expect(control.guardCommand(async () => { written.push('later'); })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await b.invoke(PROVIDER_SHARE_IPC.COMMAND, CREATE);
    expect(b.host).toHaveBeenCalledOnce();
    expect(written).toEqual([]);
  });

  it('is driven by exactly the two channels of the shared Host contract', () => {
    expect(HOST_SHARE_CONTRACT.map(entry => entry.channel)).toEqual(SHARE_CHANNELS);
    expect(providerShareHostDeclaresCommand(HOST_SHARE_CONTRACT)).toBe(true);
    const b = boot({ hostClientMode: true, entries: HOST_IPC_ENTRIES });
    expect(HOST_IPC_ENTRIES.map(entry => entry.channel).filter(channel => b.cutover.handles(channel))).toEqual(SHARE_CHANNELS);
    expect(b.routed.filter(channel => b.cutover.handles(channel))).toEqual(SHARE_CHANNELS);
  });

  it('is on with the contract that ships today, which declares each of the two share channels once, and off with the one before it', () => {
    for (const channel of SHARE_CHANNELS) expect(HOST_IPC_ENTRIES.filter(entry => entry.channel === channel)).toHaveLength(1);
    expect(providerShareHostDeclaresCommand(HOST_IPC_ENTRIES)).toBe(true);
    expect(BEFORE_SHARE_MOVED).toHaveLength(HOST_IPC_ENTRIES.length - SHARE_CHANNELS.length);
    expect(providerShareHostDeclaresCommand(BEFORE_SHARE_MOVED)).toBe(false);
  });
});
