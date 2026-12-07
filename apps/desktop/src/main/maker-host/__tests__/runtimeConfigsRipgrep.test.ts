import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  existsSync: vi.fn<(p: string) => boolean>(() => false),
  chmodSync: vi.fn(),
  getAppPath: vi.fn(() => '/xdt-lazy-rg/app'),
}));

function mockElectronApp(app: Record<string, unknown>): void {
  vi.doMock('electron', () => ({ app }));
}

function mockFsProbe(): void {
  vi.doMock('node:fs', async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    return {
      ...actual,
      existsSync: h.existsSync,
      chmodSync: h.chmodSync,
      default: { ...actual, existsSync: h.existsSync, chmodSync: h.chmodSync },
    };
  });
}

function mockEffectiveEndpoint(): void {
  vi.doMock('../../model-access/effectiveEndpoint.js', () => ({
    effectiveXdGatewayBaseUrl: () => 'http://127.0.0.1:0',
  }));
}

const platformKey = `${process.platform}-${process.arch}`;
const rgBinaryName = process.platform === 'win32' ? 'rg.exe' : 'rg';
const expectedDevDir = path.join('/xdt-lazy-rg/app', '..', '..', 'apps', 'ripgrep-bin', platformKey);

beforeEach(() => {
  vi.resetModules();
  h.existsSync.mockClear().mockReturnValue(false);
  h.chmodSync.mockClear();
  h.getAppPath.mockClear();
});

describe('runtime-configs bundled ripgrep laziness (#1956)', () => {
  it('import 不探测 ripgrep:electron mock 无 getAppPath / isPackaged 也能加载', async () => {
    mockElectronApp({ getPath: () => '/xdt-lazy-rg/user-data' });
    mockFsProbe();
    mockEffectiveEndpoint();

    const mod = await import('../runtime-configs.js');

    expect(mod.desktopCodexRuntimeConfig.userDataPath).toBe('/xdt-lazy-rg/user-data');
    expect(typeof mod.getRipgrepBinaryPath).toBe('function');
    expect(typeof mod.ensureBundledRipgrepReady).toBe('function');
    expect(h.existsSync).not.toHaveBeenCalled();
  });

  it('pathPrepends 访问期才探测:rg 缺失时 throw,且失败不缓存可重试', async () => {
    mockElectronApp({
      getPath: () => '/xdt-lazy-rg/user-data',
      getAppPath: h.getAppPath,
      isPackaged: false,
    });
    mockFsProbe();
    mockEffectiveEndpoint();

    const { desktopCodexRuntimeConfig, ensureBundledRipgrepReady } = await import(
      '../runtime-configs.js'
    );
    expect(h.getAppPath).not.toHaveBeenCalled();
    expect(h.existsSync).not.toHaveBeenCalled();

    expect(() => desktopCodexRuntimeConfig.pathPrepends).toThrow(/Bundled ripgrep not found/u);
    expect(() => ensureBundledRipgrepReady()).toThrow(/Bundled ripgrep not found/u);

    h.existsSync.mockReturnValue(true);
    expect(desktopCodexRuntimeConfig.pathPrepends).toEqual([expectedDevDir]);
  });

  it('探测成功后 memoize:重复访问 pathPrepends / getRipgrepBinaryPath 不再打 fs', async () => {
    mockElectronApp({
      getPath: () => '/xdt-lazy-rg/user-data',
      getAppPath: h.getAppPath,
      isPackaged: false,
    });
    mockFsProbe();
    mockEffectiveEndpoint();
    h.existsSync.mockReturnValue(true);

    const { desktopCodexRuntimeConfig, getRipgrepBinaryPath, ensureBundledRipgrepReady } =
      await import('../runtime-configs.js');

    expect(desktopCodexRuntimeConfig.pathPrepends).toEqual([expectedDevDir]);
    const probeCallsAfterHit = h.existsSync.mock.calls.length;
    expect(probeCallsAfterHit).toBeGreaterThan(0);

    desktopCodexRuntimeConfig.pathPrepends;
    ensureBundledRipgrepReady();
    expect(getRipgrepBinaryPath()).toBe(path.join(expectedDevDir, rgBinaryName));
    expect(h.existsSync.mock.calls.length).toBe(probeCallsAfterHit);
  });
});
