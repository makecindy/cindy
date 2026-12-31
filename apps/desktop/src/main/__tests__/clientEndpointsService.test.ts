import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { app } from 'electron';
import { getBundledEndpointManifest } from '@cindy/maker-shared/client-endpoints';
import { setCindyPersonalRuntime, setCindyVersionEndpointOverride } from '../cindy-make/versionRuntimeIdentity';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TEST_CLIENT_ENDPOINTS } from '../../test/vitest/clientEndpointsFixture';

const canLinkFile = (() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'client-endpoints-file-link-probe-'));
  try {
    const target = path.join(root, 'target');
    fs.writeFileSync(target, 'probe');
    fs.symlinkSync(target, path.join(root, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})();

const ipcOn = vi.hoisted(() => vi.fn());
const netRequest = vi.hoisted(() => vi.fn());
const showMessageBoxSync = vi.hoisted(() => vi.fn());
const clipboardWriteText = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(),
    getAppPath: vi.fn(() => '/repo/apps/desktop'),
    getPreferredSystemLanguages: vi.fn(() => ['en-US']),
    isPackaged: false,
    exit: vi.fn(),
  },
  dialog: { showMessageBoxSync },
  clipboard: { writeText: clipboardWriteText },
  ipcMain: { on: ipcOn },
  net: { request: netRequest },
  netLog: { startLogging: vi.fn(async () => {}), stopLogging: vi.fn(async () => {}) },
  session: { defaultSession: { resolveProxy: vi.fn(async () => 'DIRECT') } },
}));

vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  getLogDir: () => '/tmp/cindy-test-logs',
}));

import {
  activateClientEndpointRealm,
  captureNetLogAround,
  createUnattendedManifestRetry,
  prepareEndpointNetLogFile,
  promptRetryDialog,
  verifyEndpointNetLogCapture,
  classifyManifestFailure,
  getClientEndpoint,
  getClientEndpointForRealm,
  getResolvedClientEndpoints,
  initClientEndpoints,
  isCloudInstanceServiceConfigured,
  loadClientEndpointsForRealm,
  isUsingCachedClientEndpoints,
  registerClientEndpointsIpc,
  resetClientEndpointRealm,
  resetClientEndpointsForTest,
  resolveClientEndpointsBlocking,
  resolveEndpointSource,
  CLIENT_ENDPOINTS_SYNC_CHANNEL,
  type BlockingResolveDeps,
  type ManifestPromptContext,
} from '../clientEndpointsService';

afterEach(() => {
  resetClientEndpointsForTest();
  ipcOn.mockClear();
  netRequest.mockReset();
  showMessageBoxSync.mockReset();
  clipboardWriteText.mockReset();
});

const FULL_MANIFEST = JSON.stringify({
  schemaVersion: 1,
  apiBaseUrl: 'https://api.remote.example.com',
  authApiBaseUrl: 'https://auth.remote.example.com',
  deviceLinkApiBaseUrl: 'https://device.remote.example.com',
  oauthBrokerApiBaseUrl: 'https://oauth.remote.example.com',
  ossApiBaseUrl: 'https://oss.remote.example.com',
  heartbeatUrl: 'https://heartbeat.remote.example.com',
  telegramHookWsUrl: 'wss://telegram-hook.remote.example.com',
  slackHookWsUrl: 'wss://hook.remote.example.com',
  websiteUrl: 'https://www.remote.example.com',
  modelAccessApiBaseUrl: 'https://model-access.remote.example.com',
  voiceApiBaseUrl: 'https://voice.remote.example.com',
  githubApiBaseUrl: 'https://github-api.remote.example.com',
  skillhubApiBaseUrl: 'https://skillhub.remote.example.com',
  cindySkillHubApiBaseUrl: 'https://cindy-skillhub.remote.example.com',
  pluginApiBaseUrl: 'https://plugin.remote.example.com',
  cdnBaseUrl: 'https://cdn.remote.example.com/app',
  mobileUpdateBaseUrl: 'https://mobile-update.remote.example.com',
});

const LOCAL_MANIFEST = JSON.stringify({
  ...(JSON.parse(FULL_MANIFEST) as Record<string, unknown>),
  apiBaseUrl: 'http://localhost:3333',
  authApiBaseUrl: 'http://localhost:3344',
  deviceLinkApiBaseUrl: 'http://localhost:3335',
});

describe('启动失败系统提示框', () => {
  const recovery = {
    isBetaRecoveryAvailable: vi.fn(() => true),
    launchStartupBetaRecovery: vi.fn<() => Promise<boolean>>(),
  };
  afterEach(() => {
    recovery.isBetaRecoveryAvailable.mockReset();
    recovery.launchStartupBetaRecovery.mockReset();
  });
  const configFailure: ManifestPromptContext = {
    reason: 'invalid-json',
    kind: 'config',
    diagnosis: null,
    logPath: null,
    offlineSavedAt: null,
  };

  it('端点初始化失败时把恢复请求交给启动器，成功后停止初始化', async () => {
    setCindyPersonalRuntime(true);
    setCindyVersionEndpointOverride({ manifestText: '{', local: true });
    try {
      recovery.launchStartupBetaRecovery.mockResolvedValueOnce(true);
      showMessageBoxSync.mockReturnValueOnce(2);
      await expect(initClientEndpoints(recovery)).resolves.toBe(false);
      expect(recovery.launchStartupBetaRecovery).toHaveBeenCalledTimes(1);
      expect(getResolvedClientEndpoints).toThrow('client endpoints not initialized');
    } finally {
      setCindyPersonalRuntime(false);
      setCindyVersionEndpointOverride(undefined);
    }
  });

  it('恢复交接成功后停止启动，不再发请求或按失败退出', async () => {
    recovery.launchStartupBetaRecovery.mockResolvedValueOnce(true);
    showMessageBoxSync.mockReturnValueOnce(2);
    const fetchManifest = vi.fn(async () => ({ ok: true as const, text: '{' }));
    const exitApp = vi.fn();
    const result = await resolveClientEndpointsBlocking({
      fetchManifest,
      promptRetry: (context) => promptRetryDialog(context, 'endpoint.json', 'zh-CN', recovery),
      exitApp,
    });
    expect(result).toBeNull();
    expect(fetchManifest).toHaveBeenCalledTimes(1);
    expect(showMessageBoxSync).toHaveBeenCalledTimes(1);
    expect(showMessageBoxSync.mock.calls[0][0].buttons[2]).toBe('恢复正式版');
    expect(recovery.launchStartupBetaRecovery).toHaveBeenCalledTimes(1);
    expect(exitApp).not.toHaveBeenCalled();
  });

  it('取消恢复后回到原弹框，保留已复制反馈和重试入口', async () => {
    recovery.launchStartupBetaRecovery.mockResolvedValueOnce(false);
    showMessageBoxSync.mockReturnValueOnce(1).mockReturnValueOnce(2).mockReturnValueOnce(0);
    expect(await promptRetryDialog(configFailure, 'endpoint.json', 'zh-CN', recovery)).toBe('retry');
    expect(recovery.launchStartupBetaRecovery).toHaveBeenCalledTimes(1);
    expect(showMessageBoxSync.mock.calls[2][0]).toEqual(showMessageBoxSync.mock.calls[1][0]);
    expect(showMessageBoxSync.mock.calls[2][0].detail).toContain('诊断信息已复制');
  });

  it('恢复交接抛错时仍然可以退出', async () => {
    recovery.launchStartupBetaRecovery.mockRejectedValueOnce(new Error('handoff failed'));
    showMessageBoxSync.mockReturnValueOnce(2).mockReturnValueOnce(2);
    expect(await promptRetryDialog(configFailure, 'endpoint.json', 'zh-CN', recovery)).toBe('exit');
    expect(showMessageBoxSync.mock.calls[1][0].buttons).not.toContain('恢复正式版');
    expect(recovery.launchStartupBetaRecovery).toHaveBeenCalledTimes(1);
  });

  it('恢复不可用时不增加按钮，退出行为不变', async () => {
    recovery.isBetaRecoveryAvailable.mockReturnValue(false);
    showMessageBoxSync.mockReturnValueOnce(2);
    expect(await promptRetryDialog(configFailure, 'endpoint.json', 'zh-CN', recovery)).toBe('exit');
    expect(showMessageBoxSync.mock.calls[0][0].buttons).not.toContain('恢复正式版');
    expect(recovery.launchStartupBetaRecovery).not.toHaveBeenCalled();
  });

  it('检查恢复状态抛错时保留原有的重试入口', async () => {
    recovery.isBetaRecoveryAvailable.mockImplementationOnce(() => {
      throw new Error('recovery unavailable');
    });
    showMessageBoxSync.mockReturnValueOnce(0);
    expect(await promptRetryDialog(configFailure, 'endpoint.json', 'zh-CN', recovery)).toBe('retry');
    expect(showMessageBoxSync.mock.calls[0][0].buttons).not.toContain('恢复正式版');
    expect(recovery.launchStartupBetaRecovery).not.toHaveBeenCalled();
  });

  it('使用友好警告文案并展示简短错误信息,但不展示地址、网络诊断或本机路径', async () => {
    showMessageBoxSync.mockReturnValueOnce(0);

    const choice = await promptRetryDialog(
      {
        reason: 'fetch-failed:ERR_CONNECTION_RESET',
        kind: 'network',
        diagnosis: 'proxy=DIRECT dns=ok(43.146.61.38) tcp=ok(12ms)',
        logPath: '/Users/example/Library/Logs/Cindy/endpoint-netlog/capture.json',
        offlineSavedAt: null,
      },
      'https://hotfix.cindy.app/cindy/endpoint.json',
      'zh-CN',
    );

    expect(choice).toBe('retry');
    expect(showMessageBoxSync).toHaveBeenCalledTimes(1);
    const options = showMessageBoxSync.mock.calls[0]?.[0] as {
      type: string;
      message: string;
      detail: string;
      buttons: string[];
    };
    const visibleText = `${options.message}\n${options.detail}\n${options.buttons.join('\n')}`;
    expect(options.type).toBe('warning');
    expect(options.message).toBe('Cindy 暂时无法连接');
    expect(visibleText).toContain('请确认设备已联网');
    expect(visibleText).toContain('错误信息：ERR_CONNECTION_RESET');
    expect(visibleText).toContain('复制诊断信息');
    expect(visibleText).not.toContain('恢复正式版');
    expect(visibleText).not.toContain('截图');
    expect(visibleText).not.toContain('CINDY-NET-');
    expect(visibleText).not.toContain('43.146.61.38');
    expect(visibleText).not.toContain('proxy=DIRECT');
    expect(visibleText).not.toContain('/Users/example');
  });

  it('复制诊断后保留弹框,不触发重试或退出,并显示已复制反馈', async () => {
    showMessageBoxSync.mockReturnValueOnce(1).mockReturnValueOnce(0);

    const choice = await promptRetryDialog(
      {
        reason: 'fetch-failed:ERR_CONNECTION_RESET',
        kind: 'network',
        diagnosis: 'proxy=DIRECT dns=ok(43.146.61.38) tcp=ok(12ms)',
        logPath: '/Users/example/Library/Logs/Cindy/endpoint-netlog/capture.json',
        offlineSavedAt: null,
      },
      'https://hotfix.cindy.app/cindy/endpoint.json',
      'zh-CN',
    );

    expect(choice).toBe('retry');
    expect(showMessageBoxSync).toHaveBeenCalledTimes(2);
    expect(clipboardWriteText).toHaveBeenCalledTimes(1);
    expect(clipboardWriteText.mock.calls[0]?.[0]).toContain('ERR_CONNECTION_RESET');
    expect(clipboardWriteText.mock.calls[0]?.[0]).toContain('hotfix.cindy.app');
    expect(clipboardWriteText.mock.calls[0]?.[0]).toContain('proxy=DIRECT');
    expect(clipboardWriteText.mock.calls[0]?.[0]).toContain('/Users/example');
    expect(showMessageBoxSync.mock.calls[1]?.[0].detail).toContain('诊断信息已复制');
  });

  it('复制诊断失败时在弹框内明确提示,不误报为已复制', async () => {
    showMessageBoxSync.mockReturnValueOnce(1).mockReturnValueOnce(0);
    clipboardWriteText.mockImplementationOnce(() => {
      throw new Error('clipboard unavailable');
    });

    const choice = await promptRetryDialog(
      {
        reason: 'fetch-failed:ERR_CONNECTION_RESET',
        kind: 'network',
        diagnosis: 'proxy=DIRECT dns=ok(43.146.61.38) tcp=ok(12ms)',
        logPath: '/Users/example/Library/Logs/Cindy/endpoint-netlog/capture.json',
        offlineSavedAt: null,
      },
      'https://hotfix.cindy.app/cindy/endpoint.json',
      'zh-CN',
    );

    expect(choice).toBe('retry');
    expect(showMessageBoxSync).toHaveBeenCalledTimes(2);
    expect(showMessageBoxSync.mock.calls[1]?.[0].detail).toContain('诊断信息未能复制');
    expect(showMessageBoxSync.mock.calls[1]?.[0].detail).not.toContain('诊断信息已复制');
  });
});

