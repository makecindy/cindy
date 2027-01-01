import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  exec: vi.fn(),
  unlocked: vi.fn(),
  spawn: vi.fn(),
  warn: vi.fn(),
  gnomeReady: false,
  gnomeRead: vi.fn(),
  gnomeWrite: vi.fn(),
  gnomeStop: vi.fn(),
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn: h.warn }) }));
vi.mock('../linuxX11Clipboard', () => ({ isX11Clipboard: () => false }));
vi.mock('../linuxGnomeClipboard', () => ({
  gnomeClipboardReady: () => h.gnomeReady,
  readGnomeClipboardSnapshot: h.gnomeRead,
  writeGnomeClipboard: h.gnomeWrite,
  stopGnomeClipboard: h.gnomeStop,
}));
vi.mock('../linuxSessionLock', () => ({ isLinuxDesktopUnlocked: h.unlocked }));
vi.mock('electron', () => ({ app: { isPackaged: true } }));
vi.mock('node:child_process', () => ({ execFile: vi.fn(), spawn: h.spawn }));
vi.mock('node:util', () => ({ promisify: () => h.exec }));
vi.mock('node:fs', () => ({ accessSync: vi.fn(), constants: { X_OK: 1 } }));
import {
  readLinuxClipboardSnapshot,
  releaseLinuxClipboard,
  stopLinuxClipboardWriter,
  supportsLinuxClipboard,
  writeLinuxClipboard,
} from '../linuxClipboardNative';
it.each([
  [6016, 3384, true],
  [6000, 4000, true],
  [6001, 4000, false],
] as const)('applies Desktop image bounds to Linux %s x %s', async (width, height, accepted) => {
  const png = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  h.exec.mockImplementation(async (_tool, args: string[]) => ({
    stdout: args.includes('--list-types') ? Buffer.from('image/png\n') : png,
  }));
  if (accepted)
    expect((await readLinuxClipboardSnapshot()).content.png).toBe(png.toString('base64'));
  else await expect(readLinuxClipboardSnapshot()).rejects.toThrow('CLIPBOARD_TOO_LONG');
});
it('reports a Linux read buffer limit as size, not clipboard access failure', async () => {
  h.exec.mockRejectedValue({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
  await expect(readLinuxClipboardSnapshot()).rejects.toThrow('CLIPBOARD_TOO_LONG');
});
beforeEach(() => {
  h.exec.mockReset();
  h.spawn.mockReset();
  h.warn.mockReset();
  h.unlocked.mockReset().mockResolvedValue(true);
  h.gnomeReady = false;
  h.gnomeRead.mockReset();
  h.gnomeWrite.mockReset();
  h.gnomeStop.mockReset();
  vi.stubGlobal('process', { ...process, platform: 'linux', resourcesPath: '/runtime' });
  vi.stubEnv('HYPRLAND_INSTANCE_SIGNATURE', 'test');
});
it('refuses clipboard writes while locked without starting an owner', async () => {
  h.unlocked.mockResolvedValue(false);
  await expect(writeLinuxClipboard({ text: 'private' }, () => true)).rejects.toThrow(
    'DESKTOP_CLIPBOARD_UNAVAILABLE',
  );
  expect(h.spawn).not.toHaveBeenCalled();
});
it('kills the new clipboard owner if the compositor locks during its handshake', async () => {
  const stdout = new EventEmitter();
  const kill = vi.fn();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: { resume: vi.fn() },
    stdin: {
      on: vi.fn(),
      write: vi.fn(() => {
        h.unlocked.mockResolvedValue(false);
        stdout.emit('data', Buffer.from('ready\n'));
      }),
    },
    kill,
  });
  h.spawn.mockReturnValue(child);
  await expect(writeLinuxClipboard({ text: 'private' }, () => true)).rejects.toThrow(
    'DESKTOP_CLIPBOARD_UNAVAILABLE',
  );
  expect(kill).toHaveBeenCalledOnce();
});
it('lets a local copy write and read back without the remote lock probe', async () => {
  h.unlocked.mockResolvedValue(false);
  const stdout = new EventEmitter();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: { resume: vi.fn() },
    stdin: { on: vi.fn(), write: vi.fn(() => stdout.emit('data', Buffer.from('ready\n'))) },
    kill: vi.fn(),
  });
  h.spawn.mockReturnValue(child);
  await writeLinuxClipboard({ text: 'link' }, () => true, { checkLock: false });
  h.exec.mockImplementation(async (_tool, args: string[]) => ({
    stdout: Buffer.from(args.includes('--list-types') ? 'text/plain\n' : 'link'),
  }));
  expect((await readLinuxClipboardSnapshot(false, { checkLock: false })).content).toEqual({
    text: 'link',
  });
  expect(h.unlocked).not.toHaveBeenCalled();
});
it('releases only content Cindy still owns', async () => {
  const own = async () => {
    const stdout = new EventEmitter();
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stderr: { resume: vi.fn() },
      stdin: { on: vi.fn(), write: vi.fn(() => stdout.emit('data', Buffer.from('ready\n'))) },
      kill: vi.fn(),
    });
    child.kill.mockImplementation(() => child.emit('exit'));
    h.spawn.mockReturnValue(child);
    await writeLinuxClipboard({ text: 'synced' }, () => true);
    return child;
  };
  const replaced = await own();
  replaced.emit('exit');
  await expect(releaseLinuxClipboard()).resolves.toBe(false);
  expect(replaced.kill).not.toHaveBeenCalled();
  const current = await own();
  await expect(releaseLinuxClipboard()).resolves.toBe(true);
  expect(current.kill).toHaveBeenCalledOnce();
  await expect(releaseLinuxClipboard()).resolves.toBe(false);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
