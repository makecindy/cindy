import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VoiceInputShortcut } from '../../../shared/voiceInputData.js';

// Production entry: LinuxX11FunctionKeyShortcutListener (fixed-path Python XInput2 helper lifecycle).
// Basis: Linux X11 bare F-key hold-to-talk must align with WindowsFunctionKeyShortcutListener while
// matching privacy-screen security invariants (fixed python3 path, strict env allowlist, heartbeat,
// single-key scope, and safe teardown/restart).
// Gap: Windows listener tests do not cover Linux fixed-path resolution, env allowlisting, heartbeat,
// or Wayland rejection.
// Minimal failing input: Linux X11 F5 shortcut with missing /usr/bin/python3, secret env var, or
// Wayland env.
// Tier: unit (child_process.spawn and fs/promises.access mocked; zero real X11/processes).

const mocks = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  const spawnedChildren: Array<{
    binary: string;
    args: string[];
    env: NodeJS.ProcessEnv | undefined;
    stdinWrites: string[];
    stdinEnd: ReturnType<typeof vi.fn>;
    kill: ReturnType<typeof vi.fn>;
    stdoutData: (chunk: string) => void;
    handlers: Map<string, Handler>;
  }> = [];

  const access = vi.fn();
  const spawn = vi.fn((binary: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
    const handlers = new Map<string, Handler>();
    const stdinWrites: string[] = [];
    let stdoutData: (chunk: string) => void = () => {};
    const stdinEnd = vi.fn();
    const child = {
      killed: false,
      kill: vi.fn(() => {
        child.killed = true;
      }),
      stdin: {
        destroyed: false,
        on: vi.fn(),
        write: vi.fn((chunk: string, cb?: () => void) => {
          stdinWrites.push(chunk);
          cb?.();
          return true;
        }),
        end: stdinEnd,
      },
      stdout: {
        setEncoding: vi.fn(),
        on: vi.fn((event: string, callback: (chunk: string) => void) => {
          if (event === 'data') stdoutData = callback;
        }),
      },
      stderr: { setEncoding: vi.fn(), on: vi.fn() },
      on: vi.fn((event: string, callback: Handler) => {
        handlers.set(event, callback);
      }),
    };
    spawnedChildren.push({
      binary,
      args,
      env: options?.env,
      stdinWrites,
      stdinEnd,
      kill: child.kill,
      stdoutData: (chunk) => stdoutData(chunk),
      handlers,
    });
    return child;
  });

  return { access, spawn, spawnedChildren };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getAppPath: () => '/app',
  },
}));

vi.mock('node:child_process', () => ({
  spawn: mocks.spawn,
}));

vi.mock('node:fs/promises', () => ({
  access: mocks.access,
}));

import {
  LinuxX11FunctionKeyShortcutListener,
  buildLinuxFunctionKeyHelperEnv,
  resolveFixedLinuxPythonBin,
  resolveLinuxFunctionKeyListenerScriptPath,
} from '../LinuxX11FunctionKeyShortcutListener.js';

const originalPlatform = process.platform;
const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');

const f5Shortcut: VoiceInputShortcut = {
  trigger: 'keyboard',
  code: 'F5',
  key: 'F5',
  modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
};

const x11Env: NodeJS.ProcessEnv = {
  DISPLAY: ':0',
  XDG_SESSION_TYPE: 'x11',
  XAUTHORITY: '/home/user/.Xauthority',
  HOME: '/home/user',
  CINDY_AUTH_TOKEN: 'secret-token-must-not-leak',
  OPENAI_API_KEY: 'sk-secret-must-not-leak',
};

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function startReady(
  listener: LinuxX11FunctionKeyShortcutListener,
  shortcut: VoiceInputShortcut = f5Shortcut,
) {
  const starting = listener.setShortcut(shortcut);
  await flushMicrotasks();
  const child = mocks.spawnedChildren.at(-1);
  expect(child).toBeDefined();
  child!.stdoutData('{"type":"ready"}\n');
  await expect(starting).resolves.toEqual({ ok: true });
  return child!;
}

