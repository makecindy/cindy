import { afterEach, expect, it, vi } from 'vitest';
import type { LinuxX11Modes as LinuxX11ModesClass } from '../linuxX11Modes';

// Review P1 (#13931): Electron display bounds are divided by scaleFactor, while
// RandR works in X11 pixels. The display-mode entry points must convert first.
const h = vi.hoisted(() => ({
  read: vi.fn<LinuxX11ModesClass['read']>(async () => []),
  set: vi.fn<LinuxX11ModesClass['set']>(async () => {}),
  setOutput: vi.fn<LinuxX11ModesClass['setOutput']>(async () => {}),
  readOutputs: vi.fn<LinuxX11ModesClass['readOutputs']>(async () => []),
  delegate: null as LinuxX11ModesClass | null,
  displays: [
    { id: 1, scaleFactor: 2, bounds: { x: 0, y: 0, width: 960, height: 540 } },
    { id: 2, scaleFactor: 2, bounds: { x: 960, y: 0, width: 1920, height: 1080 } },
  ] as Array<{ id: number; scaleFactor: number; bounds: { x: number; y: number; width: number; height: number }; label?: string }>,
  primaryId: 1 as number | undefined,
}));
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  screen: {
    getAllDisplays: () => h.displays,
    getPrimaryDisplay: () => h.displays.find((d) => d.id === h.primaryId) ?? h.displays[0],
  },
}));
vi.mock('../linuxX11Modes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../linuxX11Modes')>();
  return {
    ...actual,
    linuxX11Modes: {
      read: (...args: Parameters<LinuxX11ModesClass['read']>) =>
        h.delegate ? h.delegate.read(...args) : h.read(...args),
      set: (...args: Parameters<LinuxX11ModesClass['set']>) =>
        h.delegate ? h.delegate.set(...args) : h.set(...args),
      setOutput: (...args: Parameters<LinuxX11ModesClass['setOutput']>) =>
        h.delegate ? h.delegate.setOutput(...args) : h.setOutput(...args),
      readOutputs: () => (h.delegate ? h.delegate.readOutputs() : h.readOutputs()),
    },
  };
});
vi.mock('../linuxInput', async (original) => ({
  ...(await original<object>()),
  isX11Desktop: () => true,
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));

import { readDesktopDisplayModes, setDesktopDisplayMode } from '../inputHost';
import { LinuxX11Modes } from '../linuxX11Modes';

const platform = process.platform;
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  h.delegate = null;
});

it('passes X11 pixel bounds with explicit normalized coordinate space for uniform scaling', async () => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const target = { bounds: { x: 1920, y: 0, width: 3840, height: 2160 }, space: 'normalized' };
  await readDesktopDisplayModes('2');
  expect(h.read).toHaveBeenLastCalledWith(target);
  const before = vi.fn();
  await setDesktopDisplayMode('2', '82', before);
  expect(h.set).toHaveBeenLastCalledWith(target, '82', before, expect.any(Function));
});

it('resolves mixed-DPI X11 display modes via RandR absolute physical bounds and fails closed when RandR is unavailable', async () => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const original = h.displays[0].scaleFactor;
  h.displays[0].scaleFactor = 1;
  try {
    h.readOutputs.mockResolvedValueOnce([
      { name: 'HDMI-1', primary: false, normal: true, bounds: { x: 0, y: 0, width: 960, height: 540 } },
      { name: 'DP-2', primary: true, normal: true, bounds: { x: 960, y: 0, width: 3840, height: 2160 } },
    ]);
    await readDesktopDisplayModes('2');
    expect(h.read).toHaveBeenLastCalledWith({
      bounds: { x: 960, y: 0, width: 3840, height: 2160 },
      space: 'absolute',
    });

    h.readOutputs.mockRejectedValueOnce(new Error('xrandr unavailable'));
    await expect(readDesktopDisplayModes('2')).rejects.toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  } finally {
    h.displays[0].scaleFactor = original;
  }
});

