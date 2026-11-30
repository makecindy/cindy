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
  const modes = await h.modes.read(bounds);
  expect(modes.map(({ id, current }) => [id, current])).toEqual([
    ['45', true],
    ['53', false],
  ]);
  const guard = vi.fn();
  await h.modes.set(bounds, '53', guard);
  await h.modes.set({ ...bounds, width: 1024, height: 768 }, '45', guard);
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
  await expect(h.modes.read(bounds)).resolves.toEqual([]);
  await expect(h.modes.read(bounds)).resolves.toEqual([]);
  const guard = vi.fn();
  await expect(h.modes.set(bounds, '999', guard)).rejects.toThrow('DESKTOP_DISPLAY_MODE_MISSING');
  h.current.mockResolvedValueOnce(false);
  await expect(h.modes.set(bounds, '53', guard)).rejects.toThrow(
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
  const pixels = { x: 1920, y: 0, width: 3840, height: 2160 };
  expect((await h.modes.read(pixels)).map(({ width }) => width)).toEqual([3840, 2560]);
  await h.modes.set(pixels, String(0x52), vi.fn());
  expect(h.run.mock.calls.find(([args]) => args[0] === '--output')?.[0]).toEqual([
    '--output', 'DP-2', '--mode', '0x52',
  ]);
});

it('normalizes RandR positions to the top-left output like Electron does', async () => {
  const h = setup();
  h.run.mockResolvedValue(report().replace('+0+0', '+64+32'));
  expect(await h.modes.read({ x: 0, y: 0, width: 1280, height: 800 })).toHaveLength(2);
});
