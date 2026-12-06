import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
const childProcess = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: childProcess.execFile,
}));

/** In-memory sound server: wpctl node ids and PulseAudio sink names. */
function soundServer(options: { wpctl?: boolean; pactl?: boolean } = {}) {
  const state = {
    defaultId: '52',
    defaultName: 'alsa_output.usb',
    /** PipeWire node id -> node.name; a missing id means the device is unplugged. */
    nodes: new Map<string, string>([
      ['52', 'alsa_output.usb'],
      ['60', 'alsa_output.hdmi'],
    ]),
    pulseSinks: ['alsa_output.usb'],
    /** Next set-mute applies, then reports failure (e.g. killed on timeout). */
    failAfterWrite: false,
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
      if (args[0] === 'inspect') {
        const id = args[1] === '@DEFAULT_AUDIO_SINK@' ? state.defaultId : args[1];
        const name = state.nodes.get(id);
        if (!name) throw Object.assign(new Error(`Object '${id}' not found`), { code: 3 });
        return `id ${id}, type PipeWire:Interface:Node\n    alsa.card = "0"\n  * node.name = "${name}"\n`;
      }
      if (args[0] === 'get-volume') return `Volume: 0.40${state.muted.get(args[1]) ? ' [MUTED]' : ''}\n`;
      if (args[0] === 'set-mute') {
        if (!state.nodes.has(args[1])) throw new Error(`Object '${args[1]}' not found`);
        state.muted.set(args[1], args[2] === '1');
        if (state.failAfterWrite) {
          state.failAfterWrite = false;
          throw new Error('Command failed: wpctl set-mute (timeout)');
        }
        return '';
      }
    }
    if (tool === 'pactl') {
      if (options.pactl === false) throw Object.assign(new Error('spawn pactl ENOENT'), { code: 'ENOENT' });
      if (args[0] === 'get-default-sink') return `${state.defaultName}\n`;
      if (args.join(' ') === 'list short sinks')
        return state.pulseSinks.map((name, i) => `${i + 1}\t${name}\tPipeWire\tfloat32le 2ch 48000Hz\tRUNNING`).join('\n') + '\n';
      if (args[0] === 'get-sink-mute') return `Mute: ${state.muted.get(args[1]) ? 'yes' : 'no'}\n`;
      if (args[0] === 'set-sink-mute') {
        if (!state.pulseSinks.includes(args[1])) throw new Error('Failure: No such entity');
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
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
});
afterEach(async () => {
  // The tool runner is the module's only per-test state; reset it instead of reloading the module.
  (await import('../SystemAudioMuteGuard')).setLinuxAudioToolRunnerForTesting(null);
  vi.restoreAllMocks();
});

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

// Review P1: the mute reached the OS but the command reported failure (killed
// on timeout). The original state is recorded first, so restore still unmutes.
it('restores a mute that took effect even though the command reported failure', async () => {
  const server = soundServer();
  server.state.failAfterWrite = true;
  const guard = await loadGuard(server);
  await expect(guard.mute(1)).rejects.toThrow('timeout');
  expect(server.state.muted.get('52')).toBe(true);
  await guard.restore(1);
  expect(server.state.muted.get('52')).toBe(false);
  expect(guard.hasPendingOrActiveMute).toBe(false);
});

// Unit: restore() must discard an unplugged output even if there is no default
// to probe until another output is connected. Earlier coverage kept a default available.
it('forgets an unplugged output even when no default is available', async () => {
  const server = soundServer();
  const guard = await loadGuard(server);
  await guard.mute(1);
  server.state.nodes.delete('52');
  await guard.restore(1);
  expect(guard.hasPendingOrActiveMute).toBe(false);
  server.state.defaultId = '60';
  await guard.mute(2);
  expect(server.state.muted.get('60')).toBe(true);
  await guard.restore(2);
  expect(server.state.muted.get('60')).toBe(false);
});

it('treats a reused PipeWire id that now names another device as removed', async () => {
  const server = soundServer();
  const guard = await loadGuard(server);
  await guard.mute(1);
  server.state.nodes.set('52', 'bluez_output.headset');
  server.state.muted.set('52', true);
  await guard.restore(1);
  // The new device keeps its own state; the old snapshot is dropped.
  expect(server.state.calls).not.toContain('wpctl set-mute 52 0');
  expect(guard.hasPendingOrActiveMute).toBe(false);
});

// Unit: restore() must retain the snapshot when the original output's identity
// is unknown. #13884 discarded it after a timeout or an unrecognized reply.
it.each([
  {
    outcome: 'times out',
    inspect: async () => {
      throw Object.assign(new Error('wpctl inspect timed out'), { killed: true, signal: 'SIGTERM' });
    },
  },
  {
    outcome: 'returns no node name',
    inspect: async () => 'id 52, type PipeWire:Interface:Node\n',
  },
])('keeps the snapshot when inspecting the muted output $outcome', async ({ inspect }) => {
  const server = soundServer();
  const guard = await loadGuard(server);
  await guard.mute(1);
  server.state.defaultId = '60';
  server.run.mockImplementationOnce(inspect);
  await expect(guard.restore(1)).rejects.toThrow();
  expect(guard.hasPendingOrActiveMute).toBe(true);
  expect(server.state.muted.get('52')).toBe(true);
  await guard.restore(1);
  expect(server.state.muted.get('52')).toBe(false);
  expect(guard.hasPendingOrActiveMute).toBe(false);
});

it('forgets an unplugged PulseAudio sink', async () => {
  const server = soundServer({ wpctl: false });
  const guard = await loadGuard(server);
  await guard.mute(1);
  server.state.pulseSinks = [];
  await guard.restore(1);
  expect(guard.hasPendingOrActiveMute).toBe(false);
  expect(server.state.calls).not.toContain('pactl set-sink-mute alsa_output.usb 0');
});

// Production entry: the real wpctl/pactl runner used by SystemAudioMuteGuard on Linux.
// Basis: external programs run only from fixed absolute paths, never a PATH lookup.
// Gap: the runner called execFile('wpctl') / execFile('pactl') and resolved them through PATH.
// Minimal failing input: mute(1) with the default runner restored.
// Tier: unit (execFile mocked; never touches the real sound server).
it('runs wpctl and pactl only from fixed system paths', async () => {
  const module = await import('../SystemAudioMuteGuard');
  module.setLinuxAudioToolRunnerForTesting(null);
  childProcess.execFile.mockImplementation(
    (_file: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string) => void) =>
      callback(Object.assign(new Error('missing'), { code: 'ENOENT' }), ''),
  );
  await new module.SystemAudioMuteGuard().mute(1).catch(() => {});
  const files = childProcess.execFile.mock.calls.map(([file]) => file as string);
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) expect(['/usr/bin/wpctl', '/usr/bin/pactl']).toContain(file);
});
