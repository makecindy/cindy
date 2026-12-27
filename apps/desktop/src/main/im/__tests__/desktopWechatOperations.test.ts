import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WechatTransport } from '@cindy/wechat-ilink';
import { WechatIM } from '../wechat/WechatIM';
import { deps, host } from '../wechat/__tests__/wechatFixtures';

const h = vi.hoisted(() => ({
  owner: 'A', root: '', im: undefined as WechatIM | undefined,
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  open: vi.fn(async () => {}), ready: vi.fn(), cleared: vi.fn(),
  closeBots: vi.fn<() => Promise<void>>(),
  preload: vi.fn<() => Promise<void>>(),
}));
vi.mock('electron', () => ({
  ipcMain: { on: vi.fn(), handle: (key: string, run: (event: unknown) => unknown) => h.handlers.set(key, run) },
  BrowserWindow: { getAllWindows: () => [] }, shell: { openExternal: h.open },
  app: { getPath: () => h.root, getVersion: () => '1' },
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => h.owner, ownerScopedUserDataPath: (...parts: string[]) => path.join(h.root, h.owner, ...parts),
}));
vi.mock('../ownerScopedStorage', () => ({
  assertOwnerScopeSettledForWrite: (owner: string) => { if (owner !== h.owner) throw Error('owner changed'); },
  ownerScopedImUserDataPath: (...parts: string[]) => path.join(h.root, h.owner, ...parts),
}));
vi.mock('../../cindy-brain/index.js', () => ({ getGhostManager: vi.fn(), isGhostAvailableForActiveSession: vi.fn() }));
vi.mock('../../cindy-brain/taskCapability.js', () => ({ hasPluginTargetApproval: vi.fn() }));
vi.mock('../../cindy-brain/runtime/electronSandboxAdapter.js', () => ({ sendToCurrentGhostLogic: vi.fn() }));
vi.mock('../../maker-ipc/sessionRuntimeControl.js', () => ({}));
vi.mock('../imessage/adapter', () => ({}));
vi.mock('../feishu/legacySessionBackfill', () => ({}));
vi.mock('../shared/channelDefaultRouteSync', () => ({}));
vi.mock('../host', () => ({
  get wechatIm() { return h.im; }, wechatCompatibilityPolicy: { start: vi.fn() },
  clientModeIm: { init: h.ready, dispose: () => h.im?.dispose() }, im: {}, feishuIm: {}, discordIm: {}, telegramIm: {}, dingtalkIm: {}, wecomIm: {},
}));
vi.mock('../shared/runtimePorts.desktop.js', () => ({ bindDesktopImRuntime: vi.fn() }));
vi.mock('../feishu', () => ({ wireFeishuOrchestrator: vi.fn() }));
vi.mock('../feishu/adapter', () => ({ desktopFeishuAdapterPorts: {} }));
vi.mock('../discord/index.desktop', () => ({ wireDiscordOrchestrator: vi.fn() }));
vi.mock('../telegram/index.desktop.js', () => ({ wireTelegramOrchestrator: vi.fn() }));
vi.mock('../dingtalk', () => ({ wireDingTalkOrchestrator: vi.fn() }));
vi.mock('../wechat', () => ({ wireWechatOrchestrator: vi.fn() }));
vi.mock('../wecom', () => ({ wireWecomOrchestrator: vi.fn() }));
vi.mock('../chatSourcesWiring', () => ({ registerPersonalImChatSources: vi.fn() }));
vi.mock('../shared/botImConnectionRuntime', () => ({
  broadcastBotImConnectionsChanged: vi.fn(), configureBotImConnectionRuntime: vi.fn(),
  startBotImConnections: vi.fn(), stopBotImConnections: h.closeBots,
}));
vi.mock('../shared/pluginImLaneRuntime.js', () => ({
  bindPluginImConnection: vi.fn(), configurePluginImLanes: vi.fn(), isActivePluginImConnection: vi.fn(),
  listPluginImSettingsLanes: vi.fn(), managePluginImSettingsLane: vi.fn(), pluginImConnectionViews: vi.fn(),
  pluginImPairingCandidateViews: vi.fn(), unbindPluginImConnection: vi.fn(), unbindPluginImConnectionsForBot: vi.fn(),
}));
vi.mock('../shared/botImPersonalAdoption', () => ({ configureBotImPersonalAdoption: vi.fn() }));
vi.mock('../shared/personalChannelIpc', () => ({ clearPersonalChannelState: h.cleared }));
vi.mock('../shared/botImFeishuRegistrationIpc', () => ({}));
vi.mock('../shared/botImWecomRegistrationIpc', () => ({}));
vi.mock('../shared/orchestrator', () => ({ listImOrchestrators: () => [] }));
vi.mock('../telegram/groupWindow', () => ({ resetTelegramGroupContextCursors: vi.fn() }));
vi.mock('../shared/channelGroupWindow', () => ({ resetChannelGroupContextCursors: vi.fn() }));
vi.mock('../binding', () => ({ bindingStore: { preload: h.preload, onChange: vi.fn(), resetRuntime: vi.fn() } }));
vi.mock('../../authManager', () => ({}));
vi.mock('../../updateService', () => ({ isUpdateRelaunchImminent: () => false }));
vi.mock('../../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: vi.fn() }));

import { setHostClientMode } from '../../host-client-mode';
import { imHostAccountScope } from '../accountScopeBridge';
import { getWechatSettingsApi, startImConnection, startImOrchestrators, stopImConnection } from '../index';

const imHost = host();
const confirmed = Promise.withResolvers<{ token: string; botId: string; userId: string; baseUrl: string }>();
const transport = { beginAuthorization: async () => ({ id: 'qr', qrCodeUrl: 'https://example.test/qr' }),
  waitAuthorization: vi.fn<WechatTransport['waitAuthorization']>(() => confirmed.promise) };
const connect = vi.fn(() => transport as unknown as WechatTransport);
const im = new WechatIM(deps({ host: imHost, createTransport: connect, openAuthorizationUrl: h.open }));
const call = async (suffix: string, ...args: unknown[]) => h.handlers.get('wechatBot:' + suffix)!({}, ...args);
beforeEach(async () => {
  h.root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-wechat-'));
  h.owner = 'A';
  h.im = im;
  vi.clearAllMocks();
  setHostClientMode(true);
  startImOrchestrators();
  startImConnection();
  await vi.waitFor(() => expect(h.ready).toHaveBeenCalledOnce());
});
afterEach(async () => {
  await stopImConnection('logout');
  await im.dispose();
  setHostClientMode(false);
  fs.rmSync(h.root, { recursive: true, force: true });
});

it('drops a late native authorization after stop without publishing credentials or dialing', async () => {
  await expect(call('authorize')).resolves.toEqual({ started: true });
  await vi.waitFor(() => expect(transport.waitAuthorization).toHaveBeenCalledOnce());
  expect(h.open).toHaveBeenCalledExactlyOnceWith('https://example.test/qr');
  const closing = Promise.withResolvers<void>();
  h.closeBots.mockReturnValueOnce(closing.promise);
  const stopped = stopImConnection('logout');
  confirmed.resolve({ token: 'test', botId: 'bot', userId: 'fixture', baseUrl: 'https://example.test' });
  await new Promise(resolve => setImmediate(resolve));
  try {
    expect(imHost.secrets.write).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledTimes(1);
  } finally { closing.resolve(); await stopped; }
  await expect(Promise.resolve(call('get-state'))).resolves.toMatchObject({ bound: false });
});

it.each(['unbind', 'reset'])('preserves successor files after %s loses its original owner', async action => {
  const root = path.join(h.root, 'B');
  fs.mkdirSync(root);
  const settings = path.join(root, 'wechat-channel.json'), attachment = path.join(root, 'retained.pdf');
  fs.writeFileSync(settings, '{"version":1,"companionBotId":"saved"}');
  fs.writeFileSync(attachment, 'retained');
  const snapshot = () => [fs.readFileSync(settings), fs.readFileSync(attachment)];
  const before = snapshot();
  if (action === 'unbind') {
    const unbind = vi.spyOn(im, 'unbind');
    try {
      const pending = call('unbind');
      h.owner = 'B';
      await expect(pending).rejects.toThrow();
      expect(unbind).not.toHaveBeenCalled();
      expect(h.cleared).not.toHaveBeenCalled();
    } finally { unbind.mockRestore(); }
    expect(snapshot()).toEqual(before);
    return;
  }
  const read = fs.readFileSync.bind(fs);
  const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
    if (String(args[0]).endsWith('wechat-channel.json')) h.owner = 'B';
    return read(...args);
  });
  try {
    fs.mkdirSync(path.join(h.root, 'A'));
    fs.writeFileSync(path.join(h.root, 'A', 'wechat-channel.json'), '{}');
    const failure = await call('reset-working-directory').then(() => null, (error: Error) => error.message);
    expect(fs.existsSync(settings)).toBe(true);
    expect(failure).toBe('WECHAT_WORKING_DIR_UPDATE_FAILED');
  } finally { spy.mockRestore(); }
  expect(snapshot()).toEqual(before);
});