describe('resolveEndpointSource(清单来源三选一)', () => {
  const REPO_ROOT = path.join('/repo');
  const DEFAULT_FILE = path.join(REPO_ROOT, 'config', 'endpoint.json');

  it.each([
    ['packaged 恒 CDN', { isPackaged: true, env: {} }, { kind: 'cdn' }],
    [
      'packaged 下 dev 覆写全部忽略',
      {
        isPackaged: true,
        env: { XDT_ENDPOINTS_CDN: '1', XDT_ENDPOINT_MANIFEST_FILE: '/x/y.json' },
      },
      { kind: 'cdn' },
    ],
    [
      'dev 默认读仓内 cn 正本',
      { isPackaged: false, env: {} },
      { kind: 'file', filePath: DEFAULT_FILE },
    ],
    [
      'dev + XDT_ENDPOINTS_CDN=1 走 CDN',
      { isPackaged: false, env: { XDT_ENDPOINTS_CDN: '1' } },
      { kind: 'cdn' },
    ],
    [
      'dev + 开关非 1 不生效',
      { isPackaged: false, env: { XDT_ENDPOINTS_CDN: 'true' } },
      { kind: 'file', filePath: DEFAULT_FILE },
    ],
    [
      'dev + 文件覆写(绝对路径原样)',
      { isPackaged: false, env: { XDT_ENDPOINT_MANIFEST_FILE: path.join('/tmp', 'e.json') } },
      { kind: 'file', filePath: path.resolve(REPO_ROOT, path.join('/tmp', 'e.json')) },
    ],
    [
      'dev + 文件覆写(相对路径以仓根为基准)',
      { isPackaged: false, env: { XDT_ENDPOINT_MANIFEST_FILE: 'config/endpoint.local.json' } },
      { kind: 'file', filePath: path.resolve(REPO_ROOT, 'config', 'endpoint.local.json') },
    ],
    [
      'dev + CDN 开关优先于文件覆写',
      {
        isPackaged: false,
        env: { XDT_ENDPOINTS_CDN: '1', XDT_ENDPOINT_MANIFEST_FILE: 'config/endpoint.local.json' },
      },
      { kind: 'cdn' },
    ],
  ] as const)('%s', (_label, input, expected) => {
    expect(resolveEndpointSource({ ...input, repoRoot: REPO_ROOT })).toEqual(expected);
  });
});

