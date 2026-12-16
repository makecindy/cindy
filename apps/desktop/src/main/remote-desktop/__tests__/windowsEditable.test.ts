import { expect, it, vi } from 'vitest';
import { WindowsEditableClick } from '../windowsEditable';

const events = [true, false].map((down) => ({
  kind: 'button' as const, button: 0 as const, x: 0.4, y: 0.3, down,
}));
const pixels = events.map((event) => ({ ...event, x: -839, y: 625 }));

function fixture() {
  let time = 0;
  const invoke = vi.fn(async (_binary: string, args: string[]): Promise<string> =>
    args[0] === '--editable-check' ? 'editable-v1' : 'editable');
  const report = vi.fn();
  const click = new WindowsEditableClick(async () => 'helper', invoke, () => time, report);
  return {
    invoke, click, report,
    advance: (ms: number) => { time += ms; },
    tap: () => click.record('left', events, pixels),
    read: () => click.editableAt('left', 0.4, 0.3),
    expire: () => { time += 2100; },
  };
}

it('records only bounded diagnostics and throttles each failure independently', async () => {
  const f = fixture();
  await f.click.editableAvailable();
  const fail = async (error: unknown) => {
    f.tap();
    f.invoke.mockRejectedValueOnce(error);
    expect(await f.read()).toBe(false);
  };
  const failure = (code: unknown) => Object.assign(new Error('synthetic-private'), { code });
  await fail(failure('ENOENT'));
  await fail(failure('ENOENT'));
  await fail(failure('EACCES'));
  await fail(failure('EPERM'));
  await fail(Object.assign(failure('unknown'), { syscall: 'spawn synthetic-private' }));
  await fail(failure(9));
  await fail(Object.assign(failure(null), { killed: true }));
  await fail(failure('synthetic-private'));
  f.tap();
  f.invoke.mockResolvedValueOnce('synthetic-private');
  expect(await f.read()).toBe(false);
  await fail(failure('ERR_CHILD_PROCESS_STDIO_MAXBUFFER'));
  f.advance(59_999);
  await fail(failure(9));
  expect(f.report).toHaveBeenCalledTimes(7);
  f.advance(1);
  await fail(failure(9));
  expect(f.report.mock.calls).toEqual([
    ['launch', 'NOT_FOUND'],
    ['launch', 'ACCESS_DENIED'],
    ['launch', 'START_FAILED'],
    ['query', 'UNEXPECTED_EXIT'],
    ['query', 'TIMEOUT'],
    ['query', 'NATIVE_FAILURE'],
    ['reply', 'INVALID_REPLY'],
    ['query', 'UNEXPECTED_EXIT'],
  ]);
  f.report.mockImplementationOnce(() => { throw new Error('logging failed'); });
  await fail(failure('ENOENT'));
  f.report.mockRejectedValueOnce(new Error('async logging failed'));
  await fail('synthetic-private');
  f.tap();
  expect(await f.read()).toBe(true);
});

it('keeps probes, ordinary misses, cancellation and invalidated failures silent', async () => {
  const f = fixture();
  f.invoke.mockRejectedValueOnce(new Error('probe'));
  expect(await f.click.editableAvailable()).toBe(false);
  await f.click.editableAvailable();
  f.tap();
  f.invoke.mockResolvedValueOnce('other');
  expect(await f.read()).toBe(false);
  f.tap();
  f.invoke.mockRejectedValueOnce(Object.assign(new Error(), { name: 'AbortError' }));
  expect(await f.read()).toBe(false);
  for (const invalidate of [() => f.click.reset(), f.expire, f.tap]) {
    f.tap();
    f.invoke.mockRejectedValueOnce(new Error('late'));
    const pending = f.read();
    invalidate();
    expect(await pending).toBe(false);
  }
  expect(f.report).not.toHaveBeenCalled();
});

it('coalesces checks and fails closed on incompatible, missing and failing helpers', async () => {
  const f = fixture();
  f.invoke.mockResolvedValueOnce('ready');
  const checks = Array.from({ length: 20 }, () => f.click.editableAvailable());
  expect(await Promise.all(checks)).toEqual(Array(20).fill(false));
  f.tap();
  expect(await f.read()).toBe(false);
  expect(f.invoke).toHaveBeenCalledTimes(1);
  expect(await f.click.editableAvailable()).toBe(true);
  f.invoke.mockRejectedValueOnce(new Error('timeout'));
  expect(await f.click.editableAvailable()).toBe(false);
  f.tap();
  expect(await f.read()).toBe(false);
  expect(await new WindowsEditableClick(async () => null).editableAvailable()).toBe(false);
});

it('bounds helper discovery and does not start overlapping builds or query after timeout', async () => {
  vi.useFakeTimers();
  try {
    let finish!: (binary: string) => void;
    const resolve = vi.fn(() => new Promise<string>((done) => { finish = done; }));
    const invoke = vi.fn(async () => 'editable-v1');
    const click = new WindowsEditableClick(resolve, invoke);
    const result = click.editableAvailable();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toBe(false);
    expect(await click.editableAvailable()).toBe(false);
    expect(resolve).toHaveBeenCalledTimes(1);
    finish('helper');
    await Promise.resolve();
    expect(invoke).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps split clicks over heartbeats and checks only the last delivered physical point once', async () => {
  const f = fixture();
  await f.click.editableAvailable();
  f.click.record('left', [events[0]], [pixels[0]]);
  f.click.record('left', [], []);
  f.click.record('left', [events[1]], [pixels[1]]);
  expect(await f.read()).toBe(true);
  expect(f.invoke).toHaveBeenLastCalledWith('helper', ['--editable-at', '-839', '625']);
  expect(await f.read()).toBe(false);
  expect(f.invoke).toHaveBeenCalledTimes(2);
});

it('rejects unmatched release, drag, display or coordinate substitution, expiry and reset', async () => {
  const f = fixture();
  await f.click.editableAvailable();
  f.click.record('left', [events[1]], [pixels[1]]);
  expect(await f.read()).toBe(false);
  f.click.record('left', events, [pixels[0], { ...pixels[1], y: 626 }]);
  expect(await f.read()).toBe(false);
  f.tap();
  expect(await f.click.editableAt('right', 0.4, 0.3)).toBe(false);
  f.tap();
  expect(await f.click.editableAt('left', 0.5, 0.3)).toBe(false);
  f.tap();
  f.expire();
  expect(await f.read()).toBe(false);
  f.tap();
  f.click.reset();
  expect(await f.read()).toBe(false);
  expect(f.invoke).toHaveBeenCalledTimes(1);
});

it('discards late responses across helper errors, control changes and newer input', async () => {
  const f = fixture();
  await f.click.editableAvailable();
  f.tap();
  f.invoke.mockRejectedValueOnce(new Error('timeout'));
  expect(await f.read()).toBe(false);
  f.tap();
  const old = f.read();
  f.click.reset();
  expect(await old).toBe(false);
  f.tap();
  const inFlight = f.read();
  f.tap();
  expect(await inFlight).toBe(false);
  expect(await f.read()).toBe(true);
});