it.each([false, true])('refuses clipboard reads when locked (primary=%s)', async (primary) => {
  h.unlocked.mockResolvedValue(false);
  await expect(readLinuxClipboardSnapshot(primary)).rejects.toThrow(
    'DESKTOP_CLIPBOARD_UNAVAILABLE',
  );
  expect(h.exec).not.toHaveBeenCalled();
});
it('discards clipboard content if the compositor locks during a native read', async () => {
  h.exec.mockImplementation(async () => {
    h.unlocked.mockResolvedValue(false);
    return { stdout: Buffer.from('private text') };
  });
  await expect(readLinuxClipboardSnapshot()).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
});
it('reads all offered portable text alternatives while Cindy is unfocused', async () => {
  h.exec.mockImplementation(async (_tool, args: string[]) => ({
    stdout: Buffer.from(
      args.includes('--list-types')
        ? 'text/plain;charset=utf-8\ntext/html\ntext/rtf\n'
        : args.at(-1) === 'text/html'
          ? '<b>Hello</b>'
          : args.at(-1) === 'text/rtf'
            ? '{\\rtf1 Hello}'
            : 'Hello',
    ),
  }));
  expect((await readLinuxClipboardSnapshot()).content).toEqual({
    text: 'Hello',
    html: '<b>Hello</b>',
    rtf: '{\\rtf1 Hello}',
  });
});
it('does not read file-manager paths disguised as text or HTML', async () => {
  h.exec.mockResolvedValue({ stdout: Buffer.from('text/uri-list\ntext/plain\ntext/html\n') });
  expect((await readLinuxClipboardSnapshot()).content).toEqual({});
  expect(h.exec).toHaveBeenCalledOnce();
});
it('does not leak native clipboard diagnostics or confuse refusal with empty selection', async () => {
  h.exec.mockRejectedValue({
    stderr: Buffer.from('secret clipboard diagnostics'),
    stdout: Buffer.from('private text'),
  });
  await expect(readLinuxClipboardSnapshot()).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
  h.exec.mockRejectedValue({ stderr: Buffer.from('Nothing is copied') });
  expect((await readLinuxClipboardSnapshot()).content).toEqual({});
});
it('routes GNOME Wayland clipboard reads, writes and cleanup to the GNOME backend', async () => {
  vi.stubEnv('HYPRLAND_INSTANCE_SIGNATURE', '');
  h.gnomeReady = true;
  h.gnomeRead.mockResolvedValue({ formats: ['text/plain'], content: { text: '来自 GNOME' } });
  h.gnomeWrite.mockResolvedValue(undefined);
  expect(supportsLinuxClipboard()).toBe(true);
  expect((await readLinuxClipboardSnapshot()).content).toEqual({ text: '来自 GNOME' });
  await writeLinuxClipboard({ text: '写入 GNOME' }, () => true);
  expect(h.gnomeWrite).toHaveBeenCalledWith({ text: '写入 GNOME' }, expect.any(Function));
  stopLinuxClipboardWriter();
  expect(h.gnomeStop).toHaveBeenCalledOnce();
  expect(h.exec).not.toHaveBeenCalled();
  expect(h.spawn).not.toHaveBeenCalled();
});
it('attaches allowlisted failure reasons when the Wayland data-control writer fails without leaking raw stderr', async () => {
  const { spawnWaylandDataControlWriter, getWaylandDataControlErrorReason } = await import(
    '../linuxWaylandDataControl'
  );
  const stderr = new EventEmitter();
  const stdout = new EventEmitter();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: Object.assign(stderr, { resume: vi.fn() }),
    stdin: {
      on: vi.fn(),
      write: vi.fn(() => {
        stderr.emit('data', Buffer.from('protocol_unavailable\n'));
        child.emit('exit', 1, null);
      }),
    },
    kill: vi.fn(),
  });
  h.spawn.mockReturnValueOnce(child);
  const protocolError = await spawnWaylandDataControlWriter('/bin/writer', { text: 'secret' }).catch(
    (err: unknown) => err,
  );
  expect(protocolError).toBeInstanceOf(Error);
  expect((protocolError as Error).message).toBe('DESKTOP_CLIPBOARD_WRITE_FAILED');
  expect(getWaylandDataControlErrorReason(protocolError)).toBe('protocol_unavailable');

  const stderrSecret = new EventEmitter();
  const child2 = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: Object.assign(stderrSecret, { resume: vi.fn() }),
    stdin: {
      on: vi.fn(),
      write: vi.fn(() => {
        stderrSecret.emit('data', Buffer.from('some secret clipboard text'));
        child2.emit('exit', 1, null);
      }),
    },
    kill: vi.fn(),
  });
  h.spawn.mockReturnValueOnce(child2);
  const genericError = await spawnWaylandDataControlWriter('/bin/writer', { text: 'secret' }).catch(
    (err: unknown) => err,
  );
  expect((genericError as Error).message).toBe('DESKTOP_CLIPBOARD_WRITE_FAILED');
  expect(getWaylandDataControlErrorReason(genericError)).toBe('exited');

  const childEnoent = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: Object.assign(new EventEmitter(), { resume: vi.fn() }),
    stdin: {
      on: vi.fn(),
      write: vi.fn(() => {
        childEnoent.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
      }),
    },
    kill: vi.fn(),
  });
  h.spawn.mockReturnValueOnce(childEnoent);
  const missingError = await spawnWaylandDataControlWriter('/bin/missing', { text: 'secret' }).catch(
    (err: unknown) => err,
  );
  expect(getWaylandDataControlErrorReason(missingError)).toBe('binary_missing');

  vi.useFakeTimers();
  try {
    const childTimeout = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: Object.assign(new EventEmitter(), { resume: vi.fn() }),
      stdin: { on: vi.fn(), write: vi.fn() },
      kill: vi.fn(),
    });
    h.spawn.mockReturnValueOnce(childTimeout);
    const pending = spawnWaylandDataControlWriter('/bin/hang', { text: 'secret' }).catch(
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(5000);
    const timeoutError = await pending;
    expect(getWaylandDataControlErrorReason(timeoutError)).toBe('timeout');
    expect(childTimeout.kill).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
it('writes text via /usr/bin/wl-copy stdin without argv exposure and enforces exit and timeout checks', async () => {
  const { writeWlCopyText, WL_COPY_EXECUTABLE } = await import('../linuxWaylandDataControl');
  const endSpy = vi.fn();
  const okChild = Object.assign(new EventEmitter(), {
    stdin: {
      on: vi.fn(),
      end: vi.fn((text: string, encoding: string) => {
        endSpy(text, encoding);
        okChild.emit('exit', 0, null);
      }),
    },
    kill: vi.fn(),
  });
  h.spawn.mockReturnValueOnce(okChild);
  await writeWlCopyText('-secret text');
  expect(h.spawn).toHaveBeenLastCalledWith(
    WL_COPY_EXECUTABLE,
    ['--type', 'text/plain;charset=utf-8'],
    { stdio: ['pipe', 'ignore', 'ignore'] },
  );
  expect(endSpy).toHaveBeenCalledWith('-secret text', 'utf8');

  const failChild = Object.assign(new EventEmitter(), {
    stdin: {
      on: vi.fn(),
      end: vi.fn(() => {
        failChild.emit('exit', 1, null);
      }),
    },
    kill: vi.fn(),
  });
  h.spawn.mockReturnValueOnce(failChild);
  await expect(writeWlCopyText('fail')).rejects.toThrow('WL_COPY_FAILED');

  vi.useFakeTimers();
  try {
    const hangChild = Object.assign(new EventEmitter(), {
      stdin: { on: vi.fn(), end: vi.fn() },
      kill: vi.fn(),
    });
    h.spawn.mockReturnValueOnce(hangChild);
    const pending = writeWlCopyText('hang').catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(2000);
    const err = await pending;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('WL_COPY_TIMEOUT');
    expect(hangChild.kill).toHaveBeenCalledWith('SIGKILL');
  } finally {
    vi.useRealTimers();
  }
});
function createReadyWriterChild() {
  const stdout = new EventEmitter();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: { resume: vi.fn() },
    stdin: {
      on: vi.fn(),
      write: vi.fn(() => stdout.emit('data', Buffer.from('ready\n'))),
    },
    kill: vi.fn(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  });
  return child;
}
it('does not hang releaseLinuxClipboard when a writer exits during the second lock check', async () => {
  vi.useFakeTimers();
  try {
    const previous = createReadyWriterChild();
    h.spawn.mockReturnValueOnce(previous);
    await writeLinuxClipboard({ text: 'old' }, () => true);

    let markSecondLockStarted!: () => void;
    const secondLockStarted = new Promise<void>((resolve) => {
      markSecondLockStarted = resolve;
    });
    let resolveSecondLock!: (unlocked: boolean) => void;
    h.unlocked.mockResolvedValueOnce(true).mockImplementationOnce(() => {
      markSecondLockStarted();
      return new Promise<boolean>((resolve) => {
        resolveSecondLock = resolve;
      });
    });

    const exitedChild = createReadyWriterChild();
    h.spawn.mockReturnValueOnce(exitedChild);
    const writing = writeLinuxClipboard({ text: 'new' }, () => true);
    await secondLockStarted;
    exitedChild.exitCode = 0;
    exitedChild.emit('exit', 0, null);
    resolveSecondLock(true);
    await writing;

    expect(previous.kill).toHaveBeenCalledOnce();
    let settled = false;
    const releasing = releaseLinuxClipboard().then((value) => {
      settled = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(settled).toBe(true);
    await expect(releasing).resolves.toBe(false);
    expect(exitedChild.kill).not.toHaveBeenCalled();
  } finally {
    stopLinuxClipboardWriter();
    vi.useRealTimers();
  }
});
it('clears the tracked writer and returns false when releaseLinuxClipboard sees an exited process', async () => {
  const child = createReadyWriterChild();
  h.spawn.mockReturnValueOnce(child);
  await writeLinuxClipboard({ text: 'stale' }, () => true);
  child.exitCode = 0;
  await expect(releaseLinuxClipboard()).resolves.toBe(false);
  expect(child.kill).not.toHaveBeenCalled();
  await expect(releaseLinuxClipboard()).resolves.toBe(false);
});
it('escalates releaseLinuxClipboard to SIGKILL and settles false when a writer never exits', async () => {
  vi.useFakeTimers();
  try {
    const stuck = createReadyWriterChild();
    h.spawn.mockReturnValueOnce(stuck);
    await writeLinuxClipboard({ text: 'stuck' }, () => true);

    let settled = false;
    const releasing = releaseLinuxClipboard().then((value) => {
      settled = true;
      return value;
    });
    expect(stuck.kill).toHaveBeenCalledExactlyOnceWith();
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    expect(stuck.kill).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(stuck.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(500);
    expect(settled).toBe(true);
    await expect(releasing).resolves.toBe(false);
    expect(stuck.listenerCount('exit')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    await expect(releaseLinuxClipboard()).resolves.toBe(false);
    expect(stuck.kill).toHaveBeenCalledTimes(2);
  } finally {
    stopLinuxClipboardWriter();
    vi.useRealTimers();
  }
});
it('returns true when an unresponsive writer exits after SIGKILL escalation', async () => {
  vi.useFakeTimers();
  try {
    const stubborn = createReadyWriterChild();
    stubborn.kill.mockImplementation((signal?: NodeJS.Signals | number) => {
      if (signal === 'SIGKILL') {
        stubborn.signalCode = 'SIGKILL';
        stubborn.emit('exit', null, 'SIGKILL');
      }
      return true;
    });
    h.spawn.mockReturnValueOnce(stubborn);
    await writeLinuxClipboard({ text: 'stubborn' }, () => true);

    const releasing = releaseLinuxClipboard();
    expect(stubborn.kill).toHaveBeenCalledExactlyOnceWith();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(releasing).resolves.toBe(true);
    expect(stubborn.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
    expect(stubborn.listenerCount('exit')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    stopLinuxClipboardWriter();
    vi.useRealTimers();
  }
});
it('releases a held writer cleanly and allows subsequent writes', async () => {
  const first = createReadyWriterChild();
  first.kill.mockImplementation(() => {
    first.signalCode = 'SIGTERM';
    first.emit('exit', null, 'SIGTERM');
    return true;
  });
  h.spawn.mockReturnValueOnce(first);
  await writeLinuxClipboard({ text: 'first' }, () => true);
  await expect(releaseLinuxClipboard()).resolves.toBe(true);
  expect(first.kill).toHaveBeenCalledOnce();

  const second = createReadyWriterChild();
  second.kill.mockImplementation(() => {
    second.signalCode = 'SIGTERM';
    second.emit('exit', null, 'SIGTERM');
    return true;
  });
  h.spawn.mockReturnValueOnce(second);
  await writeLinuxClipboard({ text: 'second' }, () => true);
  await expect(releaseLinuxClipboard()).resolves.toBe(true);
  expect(second.kill).toHaveBeenCalledOnce();
});
it('logs a throttled controlled warning without clipboard content when releaseLinuxClipboard fails to confirm exit', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
  try {
    const failRelease = async (error: unknown) => {
      const child = createReadyWriterChild();
      child.kill.mockImplementation(() => {
        throw error;
      });
      h.spawn.mockReturnValueOnce(child);
      await writeLinuxClipboard({ text: 'private-clipboard-body' }, () => true);
      const releasing = releaseLinuxClipboard();
      await vi.advanceTimersByTimeAsync(1500);
      await expect(releasing).resolves.toBe(false);
    };

    const eperm = Object.assign(new Error('raw-secret-error-detail'), { code: 'EPERM' });
    await failRelease(eperm);
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect(h.warn).toHaveBeenLastCalledWith('Hyprland clipboard writer release unconfirmed', {
      operation: 'releaseLinuxClipboard',
      stage: 'sigkill',
      code: 'EPERM',
    });

    await failRelease(eperm);
    expect(h.warn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    await failRelease(eperm);
    expect(h.warn).toHaveBeenCalledTimes(2);

    const unknownError = Object.assign(new Error('another-secret-detail'), {
      code: 'UNLISTED_RAW_CODE',
    });
    await failRelease(unknownError);
    expect(h.warn).toHaveBeenCalledTimes(3);
    expect(h.warn).toHaveBeenLastCalledWith('Hyprland clipboard writer release unconfirmed', {
      operation: 'releaseLinuxClipboard',
      stage: 'sigkill',
      code: 'SIGNAL_FAILED',
    });

    const serialized = JSON.stringify(h.warn.mock.calls);
    expect(serialized).not.toContain('private-clipboard-body');
    expect(serialized).not.toContain('raw-secret-error-detail');
    expect(serialized).not.toContain('another-secret-detail');
    expect(serialized).not.toContain('UNLISTED_RAW_CODE');
  } finally {
    stopLinuxClipboardWriter();
    vi.useRealTimers();
  }
});