describe('localhost 开发端点的 realm 固定', () => {
  it('a packaged personal version keeps the verified local Dev services instead of sending credentials to production', async () => {
    const previousPackaged = app.isPackaged;
    (app as { isPackaged: boolean }).isPackaged = true;
    setCindyPersonalRuntime(true);
    setCindyVersionEndpointOverride({ manifestText: LOCAL_MANIFEST, local: true });
    netRequest.mockClear();
    try {
      await expect(initClientEndpoints()).resolves.toBe(true);
      const local = getClientEndpoint('authApiBaseUrl');
      expect(local.startsWith('http://localhost')).toBe(true);
      activateClientEndpointRealm('global');
      expect(getClientEndpoint('authApiBaseUrl')).toBe(local);
      activateClientEndpointRealm('cn');
      expect(getClientEndpoint('authApiBaseUrl')).toBe(local);
      expect(netRequest).not.toHaveBeenCalled();
    } finally {
      setCindyPersonalRuntime(false);
      setCindyVersionEndpointOverride(undefined);
      (app as { isPackaged: boolean }).isPackaged = previousPackaged;
    }
  });
  it('登录恢复切换 realm 时仍复用本地文件清单，不加载线上清单', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'client-endpoints-local-realm-'));
    const manifestPath = path.join(root, 'endpoint.local.json');
    const previousMode = process.env.XDT_DESKTOP_DEV_MODE;
    const previousManifestFile = process.env.XDT_ENDPOINT_MANIFEST_FILE;
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        ...(JSON.parse(LOCAL_MANIFEST) as Record<string, unknown>),
        cindySkillHubApiBaseUrl: 'http://localhost:3345',
      }),
    );
    process.env.XDT_DESKTOP_DEV_MODE = 'local';
    process.env.XDT_ENDPOINT_MANIFEST_FILE = manifestPath;

    try {
      await expect(initClientEndpoints()).resolves.toBe(true);

      activateClientEndpointRealm('cn');
      expect(getClientEndpoint('cindySkillHubApiBaseUrl')).toBe('http://localhost:3345');
      activateClientEndpointRealm('global');
      expect(getClientEndpoint('cindySkillHubApiBaseUrl')).toBe('http://localhost:3345');
      await expect(loadClientEndpointsForRealm('cn')).resolves.toMatchObject({
        cindySkillHubApiBaseUrl: 'http://localhost:3345',
      });
      await expect(loadClientEndpointsForRealm('global')).resolves.toMatchObject({
        cindySkillHubApiBaseUrl: 'http://localhost:3345',
      });
      expect(netRequest).not.toHaveBeenCalled();
    } finally {
      if (previousMode === undefined) delete process.env.XDT_DESKTOP_DEV_MODE;
      else process.env.XDT_DESKTOP_DEV_MODE = previousMode;
      if (previousManifestFile === undefined) delete process.env.XDT_ENDPOINT_MANIFEST_FILE;
      else process.env.XDT_ENDPOINT_MANIFEST_FILE = previousManifestFile;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

const NO_AUTO_RETRY = { autoRetryDelaysMs: [] as readonly number[] };

const okFetch = (text: string) => async () => ({ ok: true as const, text });
const failFetch = (detail: string) => async () => ({ ok: false as const, detail });

const promptedWith = (reason: string, kind: 'network' | 'config' = 'network') =>
  expect.objectContaining({ reason, kind });

function mockNetManifest(text: string): void {
  const request = new EventEmitter() as EventEmitter & {
    abort: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
  };
  request.abort = vi.fn();
  request.end = vi.fn(() => {
    const response = new EventEmitter() as EventEmitter & { statusCode: number };
    response.statusCode = 200;
    request.emit('response', response);
    response.emit('data', Buffer.from(text));
    response.emit('end');
  });
  netRequest.mockReturnValueOnce(request);
}

describe('resolveClientEndpointsBlocking(阻断循环,清单即唯一事实源)', () => {
  it('首次成功:不进 prompt,所有值来自清单', async () => {
    const promptRetry = vi.fn();
    const result = await resolveClientEndpointsBlocking({
      fetchManifest: okFetch(FULL_MANIFEST),
      promptRetry,
      exitApp: vi.fn(),
    });
    expect(result?.authApiBaseUrl).toBe('https://auth.remote.example.com');
    expect(result?.cdnBaseUrl).toBe('https://cdn.remote.example.com/app');
    expect(promptRetry).not.toHaveBeenCalled();
  });

  it('清单自报区域与构建区域不一致时阻断，老清单缺 region 仍兼容', async () => {
    const promptRetry = vi.fn().mockReturnValue('exit');
    const mismatch = await resolveClientEndpointsBlocking({
      fetchManifest: okFetch(
        JSON.stringify({
          ...(JSON.parse(FULL_MANIFEST) as object),
          region: 'global',
        }),
      ),
      promptRetry,
      exitApp: vi.fn(),
      expectedRegionWhenPresent: 'cn',
      ...NO_AUTO_RETRY,
    });
    expect(mismatch).toBeNull();
    expect(promptRetry).toHaveBeenCalledWith(promptedWith('region-mismatch:cn:global', 'config'));

    await expect(
      resolveClientEndpointsBlocking({
        fetchManifest: okFetch(FULL_MANIFEST),
        promptRetry: vi.fn(),
        exitApp: vi.fn(),
        expectedRegionWhenPresent: 'cn',
      }),
    ).resolves.toMatchObject({
      authApiBaseUrl: 'https://auth.remote.example.com',
    });
  });

  it('失败 → prompt 选重试 → 第二次成功(无静默降级)', async () => {
    const fetchManifest = vi
      .fn<BlockingResolveDeps['fetchManifest']>()
      .mockResolvedValueOnce({ ok: false, detail: 'ERR_CONNECTION_REFUSED' })
      .mockResolvedValueOnce({ ok: true, text: FULL_MANIFEST });
    const promptRetry = vi.fn().mockReturnValue('retry');
    const exitApp = vi.fn();
    const result = await resolveClientEndpointsBlocking({
      fetchManifest,
      promptRetry,
      exitApp,
      ...NO_AUTO_RETRY,
    });
    expect(promptRetry).toHaveBeenCalledTimes(1);
    expect(promptRetry).toHaveBeenCalledWith(promptedWith('fetch-failed:ERR_CONNECTION_REFUSED'));
    expect(fetchManifest).toHaveBeenCalledTimes(2);
    expect(result?.authApiBaseUrl).toBe('https://auth.remote.example.com');
    expect(exitApp).not.toHaveBeenCalled();
  });

  it.each([
    ['字段缺失', undefined],
    ['字段空串', ''],
  ])('%s不阻断启动,解析结果归一为空串', async (_label, heartbeatUrl) => {
    const manifest = JSON.parse(FULL_MANIFEST) as Record<string, unknown>;
    if (heartbeatUrl === undefined) delete manifest.heartbeatUrl;
    else manifest.heartbeatUrl = heartbeatUrl;
    const promptRetry = vi.fn();
    const exitApp = vi.fn();
    const result = await resolveClientEndpointsBlocking({
      fetchManifest: okFetch(JSON.stringify(manifest)),
      promptRetry,
      exitApp,
    });
    expect(result?.heartbeatUrl).toBe('');
    expect(promptRetry).not.toHaveBeenCalled();
    expect(exitApp).not.toHaveBeenCalled();
  });

  it('fetch 抛错视同失败进 prompt(reason 抽出 ERR_ 码),选退出返回 null', async () => {
    const promptRetry = vi.fn().mockReturnValue('exit');
    const exitApp = vi.fn();
    const result = await resolveClientEndpointsBlocking({
      fetchManifest: async () => {
        throw new Error('net::ERR_NAME_NOT_RESOLVED');
      },
      promptRetry,
      exitApp,
      ...NO_AUTO_RETRY,
    });
    expect(result).toBeNull();
    expect(promptRetry).toHaveBeenCalledWith(promptedWith('fetch-failed:ERR_NAME_NOT_RESOLVED'));
    expect(exitApp).toHaveBeenCalledTimes(1);
  });

  it('detail 为空时 reason 退回裸 fetch-failed', async () => {
    const promptRetry = vi.fn().mockReturnValue('exit');
    await resolveClientEndpointsBlocking({
      fetchManifest: failFetch('   '),
      promptRetry,
      exitApp: vi.fn(),
      ...NO_AUTO_RETRY,
    });
    expect(promptRetry).toHaveBeenCalledWith(promptedWith('fetch-failed'));
  });

  it('localhost http 清单:默认拒绝(CDN 路径零放松),allowHttp(file 模式)放行', async () => {
    const rejected = await resolveClientEndpointsBlocking({
      fetchManifest: okFetch(LOCAL_MANIFEST),
      promptRetry: vi.fn().mockReturnValue('exit'),
      exitApp: vi.fn(),
    });
    expect(rejected).toBeNull();

    const accepted = await resolveClientEndpointsBlocking({
      fetchManifest: okFetch(LOCAL_MANIFEST),
      promptRetry: vi.fn(),
      exitApp: vi.fn(),
      allowHttp: true,
    });
    expect(accepted?.authApiBaseUrl).toBe('http://localhost:3344');
  });

  it('文件缺失(读取失败带 errno)进同一条阻断链路', async () => {
    const promptRetry = vi.fn().mockReturnValue('exit');
    const result = await resolveClientEndpointsBlocking({
      fetchManifest: failFetch('ENOENT'),
      promptRetry,
      exitApp: vi.fn(),
      allowHttp: true,
      ...NO_AUTO_RETRY,
    });
    expect(result).toBeNull();
    expect(promptRetry).toHaveBeenCalledWith(promptedWith('fetch-failed:ENOENT'));
  });
});

describe('弹框前的自动重试(mac 首装瞬时失败自愈)', () => {
  it('网络失败后自动重试成功:用户完全看不到阻断框', async () => {
    const fetchManifest = vi
      .fn<BlockingResolveDeps['fetchManifest']>()
      .mockResolvedValueOnce({ ok: false, detail: 'ERR_NAME_NOT_RESOLVED' })
      .mockResolvedValueOnce({ ok: false, detail: 'timeout-15000ms' })
      .mockResolvedValueOnce({ ok: true, text: FULL_MANIFEST });
    const promptRetry = vi.fn();
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);

    const result = await resolveClientEndpointsBlocking({
      fetchManifest,
      promptRetry,
      exitApp: vi.fn(),
      autoRetryDelaysMs: [10, 20],
      sleep,
    });

    expect(result?.authApiBaseUrl).toBe('https://auth.remote.example.com');
    expect(fetchManifest).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([10, 20]);
    expect(promptRetry).not.toHaveBeenCalled();
  });

  it('预算用尽才弹框,reason 是最后一次的错误码', async () => {
    const fetchManifest = vi
      .fn<BlockingResolveDeps['fetchManifest']>()
      .mockResolvedValueOnce({ ok: false, detail: 'ERR_NAME_NOT_RESOLVED' })
      .mockResolvedValueOnce({ ok: false, detail: 'ERR_PROXY_CONNECTION_FAILED' })
      .mockResolvedValue({ ok: false, detail: 'timeout-15000ms' });
    const promptRetry = vi.fn().mockReturnValue('exit');
    const exitApp = vi.fn();

    const result = await resolveClientEndpointsBlocking({
      fetchManifest,
      promptRetry,
      exitApp,
      autoRetryDelaysMs: [10, 20],
      sleep: async () => {},
    });

    expect(fetchManifest).toHaveBeenCalledTimes(3);
    expect(promptRetry).toHaveBeenCalledTimes(1);
    expect(promptRetry).toHaveBeenCalledWith(promptedWith('fetch-failed:timeout-15000ms'));
    expect(result).toBeNull();
    expect(exitApp).toHaveBeenCalledTimes(1);
  });

  it('用户点重试开的新一轮同样带完整预算', async () => {
    const fetchManifest = vi
      .fn<BlockingResolveDeps['fetchManifest']>()
      .mockResolvedValueOnce({ ok: false, detail: 'ERR_FAILED' })
      .mockResolvedValueOnce({ ok: false, detail: 'ERR_FAILED' })
      .mockResolvedValueOnce({ ok: false, detail: 'ERR_FAILED' })
      .mockResolvedValueOnce({ ok: true, text: FULL_MANIFEST });
    const promptRetry = vi.fn().mockReturnValue('retry');

    const result = await resolveClientEndpointsBlocking({
      fetchManifest,
      promptRetry,
      exitApp: vi.fn(),
      autoRetryDelaysMs: [10],
      sleep: async () => {},
    });

    expect(promptRetry).toHaveBeenCalledTimes(1);
    expect(fetchManifest).toHaveBeenCalledTimes(4);
    expect(result?.authApiBaseUrl).toBe('https://auth.remote.example.com');
  });

  it.each([
    ['JSON 非法', 'not json at all'],
    ['schema 版本非法', JSON.stringify({ schemaVersion: 0 })],
    [
      '非空值非法',
      JSON.stringify({
        ...(JSON.parse(FULL_MANIFEST) as object),
        cdnBaseUrl: 'ftp://x.example.com',
      }),
    ],
  ])('%s(配置事故)不消耗重试预算,立刻弹框', async (_label, text) => {
    const fetchManifest = vi.fn<BlockingResolveDeps['fetchManifest']>().mockResolvedValue({
      ok: true,
      text,
    });
    const promptRetry = vi.fn().mockReturnValue('exit');
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);

    const result = await resolveClientEndpointsBlocking({
      fetchManifest,
      promptRetry,
      exitApp: vi.fn(),
      autoRetryDelaysMs: [10, 20],
      sleep,
    });

    expect(fetchManifest).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(promptRetry).toHaveBeenCalledTimes(1);
    expect(promptRetry.mock.calls[0][0].reason).not.toMatch(/^fetch-failed/);
    expect(promptRetry.mock.calls[0][0].kind).toBe('config');
    expect(result).toBeNull();
  });

  it('missing-manifest-base-url(打包配置事故)不消耗重试预算,立刻弹框', async () => {
    const fetchManifest = vi.fn<BlockingResolveDeps['fetchManifest']>().mockResolvedValue({
      ok: false,
      detail: 'missing-manifest-base-url',
    });
    const promptRetry = vi.fn().mockReturnValue('exit');
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);

    const result = await resolveClientEndpointsBlocking({
      fetchManifest,
      promptRetry,
      exitApp: vi.fn(),
      autoRetryDelaysMs: [10, 20],
      sleep,
    });

    expect(fetchManifest).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(promptRetry).toHaveBeenCalledTimes(1);
    expect(result).toBeNull();
  });

  it.each([403, 404, 301])('HTTP %d(永久性错误)不消耗重试预算,立刻弹框', async (status) => {
    const fetchManifest = vi.fn<BlockingResolveDeps['fetchManifest']>().mockResolvedValue({
      ok: false,
      detail: `http-${status}`,
    });
    const promptRetry = vi.fn().mockReturnValue('exit');
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);

    const result = await resolveClientEndpointsBlocking({
      fetchManifest,
      promptRetry,
      exitApp: vi.fn(),
      autoRetryDelaysMs: [10, 20],
      sleep,
    });

    expect(fetchManifest).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(promptRetry).toHaveBeenCalledTimes(1);
    expect(result).toBeNull();
  });

  it.each([407, 408, 425, 429])(
    '非配置错 HTTP %d 仍消耗重试预算(与分类共用同一判定)',
    async (status) => {
      const fetchManifest = vi.fn<BlockingResolveDeps['fetchManifest']>().mockResolvedValue({
        ok: false,
        detail: `http-${status}`,
      });
      const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);

      await resolveClientEndpointsBlocking({
        fetchManifest,
        promptRetry: vi.fn().mockReturnValue('exit'),
        exitApp: vi.fn(),
        autoRetryDelaysMs: [10, 20],
        sleep,
      });

      expect(fetchManifest).toHaveBeenCalledTimes(3);
      expect(sleep).toHaveBeenCalledTimes(2);
    },
  );

  it('HTTP 502(瞬时服务端错误)仍消耗重试预算', async () => {
    const fetchManifest = vi.fn<BlockingResolveDeps['fetchManifest']>().mockResolvedValue({
      ok: false,
      detail: 'http-502',
    });
    const promptRetry = vi.fn().mockReturnValue('exit');
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);

    const result = await resolveClientEndpointsBlocking({
      fetchManifest,
      promptRetry,
      exitApp: vi.fn(),
      autoRetryDelaysMs: [10, 20],
      sleep,
    });

    expect(fetchManifest).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(promptRetry).toHaveBeenCalledTimes(1);
    expect(result).toBeNull();
  });
});

