import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));

/** In-memory sound server: wpctl node ids and PulseAudio sink names. */
function soundServer(options: { wpctl?: boolean; pactl?: boolean } = {}) {
  const state = {
    defaultId: '52',
    defaultName: 'alsa_output.usb',
    muted: new Map<string, boolean>([
      ['52', false],
      ['60', false],
      ['alsa_output.usb', false],
    ]),
    calls: [] as string[],
  };
  const run = vi.fn(async (tool: 'wpctl' | 'pactl', args: string[]) => {
    state.calls.push([tool, ...args].join(' '));
    if (tool === 'wpctl') {
      if (options.wpctl === false) throw Object.assign(new Error('spawn wpctl ENOENT'), { code: 'ENOENT' });
      if (args[0] === 'inspect') return `id ${state.defaultId}, type PipeWire:Interface:Node\n  * node.name = "x"\n`;
      if (args[0] === 'get-volume') return `Volume: 0.40${state.muted.get(args[1]) ? ' [MUTED]' : ''}\n`;
      if (args[0] === 'set-mute') {
        state.muted.set(args[1], args[2] === '1');
        return '';
      }
    }
    if (tool === 'pactl') {
      if (options.pactl === false) throw Object.assign(new Error('spawn pactl ENOENT'), { code: 'ENOENT' });
      if (args[0] === 'get-default-sink') return `${state.defaultName}\n`;
      if (args[0] === 'get-sink-mute') return `Mute: ${state.muted.get(args[1]) ? 'yes' : 'no'}\n`;
      if (args[0] === 'set-sink-mute') {
        state.muted.set(args[1], args[2] === '1');
        return '';
      }
    }
    throw new Error(`unexpected ${tool} ${args.join(' ')}`);
  });
  return { state, run };
}

async function loadGuard(server: ReturnType<typeof soundServer>) {
  const module = await import('../SystemAudioMuteGuard');
  module.setLinuxAudioToolRunnerForTesting(server.run);
  return new module.SystemAudioMuteGuard();
}

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
});
afterEach(() => vi.restoreAllMocks());

it('mutes the PipeWire default output while dictating and unmutes it afterwards', async () => {
  const server = soundServer();
  const guard = await loadGuard(server);
  await guard.mute(1);
  expect(server.state.muted.get('52')).toBe(true);
  await guard.restore(1);
  expect(server.state.muted.get('52')).toBe(false);
  expect(guard.hasPendingOrActiveMute).toBe(false);
});

it('restores the output it muted even after the default output changes', async () => {
  const server = soundServer();
  const guard = await loadGuard(server);
  await guard.mute(1);
  server.state.defaultId = '60';
  await guard.restore(1);
  expect(server.state.muted.get('52')).toBe(false);
  expect(server.state.calls.filter((call) => call.startsWith('wpctl set-mute'))).toEqual([
    'wpctl set-mute 52 1',
    'wpctl set-mute 52 0',
  ]);
});

it('leaves an output the user had already muted muted', async () => {
  const server = soundServer();
  server.state.muted.set('52', true);
  const guard = await loadGuard(server);
  await guard.mute(1);
  await guard.restore(1);
  expect(server.state.muted.get('52')).toBe(true);
  // Restoring writes back the original state: never an unmute.
  expect(server.state.calls).not.toContain('wpctl set-mute 52 0');
});

it('keeps audio muted until the last overlapping recording ends', async () => {
  const server = soundServer();
  const guard = await loadGuard(server);
  await guard.mute(1);
  await guard.mute(2);
  await guard.restore(1);
  expect(server.state.muted.get('52')).toBe(true);
  await guard.restore(2);
  expect(server.state.muted.get('52')).toBe(false);
});

it('falls back to PulseAudio when wpctl is not installed', async () => {
  const server = soundServer({ wpctl: false });
  const guard = await loadGuard(server);
  await guard.mute(1);
  expect(server.state.muted.get('alsa_output.usb')).toBe(true);
  await guard.restore(1);
  expect(server.state.muted.get('alsa_output.usb')).toBe(false);
});

it('reports a missing sound server instead of pretending to mute', async () => {
  const server = soundServer({ wpctl: false, pactl: false });
  const guard = await loadGuard(server);
  await expect(guard.mute(1)).rejects.toThrow('SYSTEM_AUDIO_UNAVAILABLE');
  await guard.restore(1);
  expect(guard.hasPendingOrActiveMute).toBe(false);
});