it('queues WeChat operations requested while IM startup is still activating the account boundary', async () => {
  await stopImConnection('restart');
  h.ready.mockClear();
  const starting = Promise.withResolvers<void>();
  h.preload.mockReturnValueOnce(starting.promise);
  startImConnection();
  const pending = call('unbind');
  expect(h.ready).not.toHaveBeenCalled();
  starting.resolve();
  await expect(pending).resolves.toEqual({ ok: true });
  expect(h.ready).toHaveBeenCalledOnce();
  expect(h.cleared).toHaveBeenCalledExactlyOnceWith('wechat', 'A');
});

it('rejects a startup-queued WeChat operation if the owner changes before activation finishes', async () => {
  await stopImConnection('restart');
  h.ready.mockClear();
  const starting = Promise.withResolvers<void>();
  h.preload.mockReturnValueOnce(starting.promise);
  const unbind = vi.spyOn(im, 'unbind');
  try {
    startImConnection();
    const pending = call('unbind');
    h.owner = 'B';
    starting.resolve();
    await expect(pending).rejects.toThrow('[PRECONDITION_FAILED] Domestic IM ownership changed');
    expect(unbind).not.toHaveBeenCalled();
    expect(h.cleared).not.toHaveBeenCalled();
  } finally { unbind.mockRestore(); }
});

