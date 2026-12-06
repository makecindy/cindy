import { expect, it, vi } from 'vitest';
import { LinuxX11Modes } from '../linuxX11Modes';

const bounds = { x: 0, y: 0, width: 1280, height: 800 };
const report = (
  current = '720',
  name = 'DP-1',
) => `${name} connected primary ${current === '720' ? '1280x800' : '1024x768'}+0+0 (0x31) normal
  1280x800 (0x2d) 83.500MHz ${current === '720' ? '*current' : ''} +preferred
        h: width  1280 start 1352 end 1480 total 1680
        v: height  800 start  803 end  809 total  831
  1024x768 (0x35) 65.000MHz ${current === '480' ? '*current' : ''}
        h: width  1024 start 1048 end 1184 total 1344
        v: height  768 start  771 end  777 total  806
`;

function setup() {
  const current = vi.fn(async () => true);
  const env = { DISPLAY: ':144' };
  const pin = vi.fn(async () => ({ current, environment: env }));
  const run = vi.fn<(args: string[], environment: NodeJS.ProcessEnv) => Promise<string>>();
  return { current, env, run, modes: new LinuxX11Modes(pin, run) };
}

it('lists two RandR modes, switches and restores only enumerated IDs', async () => {
  const h = setup();
  h.run
    .mockResolvedValueOnce(report())
    .mockResolvedValueOnce(report())
    .mockResolvedValueOnce('')
    .mockResolvedValueOnce(report('480'))
    .mockResolvedValueOnce(report('480'))
    .mockResolvedValueOnce('')
    .mockResolvedValueOnce(report());
  const modes = await h.modes.read({ bounds, space: 'normalized' });
  expect(modes.map(({ id, current }) => [id, current])).toEqual([
    ['45', true],
    ['53', false],
  ]);
  const guard = vi.fn();
  await h.modes.set({ bounds, space: 'normalized' }, '53', guard);
  await h.modes.set({ bounds: { ...bounds, width: 1024, height: 768 }, space: 'normalized' }, '45', guard);
  expect(h.run.mock.calls.filter(([args]) => args[0] === '--output')).toEqual([
    [['--output', 'DP-1', '--mode', '0x35'], h.env],
    [['--output', 'DP-1', '--mode', '0x2d'], h.env],
  ]);
  expect(guard).toHaveBeenCalledTimes(2);
});

it('hides single-mode and duplicate-geometry outputs and refuses invalid or stale selection', async () => {
  const h = setup();
  h.run
    .mockResolvedValueOnce(report().split('  1024x768')[0])
    .mockResolvedValueOnce(report() + report('720', 'DP-2'))
    .mockResolvedValue(report());
  await expect(h.modes.read({ bounds, space: 'normalized' })).resolves.toEqual([]);
  await expect(h.modes.read({ bounds, space: 'normalized' })).resolves.toEqual([]);
  const guard = vi.fn();
  await expect(h.modes.set({ bounds, space: 'normalized' }, '999', guard)).rejects.toThrow('DESKTOP_DISPLAY_MODE_MISSING');
  h.current.mockResolvedValueOnce(false);
  await expect(h.modes.set({ bounds, space: 'normalized' }, '53', guard)).rejects.toThrow(
    'DESKTOP_DISPLAY_MODES_UNAVAILABLE',
  );
  expect(guard).not.toHaveBeenCalled();
  expect(h.run.mock.calls.every(([args]) => args[0] === '--current')).toBe(true);
});

// Review P1: Electron bounds are divided by scaleFactor, RandR reports pixels.
// A 3840x2160 output at 200% must still be found and switched.
it('matches a scaled output through its X11 pixel bounds next to another monitor', async () => {
  const h = setup();
  const scaled = (current: string) => `HDMI-1 connected 1920x1080+0+0 (0x40) normal
  1920x1080 (0x41) 148.500MHz *current +preferred
        h: width  1920 start 2008 end 2052 total 2200
        v: height 1080 start 1084 end 1089 total 1125
DP-2 connected primary ${current === 'native' ? '3840x2160' : '2560x1440'}+1920+0 (0x50) normal
  3840x2160 (0x51) 533.250MHz ${current === 'native' ? '*current' : ''} +preferred
        h: width  3840 start 3888 end 3920 total 4000
        v: height 2160 start 2163 end 2168 total 2222
  2560x1440 (0x52) 241.500MHz ${current === 'native' ? '' : '*current'}
        h: width  2560 start 2608 end 2640 total 2720
        v: height 1440 start 1443 end 1448 total 1481
`;
  h.run
    .mockResolvedValueOnce(scaled('native'))
    .mockResolvedValueOnce(scaled('native'))
    .mockResolvedValueOnce('')
    .mockResolvedValueOnce(scaled('qhd'));
  // x11PhysicalBounds of a 1920x1080 DIP display at 200%, right of HDMI-1.
  const target = { bounds: { x: 1920, y: 0, width: 3840, height: 2160 }, space: 'absolute' as const };
  expect((await h.modes.read(target)).map(({ width }) => width)).toEqual([3840, 2560]);
  await h.modes.set(target, String(0x52), vi.fn());
  expect(h.run.mock.calls.find(([args]) => args[0] === '--output')?.[0]).toEqual([
    '--output', 'DP-2', '--mode', '0x52',
  ]);
});

