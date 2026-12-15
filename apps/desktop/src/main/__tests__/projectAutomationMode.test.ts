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

const unsupportedInClient = ['maker:project-automation:revoke-consent'] as const;
const schedule = { id: 'daily', name: 'Daily review', prompt: 'Review the project', cronExpr: '0 9 * * *' };
const proxiedInClient = [
  ['maker:schedule:create-from-template', [{ templateId: BUILTIN_TEMPLATES[0].id }]],
  ['maker:project-automation:reconcile', [{ workingDir: '/fixture', approvedHash: 'approved-hash' }]],
  ['maker:project-automation:pending-imports', []],
  ['maker:project-automation:upsert-schedule', [{ workingDir: '/fixture', config: schedule }]],
  ['maker:project-automation:remove-schedule', [{ workingDir: '/fixture', id: 'daily' }]],
] as const;

it.each(['darwin', 'linux', 'win32'])('client rejects revoke-consent and proxies templates and the four project operations on %s', async platform => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const request = vi.fn();
  const invoke = vi.fn(async (_entry: { channel: string }, _args: readonly unknown[], _document: { id: string; signal: AbortSignal }) =>
    undefined as unknown);
  const admitAppRenderer = vi.fn();
  const sender = { on: vi.fn() };
  const ipcMain = { ...ipc, _invokeHandlers: new Map(), removeHandler(c: string) { this._invokeHandlers.delete(c); },
    handle(c: string, listener: (event: never, ...args: never[]) => unknown) { this._invokeHandlers.set(c, listener); } };
  try {
    Object.defineProperty(process, 'platform', { ...original, value: platform });
    const negotiated = ['ghosts:composer-list'];
    registerHostDelegatedIpc({ ipcMain, client: { request }, deferChannels: negotiated });
    const routed = registerHostIpcProxies({ ipcMain, proxy: { invoke } as never,
      admit: { 'trusted-app-renderer': admitAppRenderer, 'trusted-main-shell-renderer'() {}, 'trusted-main-window-main-frame'() {} } });
    claimProxiedChannels(ipcMain, () => {}, routed, negotiated);
    installUnsupportedMakerFallbacks({ ipcMain });
    for (const channel of unsupportedInClient) {
      const payload = cases.find(([name]) => name === channel)![1];
      await expect(ipcMain._invokeHandlers.get(channel)({ sender }, payload)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY',
        message: `[UNSUPPORTED_CAPABILITY] Capability ${channel} is not supported in host client mode` });
    }
    expect(invoke).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    for (const [channel, args] of proxiedInClient) {
      const reply = { workingDir: '/fixture', inserted: 0, updated: 0, deleted: 0, skipped: null, channel };
      invoke.mockResolvedValueOnce(reply);
      const event = { sender };
      await expect(ipcMain._invokeHandlers.get(channel)(event, ...args)).resolves.toBe(reply);
      expect(admitAppRenderer).toHaveBeenLastCalledWith(event);
    }
    expect(request).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(proxiedInClient.length);
    expect(admitAppRenderer).toHaveBeenCalledTimes(proxiedInClient.length);
    const [, , firstDocument] = invoke.mock.calls[0];
    expect(firstDocument.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(firstDocument.signal.aborted).toBe(false);
    for (const [channel, args] of proxiedInClient) {
      const calls = invoke.mock.calls.filter(([entry]) => entry.channel === channel);
      expect(calls).toHaveLength(1);
      const [[entry, forwarded, document]] = calls;
      expect(entry).toMatchObject({ channel, sender: 'trusted-app-renderer', nativeOnly: true });
      expect(forwarded).toStrictEqual(args);
      expect(document.id).toBe(firstDocument.id);
      expect(document.signal).toBe(firstDocument.signal);
    }
  } finally { Object.defineProperty(process, 'platform', original); }
});