it('preserves a saved notice preference across restart and writes from an older WeChat client', async () => {
  await expect(call('set-long-task-processing-notice', false)).resolves.toMatchObject({ longTaskProcessingNotice: false });
  await stopImConnection('restart');
  h.im = new WechatIM(deps({ host: imHost, createTransport: connect, openAuthorizationUrl: h.open }));
  h.ready.mockClear();
  startImConnection();
  await vi.waitFor(() => expect(h.ready).toHaveBeenCalledOnce());
  await expect(call('get-channel-settings:v2')).resolves.toMatchObject({ longTaskProcessingNotice: false });
  const legacy = { version: 1, workingDir: null, workingDirAvailable: true };
  await expect(call('get-channel-settings')).resolves.toEqual(legacy);
  await expect(call('set-sync-desktop-replies', true)).resolves.toMatchObject({ ...legacy, syncDesktopReplies: true });
  await expect(call('reset-working-directory')).resolves.toEqual(legacy);
  await expect(call('get-channel-settings:v2')).resolves.toEqual({
    ...legacy, syncDesktopReplies: true, longTaskProcessingNotice: false,
  });
});

it('queues reset-working-directory, cancel-authorization, and switch updates while IM startup activates the account boundary', async () => {
  const ownerRoot = path.join(h.root, 'A');
  const workDir = path.join(ownerRoot, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    path.join(ownerRoot, 'wechat-channel.json'),
    JSON.stringify({ version: 1, workingDir: workDir, syncDesktopReplies: false, longTaskProcessingNotice: true }),
  );
  await stopImConnection('restart');
  h.ready.mockClear();
  const starting = Promise.withResolvers<void>();
  h.preload.mockReturnValueOnce(starting.promise);
  startImConnection();
  const reset = call('reset-working-directory');
  const cancel = call('cancel-authorization');
  const syncReplies = call('set-sync-desktop-replies', true);
  const longTaskNotice = call('set-long-task-processing-notice', false);
  expect(h.ready).not.toHaveBeenCalled();
  starting.resolve();
  await expect(reset).resolves.toMatchObject({ version: 1, workingDir: null, workingDirAvailable: true });
  await expect(cancel).resolves.toEqual({ ok: true });
  await expect(syncReplies).resolves.toMatchObject({ version: 1, workingDir: null, workingDirAvailable: true, syncDesktopReplies: true });
  await expect(longTaskNotice).resolves.toMatchObject({
    version: 1, workingDir: null, workingDirAvailable: true, syncDesktopReplies: true, longTaskProcessingNotice: false,
  });
  expect(h.ready).toHaveBeenCalledOnce();

  const legacy = await call('get-channel-settings');
  expect(legacy).not.toHaveProperty('syncDesktopReplies');
  expect(legacy).not.toHaveProperty('longTaskProcessingNotice');
  await expect(call('set-long-task-processing-notice', 'no')).rejects.toThrow('WECHAT_LONG_TASK_PROCESSING_NOTICE_INVALID');
});