it('normalizes RandR positions to the top-left output only when requested in normalized space', async () => {
  const h = setup();
  h.run.mockResolvedValue(report().replace('+0+0', '+64+32'));
  expect(
    await h.modes.read({ bounds: { x: 0, y: 0, width: 1280, height: 800 }, space: 'normalized' }),
  ).toHaveLength(2);
  expect(
    await h.modes.read({ bounds: { x: 64, y: 32, width: 1280, height: 800 }, space: 'absolute' }),
  ).toHaveLength(2);
  expect(
    await h.modes.read({ bounds: { x: 0, y: 0, width: 1280, height: 800 }, space: 'absolute' }),
  ).toEqual([]);
});

// Review P2 (#14379) Codex counterexample: two 1920x1080 outputs at x=1920 (DP-1)
// and x=3840 (DP-2). Normalized bounds {x:1920,y:0,1920x1080} refer to DP-2, NOT DP-1;
// matching absolute before normalized previously mutated the wrong monitor.
// Tier: unit.
it('uses explicit coordinate space so offset dual monitors never switch the wrong output', async () => {
  const h = setup();
  const dualOffset = (dp2Current = 'fhd') => `DP-1 connected 1920x1080+1920+0 (0x40) normal
  1920x1080 (0x41) 148.500MHz *current +preferred
        h: width  1920 start 2008 end 2052 total 2200
        v: height 1080 start 1084 end 1089 total 1125
  1280x720 (0x42) 74.250MHz
        h: width  1280 start 1390 end 1430 total 1650
        v: height  720 start  725 end  730 total  750
DP-2 connected 1920x1080+3840+0 (0x50) normal
  1920x1080 (0x51) 148.500MHz ${dp2Current === 'fhd' ? '*current' : ''} +preferred
        h: width  1920 start 2008 end 2052 total 2200
        v: height 1080 start 1084 end 1089 total 1125
  1600x900 (0x52) 108.000MHz ${dp2Current === 'hd+' ? '*current' : ''}
        h: width  1600 start 1624 end 1704 total 1800
        v: height  900 start  901 end  904 total 1000
`;
  h.run
    .mockResolvedValueOnce(dualOffset('fhd'))
    .mockResolvedValueOnce(dualOffset('fhd'))
    .mockResolvedValueOnce(dualOffset('fhd'))
    .mockResolvedValueOnce('')
    .mockResolvedValueOnce(dualOffset('hd+'));

  const sharedRect = { x: 1920, y: 0, width: 1920, height: 1080 };
  // Normalized x=1920 is DP-2 (3840 - 1920 = 1920), whose secondary mode is 1600x900 (0x52).
  expect(
    (await h.modes.read({ bounds: sharedRect, space: 'normalized' })).map(({ width }) => width),
  ).toEqual([1920, 1600]);
  // Absolute x=1920 is DP-1, whose secondary mode is 1280x720 (0x42).
  expect(
    (await h.modes.read({ bounds: sharedRect, space: 'absolute' })).map(({ width }) => width),
  ).toEqual([1920, 1280]);

  await h.modes.set({ bounds: sharedRect, space: 'normalized' }, String(0x52), vi.fn());
  expect(h.run.mock.calls.find(([args]) => args[0] === '--output')?.[0]).toEqual([
    '--output',
    'DP-2',
    '--mode',
    '0x52',
  ]);
});