describe('无人值守的云桌面', () => {
  it('配置类失败不弹框，按递增间隔重试，服务恢复后继续启动', async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const exitApp = vi.fn();
    let attempts = 0;
    const endpoints = await resolveClientEndpointsBlocking({
      fetchManifest: async () => {
        attempts += 1;
        return attempts <= 6 ? { ok: false, detail: 'http-404' } : { ok: true, text: FULL_MANIFEST };
      },
      promptRetry: createUnattendedManifestRetry(sleep),
      exitApp,
    });

    expect(endpoints?.authApiBaseUrl).toBe('https://auth.remote.example.com');
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([15_000, 30_000, 60_000, 120_000, 300_000, 300_000]);
    expect(showMessageBoxSync).not.toHaveBeenCalled();
    expect(exitApp).not.toHaveBeenCalled();
  });
});

describe('失败分类与弹框前诊断', () => {
  it.each([
    ['fetch-failed', 'network'],
    ['fetch-failed:ERR_FAILED', 'network'],
    ['fetch-failed:timeout-15000ms', 'network'],
    ['fetch-failed:http-500', 'network'],
    ['fetch-failed:http-502', 'network'],
    ['fetch-failed:http-408', 'network'],
    ['fetch-failed:http-425', 'network'],
    ['fetch-failed:http-429', 'network'],
    ['fetch-failed:http-407', 'network'],
    ['fetch-failed:http-301', 'config'],
    ['fetch-failed:http-403', 'config'],
    ['fetch-failed:http-404', 'config'],
    ['fetch-failed:http-451', 'config'],
    ['fetch-failed:missing-manifest-base-url', 'config'],
    ['invalid-json', 'config'],
    ['unsupported-schema-version:9', 'config'],
    ['invalid-protocol:cdnBaseUrl', 'config'],
    ['region-mismatch:cn:global', 'config'],
  ] as const)('%s → %s', (reason, kind) => {
    expect(classifyManifestFailure(reason)).toBe(kind);
  });

  it('网络失败时诊断摘要与日志路径进 prompt 上下文', async () => {
    const diagnose = vi.fn().mockResolvedValue({
      summary: 'proxy=DIRECT dns=ok(1.2.3.4) tcp=ok(9ms)',
      logPath: '/tmp/cindy-test-logs/endpoint-netlog.json',
    });
    const promptRetry = vi.fn().mockReturnValue('exit');

    await resolveClientEndpointsBlocking({
      fetchManifest: failFetch('ERR_FAILED'),
      promptRetry,
      exitApp: vi.fn(),
      diagnose,
      ...NO_AUTO_RETRY,
    });

    expect(diagnose).toHaveBeenCalledTimes(1);
    expect(promptRetry.mock.calls[0][0]).toMatchObject({
      kind: 'network',
      diagnosis: 'proxy=DIRECT dns=ok(1.2.3.4) tcp=ok(9ms)',
      logPath: '/tmp/cindy-test-logs/endpoint-netlog.json',
    });
  });

  it('配置事故不跑诊断(探网络没有信息量)', async () => {
    const diagnose = vi.fn();
    const promptRetry = vi.fn().mockReturnValue('exit');

    await resolveClientEndpointsBlocking({
      fetchManifest: okFetch('not json'),
      promptRetry,
      exitApp: vi.fn(),
      diagnose,
    });

    expect(diagnose).not.toHaveBeenCalled();
    expect(promptRetry.mock.calls[0][0]).toMatchObject({ diagnosis: null, logPath: null });
  });

  it('烘焙基址缺失不跑诊断(空 URL 探不出东西)', async () => {
    const diagnose = vi.fn();
    const promptRetry = vi.fn().mockReturnValue('exit');

    await resolveClientEndpointsBlocking({
      fetchManifest: failFetch('missing-manifest-base-url'),
      promptRetry,
      exitApp: vi.fn(),
      diagnose,
    });

    expect(diagnose).not.toHaveBeenCalled();
  });

  it('file 模式覆写分类:本地读不到不该让人去检查网络', async () => {
    const promptRetry = vi.fn().mockReturnValue('exit');
    const diagnose = vi.fn();
    const loadOfflineManifest = vi.fn();

    await resolveClientEndpointsBlocking({
      fetchManifest: failFetch('ENOENT'),
      promptRetry,
      exitApp: vi.fn(),
      allowHttp: true,
      classifyFailure: () => 'config',
      diagnose,
      loadOfflineManifest,
      ...NO_AUTO_RETRY,
    });

    expect(promptRetry).toHaveBeenCalledWith(promptedWith('fetch-failed:ENOENT', 'config'));
    expect(diagnose).not.toHaveBeenCalled();
    expect(loadOfflineManifest).not.toHaveBeenCalled();
  });

  it('诊断永不返回时按兜底 deadline 放弃,阻断框照样弹出', async () => {
    const promptRetry = vi.fn().mockReturnValue('exit');
    const exitApp = vi.fn();
    const startedAt = Date.now();

    const result = await resolveClientEndpointsBlocking({
      fetchManifest: failFetch('ERR_FAILED'),
      promptRetry,
      exitApp,
      diagnose: () => new Promise(() => {}),
      diagnosisBudgetMs: 30,
      ...NO_AUTO_RETRY,
    });

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(promptRetry.mock.calls[0][0]).toMatchObject({ diagnosis: null, logPath: null });
    expect(result).toBeNull();
    expect(exitApp).toHaveBeenCalledTimes(1);
  });

  it('诊断自身抛错不影响阻断流程', async () => {
    const promptRetry = vi.fn().mockReturnValue('exit');
    const exitApp = vi.fn();

    const result = await resolveClientEndpointsBlocking({
      fetchManifest: failFetch('ERR_FAILED'),
      promptRetry,
      exitApp,
      diagnose: async () => {
        throw new Error('probe blew up');
      },
      ...NO_AUTO_RETRY,
    });

    expect(result).toBeNull();
    expect(promptRetry.mock.calls[0][0]).toMatchObject({ diagnosis: null });
    expect(exitApp).toHaveBeenCalledTimes(1);
  });
});

