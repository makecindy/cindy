vi.mock('../device-link/crossProcessLock.js', () => ({
  withCrossProcessLock: async (_file: string, _options: unknown, work: (status: { held: true }) => unknown) => work({ held: true }),
}));
vi.mock('../device-link/deviceAccessFence.js', () => ({
  withDeviceAccessFence: async (_profile: string, work: () => Promise<unknown>) => work(),
  advanceDeviceAccessEpoch: vi.fn(),
}));
vi.mock('../device-link/providerShareAvailabilityTransport.js', () => ({ disableShareAvailability: vi.fn() }));
import { createHash } from 'node:crypto';
import path from 'node:path';

import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => {
  const files = new Map<string, { content: string; mtimeMs: number }>();
  let clock = 1;
  const enoent = (): Error => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  return {
    files,
    seed(path: string, content: string): void {
      files.set(path, { content, mtimeMs: ++clock });
    },
    reset(): void {
      files.clear();
      clock = 1;
    },
    statSync: vi.fn((p: string) => {
      const f = files.get(p);
      if (!f) throw enoent();
      return { mtimeMs: f.mtimeMs };
    }),
    readFileSync: vi.fn((p: string) => {
      const f = files.get(p);
      if (!f) throw enoent();
      return f.content;
    }),
    writeFileSync: vi.fn((p: string, data: unknown) => {
      files.set(p, { content: String(data), mtimeMs: ++clock });
    }),
    renameSync: vi.fn((a: string, b: string) => {
      const f = files.get(a);
      if (!f) throw enoent();
      files.delete(a);
      files.set(b, { content: f.content, mtimeMs: ++clock });
    }),
    unlinkSync: vi.fn((p: string) => {
      files.delete(p);
    }),
    openSync: vi.fn((p: string, flags: string) => {
      if (String(flags).includes('x') && files.has(p)) {
        throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      }
      files.set(p, { content: '', mtimeMs: ++clock });
      return 3;
    }),
    writeSync: vi.fn(),
    closeSync: vi.fn(),
    existsSync: vi.fn((p: string) => files.has(p)),
  };
});

const SETTINGS_PATH = path.join('/tmp/userdata', 'device-link-settings.json');