// 依据：B9 混合 DPI 多屏需要直接读取 RandR 物理像素矩形（含 primary 与旋转输出），同时模式切换仍只允许 normal 输出。
// 覆盖缺口：已有单测仅测 read/set，未覆盖 readOutputs 枚举与旋转输出解析。最小失败输入：包含 primary 与 left 旋转输出的 xrandr 报告。
// tier: unit。
it('reads active RandR output physical bounds including primary and rotated outputs while keeping mode switches on normal outputs only', async () => {
  const h = setup();
  const multi = `HDMI-1 connected 1920x1080+0+0 (0x40) normal (normal left inverted right)
  1920x1080 (0x41) 148.500MHz *current +preferred
        h: width  1920 start 2008 end 2052 total 2200
        v: height 1080 start 1084 end 1089 total 1125
DP-1 connected primary 1080x1920+1920+0 (0x50) left (normal left inverted right)
  1920x1080 (0x51) 148.500MHz *current +preferred
        h: width  1920 start 2008 end 2052 total 2200
        v: height 1080 start 1084 end 1089 total 1125
  1280x720 (0x52) 74.250MHz
        h: width  1280 start 1390 end 1430 total 1650
        v: height  720 start  725 end  730 total  750
DP-2 disconnected (normal left inverted right)
`;
  h.run.mockResolvedValue(multi);
  await expect(h.modes.readOutputs()).resolves.toEqual([
    { name: 'HDMI-1', primary: false, normal: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { name: 'DP-1', primary: true, normal: false, bounds: { x: 1920, y: 0, width: 1080, height: 1920 } },
  ]);
  await expect(
    h.modes.read({ bounds: { x: 1920, y: 0, width: 1080, height: 1920 }, space: 'absolute' }),
  ).resolves.toEqual([]);
});

// 依据：Codex P2 (#14379) — LinuxX11Modes 需要支持在切换写入前回报已解析的输出名与原模式，
// 并在恢复时通过 setOutput 按接口名直接切回，不因其他屏几何重叠而拒绝，同时对旋转/断开/缺失模式 fail-closed。
// 覆盖缺口：已有单测仅覆盖按矩形匹配的 set，未覆盖 onBeforeWrite 时机与 setOutput 边界。
// 最小失败输入：beforeChange 抛错时不应触发 onBeforeWrite；正常切换后 setOutput 可在两块非主屏同尺寸时直接恢复。
// tier: unit。
it('reports resolved output identity before writing and restores directly by output name while rejecting rotated or missing outputs', async () => {
  const h = setup();
  let mode: '0x51' | '0x52' = '0x51';
  const report3 = () => `DP-2 connected ${mode === '0x51' ? '2560x1440' : '1920x1080'}+3840+0 (0x50) normal
  2560x1440 (0x51) 241.500MHz ${mode === '0x51' ? '*current' : ''} +preferred
        h: width  2560 start 2608 end 2640 total 2720
        v: height 1440 start 1443 end 1448 total 1481
  1920x1080 (0x52) 148.500MHz ${mode === '0x52' ? '*current' : ''}
        h: width  1920 start 2008 end 2052 total 2200
        v: height 1080 start 1084 end 1089 total 1125
DP-3 connected 1080x1920+0+0 (0x60) left
  1920x1080 (0x61) 148.500MHz *current +preferred
        h: width  1920 start 2008 end 2052 total 2200
        v: height 1080 start 1084 end 1089 total 1125
  1280x720 (0x62) 74.250MHz
        h: width  1280 start 1390 end 1430 total 1650
        v: height  720 start  725 end  730 total  750
`;
  const order: string[] = [];
  h.run.mockImplementation(async (args) => {
    if (args[0] === '--current') return report3();
    order.push(`xrandr:${args[1]}:${args[3]}`);
    if (args[1] === 'DP-2' && args[3] === '0x52') mode = '0x52';
    if (args[1] === 'DP-2' && args[3] === '0x51') mode = '0x51';
    return '';
  });

  const abortedResolve = vi.fn();
  await expect(
    h.modes.set(
      { bounds: { x: 3840, y: 0, width: 2560, height: 1440 }, space: 'absolute' },
      String(0x52),
      () => {
        throw new Error('DESKTOP_LEASE_EXPIRED');
      },
      abortedResolve,
    ),
  ).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(abortedResolve).not.toHaveBeenCalled();

  let captured: { outputName: string; originalModeId: string } | undefined;
  await h.modes.set(
    { bounds: { x: 3840, y: 0, width: 2560, height: 1440 }, space: 'absolute' },
    String(0x52),
    () => order.push('guard:switch'),
    (resolved) => {
      order.push(`resolved:${resolved.outputName}:${resolved.originalModeId}`);
      captured = { outputName: resolved.outputName, originalModeId: resolved.originalModeId };
    },
  );
  expect(captured).toEqual({ outputName: 'DP-2', originalModeId: String(0x51) });
  expect(order).toEqual(['guard:switch', `resolved:DP-2:${0x51}`, 'xrandr:DP-2:0x52']);

  await h.modes.setOutput('DP-2', String(0x51), () => order.push('guard:restore'));
  expect(mode).toBe('0x51');
  expect(order.slice(-2)).toEqual(['guard:restore', 'xrandr:DP-2:0x51']);

  await expect(h.modes.setOutput('DP-3', String(0x62), vi.fn())).rejects.toThrow(
    'DESKTOP_DISPLAY_MODE_MISSING',
  );
  await expect(h.modes.setOutput('HDMI-9', String(0x51), vi.fn())).rejects.toThrow(
    'DESKTOP_DISPLAY_MODE_MISSING',
  );
});
