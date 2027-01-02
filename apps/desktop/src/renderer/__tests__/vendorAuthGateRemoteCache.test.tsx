// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderView } from '@cindy/model-providers';

const confirm = vi.fn(async () => true);
const navigate = vi.fn();
const revalidate = vi.fn();
const directory = vi.hoisted(() => vi.fn());
vi.mock('@/features/device-link/useDeviceLinkDeviceList', async importOriginal => ({
  ...(await importOriginal<typeof import('@/features/device-link/useDeviceLinkDeviceList')>()),
  getCachedDeviceLinkDeviceList: directory,
}));
const cachedProviders = vi.fn<(deviceId: string) => unknown>(() => null);

vi.mock('react-router-dom', () => ({ useNavigate: () => navigate }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm }),
}));
let realReadiness = false;
vi.mock('@/hooks/useVendorReadiness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useVendorReadiness')>();
  return {
    ...actual,
    useVendorReadiness: (
      vendor: 'cc' | 'codex' | 'pi',
      options?: { eager?: boolean; trackState?: boolean },
    ) => (realReadiness ? actual.useVendorReadiness(vendor, options) : { revalidate }),
  };
});
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: { getDeviceName: () => 'Mac mini' },
}));
vi.mock('@/hooks/useDeviceProviders', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useDeviceProviders')>()),
  getCachedDeviceProviders: (deviceId: string) => cachedProviders(deviceId),
}));

import { useVendorAuthGate } from '@/hooks/useVendorAuthGate';
import {
  beginProvidersRefresh,
  commitProvidersSnapshot,
  __testing as providersSnapshotTesting,
} from '@/lib/providersSnapshotStore';
import { modelCatalogKey } from '../../shared/controlledModelCatalog';
import { createControlledModelCatalogReader } from '../../main/maker-ipc/controlledModelCatalog';

const provider = (over: Partial<ProviderView>): ProviderView =>
  ({
    id: 'p',
    name: 'P',
    agents: ['claude-code', 'codex'],
    routing: { 'claude-code': {}, codex: {} },
    models: { 'claude-code': [], codex: [] },
    connected: true,
    ...over,
  }) as ProviderView;

const defaultInvoke = async (_deviceId: string, channel: string, _args: unknown[]): Promise<unknown> => {
  if (channel === 'maker:agent:status') return { binaryReady: true, authReady: true };
  if (channel === 'maker:provider:list') return { providers: [provider({})] };
  throw new Error('unexpected channel ' + channel);
};
const invoke = vi.fn(defaultInvoke);

function channels(): string[] {
  return invoke.mock.calls.map((call) => call[1]);
}

beforeEach(() => {
  invoke.mockImplementation(defaultInvoke);
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
});

afterEach(() => {
  realReadiness = false;
  directory.mockReset();
  providersSnapshotTesting.reset();
  vi.unstubAllGlobals();
  invoke.mockClear();
  confirm.mockClear();
  navigate.mockClear();
  revalidate.mockReset();
  cachedProviders.mockReset();
  cachedProviders.mockReturnValue(null);
});