const DEFAULT_SETTINGS = {
  agentNetEnabled: true,
  agentNetOnlyEncrypted: false,
  remoteDesktopEnabled: false,
  remoteTerminalEnabled: false,
  remoteControlEnabled: false,
  keepAwake: false,
  revokedControllers: [],
  disabledControlDeviceIds: [],
  lastKnownDeviceNames: {},
};

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/userdata' } }));
vi.mock('node:fs', () => ({
  default: {
    mkdirSync: vi.fn(),
    existsSync: h.existsSync,
    readFileSync: h.readFileSync,
    unlinkSync: h.unlinkSync,
    writeFileSync: h.writeFileSync,
    renameSync: h.renameSync,
    statSync: h.statSync,
    openSync: h.openSync,
    writeSync: h.writeSync,
    closeSync: h.closeSync,
  },
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

async function load(mode: 'cloud' | 'signed-out' = 'cloud') {
  vi.resetModules();
  const { configureUserDataDir } = await import('../userDataPath.js');
  configureUserDataDir('/tmp/userdata');
  const { commitVolatileAppSession } = await import('../appSessionState.js');
  commitVolatileAppSession(mode, mode === 'cloud' ? 'settings-test-account' : null, true);
  h.readFileSync.mockClear();
  return import('../device-link/settings-store.desktop.js');
}

beforeEach(() => {
  vi.clearAllMocks();
  h.reset();
});

describe('readDeviceLinkSettings', () => {
  it.each([false, true])('preserves the legacy battery policy %s on the first AC-specific write', async (legacy) => {
    h.seed(SETTINGS_PATH, JSON.stringify({ keepAwake: legacy, remoteControlEnabled: true }));
    const { readDeviceLinkSettings, writeDeviceLinkSetting } = await load();
    const old = readDeviceLinkSettings();
    expect(old.keepAwakeOnBattery ?? old.keepAwake).toBe(legacy);
    expect(h.writeFileSync).not.toHaveBeenCalled();
    await writeDeviceLinkSetting('keepAwake', !legacy, { preserveBattery: true });
    expect(readDeviceLinkSettings()).toMatchObject({
      keepAwake: !legacy, keepAwakeOnBattery: legacy, remoteControlEnabled: false,
    });
    expect(JSON.parse(h.readFileSync(SETTINGS_PATH))).toMatchObject({ remoteControlEnabled: true });
  });

  it('ignores a malformed battery policy and preserves independent concurrent edits', async () => {
    h.seed(SETTINGS_PATH, JSON.stringify({ keepAwake: true, keepAwakeOnBattery: 'false' }));
    const { readDeviceLinkSettings, writeDeviceLinkSetting } = await load();
    expect(readDeviceLinkSettings().keepAwakeOnBattery).toBeUndefined();
    await Promise.all([
      writeDeviceLinkSetting('keepAwakeOnBattery', false),
      writeDeviceLinkSetting('keepAwake', true, { preserveBattery: true }),
    ]);
    expect(readDeviceLinkSettings()).toMatchObject({ keepAwake: true, keepAwakeOnBattery: false });
  });

  it('文件缺失 → 默认(remoteControlEnabled=false),不 unlink', async () => {
    const { readDeviceLinkSettings } = await load();
    expect(readDeviceLinkSettings()).toEqual(DEFAULT_SETTINGS);
    expect(h.unlinkSync).not.toHaveBeenCalled();
  });

  it('合法 JSON → normalize(remoteControlEnabled 严格 === true)', async () => {
    h.seed(SETTINGS_PATH, JSON.stringify({ remoteControlEnabled: true, junk: 1 }));
    const { readDeviceLinkSettings } = await load('signed-out');
    expect(readDeviceLinkSettings()).toEqual({
      ...DEFAULT_SETTINGS,
      remoteControlEnabled: true,
    });
  });

  it('损坏 JSON → 捕获 + unlink + 回落默认(不抛)', async () => {
    h.seed(SETTINGS_PATH, '{not json');
    const { readDeviceLinkSettings } = await load();
    expect(readDeviceLinkSettings()).toEqual(DEFAULT_SETTINGS);
    expect(h.unlinkSync).toHaveBeenCalledTimes(1);
  });

  it('normalize:revokedControllers 过滤非字符串项,缺失 → []', async () => {
    h.seed(
      SETTINGS_PATH,
      JSON.stringify({ remoteControlEnabled: true, revokedControllers: ['dev-1', 42, 'dev-2', null] }),
    );
    const { readDeviceLinkSettings } = await load('signed-out');
    expect(readDeviceLinkSettings()).toEqual({
      agentNetEnabled: true,
      agentNetOnlyEncrypted: false,
      remoteControlEnabled: true,
      remoteDesktopEnabled: false,
      remoteTerminalEnabled: false,
      keepAwake: false,
      revokedControllers: ['dev-1', 'dev-2'],
      disabledControlDeviceIds: [],
      lastKnownDeviceNames: {},
    });
  });

  it('normalize:disabledControlDeviceIds 过滤空值 / 非字符串 / 重复项', async () => {
    h.seed(
      SETTINGS_PATH,
      JSON.stringify({ disabledControlDeviceIds: [' dev-1 ', 'dev-1', 42, '', 'dev-2'] }),
    );
    const { readDeviceLinkSettings } = await load();
    expect(readDeviceLinkSettings()).toEqual({
      ...DEFAULT_SETTINGS,
      disabledControlDeviceIds: ['dev-1', 'dev-2'],
    });
  });

  it('normalize:lastKnownDeviceNames 过滤非法项并 trim', async () => {
    h.seed(
      SETTINGS_PATH,
      JSON.stringify({
        lastKnownDeviceNames: {
          'dev-1': ' MacBook ',
          'dev-2': '',
          'dev-3': 42,
          '': 'No Id',
          'dev-4': 'unknown',
          'dev-5': 'no',
        },
      }),
    );
    const { readDeviceLinkSettings } = await load();
    expect(readDeviceLinkSettings()).toEqual({
      ...DEFAULT_SETTINGS,
      lastKnownDeviceNames: { 'dev-1': 'MacBook' },
    });
  });

  it('mtime 缓存:文件未变化时第二次读不再碰盘', async () => {
    h.seed(SETTINGS_PATH, JSON.stringify({ remoteControlEnabled: true }));
    const { readDeviceLinkSettings } = await load();
    readDeviceLinkSettings();
    readDeviceLinkSettings();
    expect(h.readFileSync).toHaveBeenCalledTimes(1);
  });
});

describe('writeDeviceLinkSetting', () => {
  it('写锁 + tmp+rename 原子写;写后回读盘上新值,锁文件已清理', async () => {
    const { readDeviceLinkSettings, writeDeviceLinkSetting } = await load();

    await writeDeviceLinkSetting('remoteControlEnabled', true);
    expect(h.writeFileSync).toHaveBeenCalledTimes(1);
    const [tmpPath] = h.writeFileSync.mock.calls[0] as unknown as [string, string];
    expect(tmpPath.endsWith('.tmp')).toBe(true);
    expect(h.renameSync).toHaveBeenCalledTimes(1);
    expect(h.openSync).toHaveBeenCalledTimes(1);
    expect(h.files.has(`${SETTINGS_PATH}.lock`)).toBe(false);

    const account = createHash('sha256').update('settings-test-account').digest('hex').slice(0, 24);
    expect(readDeviceLinkSettings()).toEqual({
      ...DEFAULT_SETTINGS,
      remoteControlEnabled: true,
      remoteControlAccounts: { legacyDefault: false, active: account, choices: { [account]: true } },
      memberEpochs: { 'orca-member:remote-control': 1 },
    });
  });

  it('writeLastKnownDeviceNames 持久化本地设备名缓存', async () => {
    const { readDeviceLinkSettings, writeLastKnownDeviceNames } = await load();

    await writeLastKnownDeviceNames({ 'dev-1': 'MacBook' });

    expect(h.writeFileSync).toHaveBeenCalledTimes(1);
    const [, json] = h.writeFileSync.mock.calls[0] as unknown as [string, string];
    expect(JSON.parse(json)).toEqual({
      ...DEFAULT_SETTINGS,
      lastKnownDeviceNames: { 'dev-1': 'MacBook' },
    });
    expect(readDeviceLinkSettings()).toEqual({
      ...DEFAULT_SETTINGS,
      lastKnownDeviceNames: { 'dev-1': 'MacBook' },
    });
  });

  it('rememberLastKnownDeviceName 忽略占位名/空名,有效名才写缓存', async () => {
    const { readDeviceLinkSettings, rememberLastKnownDeviceName } = await load();

    await expect(rememberLastKnownDeviceName('dev-1', 'unknown')).resolves.toBe(false);
    await expect(rememberLastKnownDeviceName('dev-1', 'no')).resolves.toBe(false);
    await expect(rememberLastKnownDeviceName('dev-1', '   ')).resolves.toBe(false);
    expect(h.writeFileSync).not.toHaveBeenCalled();

    await expect(rememberLastKnownDeviceName('dev-1', ' MacBook ')).resolves.toBe(true);
    expect(readDeviceLinkSettings().lastKnownDeviceNames).toEqual({ 'dev-1': 'MacBook' });
  });

  it('rememberLastKnownDeviceName 名字未变化时不重复写盘', async () => {
    h.seed(SETTINGS_PATH, JSON.stringify({ lastKnownDeviceNames: { 'dev-1': 'MacBook' } }));
    const { rememberLastKnownDeviceName } = await load();

    await expect(rememberLastKnownDeviceName('dev-1', 'MacBook')).resolves.toBe(false);
    expect(h.writeFileSync).not.toHaveBeenCalled();
  });

  it('forgetLastKnownDeviceName 删除已清空的数据库展示名缓存', async () => {
    h.seed(SETTINGS_PATH, JSON.stringify({ lastKnownDeviceNames: { 'dev-1': 'MacBook' } }));
    const { forgetLastKnownDeviceName, readDeviceLinkSettings } = await load();

    await expect(forgetLastKnownDeviceName('dev-1')).resolves.toBe(true);
    expect(readDeviceLinkSettings().lastKnownDeviceNames).toEqual({});
  });

  it('空名删除排在尚未完成的旧名称写入之后，最终不残留旧缓存', async () => {
    const {
      forgetLastKnownDeviceName,
      readDeviceLinkSettings,
      rememberLastKnownDeviceName,
    } = await load();

    const remember = rememberLastKnownDeviceName('dev-1', '旧名称');
    const forget = forgetLastKnownDeviceName('dev-1');
    await expect(Promise.all([remember, forget])).resolves.toEqual([true, true]);
    expect(readDeviceLinkSettings().lastKnownDeviceNames).toEqual({});
  });

  it('空名删除尚未完成时，同名有效名称恢复会排在删除后重新写回', async () => {
    h.seed(SETTINGS_PATH, JSON.stringify({ lastKnownDeviceNames: { 'dev-1': 'MacBook' } }));
    const {
      forgetLastKnownDeviceName,
      readDeviceLinkSettings,
      rememberLastKnownDeviceName,
    } = await load();

    const forget = forgetLastKnownDeviceName('dev-1');
    const remember = rememberLastKnownDeviceName('dev-1', 'MacBook');
    await expect(Promise.all([forget, remember])).resolves.toEqual([true, true]);
    expect(readDeviceLinkSettings().lastKnownDeviceNames).toEqual({ 'dev-1': 'MacBook' });
  });

  it('remember/forget 待落盘时，同步读取先合并最新内存意图供重连 seed 使用', async () => {
    h.seed(SETTINGS_PATH, JSON.stringify({ lastKnownDeviceNames: { 'dev-1': '旧名称' } }));
    const {
      forgetLastKnownDeviceName,
      readLastKnownDeviceNames,
      rememberLastKnownDeviceName,
    } = await load();

    const remember = rememberLastKnownDeviceName('dev-1', '新名称');
    expect(readLastKnownDeviceNames()).toEqual({ 'dev-1': '新名称' });
    await expect(remember).resolves.toBe(true);

    const forget = forgetLastKnownDeviceName('dev-1');
    expect(readLastKnownDeviceNames()).toEqual({});
    await expect(forget).resolves.toBe(true);
  });

  it('rememberLastKnownDeviceName 写缓存失败时不影响调用方', async () => {
    h.writeFileSync.mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    const { readDeviceLinkSettings, rememberLastKnownDeviceName } = await load();

    await expect(rememberLastKnownDeviceName('dev-1', 'MacBook')).resolves.toBe(false);
    expect(readDeviceLinkSettings().lastKnownDeviceNames).toEqual({});
    expect(h.files.has(`${SETTINGS_PATH}.lock`)).toBe(false);
    await expect(rememberLastKnownDeviceName('dev-1', 'MacBook')).resolves.toBe(true);
  });

  it('setDeviceControlEnabled 维护本机关闭控制的目标设备列表', async () => {
    const { readDeviceLinkSettings, setDeviceControlEnabled } = await load();

    await expect(setDeviceControlEnabled(' dev-1 ', false)).resolves.toEqual(['dev-1']);
    expect(readDeviceLinkSettings().disabledControlDeviceIds).toEqual(['dev-1']);

    await expect(setDeviceControlEnabled('dev-1', false)).resolves.toEqual(['dev-1']);
    await expect(setDeviceControlEnabled('dev-1', true)).resolves.toEqual([]);
    expect(readDeviceLinkSettings().disabledControlDeviceIds).toEqual([]);
  });

  it.each([
    { initial: [] as string[], first: false, expected: [] as string[] },
    { initial: ['dev-1'], first: true, expected: ['dev-1'] },
  ])('首次切换未落盘时立刻反向切换,以第二次操作为准: first=$first', async ({ initial, first, expected }) => {
    h.seed(SETTINGS_PATH, JSON.stringify({ disabledControlDeviceIds: initial }));
    const { readDeviceLinkSettings, setDeviceControlEnabled } = await load();

    const firstWrite = setDeviceControlEnabled('dev-1', first);
    const secondWrite = setDeviceControlEnabled('dev-1', !first);
    expect(readDeviceLinkSettings().disabledControlDeviceIds).toEqual(initial);

    await expect(firstWrite).resolves.toEqual(first ? [] : ['dev-1']);
    await expect(secondWrite).resolves.toEqual(expected);
    expect(readDeviceLinkSettings().disabledControlDeviceIds).toEqual(expected);
  });

  it('多台设备交错切换时各自保留最后一次操作', async () => {
    const { readDeviceLinkSettings, setDeviceControlEnabled } = await load();

    const writes = [
      setDeviceControlEnabled('dev-1', false),
      setDeviceControlEnabled('dev-2', false),
      setDeviceControlEnabled('dev-1', true),
    ];
    await Promise.all(writes);

    expect(readDeviceLinkSettings().disabledControlDeviceIds).toEqual(['dev-2']);
  });

  it('首次写入失败后仍执行第二次操作,且后续无变化的切换不再写盘', async () => {
    const { readDeviceLinkSettings, setDeviceControlEnabled } = await load();
    h.renameSync.mockImplementationOnce(() => { throw new Error('EIO'); });

    const firstWrite = setDeviceControlEnabled('dev-1', false);
    const secondWrite = setDeviceControlEnabled('dev-1', true);
    await expect(firstWrite).rejects.toThrow('EIO');
    await expect(secondWrite).resolves.toEqual([]);
    expect(readDeviceLinkSettings().disabledControlDeviceIds).toEqual([]);

    h.renameSync.mockClear();
    await expect(setDeviceControlEnabled('dev-1', true)).resolves.toEqual([]);
    expect(h.renameSync).not.toHaveBeenCalled();
  });
});