describe('用户确认的离线出口', () => {
  const offlineCandidate = () => ({
    parsed: {
      ok: true as const,
      endpoints: { ...TEST_CLIENT_ENDPOINTS, authApiBaseUrl: 'https://auth.cached.example.com' },
      reviewVersion: null,
      region: null,
    },
    savedAt: '2026/7/29 06:22',
  });

  it('网络失败 + 有缓存 + 用户点离线 → 用缓存端点启动', async () => {
    const loadOfflineManifest = vi.fn(offlineCandidate);
    const fetchManifest = vi
      .fn<BlockingResolveDeps['fetchManifest']>()
      .mockResolvedValue({ ok: false, detail: 'ERR_FAILED' });
    const promptRetry = vi.fn().mockReturnValue('offline');
    const exitApp = vi.fn();

    const result = await resolveClientEndpointsBlocking({
      fetchManifest,
      promptRetry,
      exitApp,
      loadOfflineManifest,
      ...NO_AUTO_RETRY,
    });

    expect(result?.authApiBaseUrl).toBe('https://auth.cached.example.com');
    expect(promptRetry.mock.calls[0][0]).toMatchObject({ offlineSavedAt: '2026/7/29 06:22' });
    expect(exitApp).not.toHaveBeenCalled();
    expect(fetchManifest).toHaveBeenCalledTimes(1);
  });

  it('自动模式下网络失败 + 有缓存 → 不弹框、不诊断，直接用缓存启动', async () => {
    const loadOfflineManifest = vi.fn(offlineCandidate);
    const promptRetry = vi.fn();
    const diagnose = vi.fn();
    const exitApp = vi.fn();
    const onResolved = vi.fn();

    const result = await resolveClientEndpointsBlocking({
      fetchManifest: failFetch('ERR_INTERNET_DISCONNECTED'),
      promptRetry,
      exitApp,
      diagnose,
      loadOfflineManifest,
      offlineFallbackMode: 'automatic',
      onResolved,
      ...NO_AUTO_RETRY,
    });

    expect(result?.authApiBaseUrl).toBe('https://auth.cached.example.com');
    expect(loadOfflineManifest).toHaveBeenCalledTimes(1);
    expect(promptRetry).not.toHaveBeenCalled();
    expect(diagnose).not.toHaveBeenCalled();
    expect(exitApp).not.toHaveBeenCalled();
    expect(onResolved).toHaveBeenCalledWith(expect.anything(), 'cache');
  });

  it('自动模式仍优先等待短重试自愈，远端成功时不读取缓存', async () => {
    const fetchManifest = vi
      .fn<BlockingResolveDeps['fetchManifest']>()
      .mockResolvedValueOnce({ ok: false, detail: 'ERR_NAME_NOT_RESOLVED' })
      .mockResolvedValueOnce({ ok: true, text: FULL_MANIFEST });
    const loadOfflineManifest = vi.fn(offlineCandidate);

    const result = await resolveClientEndpointsBlocking({
      fetchManifest,
      promptRetry: vi.fn(),
      exitApp: vi.fn(),
      loadOfflineManifest,
      offlineFallbackMode: 'automatic',
      autoRetryDelaysMs: [10],
      sleep: async () => {},
    });

    expect(result?.authApiBaseUrl).toBe('https://auth.remote.example.com');
    expect(fetchManifest).toHaveBeenCalledTimes(2);
    expect(loadOfflineManifest).not.toHaveBeenCalled();
  });

  it('自动模式没有可用缓存时仍诊断并弹框', async () => {
    const diagnose = vi.fn().mockResolvedValue({
      summary: 'proxy=DIRECT dns=fail(ENOTFOUND)',
      logPath: '/tmp/cindy-test-logs',
    });
    const promptRetry = vi.fn().mockReturnValue('exit');
    const exitApp = vi.fn();

    const result = await resolveClientEndpointsBlocking({
      fetchManifest: failFetch('ERR_INTERNET_DISCONNECTED'),
      promptRetry,
      exitApp,
      diagnose,
      loadOfflineManifest: () => null,
      offlineFallbackMode: 'automatic',
      ...NO_AUTO_RETRY,
    });

    expect(result).toBeNull();
    expect(diagnose).toHaveBeenCalledTimes(1);
    expect(promptRetry).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'network',
        offlineSavedAt: null,
        diagnosis: 'proxy=DIRECT dns=fail(ENOTFOUND)',
      }),
    );
    expect(exitApp).toHaveBeenCalledTimes(1);
  });

  it('自动模式绝不让缓存掩盖配置事故', async () => {
    const loadOfflineManifest = vi.fn(offlineCandidate);
    const promptRetry = vi.fn().mockReturnValue('exit');

    await resolveClientEndpointsBlocking({
      fetchManifest: okFetch('not json'),
      promptRetry,
      exitApp: vi.fn(),
      loadOfflineManifest,
      offlineFallbackMode: 'automatic',
    });

    expect(loadOfflineManifest).not.toHaveBeenCalled();
    expect(promptRetry).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'config', offlineSavedAt: null }),
    );
  });

  it('走离线出口时 onResolved 收到 source=cache;网络成功则是 network 并带原文', async () => {
    const cacheResolved = vi.fn();
    await resolveClientEndpointsBlocking({
      fetchManifest: failFetch('ERR_FAILED'),
      promptRetry: () => 'offline',
      exitApp: vi.fn(),
      loadOfflineManifest: offlineCandidate,
      onResolved: cacheResolved,
      ...NO_AUTO_RETRY,
    });
    expect(cacheResolved).toHaveBeenCalledWith(expect.anything(), 'cache');

    const netResolved = vi.fn();
    await resolveClientEndpointsBlocking({
      fetchManifest: okFetch(FULL_MANIFEST),
      promptRetry: vi.fn(),
      exitApp: vi.fn(),
      loadOfflineManifest: offlineCandidate,
      onResolved: netResolved,
    });
    expect(netResolved).toHaveBeenCalledWith(expect.anything(), 'network', FULL_MANIFEST);
  });

  it('清单带本构建未知字段时,原文照样原样交给宿主落缓存', async () => {
    const withUnknownField = JSON.stringify({
      ...(JSON.parse(FULL_MANIFEST) as object),
      futureApiBaseUrl: 'https://future.remote.example.com',
    });
    const onResolved = vi.fn();

    await resolveClientEndpointsBlocking({
      fetchManifest: okFetch(withUnknownField),
      promptRetry: vi.fn(),
      exitApp: vi.fn(),
      onResolved,
    });

    expect(onResolved.mock.calls[0][2]).toBe(withUnknownField);
    expect(onResolved.mock.calls[0][2]).toContain('futureApiBaseUrl');
  });

  it.each([301, 403, 404])(
    '永久性 HTTP %d 不给离线出口(与"不重试"的判定保持一致)',
    async (status) => {
      const loadOfflineManifest = vi.fn(offlineCandidate);
      const diagnose = vi.fn();
      const promptRetry = vi.fn().mockReturnValue('exit');

      await resolveClientEndpointsBlocking({
        fetchManifest: failFetch(`http-${status}`),
        promptRetry,
        exitApp: vi.fn(),
        loadOfflineManifest,
        diagnose,
      });

      expect(loadOfflineManifest).not.toHaveBeenCalled();
      expect(diagnose).not.toHaveBeenCalled();
      expect(promptRetry.mock.calls[0][0]).toMatchObject({
        kind: 'config',
        offlineSavedAt: null,
      });
    },
  );

  it.each([407, 408, 429])(
    '非配置错 HTTP %d 仍给离线出口(代理没登录/被限流不该连缓存都用不上)',
    async (status) => {
      const promptRetry = vi.fn().mockReturnValue('offline');

      const result = await resolveClientEndpointsBlocking({
        fetchManifest: failFetch(`http-${status}`),
        promptRetry,
        exitApp: vi.fn(),
        loadOfflineManifest: offlineCandidate,
        ...NO_AUTO_RETRY,
      });

      expect(result?.authApiBaseUrl).toBe('https://auth.cached.example.com');
      expect(promptRetry.mock.calls[0][0]).toMatchObject({ kind: 'network' });
    },
  );

  it('HTTP 502(瞬时)仍给离线出口', async () => {
    const loadOfflineManifest = vi.fn(offlineCandidate);
    const promptRetry = vi.fn().mockReturnValue('offline');

    const result = await resolveClientEndpointsBlocking({
      fetchManifest: failFetch('http-502'),
      promptRetry,
      exitApp: vi.fn(),
      loadOfflineManifest,
      ...NO_AUTO_RETRY,
    });

    expect(result?.authApiBaseUrl).toBe('https://auth.cached.example.com');
    expect(promptRetry.mock.calls[0][0]).toMatchObject({ kind: 'network' });
  });

  it('配置事故绝不给离线出口:既不读缓存也不点亮按钮', async () => {
    const loadOfflineManifest = vi.fn(offlineCandidate);
    const promptRetry = vi.fn().mockReturnValue('exit');

    await resolveClientEndpointsBlocking({
      fetchManifest: okFetch('not json'),
      promptRetry,
      exitApp: vi.fn(),
      loadOfflineManifest,
    });

    expect(loadOfflineManifest).not.toHaveBeenCalled();
    expect(promptRetry.mock.calls[0][0]).toMatchObject({
      kind: 'config',
      offlineSavedAt: null,
    });
  });

  it('没有可用缓存时 offlineSavedAt 为 null(弹框不出离线按钮)', async () => {
    const promptRetry = vi.fn().mockReturnValue('exit');
    await resolveClientEndpointsBlocking({
      fetchManifest: failFetch('ERR_FAILED'),
      promptRetry,
      exitApp: vi.fn(),
      loadOfflineManifest: () => null,
      ...NO_AUTO_RETRY,
    });
    expect(promptRetry.mock.calls[0][0]).toMatchObject({ offlineSavedAt: null });
  });

  it('读缓存抛错只降级为"没有缓存"', async () => {
    const promptRetry = vi.fn().mockReturnValue('exit');
    const result = await resolveClientEndpointsBlocking({
      fetchManifest: failFetch('ERR_FAILED'),
      promptRetry,
      exitApp: vi.fn(),
      loadOfflineManifest: () => {
        throw new Error('disk on fire');
      },
      ...NO_AUTO_RETRY,
    });
    expect(result).toBeNull();
    expect(promptRetry.mock.calls[0][0]).toMatchObject({ offlineSavedAt: null });
  });

  it('选了离线但缓存这一瞬失效 → 回到下一轮尝试,不静默继续', async () => {
    const fetchManifest = vi
      .fn<BlockingResolveDeps['fetchManifest']>()
      .mockResolvedValueOnce({ ok: false, detail: 'ERR_FAILED' })
      .mockResolvedValueOnce({ ok: true, text: FULL_MANIFEST });
    const loadOfflineManifest = vi
      .fn<NonNullable<BlockingResolveDeps['loadOfflineManifest']>>()
      .mockReturnValueOnce(null);
    const promptRetry = vi
      .fn<(context: ManifestPromptContext) => 'retry' | 'offline' | 'exit'>()
      .mockReturnValue('offline');

    const result = await resolveClientEndpointsBlocking({
      fetchManifest,
      promptRetry,
      exitApp: vi.fn(),
      loadOfflineManifest,
      ...NO_AUTO_RETRY,
    });

    expect(result?.authApiBaseUrl).toBe('https://auth.remote.example.com');
    expect(fetchManifest).toHaveBeenCalledTimes(2);
  });

  it('自动重试期间不问缓存(只在真要弹框时读一次盘)', async () => {
    const loadOfflineManifest = vi.fn(offlineCandidate);
    await resolveClientEndpointsBlocking({
      fetchManifest: failFetch('ERR_FAILED'),
      promptRetry: () => 'exit',
      exitApp: vi.fn(),
      loadOfflineManifest,
      autoRetryDelaysMs: [1, 2],
      sleep: async () => {},
    });
    expect(loadOfflineManifest).toHaveBeenCalledTimes(1);
  });
});

