import { EventEmitter } from 'node:events';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { watchOwnerPrompt } from '../ownerPrompt';

vi.mock('../inputHost', () => ({ resolveDesktopInputBinary: vi.fn() }));
afterEach(() => vi.useRealTimers());

function fixture() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: { resume() {} },
    stdin: Object.assign(new EventEmitter(), { write: vi.fn() }),
    kill: vi.fn(),
  });
  const answers: string[] = [];
  const runtime = {
    resolveBinary: async () => '/helper',
    spawn: () => child as unknown as ChildProcessWithoutNullStreams,
  };
  const line = (text: string) => child.stdout.emit('data', Buffer.from(text));
  const start = (signal?: AbortSignal) =>
    watchOwnerPrompt(
      (answer) => answers.push(answer),
      'remove the privacy screen',
      runtime,
      signal,
    );
  return { child, answers, line, start };
}

it('reports the system answer only after the prompt is up, and never twice', async () => {
  const f = fixture();
  const starting = f.start();
  await Promise.resolve();
  f.line('verified\n');
  expect(f.answers).toEqual([]);
  await expect(starting).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  f.child.emit('close');
});

it('tells the caller the prompt is gone instead of verified when the helper ends', async () => {
  const f = fixture();
  const starting = f.start();
  await Promise.resolve();
  f.line('ready owner-');
  f.line('prompt\n');
  const prompt = await starting;
  expect(f.answers).toEqual([]);
  f.child.emit('close');
  expect(f.answers).toEqual(['unavailable']);
  await prompt.stop();
  expect(f.child.stdin.write).not.toHaveBeenCalled();
});

it.each(['unavailable', 'locked', 'something-else'])(
  'leaves the cover guarded when the system answers %s',
  async (word) => {
    const f = fixture();
    const starting = f.start();
    await Promise.resolve();
    f.line('ready owner-prompt\n');
    const prompt = await starting;
    f.line(`${word}\n`);
    expect(f.answers).toEqual(['unavailable']);
    const stopping = prompt.stop();
    f.child.emit('close');
    await stopping;
    expect(f.child.kill).not.toHaveBeenCalled();
  },
);

it('names the helper panel for the capture filter and drops the id when it closes', async () => {
  const f = fixture();
  const panels: Array<number | null> = [];
  const starting = watchOwnerPrompt(
    (answer) => f.answers.push(answer),
    'remove the privacy screen',
    {
      resolveBinary: async () => '/helper',
      spawn: () => f.child as unknown as ChildProcessWithoutNullStreams,
    },
    undefined,
    (windowId) => panels.push(windowId),
  );
  await Promise.resolve();
  f.line('panel 4242\n');
  f.line('ready owner-prompt\n');
  const prompt = await starting;
  expect(panels).toEqual([4242]);
  expect(f.answers).toEqual([]);
  f.child.emit('close');
  expect(f.answers).toEqual(['unavailable']);
  expect(panels).toEqual([4242, null]);
  await prompt.stop();
});

it('takes the prompt down through the helper and waits for the process to end', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const starting = f.start();
  await Promise.resolve();
  f.line('ready owner-prompt\n');
  const prompt = await starting;
  let closed = false;
  const stopping = prompt.stop().then(() => {
    closed = true;
  });
  expect(f.child.stdin.write).toHaveBeenCalledWith('stop\n');
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.child.kill).toHaveBeenCalledOnce();
  expect(closed).toBe(false);
  f.child.emit('close');
  await stopping;
  expect(closed).toBe(true);
  expect(f.answers).toEqual([]);
});

it('cancels a still-starting prompt through the helper, not by killing it', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const cancel = new AbortController();
  const starting = f.start(cancel.signal);
  await Promise.resolve();
  cancel.abort();
  await expect(starting).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  expect(f.child.stdin.write).toHaveBeenCalledWith('stop\n');
  expect(f.child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.child.kill).toHaveBeenCalledOnce();
  expect(f.answers).toEqual([]);
  f.child.emit('close');
});

it('releases the panel as soon as a helper confirms its own teardown', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const panels: Promise<void>[] = [];
  const starting = watchOwnerPrompt(
    () => {},
    'remove the privacy screen',
    { resolveBinary: async () => '/helper', spawn: () => f.child as unknown as ChildProcessWithoutNullStreams },
    undefined,
    undefined,
    (gone) => panels.push(gone),
  );
  await Promise.resolve();
  f.line('ready owner-prompt\n');
  const prompt = await starting;
  let released = false;
  void panels[0].then(() => { released = true; });
  const stopping = prompt.stop();
  f.line('stopped\n');
  f.child.emit('close');
  await stopping;
  await vi.advanceTimersByTimeAsync(0);
  expect(released).toBe(true);
});