describe('useVendorAuthGate device-link 来源快照复用', () => {
  it('probes the confirmed replacement for an existing local task without skipping the auth gate', async () => {
    const cloudComputerRestoredModel = vi.fn(async () => ({ deviceId: 'restored' }));
    vi.stubGlobal('electronAPI', { deviceLink: { invoke, cloudComputerRestoredModel } });
    const peer = { deviceId: 'restored', online: true, controlEnabled: true, remoteControlEnabled: true };
    directory.mockReturnValue({ authoritative: true, devices: [peer] });
    const { result } = renderHook(() => useVendorAuthGate());
    const options = { existingSessionRoute: true, checkRestoredModel: true, deviceId: 'retired' };
    expect(await result.current.checkAndConfirm('codex', options)).toEqual({ proceed: true });
    expect(cloudComputerRestoredModel).toHaveBeenCalledWith('retired');
    expect(invoke.mock.calls.map(([id]) => id)).toEqual(['restored', 'restored']);
    invoke.mockClear();
    directory.mockReturnValue({ authoritative: true, devices: [{ ...peer, controlEnabled: false }] });
    await result.current.checkAndConfirm('codex', options);
    expect(invoke.mock.calls.map(([id]) => id)).toEqual(['retired', 'retired']);
    directory.mockReturnValue({ authoritative: true, devices: [peer, { ...peer, deviceId: 'retired' }] });
    await result.current.checkAndConfirm('codex', options);
    await result.current.checkAndConfirm('codex', { deviceId: 'another' });
    await result.current.checkAndConfirm('codex', { existingSessionRoute: true, deviceId: 'unassigned' });
    expect(cloudComputerRestoredModel).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['cc', 'claude-code', 'self-a'],
    ['codex', 'codex', 'self-a'],
    ['pi', 'pi', 'share:b-only'],
  ] as const)('checks %s on %s through the task host without using local credentials', async (vendor, agent, source) => {
    const sourceRead = vi.fn(async (_id: string, channel: string) => ({
      ok: true as const,
      result: channel === 'maker:agent:status'
        ? { binaryReady: true, authReady: false }
        : { providers: [provider({ agents: [agent], routing: { [agent]: {} }, models: { [agent]: [] } })] },
    }));
    const read = createControlledModelCatalogReader({
      assertReceivedShareNotRemoved: null,
      retryShareDirectory: async () => { throw new Error("Unexpected directory retry"); },
      assertCaller: () => {}, captureOwner: () => () => {},
      locations: async () => ({ status: 'complete', locations: [{ agentDeviceId: source, name: 'Source' }] }),
      invoke: sourceRead,
    });
    invoke.mockImplementation(async (host, channel, args) => {
      if (host !== 'host-b' || channel !== 'maker:model-catalog:read') throw new Error('wrong execution host');
      return read(args[0]);
    });
    const { result } = renderHook(() => useVendorAuthGate());
    await expect(result.current.checkAndConfirm(vendor, { deviceId: modelCatalogKey(source, 'host-b') }))
      .resolves.toEqual({ proceed: true });
    expect(sourceRead).toHaveBeenCalledWith(source, 'maker:agent:status', [agent], expect.any(Function));
    expect(confirm).not.toHaveBeenCalled();
    expect(revalidate).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('keeps the scoped cache optimization but blocks a missing source binary without opening local settings', async () => {
    const key = modelCatalogKey('self-a', 'host-b')!;
    cachedProviders.mockImplementation(id => id === key ? { providers: [provider({})] } : null);
    invoke.mockResolvedValueOnce({ binaryReady: false, authReady: true });
    const { result } = renderHook(() => useVendorAuthGate());
    await expect(result.current.checkAndConfirm('codex', { deviceId: key })).resolves.toEqual({ proceed: false });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('host-b', 'maker:model-catalog:read', [{
      op: 'read', agentDeviceId: 'self-a', channel: 'maker:agent:status', args: ['codex'],
    }]);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'logic.confirm.remoteCodexBinaryMissingTitle' }));
    expect(revalidate).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('maps real controlled-host share offline and missing-location errors accurately', async () => {
    const offlineRead = createControlledModelCatalogReader({
      assertReceivedShareNotRemoved: null,
      retryShareDirectory: async () => { throw new Error('Unexpected directory retry'); },
      assertCaller: () => {}, captureOwner: () => () => {},
      locations: async () => ({ status: 'complete', locations: [{ agentDeviceId: 'share:b-only', name: 'Shared' }] }),
      invoke: async () => ({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'host offline' } }),
    });
    invoke.mockImplementation(async (_host, _channel, args) => offlineRead(args[0]));
    const { result } = renderHook(() => useVendorAuthGate());
    await expect(result.current.checkAndConfirm('pi', { deviceId: modelCatalogKey('share:b-only', 'host-b') }))
      .resolves.toEqual({ proceed: false });
    expect(confirm).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'logic.confirm.remoteModelUnavailableTitle',
      description: 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE',
    }));

    const absentRead = createControlledModelCatalogReader({
      assertReceivedShareNotRemoved: null,
      retryShareDirectory: async () => { throw new Error('Unexpected directory retry'); },
      assertCaller: () => {}, captureOwner: () => () => {},
      locations: async () => ({ status: 'complete', locations: [] }),
      invoke: async () => { throw new Error('should not invoke absent location'); },
    });
    invoke.mockImplementation(async (_host, _channel, args) => absentRead(args[0]));
    await expect(result.current.checkAndConfirm('pi', { deviceId: modelCatalogKey('share:b-only', 'host-b') }))
      .resolves.toEqual({ proceed: false });
    expect(confirm).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'logic.confirm.remoteModelUnavailableTitle',
      description: 'logic.confirm.remoteModelUnavailableDescription',
    }));
  });

  it.each(['local', 'controlled'])('blocks Pi sends with the confirmed removal reason on the %s catalog', async catalog => {
    const source = 'share:b-only';
    const removal = new Error('[REMOTE_AGENT_SHARE_REMOVED] this shared provider is no longer available');
    const assertReceivedShareNotRemoved = vi.fn(() => { throw removal; });
    const sourceRead = vi.fn(async (): Promise<never> => { throw new Error('unexpected source read'); });
    const read = createControlledModelCatalogReader({
      assertCaller: () => {}, captureOwner: () => () => {}, assertReceivedShareNotRemoved,
      locations: async () => ({ status: 'degraded', locations: [] }),
      retryShareDirectory: async () => ({}), invoke: sourceRead,
    });
    invoke.mockImplementation(async (_host, _channel, args) => {
      if (catalog === 'controlled') return read(args[0]);
      throw removal;
    });
    const { result } = renderHook(() => useVendorAuthGate());
    const deviceId = catalog === 'controlled' ? modelCatalogKey(source, 'host-b') : source;
    await expect(result.current.checkAndConfirm('pi', { deviceId })).resolves.toEqual({ proceed: false });
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      description: 'chat.remoteError.REMOTE_AGENT_SHARE_REMOVED',
    }));
    if (catalog === 'controlled') expect(assertReceivedShareNotRemoved).toHaveBeenCalledWith('b-only');
    expect(sourceRead).not.toHaveBeenCalled();
  });

  it.each([true, false])('queues a temporarily offline share only if its continuity snapshot shows a usable source (usable=%s)', async sourceReady => {
    invoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'maker:agent:status' || args.length > 0) {
        throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] share device offline');
      }
      return {
        providers: [provider({ connected: sourceReady, agents: ['pi'], routing: { pi: {} } as ProviderView['routing'], models: { pi: [] } })],
        providerContinuity: { stale: false, remainingMs: 12_000 },
      };
    });
    const { result } = renderHook(() => useVendorAuthGate());
    await expect(result.current.checkAndConfirm('pi', { deviceId: 'share:b-only' }))
      .resolves.toEqual({ proceed: sourceReady });
    expect(invoke.mock.calls).toEqual([
      ['share:b-only', 'maker:agent:status', ['pi']],
      ['share:b-only', 'maker:provider:list', []],
      ['share:b-only', 'maker:provider:list', [{ liveShareCatalog: true }]],
    ]);
    if (sourceReady) {
      expect(confirm).not.toHaveBeenCalled();
    } else {
      expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        title: 'logic.confirm.remoteModelUnavailableTitle',
        description: 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE',
      }));
    }
  });

  it('blocks a failed host read even when the controller is ready', async () => {
    revalidate.mockResolvedValue('ready');
    invoke.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useVendorAuthGate());
    await expect(result.current.checkAndConfirm('cc', { deviceId: modelCatalogKey('self-a', 'host-b') }))
      .resolves.toEqual({ proceed: false });
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'newChat.modelSelector.remoteLoadFailedShort' }));
    expect(revalidate).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('cc:快照已有可用来源时直接放行,不发任何隧道请求', async () => {
    cachedProviders.mockReturnValue({ providers: [provider({})] });
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm('cc', { deviceId: 'dev' })).resolves.toEqual({
      proceed: true,
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('codex:快照已就绪时只查 agent:status 的二进制轴,缺二进制仍拦下', async () => {
    cachedProviders.mockReturnValue({ providers: [provider({})] });
    invoke.mockImplementationOnce(async () => ({ binaryReady: false, authReady: true }));
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm('codex', { deviceId: 'dev' })).resolves.toEqual({
      proceed: false,
    });
    expect(channels()).toEqual(['maker:agent:status']);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('快照显示未就绪时实时探测,被控端刚连上来源不会被旧快照误拦', async () => {
    cachedProviders.mockReturnValue({ providers: [provider({ connected: false })] });
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm('cc', { deviceId: 'dev' })).resolves.toEqual({
      proceed: true,
    });
    expect(channels().sort()).toEqual(['maker:agent:status', 'maker:provider:list']);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('没有快照时保持原有实时探测', async () => {
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm('cc', { deviceId: 'dev' })).resolves.toEqual({
      proceed: true,
    });
    expect(channels().sort()).toEqual(['maker:agent:status', 'maker:provider:list']);
  });
});

describe('useVendorAuthGate 本机恢复引导', () => {
  it('Pi 组件缺失时确认进入设置 → 关于', async () => {
    revalidate.mockResolvedValue('binary-missing');
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm('pi')).resolves.toEqual({ proceed: false });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/settings?tab=about');
  });

  it('Codex 组件缺失时确认进入设置 → 关于', async () => {
    revalidate.mockResolvedValue('binary-missing');
    const managedCli = vi.fn(async () => ({ disabled: false, lockedByEnv: false }));
    vi.stubGlobal('electronAPI', {
      deviceLink: { invoke },
      engineRoot: { managedCli },
    });
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm('codex')).resolves.toEqual({ proceed: false });
    expect(managedCli).toHaveBeenCalledExactlyOnceWith('codex', 'get');
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: 'logic.confirm.codexBinaryMissingTitle',
      description: 'logic.confirm.codexBinaryMissingDescription',
    }));
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/settings?tab=about');
  });

  it.each([
    ['codex', 'codex', 'Codex', 'logic.confirm.codexBinaryMissingTitle'],
    ['cc', 'claude-code', 'Claude Code', 'logic.confirm.ccBinaryMissingTitle'],
  ] as const)('%s 已卸载时明确提示已卸载并进入设置 → 关于', async (vendor, managedKind, name, title) => {
    revalidate.mockResolvedValue('binary-missing');
    const managedCli = vi.fn(async () => ({ disabled: true, lockedByEnv: false }));
    vi.stubGlobal('electronAPI', {
      deviceLink: { invoke },
      engineRoot: { managedCli },
    });
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm(vendor)).resolves.toEqual({ proceed: false });
    expect(managedCli).toHaveBeenCalledExactlyOnceWith(managedKind, 'get');
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title,
      description: `${name} — settings.about.harnessUninstalledError`,
    }));
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/settings?tab=about');
  });

  it.each([
    ['codex', 'codex', 'Codex', 'logic.confirm.codexBinaryMissingTitle'],
    ['cc', 'claude-code', 'Claude Code', 'logic.confirm.ccBinaryMissingTitle'],
  ] as const)('%s 被环境变量禁用时提示环境变量禁用且不跳转重装页', async (vendor, managedKind, name, title) => {
    revalidate.mockResolvedValue('binary-missing');
    const managedCli = vi.fn(async () => ({ disabled: true, lockedByEnv: true }));
    vi.stubGlobal('electronAPI', {
      deviceLink: { invoke },
      engineRoot: { managedCli },
    });
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm(vendor)).resolves.toEqual({ proceed: false });
    expect(managedCli).toHaveBeenCalledExactlyOnceWith(managedKind, 'get');
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title,
      description: `${name} — settings.about.harnessEnvDisabledFootnote`,
      confirmText: 'logic.confirm.gotIt',
      showCancel: false,
    }));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('Windows 自定义 .exe 失效时提示重新选择兼容 .exe 或使用托管版本并进入设置 → 关于', async () => {
    revalidate.mockResolvedValue('binary-missing');
    const managedCli = vi.fn(async () => ({ disabled: false, lockedByEnv: false }));
    const source = vi.fn(async () => ({ path: 'C:\\tools\\codex.exe', invalid: true }));
    vi.stubGlobal('electronAPI', {
      platform: 'win32',
      deviceLink: { invoke },
      engineRoot: { managedCli, source },
    });
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm('codex')).resolves.toEqual({ proceed: false });
    expect(managedCli).toHaveBeenCalledExactlyOnceWith('codex', 'get');
    expect(source).toHaveBeenCalledExactlyOnceWith('codex', 'get');
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: 'logic.confirm.codexBinaryMissingTitle',
      description: 'settings.about.storage.localEngineError',
    }));
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/settings?tab=about');
  });

  it('hostClientMode 下不查询本机 managedCli 状态，仅提示由后台服务管理且不跳转安装页', async () => {
    revalidate.mockResolvedValue('binary-missing');
    const managedCli = vi.fn(async () => ({ disabled: true, lockedByEnv: false }));
    const source = vi.fn(async () => ({ path: '', invalid: true }));
    vi.stubGlobal('electronAPI', {
      hostClientMode: true,
      platform: 'win32',
      deviceLink: { invoke },
      engineRoot: { managedCli, source },
    });
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm('codex')).resolves.toEqual({ proceed: false });
    expect(managedCli).not.toHaveBeenCalled();
    expect(source).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: 'logic.confirm.codexBinaryMissingTitle',
      description: 'splash.tips.hostManagedEngines',
      confirmText: 'logic.confirm.gotIt',
      showCancel: false,
    }));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('Pi 组件缺失时取消不导航', async () => {
    revalidate.mockResolvedValue('binary-missing');
    confirm.mockResolvedValueOnce(false);
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm('pi')).resolves.toEqual({ proceed: false });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('Pi 来源不足仍进入模型供应商页', async () => {
    revalidate.mockResolvedValue('unauthenticated');
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm('pi')).resolves.toEqual({ proceed: false });
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/settings?tab=providers');
  });

  it('远程 Pi 缺少组件时只显示信息，不导航控制端设置', async () => {
    invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:agent:status') return { binaryReady: false, authReady: true };
      if (channel === 'maker:provider:list')
        return {
          providers: [
            provider({
              agents: ['pi'],
              routing: { pi: { upstream: '', authStrategy: 'none' } },
              models: { pi: [] },
            }),
          ],
        };
      throw new Error('unexpected channel ' + channel);
    });
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm('pi', { deviceId: 'dev' })).resolves.toEqual({
      proceed: false,
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('useVendorAuthGate 本机运行时轴', () => {
  it('SSH 任务不被本机缺失的 Claude Code 拦截，本机任务引导到关于页', async () => {
    realReadiness = true;
    const getStatus = vi.fn(async () => ({ binaryReady: false, authReady: true }));
    const listProviders = vi.fn(async () => ({ providers: [provider({})] }));
    vi.stubGlobal('electronAPI', {
      deviceLink: { invoke },
      maker: { agent: { getStatus }, listProviders },
    });
    const { result } = renderHook(() => useVendorAuthGate());
    expect(getStatus).not.toHaveBeenCalled();
    expect(listProviders).not.toHaveBeenCalled();

    await expect(result.current.checkAndConfirm('cc', { remoteHostId: 'ssh-host' }))
      .resolves.toEqual({ proceed: true });
    expect(getStatus).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();

    await expect(result.current.checkAndConfirm('cc')).resolves.toEqual({ proceed: false });
    expect(getStatus).toHaveBeenCalledExactlyOnceWith('claude-code', { binaryOnly: true });
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'logic.confirm.ccBinaryMissingTitle' }));
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/settings?tab=about');
  });

  it.each([
    ['cc', 'claude-code', 'logic.confirm.ccBinaryMissingTitle'],
    ['codex', 'codex', 'logic.confirm.codexBinaryMissingTitle'],
  ] as const)('shows directory recovery for local %s and opens About', async (vendor, agent, title) => {
    realReadiness = true;
    const getStatus = vi.fn(async () => ({ binaryReady: false, authReady: false, binaryError: 'engine_directory_unavailable' }));
    vi.stubGlobal('electronAPI', {
      deviceLink: { invoke },
      maker: { agent: { getStatus }, listProviders: async () => ({ providers: [provider({})] }) },
    });
    const { result } = renderHook(() => useVendorAuthGate());
    await expect(result.current.checkAndConfirm(vendor)).resolves.toEqual({ proceed: false });
    expect(getStatus).toHaveBeenCalledWith(agent, { binaryOnly: true });
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title, description: 'settings.about.storage.engineRootUnavailable' }));
    expect(navigate).toHaveBeenCalledWith('/settings?tab=about');
  });

  it('本机快照已就绪时复用来源并仅做 binaryOnly 检查，快照未就绪时仍实时探测', async () => {
    realReadiness = true;
    const getStatus = vi.fn(async () => ({ binaryReady: true, authReady: false }));
    const listProviders = vi.fn(async () => ({ providers: [provider({})] }));
    vi.stubGlobal('electronAPI', {
      deviceLink: { invoke },
      maker: { agent: { getStatus }, listProviders },
    });

    const token = beginProvidersRefresh();
    commitProvidersSnapshot(token, {
      dataOwnerId: null,
      ownerGeneration: 0,
      providers: [provider({})],
      providerOrder: ['p'],
    });
    const { result } = renderHook(() => useVendorAuthGate());
    await expect(result.current.checkAndConfirm('cc')).resolves.toEqual({ proceed: true });
    expect(getStatus).toHaveBeenCalledExactlyOnceWith('claude-code', { binaryOnly: true });
    expect(listProviders).not.toHaveBeenCalled();

    const staleToken = beginProvidersRefresh();
    commitProvidersSnapshot(staleToken, {
      dataOwnerId: null,
      ownerGeneration: 0,
      providers: [provider({ connected: false })],
      providerOrder: ['p'],
    });
    await expect(result.current.checkAndConfirm('cc')).resolves.toEqual({ proceed: true });
    expect(listProviders).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe('useVendorAuthGate voice input recovery', () => {
  type VoiceReadiness = Awaited<ReturnType<typeof window.electronAPI.voiceInput.getReadiness>>;
  const missingCustomConfig: VoiceReadiness = {
    ok: false,
    serviceMode: 'byok',
    provider: 'custom-realtime-asr',
    providerModel: 'custom-realtime-asr',
    auth: 'api-key',
    settingsTab: 'providers',
    failureReason: 'custom-asr-config-missing',
  };

  function mockVoiceInput(readiness: VoiceReadiness, cached: VoiceReadiness | null = null) {
    const getReadiness = vi.fn(async () => readiness);
    vi.stubGlobal('electronAPI', {
      voiceInput: { getReadinessCached: () => cached, getReadiness },
    });
    return getReadiness;
  }

  it.each([
    [{}, 'settings.voiceInput.serviceSource.credentialError.customAsrConfigMissing', 'voice-input'],
    [{ failureReason: 'custom-asr-key-missing' }, 'settings.voiceInput.serviceSource.credentialError.customAsrKeyMissing', 'voice-input'],
    [{ serviceMode: 'cindy', provider: 'litellm-gpt-realtime-whisper', failureReason: undefined }, 'voiceInputOverlay.cindyServiceUnavailable', 'voice-input'],
    [{ auth: 'codex', provider: 'openai-realtime-whisper', failureReason: 'codex-realtime-unsupported' }, 'settings.voiceInput.serviceSource.credentialError.codexRealtimeUnsupported', 'voice-input'],
    [{ auth: 'codex', provider: 'openai-realtime-whisper', failureReason: undefined }, 'settings.voiceInput.serviceSource.credentialError.codexMissing', 'providers'],
    [{ provider: 'elevenlabs-scribe-realtime', failureReason: undefined }, 'settings.voiceInput.serviceSource.credentialError.elevenlabsMissing', 'voice-input'],
    [{ provider: 'litellm-gpt-realtime-whisper', failureReason: undefined }, 'settings.voiceInput.serviceSource.credentialError.gatewayMissing', 'providers'],
  ] satisfies [Partial<VoiceReadiness>, string, string][])(
    'explains %j and opens its recovery settings', async (overrides, messageKey, settingsTab) => {
      mockVoiceInput({ ...missingCustomConfig, ...overrides });
      const { result } = renderHook(() => useVendorAuthGate());

      await expect(result.current.checkAndConfirm('codex', { purpose: 'voice-input' }))
        .resolves.toEqual({ proceed: false });
      expect(confirm).toHaveBeenCalledExactlyOnceWith({
        title: 'settings.voiceInput.title',
        description: messageKey,
        confirmText: 'logic.confirm.goToSettings',
        cancelText: 'logic.confirm.cancel',
        autoFocusConfirm: true,
      });
      expect(navigate).toHaveBeenCalledExactlyOnceWith(`/settings?tab=${settingsTab}`);
    },
  );

  it('cancels without navigating or starting voice input', async () => {
    mockVoiceInput(missingCustomConfig);
    confirm.mockResolvedValueOnce(false);
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm('codex', { purpose: 'voice-input' }))
      .resolves.toEqual({ proceed: false });
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([false, true])('allows a ready service (cached=%s) without prompting', async (cached) => {
    const ready = { ...missingCustomConfig, ok: true, failureReason: undefined };
    const getReadiness = mockVoiceInput(ready, cached ? ready : missingCustomConfig);
    const { result } = renderHook(() => useVendorAuthGate());

    await expect(result.current.checkAndConfirm('codex', { purpose: 'voice-input' }))
      .resolves.toEqual({ proceed: true });
    expect(getReadiness).toHaveBeenCalledTimes(cached ? 0 : 1);
    expect(confirm).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });
});
