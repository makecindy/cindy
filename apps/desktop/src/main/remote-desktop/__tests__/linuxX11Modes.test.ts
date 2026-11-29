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