it('keeps the panel blocked for the residual request after a forced kill', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const panels: Promise<void>[] = [];
  const starting = watchOwnerPrompt(
    () => {},
    'remove the privacy screen',
    { resolveBinary: async () => '/helper', spawn: () => f.child as unknown as ChildProcessWithoutNullStreams },
    undefined,
    undefined,
    (gone) => panels.push(gone),
  );
  await Promise.resolve();
  f.line('ready owner-prompt\n');
  const prompt = await starting;
  let released = false;
  void panels[0].then(() => { released = true; });
  const stopping = prompt.stop();
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.child.kill).toHaveBeenCalledOnce();
  f.child.emit('close');
  await stopping;
  await vi.advanceTimersByTimeAsync(9_999);
  expect(released).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(released).toBe(true);
});

it('keeps the panel blocked when a cancelled start had to be killed', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const panels: Promise<void>[] = [];
  const cancel = new AbortController();
  const starting = watchOwnerPrompt(
    () => {},
    'remove the privacy screen',
    { resolveBinary: async () => '/helper', spawn: () => f.child as unknown as ChildProcessWithoutNullStreams },
    cancel.signal,
    undefined,
    (gone) => panels.push(gone),
  );
  await Promise.resolve();
  cancel.abort();
  await expect(starting).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.child.kill).toHaveBeenCalledOnce();
  let released = false;
  void panels[0].then(() => { released = true; });
  f.child.emit('close');
  await vi.advanceTimersByTimeAsync(9_999);
  expect(released).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(released).toBe(true);
});

it('keeps the panel blocked when a cancelled start reported its sheet only after the abort', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const panels: Promise<void>[] = [];
  const cancel = new AbortController();
  const starting = watchOwnerPrompt(
    () => {},
    'remove the privacy screen',
    { resolveBinary: async () => '/helper', spawn: () => f.child as unknown as ChildProcessWithoutNullStreams },
    cancel.signal,
    undefined,
    (gone) => panels.push(gone),
  );
  await Promise.resolve();
  cancel.abort();
  await expect(starting).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  f.line('ready owner-prompt\n');
  let released = false;
  void panels[0].then(() => { released = true; });
  f.child.emit('close');
  expect(f.child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(9_999);
  expect(released).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(released).toBe(true);
});

it('never spawns the helper when the cover is released while the binary is still resolving', async () => {
  let releaseBinary: (binary: string) => void = () => {};
  const spawn = vi.fn();
  const runtime = {
    resolveBinary: () => new Promise<string>((resolve) => { releaseBinary = resolve; }),
    spawn,
  };
  const cancel = new AbortController();
  const starting = watchOwnerPrompt(
    () => {},
    'remove the privacy screen',
    runtime as unknown as Parameters<typeof watchOwnerPrompt>[2],
    cancel.signal,
  );
  cancel.abort();
  releaseBinary('/helper');
  await expect(starting).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  expect(spawn).not.toHaveBeenCalled();
});

it('refuses a bare ready from a helper that predates this mode', async () => {
  const f = fixture();
  const starting = f.start();
  await Promise.resolve();
  f.line('ready\n');
  await expect(starting).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  expect(f.answers).toEqual([]);
  expect(f.child.stdin.write).toHaveBeenCalledWith('stop\n');
});

it('keeps the panel blocked when a started helper exits without explaining itself', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const panels: Promise<void>[] = [];
  const starting = watchOwnerPrompt(
    (answer) => { f.answers.push(answer); },
    'remove the privacy screen',
    { resolveBinary: async () => '/helper', spawn: () => f.child as unknown as ChildProcessWithoutNullStreams },
    undefined,
    undefined,
    (gone) => panels.push(gone),
  );
  await Promise.resolve();
  f.line('ready owner-prompt\n');
  await starting;
  let released = false;
  void panels[0].then(() => { released = true; });
  f.child.emit('close');
  await vi.advanceTimersByTimeAsync(9_999);
  expect(released).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(released).toBe(true);
  expect(f.answers).toEqual(['unavailable']);
});

it('releases the panel at once when the helper answered and exited', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const panels: Promise<void>[] = [];
  const starting = watchOwnerPrompt(
    (answer) => { f.answers.push(answer); },
    'remove the privacy screen',
    { resolveBinary: async () => '/helper', spawn: () => f.child as unknown as ChildProcessWithoutNullStreams },
    undefined,
    undefined,
    (gone) => panels.push(gone),
  );
  await Promise.resolve();
  f.line('ready owner-prompt\n');
  await starting;
  let released = false;
  void panels[0].then(() => { released = true; });
  f.line('denied\n');
  f.child.emit('close');
  await vi.advanceTimersByTimeAsync(0);
  expect(released).toBe(true);
  expect(f.answers).toEqual(['denied']);
});