// 依据：Codex P2 (#14379) — label 不是 RandR 接口名的混合缩放三屏布局中，将 2560x1440@1x 临时切到 1920x1080 后，
// 两块非主屏无法再用尺寸/主屏唯一对应，恢复时必须直接复用切换前记录的 RandR 输出身份，恢复成功后清掉该身份。
// 覆盖缺口：已有单测仅覆盖切换前唯一对应，未覆盖切换后拓扑变模糊时的恢复与清理。
// 最小失败输入：3840x2160@2x 主屏 + 2560x1440@1x 非主屏 + 1920x1080@1x 非主屏（label 非接口名），将 2560 屏切到 1920x1080 后恢复。
// tier: unit。
it('restores a mixed-DPI X11 display via its pre-switch RandR output identity when switching makes two non-primary displays ambiguous, then clears the saved identity', async () => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const savedDisplays = h.displays;
  const savedPrimary = h.primaryId;
  let dp2Mode: '0x51' | '0x52' = '0x51';
  const buildReport = () => `DP-1 connected primary 3840x2160+0+0 (0x40) normal
  3840x2160 (0x41) 533.250MHz *current +preferred
        h: width  3840 start 3888 end 3920 total 4000
        v: height 2160 start 2163 end 2168 total 2222
DP-2 connected ${dp2Mode === '0x51' ? '2560x1440' : '1920x1080'}+3840+0 (0x50) normal
  2560x1440 (0x51) 241.500MHz ${dp2Mode === '0x51' ? '*current' : ''} +preferred
        h: width  2560 start 2608 end 2640 total 2720
        v: height 1440 start 1443 end 1448 total 1481
  1920x1080 (0x52) 148.500MHz ${dp2Mode === '0x52' ? '*current' : ''}
        h: width  1920 start 2008 end 2052 total 2200
        v: height 1080 start 1084 end 1089 total 1125
HDMI-1 connected 1920x1080+6400+0 (0x60) normal
  1920x1080 (0x61) 148.500MHz *current +preferred
        h: width  1920 start 2008 end 2052 total 2200
        v: height 1080 start 1084 end 1089 total 1125
  1280x720 (0x62) 74.250MHz
        h: width  1280 start 1390 end 1430 total 1650
        v: height  720 start  725 end  730 total  750
`;
  const setCalls: string[][] = [];
  const run = vi.fn(async (args: string[]) => {
    if (args[0] === '--current') return buildReport();
    if (args[0] === '--output') {
      setCalls.push(args);
      if (args[1] === 'DP-2' && args[3] === '0x52') {
        dp2Mode = '0x52';
        h.displays[1].bounds = { x: 1920, y: 0, width: 1920, height: 1080 };
      } else if (args[1] === 'DP-2' && args[3] === '0x51') {
        dp2Mode = '0x51';
        h.displays[1].bounds = { x: 1920, y: 0, width: 2560, height: 1440 };
      }
      return '';
    }
    throw new Error(`unexpected xrandr args: ${args.join(' ')}`);
  });
  h.delegate = new LinuxX11Modes(
    async () => ({ current: async () => true, environment: { DISPLAY: ':99' } }),
    run,
  );
  h.primaryId = 1;
  h.displays = [
    { id: 1, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, label: 'Main Display' },
    { id: 2, scaleFactor: 1, bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, label: 'Side Left' },
    { id: 3, scaleFactor: 1, bounds: { x: 4480, y: 0, width: 1920, height: 1080 }, label: 'Side Right' },
  ];
  try {
    const beforeSwitch = vi.fn();
    await setDesktopDisplayMode('2', String(0x52), beforeSwitch);
    expect(dp2Mode).toBe('0x52');
    // Post-switch topology has two identical non-primary 1920x1080@1x displays -> x11ModeTarget is ambiguous.
    await expect(readDesktopDisplayModes('2')).rejects.toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');

    const beforeRestore = vi.fn();
    await setDesktopDisplayMode('2', String(0x51), beforeRestore, true);
    expect(dp2Mode).toBe('0x51');
    expect(beforeRestore).toHaveBeenCalledOnce();
    expect(setCalls).toEqual([
      ['--output', 'DP-2', '--mode', '0x52'],
      ['--output', 'DP-2', '--mode', '0x51'],
    ]);

    // After restore succeeds, the saved identity must be cleared: if topology becomes ambiguous
    // again without a new temporary switch, restoring must fail closed rather than reusing stale state.
    dp2Mode = '0x52';
    h.displays[1].bounds = { x: 1920, y: 0, width: 1920, height: 1080 };
    await expect(setDesktopDisplayMode('2', String(0x51), vi.fn(), true)).rejects.toThrow(
      'DESKTOP_DISPLAY_MODES_UNAVAILABLE',
    );
    expect(setCalls).toHaveLength(2);
  } finally {
    h.displays = savedDisplays;
    h.primaryId = savedPrimary;
  }
});