describe('LinuxX11FunctionKeyShortcutListener', () => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    Object.defineProperty(process, 'resourcesPath', {
      value: '/opt/cindy/resources',
      configurable: true,
    });
    mocks.access.mockReset();
    mocks.access.mockResolvedValue(undefined);
    mocks.spawn.mockClear();
    mocks.spawnedChildren.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    if (originalResourcesPath) {
      Object.defineProperty(process, 'resourcesPath', originalResourcesPath);
    } else {
      Reflect.deleteProperty(process, 'resourcesPath');
    }
  });

  it('resolves python3 strictly from fixed paths and never falls back to PATH lookup', async () => {
    const onlyBinPython = async (target: string) => {
      if (target !== '/bin/python3') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    await expect(resolveFixedLinuxPythonBin(onlyBinPython)).resolves.toBe('/bin/python3');

    const missingAll = async () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    await expect(resolveFixedLinuxPythonBin(missingAll)).rejects.toThrow(/python3.*unavailable/i);

    mocks.access.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const listener = new LinuxX11FunctionKeyShortcutListener({
      onTrigger: vi.fn(),
      env: () => x11Env,
    });
    const result = await listener.setShortcut(f5Shortcut);
    expect(result.ok).toBe(false);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('spawns isolated python3 with allowlisted env, heartbeat pings, and clean stop', async () => {
    vi.useFakeTimers();
    const listener = new LinuxX11FunctionKeyShortcutListener({
      onTrigger: vi.fn(),
      env: () => x11Env,
    });
    const child = await startReady(listener);

    expect(child.binary).toBe('/usr/bin/python3');
    expect(child.args).toEqual([
      '-I',
      '-B',
      '-u',
      path.join('/opt/cindy/resources', 'tools', 'voice-input', 'linux-x11-function-key-listener.py'),
      '--key',
      'F5',
    ]);
    expect(child.env).toEqual(buildLinuxFunctionKeyHelperEnv(x11Env));
    expect(child.env?.CINDY_AUTH_TOKEN).toBeUndefined();
    expect(child.env?.OPENAI_API_KEY).toBeUndefined();
    expect(child.env?.PATH).toBe('/usr/bin:/bin');
    expect(child.stdinWrites).toContain('ping\n');

    vi.advanceTimersByTime(1_500);
    expect(child.stdinWrites.filter((line) => line === 'ping\n').length).toBeGreaterThanOrEqual(2);

    listener.stop();
    expect(child.stdinWrites).toContain('stop\n');
    expect(child.stdinEnd).toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(resolveLinuxFunctionKeyListenerScriptPath({ isPackaged: false, appPath: '/app' })).toBe(
      path.join('/app', 'native', 'voice-input', 'linux-x11-function-key-listener.py'),
    );
  });

  it('maps tap, hold-to-talk, and foreign-key cancel phases identically to Windows', async () => {
    vi.useFakeTimers();
    const onTrigger = vi.fn();
    const listener = new LinuxX11FunctionKeyShortcutListener({
      onTrigger,
      env: () => x11Env,
    });
    const child = await startReady(listener);

    // Short tap -> start + tap
    child.stdoutData('{"type":"pressed","pressed":true}\n');
    vi.advanceTimersByTime(100);
    child.stdoutData('{"type":"pressed","pressed":false}\n');
    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'tap']);

    // Long hold -> start + end
    onTrigger.mockClear();
    child.stdoutData('{"type":"pressed","pressed":true}\n');
    vi.advanceTimersByTime(500);
    child.stdoutData('{"type":"pressed","pressed":false}\n');
    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'end']);

    // Foreign key cancel -> start + end, subsequent release ignored
    onTrigger.mockClear();
    child.stdoutData('{"type":"pressed","pressed":true}\n');
    child.stdoutData('{"type":"canceled"}\n');
    child.stdoutData('{"type":"pressed","pressed":false}\n');
    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'end']);

    listener.stop();
  });

  it('rejects Wayland sessions without spawning and restarts cleanly on releaseActiveTrigger', async () => {
    const waylandListener = new LinuxX11FunctionKeyShortcutListener({
      onTrigger: vi.fn(),
      env: () => ({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' }),
    });
    const blocked = await waylandListener.setShortcut(f5Shortcut);
    expect(blocked.ok).toBe(false);
    expect(mocks.spawn).not.toHaveBeenCalled();

    const onTrigger = vi.fn();
    const listener = new LinuxX11FunctionKeyShortcutListener({
      onTrigger,
      env: () => x11Env,
    });
    const first = await startReady(listener);
    first.stdoutData('{"type":"pressed","pressed":true}\n');

    listener.releaseActiveTrigger();
    await flushMicrotasks();

    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'end']);
    expect(first.kill).toHaveBeenCalledTimes(1);
    expect(mocks.spawnedChildren).toHaveLength(2);
    mocks.spawnedChildren[1].stdoutData('{"type":"ready"}\n');
    await flushMicrotasks();
    expect(listener.isReady()).toBe(true);
    listener.stop();
  });

  it('notifies onRestartLimitReached after exhausting bounded restarts on unexpected exits', async () => {
    vi.useFakeTimers();
    const onRestartLimitReached = vi.fn();
    const listener = new LinuxX11FunctionKeyShortcutListener({
      onTrigger: vi.fn(),
      onRestartLimitReached,
      env: () => x11Env,
    });
    const initial = await startReady(listener);
    initial.handlers.get('exit')?.(1, null);

    for (const delay of [1_000, 2_000, 4_000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await flushMicrotasks();
      mocks.spawnedChildren.at(-1)?.handlers.get('exit')?.(1, null);
      await flushMicrotasks();
    }

    expect(onRestartLimitReached).toHaveBeenCalledTimes(1);
    listener.stop();
  });
});
