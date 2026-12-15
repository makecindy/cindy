import { expect, it, vi } from 'vitest';
import { BUILTIN_TEMPLATES } from '@cindy/maker-scheduler';
import { claimProxiedChannels, installUnsupportedMakerFallbacks, registerHostDelegatedIpc, resolveHostDelegation } from '../host-delegation';
import { registerHostIpcProxies } from '../host-ipc-proxy';
import { registerProjectAutomationIpc } from '../maker-ipc/project-automation';
import { registerScheduleHandlers, setSchedulerReady } from '../maker-ipc/schedule';

const windowEvent = vi.hoisted(() => ({ senderFrame: {}, sender: { on: vi.fn() } }));
const accountDb = vi.hoisted(() => ({ userId: 'local' }));
vi.mock('../security/trustedAppRenderer.js', async original => ({
  ...await original<typeof import('../security/trustedAppRenderer.js')>(), isTrustedAppRendererEvent: (e: unknown) => e === windowEvent,
}));
vi.mock('../appSessionState.js', async original => ({
  ...await original<typeof import('../appSessionState.js')>(), peekCommittedAppSession: () => ({ dataOwnerId: 'local', generation: 1 }),
}));
const ipc = vi.hoisted(() => {
  const map = new Map<string, (event: never, ...args: never[]) => unknown>();
  return { _invokeHandlers: map, removeHandler: (c: string) => map.delete(c),
    handle: (c: string, listener: (event: never, ...args: never[]) => unknown) => map.set(c, listener), removeAllListeners() {}, on() {} };
});
vi.mock('electron', () => ({ ipcMain: ipc, BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => process.env.HOME, getAppPath: () => process.cwd(), isPackaged: false } }));
vi.mock('../localDb/client/current', async original => ({
  ...await original<typeof import('../localDb/client/current')>(),
  getCurrentDbClientSnapshot: () => accountDb,
  getDbClient: () => ({ drizzle: { delete: () => ({ where: async () => {} }) } }),
}));
vi.mock('../device-link/broadcast-tap', () => ({ getSafeDataOwnerPushStamp: () => undefined, tapWindowBroadcast() {} }));
vi.mock('../agent-island/service.js', () => ({ getAgentIslandService: () => null }));

const cases = [
  ['maker:schedule:create-from-template', { templateId: BUILTIN_TEMPLATES[0].id }, 'create'],
  ['maker:project-automation:reconcile', { workingDir: '/fixture' }, 'reconcile'],
  ['maker:project-automation:pending-imports', undefined, 'listPendingImports'],
  ['maker:project-automation:revoke-consent', { workingDir: '/fixture' }, 'deleteProjectSchedules'],
  ['maker:project-automation:upsert-schedule', { workingDir: '/fixture', config: {} }, 'upsertSchedule'],
  ['maker:project-automation:remove-schedule', { workingDir: '/fixture', id: 'fixture' }, 'removeSchedule'],
] as const;

it.each(['darwin', 'linux', 'win32'])('default embedded path calls each local operation once on %s', async platform => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { ...original, value: platform });
    expect(resolveHostDelegation({ env: {}, userDataDir: process.env.HOME! })).toBeNull();
    const calls = Object.fromEntries(cases.map(([, , method]) => [method, vi.fn(async () => 1)]));
    setSchedulerReady({ create: calls.create } as never, {} as never);
    registerScheduleHandlers();
    registerProjectAutomationIpc(async () => calls as never);
    for (const [name, payload, method] of cases) {
      const handler = ipc._invokeHandlers.get(name)!;
      const result = await handler(windowEvent as never, payload as never);
      expect(result).toEqual(method === 'deleteProjectSchedules' ? { deleted: 1 } : 1);
      expect(calls[method]).toHaveBeenCalledTimes(1);
    }
  } finally {
    Object.defineProperty(process, 'platform', original);
    ipc._invokeHandlers.clear();
  }
});

it.each(['darwin', 'linux', 'win32'])('client routes templates and preserves five unsupported replies on %s', async platform => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const host = vi.fn();
  const ipcMain = { ...ipc, _invokeHandlers: new Map(), removeHandler(c: string) { this._invokeHandlers.delete(c); },
    handle(c: string, listener: (event: never, ...args: never[]) => unknown) { this._invokeHandlers.set(c, listener); } };
  try {
    Object.defineProperty(process, 'platform', { ...original, value: platform });
    const negotiated = ['ghosts:composer-list'];
    registerHostDelegatedIpc({ ipcMain, client: { request: host }, deferChannels: negotiated });
    const routed = registerHostIpcProxies({ ipcMain, proxy: { invoke: host } as never,
      admit: { 'trusted-app-renderer'() {}, 'trusted-main-shell-renderer'() {}, 'trusted-main-window-main-frame'() {} } });
    claimProxiedChannels(ipcMain, () => {}, routed, negotiated);
    installUnsupportedMakerFallbacks({ ipcMain });
    for (const [channel, payload] of cases) {
      if (channel === 'maker:schedule:create-from-template') continue;
      await expect(ipcMain._invokeHandlers.get(channel)({}, payload)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY',
        message: `[UNSUPPORTED_CAPABILITY] Capability ${channel} is not supported in host client mode` });
    }
    expect(host).not.toHaveBeenCalled();
    const [channel, payload] = cases[0];
    const sender = { on: vi.fn() };
    await ipcMain._invokeHandlers.get(channel)({ sender }, payload);
    expect(host).toHaveBeenCalledTimes(1);
    expect(host).toHaveBeenCalledWith(expect.objectContaining({ channel, nativeOnly: true }), [payload],
      expect.objectContaining({ signal: expect.any(AbortSignal) }));
  } finally { Object.defineProperty(process, 'platform', original); }
});