// 依据：Codex P2 (#14379) — 同一会话内连续多次临时切换必须保留第一次切换前的原始模式；
// 若 X11 server 已被替换（sameDisplay() 为 false），恢复时必须丢弃过期身份并 fail-closed。
// 覆盖缺口：主 3 屏测试只测单次切换后立即恢复，未覆盖连续切换与 X server 替换失效边界。
// 最小失败输入：2560x1440 -> 1600x900 -> 1920x1080 后恢复 2560x1440；以及切换后 sameDisplay 变 false 再恢复。
// tier: unit。
it('preserves the first original mode across consecutive switches and drops the saved identity if the X11 server changes', async () => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const savedDisplays = h.displays;
  const savedPrimary = h.primaryId;
  let dp2Mode: '0x51' | '0x52' | '0x53' = '0x51';
  let serverAlive = true;
  const buildReport = () => {
    const geom = dp2Mode === '0x51' ? '2560x1440' : dp2Mode === '0x53' ? '1600x900' : '1920x1080';
    return `DP-1 connected primary 3840x2160+0+0 (0x40) normal
  3840x2160 (0x41) 533.250MHz *current +preferred
        h: width  3840 start 3888 end 3920 total 4000
        v: height 2160 start 2163 end 2168 total 2222
DP-2 connected ${geom}+3840+0 (0x50) normal
  2560x1440 (0x51) 241.500MHz ${dp2Mode === '0x51' ? '*current' : ''} +preferred
        h: width  2560 start 2608 end 2640 total 2720
        v: height 1440 start 1443 end 1448 total 1481
  1600x900 (0x53) 108.000MHz ${dp2Mode === '0x53' ? '*current' : ''}
        h: width  1600 start 1624 end 1704 total 1800
        v: height  900 start  901 end  904 total 1000
  1920x1080 (0x52) 148.500MHz ${dp2Mode === '0x52' ? '*current' : ''}
        h: width  1920 start 2008 end 2052 total 2200
        v: height 1080 start 1084 end 1089 total 1125
HDMI-1 connected 1920x1080+6400+0 (0x60) normal
  1920x1080 (0x61) 148.500MHz *current +preferred
        h: width  1920 start 2008 end 2052 total 2200
        v: height 1080 start 1084 end 1089 total 1125
  1280x720 (0x62) 74.250MHz
        h: width  1280 start 1390 end 1430 total 1650
        v: height  720 start  725 end  730 total  750
`;
  };
  const setCalls: string[][] = [];
  const run = vi.fn(async (args: string[]) => {
    if (args[0] === '--current') return buildReport();
    if (args[0] === '--output') {
      setCalls.push(args);
      if (args[3] === '0x53') {
        dp2Mode = '0x53';
        h.displays[1].bounds = { x: 1920, y: 0, width: 1600, height: 900 };
      } else if (args[3] === '0x52') {
        dp2Mode = '0x52';
        h.displays[1].bounds = { x: 1920, y: 0, width: 1920, height: 1080 };
      } else if (args[3] === '0x51') {
        dp2Mode = '0x51';
        h.displays[1].bounds = { x: 1920, y: 0, width: 2560, height: 1440 };
      }
      return '';
    }
    throw new Error(`unexpected args: ${args.join(' ')}`);
  });
  h.delegate = new LinuxX11Modes(
    async () => ({ current: async () => serverAlive, environment: { DISPLAY: ':99' } }),
    run,
  );
  h.primaryId = 1;
  h.displays = [
    { id: 1, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, label: 'Main' },
    { id: 2, scaleFactor: 1, bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, label: 'Left' },
    { id: 3, scaleFactor: 1, bounds: { x: 4480, y: 0, width: 1920, height: 1080 }, label: 'Right' },
  ];
  try {
    await setDesktopDisplayMode('2', String(0x53), vi.fn());
    await setDesktopDisplayMode('2', String(0x52), vi.fn());
    await setDesktopDisplayMode('2', String(0x51), vi.fn(), true);
    expect(dp2Mode).toBe('0x51');
    expect(setCalls).toEqual([
      ['--output', 'DP-2', '--mode', '0x53'],
      ['--output', 'DP-2', '--mode', '0x52'],
      ['--output', 'DP-2', '--mode', '0x51'],
    ]);

    // Switch again, then simulate an X11 server replacement: restore must drop stale identity and fail closed.
    await setDesktopDisplayMode('2', String(0x52), vi.fn());
    serverAlive = false;
    await expect(setDesktopDisplayMode('2', String(0x51), vi.fn(), true)).rejects.toThrow(
      'DESKTOP_DISPLAY_MODES_UNAVAILABLE',
    );
    expect(setCalls).toHaveLength(4);
  } finally {
    h.displays = savedDisplays;
    h.primaryId = savedPrimary;
  }
});