it('rejects startup-queued WeChat settings and cancel operations if the owner changes before activation finishes', async () => {
  const ownerBRoot = path.join(h.root, 'B');
  fs.mkdirSync(ownerBRoot, { recursive: true });
  const settingsB = path.join(ownerBRoot, 'wechat-channel.json');
  const originalB = JSON.stringify({ version: 1, companionBotId: 'saved', workingDir: ownerBRoot, syncDesktopReplies: false });
  fs.writeFileSync(settingsB, originalB);
  await stopImConnection('restart');
  h.ready.mockClear();
  const starting = Promise.withResolvers<void>();
  h.preload.mockReturnValueOnce(starting.promise);
  startImConnection();
  const reset = call('reset-working-directory');
  const cancel = call('cancel-authorization');
  const syncReplies = call('set-sync-desktop-replies', true);
  const longTaskNotice = call('set-long-task-processing-notice', false);
  h.owner = 'B';
  starting.resolve();
  await expect(reset).rejects.toThrow('WECHAT_WORKING_DIR_UPDATE_FAILED');
  await expect(cancel).rejects.toThrow('[PRECONDITION_FAILED] Domestic IM ownership changed');
  await expect(syncReplies).rejects.toThrow('[PRECONDITION_FAILED] Domestic IM ownership changed');
  await expect(longTaskNotice).rejects.toThrow('[PRECONDITION_FAILED] Domestic IM ownership changed');
  expect(fs.readFileSync(settingsB, 'utf8')).toBe(originalB);
});

it('cancels a pending QR scan even while another channel holds the connection queue', async () => {
  const scan = Promise.withResolvers<Awaited<ReturnType<WechatTransport['waitAuthorization']>>>();
  transport.waitAuthorization.mockReturnValueOnce(scan.promise);
  await call('authorize');
  await vi.waitFor(() => expect(transport.waitAuthorization).toHaveBeenCalledOnce());
  const signal = transport.waitAuthorization.mock.calls[0]![1]!;
  const busy = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const running = imHostAccountScope.run(imHostAccountScope.capture(), () => {
    entered.resolve();
    return busy.promise;
  });
  await entered.promise;
  const cancel = call('cancel-authorization');
  try {
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    expect(im.getState().phase).toBe('disconnected');
  } finally {
    busy.resolve();
    await running;
    await cancel;
    scan.resolve({ token: 'test', botId: 'bot', userId: 'fixture', baseUrl: 'https://example.test' });
  }
  await new Promise(resolve => setImmediate(resolve));
  expect(imHost.secrets.write).not.toHaveBeenCalled();
  expect(connect).toHaveBeenCalledOnce();
});

it('applies WeChat settings after activation while other channels are still starting', async () => {
  await stopImConnection('restart');
  h.ready.mockClear();
  const busy = Promise.withResolvers<void>();
  h.ready.mockReturnValueOnce(busy.promise);
  startImConnection();
  await vi.waitFor(() => expect(h.ready).toHaveBeenCalledOnce());
  const done = vi.fn();
  const settings = call('reset-working-directory').then(async reset => {
    const sync = await call('set-sync-desktop-replies', true);
    done([reset, sync]);
  });
  try {
    await vi.waitFor(() => expect(done).toHaveBeenCalledWith([
      expect.objectContaining({ workingDir: null }), expect.objectContaining({ syncDesktopReplies: true }),
    ]));
  } finally {
    busy.resolve();
    await settings;
  }
});

it('waits for activation when cancelling from remote settings', async () => {
  await stopImConnection('restart');
  const starting = Promise.withResolvers<void>();
  h.preload.mockReturnValueOnce(starting.promise);
  startImConnection();
  try {
    const cancel = getWechatSettingsApi()!.cancelAuthorization();
    starting.resolve();
    await expect(cancel).resolves.toEqual({ ok: true });
  } finally { starting.resolve(); }
});
