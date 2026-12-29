import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { createDesktopMenu } from '../platform/desktopMenu.js';

const resolveBundledNativePath = vi.hoisted(() => vi.fn((file: string) => file));
const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));
vi.mock('../paths.js', () => ({ resolveBundledNativePath }));

function helper() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  spawn.mockReturnValueOnce(child);
  return child;
}

afterEach(() => {
  spawn.mockReset();
  vi.useRealTimers();
});

it('hides the Windows standby icon on attachment and ignores the old menu after detaching', () => {
  const stop = vi.fn();
  const first = helper();
  const second = helper();
  const update = createDesktopMenu(stop, 'win32');
  update(null);
  expect(spawn).not.toHaveBeenCalled();
  update(0);
  update(1);
  update(1);
  update(2);
  update(3);
  expect(spawn).toHaveBeenCalledWith('cindy-remote-launcher.exe', ['--desktop-menu'], {
    stdio: 'pipe', windowsHide: true,
  });
  expect(first.stdin.read()).toEqual(Buffer.from([0, 1, 2, 3]));
  update(null);
  expect(first.stdin.writableEnded).toBe(true);
  update(3);
  expect(second.stdin.read()).toEqual(Buffer.from([3]));
  first.stdout.write('stop\n');
  first.emit('close');
  second.stdout.write('st');
  expect(stop).not.toHaveBeenCalled();
  second.stdout.write('op\n');
  second.stdout.write('stop\n');
  expect(stop).toHaveBeenCalledTimes(1);
  update(null);
});

it('backs off on unexpected exit and sends the current mode to the replacement', () => {
  vi.useFakeTimers();
  const first = helper();
  const second = helper();
  const update = createDesktopMenu(vi.fn(), 'win32');
  update(1);
  first.emit('error', new Error('unavailable'));
  first.emit('close');
  update(2);
  expect(spawn).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(10_000);
  update(2);
  expect(second.stdin.read()).toEqual(Buffer.from([2]));
  update(null);
});

it('uses the existing macOS menu without launcher arguments and leaves Linux alone', () => {
  createDesktopMenu(vi.fn(), 'linux')(0);
  expect(spawn).not.toHaveBeenCalled();
  const stop = vi.fn();
  const child = helper();
  const update = createDesktopMenu(stop, 'darwin');
  update(2);
  expect(spawn).toHaveBeenCalledWith('cindy-remote-desktop-menu', [], expect.anything());
  child.stdout.write('stop\n');
  expect(stop).toHaveBeenCalledOnce();
  update(null);
});

it('launches a Windows helper under an extended path with spaces and non-ASCII characters', () => {
  const file = 'C:\\' + '远程 目录\\'.repeat(45) + 'cindy-remote-launcher.exe';
  resolveBundledNativePath.mockReturnValueOnce(file);
  helper();
  const update = createDesktopMenu(vi.fn(), 'win32');
  update(0);
  expect(spawn).toHaveBeenCalledWith('\\\\?\\' + file, ['--desktop-menu'], expect.anything());
  update(null);
});