describe('netlog 抓取(captureNetLogAround)', () => {
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  it('正常路径:返回文件路径,start/stop 配对', async () => {
    const startLogging = vi.fn(async () => {});
    const stopLogging = vi.fn(async () => {});
    const run = vi.fn(async () => {});

    const file = await captureNetLogAround({ startLogging, stopLogging }, '/tmp/n.json', run, 50);

    expect(file).toBe('/tmp/n.json');
    expect(startLogging).toHaveBeenCalledWith('/tmp/n.json', { captureMode: 'default' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(stopLogging).toHaveBeenCalledTimes(1);
  });

  it('录制期间的请求抛错也照样 stop,并仍返回路径', async () => {
    const stopLogging = vi.fn(async () => {});
    const file = await captureNetLogAround(
      { startLogging: async () => {}, stopLogging },
      '/tmp/n.json',
      async () => {
        throw new Error('fetch blew up');
      },
      50,
    ).catch(() => 'threw');

    expect(file).toBe('threw');
    expect(stopLogging).toHaveBeenCalledTimes(1);
  });

  it('stop 超时不会锁死收尾:迟到成功的 start 仍会再尝试停止', async () => {
    const gate = (() => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    })();
    let stopCalls = 0;
    const stopLogging = vi.fn(async () => {
      stopCalls += 1;
      if (stopCalls <= 2) return new Promise(() => {});
      return undefined;
    });

    const file = await captureNetLogAround(
      { startLogging: () => gate.promise, stopLogging },
      '/tmp/n.json',
      async () => {},
      10,
    );
    expect(file).toBeNull();

    gate.resolve();
    await new Promise((r) => setTimeout(r, 60));
    expect(stopCalls).toBeGreaterThanOrEqual(1);
  });

  it('stop 在预算内失败时有界重试(不无限试)', async () => {
    let calls = 0;
    const stopLogging = vi.fn(async () => {
      calls += 1;
      throw new Error('stop boom');
    });
    const file = await captureNetLogAround(
      { startLogging: async () => {}, stopLogging },
      '/tmp/n.json',
      async () => {},
      20,
    );
    expect(file).toBe('/tmp/n.json');
    expect(calls).toBe(2);
  });

  it('前台重试耗尽后由后台定时重试兜底,直到确认停止', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const stopLogging = vi.fn(async () => {
        calls += 1;
        if (calls < 4) throw new Error('stop boom');
        return undefined;
      });

      const pending = captureNetLogAround(
        { startLogging: async () => {}, stopLogging },
        '/tmp/n.json',
        async () => {},
        20,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(await pending).toBe('/tmp/n.json');
      expect(calls).toBe(2);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toBe(3);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toBe(4);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(calls).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('后台重试不设次数上限:节奏放缓但一直盯到确认停止', async () => {
    vi.useFakeTimers();
    try {
      let logging = true;
      const stopLogging = vi.fn(async () => {
        if (logging) throw new Error('stop boom');
        return undefined;
      });
      const netLogApi = {
        startLogging: async () => {},
        stopLogging,
        get currentlyLogging() {
          return logging;
        },
      };
      const pending = captureNetLogAround(netLogApi, '/tmp/n.json', async () => {}, 20);
      await vi.advanceTimersByTimeAsync(0);
      await pending;
      expect(stopLogging).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(6 * 5_000 + 6 * 30_000);
      const afterFastPhase = stopLogging.mock.calls.length;
      expect(afterFastPhase).toBe(2 + 12);
      await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
      expect(stopLogging.mock.calls.length).toBeGreaterThan(afterFastPhase);

      logging = false;
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      const settled = stopLogging.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(stopLogging.mock.calls.length).toBe(settled);
    } finally {
      vi.useRealTimers();
    }
  });

  it('currentlyLogging=false 时不空转重试', async () => {
    const stopLogging = vi.fn(async () => {});
    const file = await captureNetLogAround(
      { startLogging: async () => {}, stopLogging, currentlyLogging: false },
      '/tmp/n.json',
      async () => {},
      20,
    );
    expect(file).toBe('/tmp/n.json');
    expect(stopLogging).not.toHaveBeenCalled();
  });

  it('stop 永不返回时不卡住,仍返回文件路径', async () => {
    const startedAt = Date.now();
    const file = await captureNetLogAround(
      { startLogging: async () => {}, stopLogging: () => new Promise(() => {}) },
      '/tmp/n.json',
      async () => {},
      20,
    );
    expect(file).toBe('/tmp/n.json');
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it('start 迟到成功时补发 stop(否则进程级抓包无人收尾、文件无界增长)', async () => {
    const gate = deferred();
    const stopLogging = vi.fn(async () => {});
    const run = vi.fn(async () => {});

    const file = await captureNetLogAround(
      { startLogging: () => gate.promise, stopLogging },
      '/tmp/n.json',
      run,
      10,
    );

    expect(file).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(stopLogging).not.toHaveBeenCalled();

    gate.resolve();
    await new Promise((r) => setImmediate(r));
    expect(stopLogging).toHaveBeenCalledTimes(1);
  });

  it('start 迟到失败时不补发 stop(没有 capture 需要关闭)', async () => {
    let reject!: (err: Error) => void;
    const startPromise = new Promise<void>((_r, rj) => {
      reject = rj;
    });
    const stopLogging = vi.fn(async () => {});

    const file = await captureNetLogAround(
      { startLogging: () => startPromise, stopLogging },
      '/tmp/n.json',
      async () => {},
      10,
    );
    expect(file).toBeNull();

    reject(new Error('start failed late'));
    await new Promise((r) => setImmediate(r));
    expect(stopLogging).not.toHaveBeenCalled();
  });
});

describe('netlog 落盘路径(不得落到 cwd、不得用可预测名)', () => {
  let logDir: string;
  beforeEach(() => {
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-netlog-'));
  });
  afterEach(() => {
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  it.each([
    ['null(logger 未初始化)', null],
    ['空串(initLogger 建目录失败时的实际取值)', ''],
    ['纯空白', '   '],
  ])('%s → null,调用方跳过抓取', (_label, dir) => {
    expect(prepareEndpointNetLogFile(dir)).toBeNull();
  });

  it('落在一个新建的私有子目录里(交接期路径不可被替换)', () => {
    const file = prepareEndpointNetLogFile(logDir)!.file;
    expect(file).not.toBeNull();
    expect(path.isAbsolute(file)).toBe(true);

    const captureDir = path.dirname(file);
    expect(captureDir).not.toBe(logDir);
    expect(path.dirname(captureDir)).toBe(logDir);
    expect(path.basename(captureDir).startsWith('endpoint-netlog-')).toBe(true);
    expect(fs.lstatSync(captureDir).isDirectory()).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('私有目录仅属主可访问(POSIX)', () => {
    if (process.platform === 'win32') return;
    const file = prepareEndpointNetLogFile(logDir)!.file;
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it('目录名不可预测,两次调用不同目录', () => {
    const a = prepareEndpointNetLogFile(logDir)!.file;
    const b = prepareEndpointNetLogFile(logDir)!.file;
    expect(path.dirname(a)).not.toBe(path.dirname(b));
  });

  it('每次准备前清掉本前缀旧产物(旧目录 + 两个历史版本的文件名)', () => {
    fs.writeFileSync(path.join(logDir, 'endpoint-netlog.json'), 'v1', 'utf8');
    fs.writeFileSync(path.join(logDir, `endpoint-netlog.${process.pid}.abc123.json`), 'v2', 'utf8');
    const first = prepareEndpointNetLogFile(logDir)!.file;
    const second = prepareEndpointNetLogFile(logDir)!.file;

    const left = fs.readdirSync(logDir).filter((n) => n.startsWith('endpoint-netlog'));
    expect(left).toEqual([path.basename(path.dirname(second))]);
    expect(fs.existsSync(path.dirname(first))).toBe(false);
  });

  it('目录不存在时返回 null,不抛错', () => {
    expect(prepareEndpointNetLogFile(path.join(logDir, 'missing'))).toBeNull();
  });

  it('日志目录 group/other 可写时跳过抓取(别的用户能抢目录项)', () => {
    if (process.platform === 'win32') return;
    fs.chmodSync(logDir, 0o777);
    expect(prepareEndpointNetLogFile(logDir)).toBeNull();
    fs.chmodSync(logDir, 0o700);
    expect(prepareEndpointNetLogFile(logDir)).not.toBeNull();
  });

  it('日志"目录"其实是文件时跳过抓取', () => {
    const asFile = path.join(logDir, 'not-a-dir');
    fs.writeFileSync(asFile, 'x', 'utf8');
    expect(prepareEndpointNetLogFile(asFile)).toBeNull();
  });
});

describe('netlog 产物事后核对(verifyEndpointNetLogCapture)', () => {
  let logDir: string;
  beforeEach(() => {
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-netlog-verify-'));
  });
  afterEach(() => {
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  it('目录项没被换过、目标是常规文件 → 通过', () => {
    const capture = prepareEndpointNetLogFile(logDir)!;
    fs.writeFileSync(capture.file, '{}', 'utf8');
    expect(verifyEndpointNetLogCapture(capture)).toBe(true);
  });

  it('目录项被换成 symlink → 不通过(产物丢弃)', () => {
    const capture = prepareEndpointNetLogFile(logDir)!;
    const captureDir = path.dirname(capture.file);
    const elsewhere = fs.mkdtempSync(path.join(logDir, 'elsewhere-'));
    fs.rmSync(captureDir, { recursive: true, force: true });
    fs.symlinkSync(elsewhere, captureDir, process.platform === 'win32' ? 'junction' : 'dir');
    fs.writeFileSync(capture.file, '{}', 'utf8');
    expect(verifyEndpointNetLogCapture(capture)).toBe(false);
  });

  it('目录项换成了别的 inode → 不通过', () => {
    const capture = prepareEndpointNetLogFile(logDir)!;
    fs.writeFileSync(capture.file, '{}', 'utf8');
    if (!capture.dirIno) return;
    const otherIno = capture.dirIno === 1 ? 2 : 1;
    const otherDev = capture.dirDev === 1 ? 2 : 1;
    expect(verifyEndpointNetLogCapture({ ...capture, dirIno: otherIno })).toBe(false);
    expect(verifyEndpointNetLogCapture({ ...capture, dirDev: otherDev })).toBe(false);
  });

  it('目标被换成 symlink → 不通过', () => {
    if (!canLinkFile) return;
    const capture = prepareEndpointNetLogFile(logDir)!;
    const real = path.join(logDir, 'elsewhere.json');
    fs.writeFileSync(real, '{}', 'utf8');
    fs.symlinkSync(real, capture.file);
    expect(verifyEndpointNetLogCapture(capture)).toBe(false);
  });

  it('产物根本不存在 → 不通过', () => {
    const capture = prepareEndpointNetLogFile(logDir)!;
    expect(verifyEndpointNetLogCapture(capture)).toBe(false);
  });
});

describe('getter / IPC', () => {
  it('aborts a non-200 endpoint response instead of draining without a deadline', async () => {
    resetClientEndpointsForTest(TEST_CLIENT_ENDPOINTS, {
      buildRegion: 'cn',
      realmManifestBaseUrls: {
        cn: 'https://manifest.cn.example.com/app',
        global: 'https://manifest.global.example.com/app',
      },
    });
    const response = Object.assign(new EventEmitter(), { statusCode: 404 });
    const request = Object.assign(new EventEmitter(), {
      end: vi.fn(() => request.emit('response', response)),
      abort: vi.fn(() => response.emit('error', new Error('cancelled'))),
    });
    netRequest.mockReturnValueOnce(request);
    await expect(loadClientEndpointsForRealm('global')).rejects.toThrow('http-404');
    expect(request.abort).toHaveBeenCalledTimes(1);
  });

  it('默认不是离线缓存启动', () => {
    expect(isUsingCachedClientEndpoints()).toBe(false);
  });

  it('init 之前 getClientEndpoint / getResolvedClientEndpoints 直接抛错(启动时序守卫)', () => {
    expect(() => getClientEndpoint('authApiBaseUrl')).toThrow(/not initialized/);
    expect(() => getResolvedClientEndpoints()).toThrow(/not initialized/);
  });

  it('注入解析结果后,sendSync handler 返回完整 map', () => {
    const resolved = { ...TEST_CLIENT_ENDPOINTS, websiteUrl: 'https://site.example.com' };
    resetClientEndpointsForTest(resolved);
    registerClientEndpointsIpc();
    expect(ipcOn).toHaveBeenCalledWith(CLIENT_ENDPOINTS_SYNC_CHANNEL, expect.any(Function));
    const handler = ipcOn.mock.calls[0][1] as (event: { returnValue?: unknown }) => void;
    const event: { returnValue?: unknown } = {};
    handler(event);
    expect(event.returnValue).toMatchObject({ websiteUrl: 'https://site.example.com' });
    expect(getResolvedClientEndpoints().websiteUrl).toBe('https://site.example.com');
    expect(getClientEndpoint('websiteUrl')).toBe('https://site.example.com');
  });

  it('开发版只覆盖回环设备互联地址，两个区域的认证与模型端点保持独立', () => {
    const cn = { ...TEST_CLIENT_ENDPOINTS, authApiBaseUrl: 'https://auth.cn.example.com' };
    const global = { ...TEST_CLIENT_ENDPOINTS, authApiBaseUrl: 'https://auth.global.example.com' };
    resetClientEndpointsForTest(global, { buildRegion: 'global', realmEndpoints: { cn, global } });
    vi.stubEnv('XDT_DEVICE_LINK_CN_LOCAL_URL', 'http://127.0.0.1:33355');
    vi.stubEnv('XDT_DEVICE_LINK_GLOBAL_LOCAL_URL', 'http://127.0.0.1:33356');
    try {
      for (const region of ['cn', 'global'] as const) {
        activateClientEndpointRealm(region);
        const local = region === 'cn' ? 'http://127.0.0.1:33355' : 'http://127.0.0.1:33356';
        expect(getClientEndpoint('deviceLinkApiBaseUrl')).toBe(local);
        expect(getClientEndpointForRealm(region, 'deviceLinkApiBaseUrl')).toBe(local);
        const expected = region === 'cn' ? cn : global;
        expect(getClientEndpoint('authApiBaseUrl')).toBe(expected.authApiBaseUrl);
        expect(getClientEndpointForRealm(region, 'authApiBaseUrl')).toBe(expected.authApiBaseUrl);
        expect(getClientEndpoint('modelAccessApiBaseUrl')).toBe(expected.modelAccessApiBaseUrl);
      }
      Object.defineProperty(app, 'isPackaged', { configurable: true, value: true });
      expect(getClientEndpoint('deviceLinkApiBaseUrl')).toBe(global.deviceLinkApiBaseUrl);
      expect(getClientEndpointForRealm('cn', 'deviceLinkApiBaseUrl')).toBe(cn.deviceLinkApiBaseUrl);
    } finally {
      Object.defineProperty(app, 'isPackaged', { configurable: true, value: false });
      vi.unstubAllEnvs();
    }
  });

  it.each(['http://192.0.2.1:33355', 'http://user:secret@127.0.0.1:33355', 'file:///tmp/test', 'http://127.0.0.1:33355/other'])('拒绝开发版设备互联覆盖的非回环或含凭据/路径输入 %s', (value) => {
    resetClientEndpointsForTest(TEST_CLIENT_ENDPOINTS);
    vi.stubEnv('XDT_DEVICE_LINK_CN_LOCAL_URL', value);
    vi.stubEnv('XDT_DEVICE_LINK_GLOBAL_LOCAL_URL', value);
    try {
      expect(() => getClientEndpoint('deviceLinkApiBaseUrl')).toThrow(/loopback/);
      expect(getClientEndpoint('authApiBaseUrl')).toBe(TEST_CLIENT_ENDPOINTS.authApiBaseUrl);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('个人版保留正式 Webhook 地址，只有明确的开发覆盖才使用本机服务', () => {
    resetClientEndpointsForTest(TEST_CLIENT_ENDPOINTS);
    vi.stubEnv('CINDY_PERSONAL_FIXED_APP', '/Applications/Example Personal.app');
    vi.stubEnv('XDT_WEBHOOK_CN_LOCAL_URL', '');
    vi.stubEnv('XDT_WEBHOOK_GLOBAL_LOCAL_URL', '');
    try {
      expect(getClientEndpointForRealm('cn', 'webhookApiBaseUrl')).not.toMatch(/127\.0\.0\.1/);
      expect(getClientEndpointForRealm('global', 'webhookApiBaseUrl')).toBe(TEST_CLIENT_ENDPOINTS.webhookApiBaseUrl);
      expect(getClientEndpoint('authApiBaseUrl')).toBe(TEST_CLIENT_ENDPOINTS.authApiBaseUrl);
      vi.stubEnv('XDT_WEBHOOK_GLOBAL_LOCAL_URL', 'http://127.0.0.1:33356');
      expect(getClientEndpointForRealm('global', 'webhookApiBaseUrl')).toBe('http://127.0.0.1:33356');
      Object.defineProperty(app, 'isPackaged', { configurable: true, value: true });
      expect(getClientEndpoint('webhookApiBaseUrl')).toBe(TEST_CLIENT_ENDPOINTS.webhookApiBaseUrl);
      Object.defineProperty(app, 'isPackaged', { configurable: true, value: false });
      vi.stubEnv('CINDY_PERSONAL_FIXED_APP', '');
      vi.stubEnv('XDT_WEBHOOK_GLOBAL_LOCAL_URL', '');
      expect(getClientEndpoint('webhookApiBaseUrl')).toBe(TEST_CLIENT_ENDPOINTS.webhookApiBaseUrl);
    } finally {
      Object.defineProperty(app, 'isPackaged', { configurable: true, value: false });
      vi.unstubAllEnvs();
    }
  });

  it('开发版只覆盖回环Webhook地址，两个区域的认证与模型端点保持独立', () => {
    const cn = { ...TEST_CLIENT_ENDPOINTS, authApiBaseUrl: 'https://auth.cn.example.com' };
    const global = { ...TEST_CLIENT_ENDPOINTS, authApiBaseUrl: 'https://auth.global.example.com' };
    resetClientEndpointsForTest(global, { buildRegion: 'global', realmEndpoints: { cn, global } });
    vi.stubEnv('XDT_WEBHOOK_CN_LOCAL_URL', 'http://127.0.0.1:33355');
    vi.stubEnv('XDT_WEBHOOK_GLOBAL_LOCAL_URL', 'http://127.0.0.1:33356');
    try {
      for (const region of ['cn', 'global'] as const) {
        activateClientEndpointRealm(region);
        const local = region === 'cn' ? 'http://127.0.0.1:33355' : 'http://127.0.0.1:33356';
        expect(getClientEndpoint('webhookApiBaseUrl')).toBe(local);
        expect(getClientEndpointForRealm(region, 'webhookApiBaseUrl')).toBe(local);
        const expected = region === 'cn' ? cn : global;
        expect(getClientEndpoint('authApiBaseUrl')).toBe(expected.authApiBaseUrl);
        expect(getClientEndpointForRealm(region, 'authApiBaseUrl')).toBe(expected.authApiBaseUrl);
        expect(getClientEndpoint('modelAccessApiBaseUrl')).toBe(expected.modelAccessApiBaseUrl);
      }
      Object.defineProperty(app, 'isPackaged', { configurable: true, value: true });
      expect(getClientEndpoint('webhookApiBaseUrl')).toBe(global.webhookApiBaseUrl);
      expect(getClientEndpointForRealm('cn', 'webhookApiBaseUrl')).toBe(cn.webhookApiBaseUrl);
    } finally {
      Object.defineProperty(app, 'isPackaged', { configurable: true, value: false });
      vi.unstubAllEnvs();
    }
  });

  it.each(['http://192.0.2.1:33355', 'http://user:secret@127.0.0.1:33355', 'file:///tmp/test', 'http://127.0.0.1:33355/other'])('拒绝开发版Webhook覆盖的非回环或含凭据/路径输入 %s', (value) => {
    resetClientEndpointsForTest(TEST_CLIENT_ENDPOINTS);
    vi.stubEnv('XDT_WEBHOOK_CN_LOCAL_URL', value);
    vi.stubEnv('XDT_WEBHOOK_GLOBAL_LOCAL_URL', value);
    try {
      expect(() => getClientEndpoint('webhookApiBaseUrl')).toThrow(/loopback/);
      expect(getClientEndpoint('authApiBaseUrl')).toBe(TEST_CLIENT_ENDPOINTS.authApiBaseUrl);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('仅设置旧 CN 测试地址时不会把 Global 账号的请求发往 CN 服务', () => {
    const cn = { ...TEST_CLIENT_ENDPOINTS, deviceLinkApiBaseUrl: 'https://device.cn.example.com' };
    const global = { ...TEST_CLIENT_ENDPOINTS, deviceLinkApiBaseUrl: 'https://device.global.example.com' };
    resetClientEndpointsForTest(global, { buildRegion: 'global', realmEndpoints: { cn, global } });
    vi.stubEnv('XDT_DEVICE_LINK_LOCAL_URL', 'http://127.0.0.1:33355');
    try {
      activateClientEndpointRealm('global');
      expect(getClientEndpoint('deviceLinkApiBaseUrl')).toBe(global.deviceLinkApiBaseUrl);
      expect(getClientEndpointForRealm('global', 'deviceLinkApiBaseUrl')).toBe(global.deviceLinkApiBaseUrl);
      activateClientEndpointRealm('cn');
      expect(getClientEndpoint('deviceLinkApiBaseUrl')).toBe('http://127.0.0.1:33355');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('组织会话切换所有 token 消费端点,但安装身份与更新链保持构建区域', () => {
    const cn = {
      ...TEST_CLIENT_ENDPOINTS,
      authApiBaseUrl: 'https://auth.cn.example.com',
      oauthBrokerApiBaseUrl: 'https://oauth.cn.example.com',
      deviceLinkApiBaseUrl: 'https://device.cn.example.com',
      modelAccessApiBaseUrl: 'https://model.cn.example.com',
      voiceApiBaseUrl: 'https://voice.cn.example.com',
      websiteUrl: 'https://www.cn.example.com',
      cdnBaseUrl: 'https://cdn.cn.example.com/app',
      mobileUpdateBaseUrl: 'https://update.cn.example.com',
    };
    const global = {
      ...TEST_CLIENT_ENDPOINTS,
      authApiBaseUrl: 'https://auth.global.example.com',
      oauthBrokerApiBaseUrl: 'https://oauth.global.example.com',
      deviceLinkApiBaseUrl: 'https://device.global.example.com',
      modelAccessApiBaseUrl: 'https://model.global.example.com',
      voiceApiBaseUrl: 'https://voice.global.example.com',
      websiteUrl: 'https://www.global.example.com',
      cdnBaseUrl: 'https://cdn.global.example.com/app',
      mobileUpdateBaseUrl: 'https://update.global.example.com',
    };
    resetClientEndpointsForTest(cn, {
      buildRegion: 'cn',
      realmEndpoints: { global },
    });

    expect(getClientEndpoint('authApiBaseUrl')).toBe(cn.authApiBaseUrl);
    activateClientEndpointRealm('global');
    expect(getClientEndpoint('authApiBaseUrl')).toBe(global.authApiBaseUrl);
    expect(getClientEndpoint('oauthBrokerApiBaseUrl')).toBe(global.oauthBrokerApiBaseUrl);
    expect(getClientEndpoint('deviceLinkApiBaseUrl')).toBe(global.deviceLinkApiBaseUrl);
    expect(getClientEndpoint('modelAccessApiBaseUrl')).toBe(global.modelAccessApiBaseUrl);
    expect(getClientEndpoint('voiceApiBaseUrl')).toBe(global.voiceApiBaseUrl);

    expect(getClientEndpoint('websiteUrl')).toBe(cn.websiteUrl);
    expect(getClientEndpoint('cdnBaseUrl')).toBe(cn.cdnBaseUrl);
    expect(getClientEndpoint('mobileUpdateBaseUrl')).toBe(cn.mobileUpdateBaseUrl);
    expect(getClientEndpointForRealm('global', 'cdnBaseUrl')).toBe(cn.cdnBaseUrl);

    resetClientEndpointRealm();
    expect(getClientEndpoint('authApiBaseUrl')).toBe(cn.authApiBaseUrl);
  });

  it('不依赖远端跨区字段，按构建期可信地址加载旧格式对端清单', async () => {
    resetClientEndpointsForTest(TEST_CLIENT_ENDPOINTS, {
      buildRegion: 'cn',
      realmManifestBaseUrls: {
        cn: 'https://manifest.cn.example.com/app',
        global: 'https://manifest.global.example.com/app',
      },
    });
    const globalManifest = {
      ...(JSON.parse(FULL_MANIFEST) as Record<string, unknown>),
      authApiBaseUrl: 'https://auth.global.example.com',
    };
    mockNetManifest(JSON.stringify(globalManifest));

    await expect(loadClientEndpointsForRealm('global')).resolves.toMatchObject({
      authApiBaseUrl: 'https://auth.global.example.com',
    });
    expect(netRequest).toHaveBeenCalledTimes(1);
    expect(netRequest).toHaveBeenCalledWith(
      expect.stringMatching(
        /^https:\/\/manifest\.global\.example\.com\/app\/endpoint\.json\?t=\d+$/,
      ),
    );
  });

  it('resolves an uncached realm without publishing to memory or disk in read-only mode', async ({ onTestFinished }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'endpoint-read-only-'));
    const getPath = vi.mocked(app.getPath);
    const originalGetPath = getPath.getMockImplementation();
    getPath.mockReturnValue(root);
    onTestFinished(() => {
      getPath.mockImplementation(originalGetPath ?? (() => ''));
      fs.rmSync(root, { recursive: true, force: true });
    });
    const base = 'https://hotfix.cindy.app/cindy';
    const manifest = getBundledEndpointManifest('global', base + '/endpoint.json');
    expect(manifest).toBeTruthy();
    resetClientEndpointsForTest(TEST_CLIENT_ENDPOINTS, {
      buildRegion: 'cn', realmManifestBaseUrls: { cn: '', global: base },
    });
    mockNetManifest(manifest!);
    mockNetManifest(manifest!);

    const endpoints = await loadClientEndpointsForRealm('global', 'read-only');
    expect(endpoints.authApiBaseUrl).toBe(JSON.parse(manifest!).authApiBaseUrl);
    expect(getClientEndpointForRealm.bind(null, 'global', 'authApiBaseUrl')).toThrow('not loaded');
    expect(fs.readdirSync(root)).toEqual([]);

    await expect(loadClientEndpointsForRealm('global')).resolves.toEqual(endpoints);
    expect(getClientEndpointForRealm('global', 'authApiBaseUrl')).toBe(endpoints.authApiBaseUrl);
    expect(fs.readdirSync(root)).toEqual(['endpoint-manifest-cache.global.json']);
    expect(netRequest).toHaveBeenCalledTimes(2);
  });

  it('对端清单自报 region 时必须与目标区域一致，拒绝后不污染缓存', async () => {
    resetClientEndpointsForTest(TEST_CLIENT_ENDPOINTS, {
      buildRegion: 'cn',
      realmManifestBaseUrls: {
        cn: 'https://manifest.cn.example.com/app',
        global: 'https://manifest.global.example.com/app',
      },
    });
    const globalManifest = {
      ...(JSON.parse(FULL_MANIFEST) as Record<string, unknown>),
      authApiBaseUrl: 'https://auth.global.example.com',
    };
    mockNetManifest(JSON.stringify({ ...globalManifest, region: 'cn' }));
    mockNetManifest(JSON.stringify(globalManifest));

    await expect(loadClientEndpointsForRealm('global')).rejects.toThrow(
      'region-mismatch:global:cn',
    );
    await expect(loadClientEndpointsForRealm('global')).resolves.toMatchObject({
      authApiBaseUrl: 'https://auth.global.example.com',
    });
    expect(netRequest).toHaveBeenCalledTimes(2);
  });
});

describe('isCloudInstanceServiceConfigured', () => {
  const withService = (url: string) => ({ ...TEST_CLIENT_ENDPOINTS, cloudInstanceApiBaseUrl: url });

  it('is false before startup and for a manifest without the endpoint', () => {
    expect(isCloudInstanceServiceConfigured()).toBe(false);
    resetClientEndpointsForTest(TEST_CLIENT_ENDPOINTS, { buildRegion: 'cn' });
    expect(isCloudInstanceServiceConfigured()).toBe(false);
  });

  it('follows any loaded region and never reads the network', () => {
    resetClientEndpointsForTest(withService('https://cis.example.com'), { buildRegion: 'cn' });
    expect(isCloudInstanceServiceConfigured()).toBe(true);
    resetClientEndpointsForTest(TEST_CLIENT_ENDPOINTS, {
      buildRegion: 'cn',
      realmEndpoints: { global: withService('https://cis.example.com') },
    });
    expect(isCloudInstanceServiceConfigured()).toBe(true);
    expect(netRequest).not.toHaveBeenCalled();
  });
});

describe('cloud instance endpoint in a local manifest', () => {
  it('survives restarts and same-region account switches only', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-endpoint-manifest-'));
    const file = path.join(root, 'endpoint.json');
    vi.stubEnv('XDT_ENDPOINT_MANIFEST_FILE', file);
    vi.stubEnv('XDT_ENDPOINTS_CDN', '0');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(FULL_MANIFEST), cloudInstanceApiBaseUrl: 'https://cis.example.com' }));
    try {
      for (let launch = 0; launch < 2; launch++) {
        resetClientEndpointsForTest();
        expect(await initClientEndpoints()).toBe(true);
        const { buildRegion } = (await import('../clientEndpointsService')).getClientEndpointRealmConfig();
        for (let account = 0; account < 3; account++) {
          resetClientEndpointRealm();
          await loadClientEndpointsForRealm(buildRegion);
          activateClientEndpointRealm(buildRegion);
          expect(getClientEndpointForRealm(buildRegion, 'cloudInstanceApiBaseUrl')).toBe('https://cis.example.com');
        }
        expect(() => getClientEndpointForRealm(buildRegion === 'cn' ? 'global' : 'cn', 'cloudInstanceApiBaseUrl')).toThrow(/not loaded/);
        expect(netRequest).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
