import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEffectiveAppShortcuts, type AppShortcutOverrides } from '../../../shared/appShortcuts';

const state = vi.hoisted(() => ({
  overrides: {} as AppShortcutOverrides,
  recording: false,
  changed: () => {},
  recordingChanged: () => {},
  callbacks: new Map<string, () => void>(),
  register: vi.fn<(key: string) => boolean>(() => true),
  unregister: vi.fn(),
}));
vi.mock('electron', () => ({ globalShortcut: {
  register: (key: string, cb: () => void) => {
    const ok = state.register(key);
    if (ok) state.callbacks.set(key, cb);
    return ok;
  },
  unregister: (key: string) => {
    state.callbacks.delete(key);
    state.unregister(key);
  },
} }));
vi.mock('../../app-shortcuts', () => ({
  getAppShortcutStore: () => ({
    getEffectiveMap: () => getEffectiveAppShortcuts(state.overrides, 'darwin'),
    subscribe: (cb: () => void) => { state.changed = cb; return () => { state.changed = () => {}; }; },
  }),
  isAppShortcutRecordingActive: () => state.recording,
  subscribeAppShortcutRecording: (cb: () => void) => {
    state.recordingChanged = cb;
    return () => { state.recordingChanged = () => {}; };
  },
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn() }) }));
vi.mock('../inputHost', () => ({ resolveDesktopInputBinary: async () => '/helper' }));

import {
  answerLockKey,
  installAwayGuardLockKeys,
  LOCK_KEY_DEBOUNCE_MS,
  LOCK_KEYS_RETRY_MS,
  SYSTEM_LOCK_ACCELERATOR,
  type AwayGuardLockKeys,
  type LockKeySource,
  type LockKeyTarget,
} from '../awayGuardLockKeys';
import { holdSystemLockShortcut } from '../systemLockShortcut';
import { comboToElectronAccelerator } from '../../../shared/appShortcuts';

class FakeHelper extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  written: string[] = [];
  killed = false;
  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer) => this.written.push(...chunk.toString().split('\n').filter(Boolean)));
  }
  kill() {
    this.killed = true;
    this.emit('close', null);
    return true;
  }
  say(line: string) {
    this.stdout.write(`${line}\n`);
  }
}

let now = 0;
let wanted = true;
let helpers: FakeHelper[] = [];
let pressed: LockKeySource[] = [];
let keys: AwayGuardLockKeys | undefined;
const runtime = {
  resolveBinary: async () => '/helper',
  spawn: vi.fn(() => {
    const helper = new FakeHelper();
    helpers.push(helper);
    return helper as unknown as ChildProcessWithoutNullStreams;
  }),
  now: () => now,
};
const install = () => {
  keys = installAwayGuardLockKeys(() => wanted, (source) => pressed.push(source), runtime);
  return keys;
};

beforeEach(() => {
  now = 0;
  wanted = true;
  helpers = [];
  pressed = [];
  state.overrides = {};
  state.recording = false;
  state.callbacks.clear();
  state.register.mockImplementation(() => true);
});
afterEach(() => {
  keys?.stop();
  keys = undefined;
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('away guard lock keys', () => {
  it('uses the same accelerator format as app shortcuts', () => {
    expect(SYSTEM_LOCK_ACCELERATOR).toBe(
      comboToElectronAccelerator({ code: 'KeyQ', ctrl: true, meta: true, alt: false, shift: false }, 'darwin'),
    );
  });

  it('turns ⌃⌘Q and Touch ID taps into privacy screen requests while wanted', async () => {
    install();
    expect(state.register).toHaveBeenCalledWith(SYSTEM_LOCK_ACCELERATOR);
    await vi.waitFor(() => expect(helpers).toHaveLength(1));
    state.callbacks.get(SYSTEM_LOCK_ACCELERATOR)?.();
    now = LOCK_KEY_DEBOUNCE_MS;
    helpers[0].say('ready');
    helpers[0].say('touch-id');
    await vi.waitFor(() => expect(pressed).toEqual(['shortcut', 'touch-id']));
    expect(helpers[0].written).toContain('ack');
  });

  it('hands both lock keys back to macOS when no longer wanted and on stop', async () => {
    const lockKeys = install();
    await vi.waitFor(() => expect(helpers).toHaveLength(1));
    wanted = false;
    lockKeys.sync();
    expect(helpers[0].killed).toBe(true);
    expect(state.unregister).toHaveBeenCalledWith(SYSTEM_LOCK_ACCELERATOR);
    wanted = true;
    lockKeys.sync();
    await vi.waitFor(() => expect(helpers).toHaveLength(2));
    lockKeys.stop();
    keys = undefined;
    expect(helpers[1].killed).toBe(true);
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(false);
  });

  it('never starts while unwanted', async () => {
    wanted = false;
    install();
    await Promise.resolve();
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(state.register).not.toHaveBeenCalled();
  });

  it('gives ⌃⌘Q to the privacy screen shortcut when the user binds it there', async () => {
    vi.useFakeTimers();
    install();
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(true);
    state.overrides = { 'away-guard': { code: 'KeyQ', ctrl: true, meta: true, alt: false, shift: false } };
    state.changed();
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(false);
    await vi.runOnlyPendingTimersAsync();
    expect(state.register).toHaveBeenCalledTimes(1);
    state.overrides = {};
    state.changed();
    await vi.runOnlyPendingTimersAsync();
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(true);
  });

  it('releases ⌃⌘Q while a shortcut is being recorded', async () => {
    vi.useFakeTimers();
    install();
    state.recording = true;
    state.recordingChanged();
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(false);
    state.recording = false;
    state.recordingChanged();
    await vi.runOnlyPendingTimersAsync();
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(true);
  });

  it('backs off after the helper or ⌃⌘Q cannot start, then retries', async () => {
    state.register.mockImplementation(() => false);
    const lockKeys = install();
    await vi.waitFor(() => expect(helpers).toHaveLength(1));
    helpers[0].say('permission');
    helpers[0].emit('close', 2);
    lockKeys.sync();
    await Promise.resolve();
    expect(helpers).toHaveLength(1);
    expect(state.register).toHaveBeenCalledTimes(1);
    now = LOCK_KEYS_RETRY_MS + 1;
    state.register.mockImplementation(() => true);
    lockKeys.sync();
    await vi.waitFor(() => expect(helpers).toHaveLength(2));
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(true);
  });

  it('restarts a helper that was running soon after it exits', async () => {
    const lockKeys = install();
    await vi.waitFor(() => expect(helpers).toHaveLength(1));
    helpers[0].say('ready');
    await new Promise((resolve) => setImmediate(resolve));
    helpers[0].emit('close', 2);
    now = 5_000;
    lockKeys.sync();
    await vi.waitFor(() => expect(helpers).toHaveLength(2));
  });

  it('ignores a second lock key event that arrives within the debounce window', async () => {
    install();
    await vi.waitFor(() => expect(helpers).toHaveLength(1));
    helpers[0].say('touch-id');
    await vi.waitFor(() => expect(pressed).toEqual(['touch-id']));
    now = LOCK_KEY_DEBOUNCE_MS - 1;
    state.callbacks.get(SYSTEM_LOCK_ACCELERATOR)?.();
    expect(pressed).toEqual(['touch-id']);
    now = LOCK_KEY_DEBOUNCE_MS * 2;
    state.callbacks.get(SYSTEM_LOCK_ACCELERATOR)?.();
    expect(pressed).toEqual(['touch-id', 'shortcut']);
  });

  it('releases ⌃⌘Q while a real lock hold is active and restores it once released', async () => {
    const lockKeys = install();
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(true);
    const first = holdSystemLockShortcut();
    const second = holdSystemLockShortcut();
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(false);
    lockKeys.sync();
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(false);
    first();
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(false);
    second();
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(true);
    const third = holdSystemLockShortcut();
    wanted = false;
    third();
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(false);
  });

  it('releases ⌃⌘Q during helper fallback-lock until the helper exits', async () => {
    install();
    await vi.waitFor(() => expect(helpers).toHaveLength(1));
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(true);
    helpers[0].say('fallback-lock');
    await vi.waitFor(() => expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(false));
    helpers[0].emit('close', 0);
    expect(state.callbacks.has(SYSTEM_LOCK_ACCELERATOR)).toBe(true);
  });

  it('waits to acknowledge a Touch ID tap until async handling settles and omits ack if stopped first', async () => {
    let finish!: () => void;
    keys = installAwayGuardLockKeys(
      () => wanted,
      (source) => {
        pressed.push(source);
        return new Promise<void>((resolve) => { finish = resolve; });
      },
      runtime,
    );
    await vi.waitFor(() => expect(helpers).toHaveLength(1));
    helpers[0].say('touch-id');
    await vi.waitFor(() => expect(pressed).toEqual(['touch-id']));
    expect(helpers[0].written).not.toContain('ack');
    finish();
    await vi.waitFor(() => expect(helpers[0].written).toContain('ack'));

    now = LOCK_KEY_DEBOUNCE_MS;
    helpers[0].written.length = 0;
    helpers[0].say('touch-id');
    await vi.waitFor(() => expect(pressed).toEqual(['touch-id', 'touch-id']));
    keys.stop();
    keys = undefined;
    finish();
    await Promise.resolve();
    expect(helpers[0].written).not.toContain('ack');
  });
});

describe('acknowledging a failed lock key answer', () => {
  it('leaves Touch ID taps, including a debounced repeat, unacknowledged so the helper can lock the screen itself', async () => {
    let finish!: (outcome: string) => void;
    keys = installAwayGuardLockKeys(
      () => wanted,
      (source) => {
        pressed.push(source);
        return new Promise<string>((resolve) => { finish = resolve; });
      },
      runtime,
    );
    await vi.waitFor(() => expect(helpers).toHaveLength(1));
    helpers[0].say('touch-id');
    await vi.waitFor(() => expect(pressed).toEqual(['touch-id']));
    helpers[0].say('touch-id');
    finish('failed');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(pressed).toEqual(['touch-id']);
    expect(helpers[0].written).not.toContain('ack');
  });
});

describe('answering a lock key', () => {
  const target = (overrides: Partial<LockKeyTarget> = {}) => {
    const calls: string[] = [];
    const value: LockKeyTarget = {
      screenLocked: () => false,
      covered: () => false,
      lockCover: async () => { calls.push('lockCover'); return true; },
      canCover: async () => true,
      cover: async () => { calls.push('cover'); },
      lockScreen: async () => { calls.push('lockScreen'); return true; },
      ...overrides,
    };
    return { calls, value };
  };

  it('opens the privacy screen instead of locking', async () => {
    const { calls, value } = target();
    await expect(answerLockKey(value)).resolves.toBe('covered');
    expect(calls).toEqual(['cover']);
  });

  it('locks for real on a second press while covered', async () => {
    const { calls, value } = target({ covered: () => true });
    await expect(answerLockKey(value)).resolves.toBe('locked');
    expect(calls).toEqual(['lockCover']);
  });

  it('locks the system directly when the cover cannot lock itself', async () => {
    const { calls, value } = target({
      covered: () => true,
      lockCover: async () => { calls.push('lockCover'); return false; },
    });
    await expect(answerLockKey(value)).resolves.toBe('locked');
    expect(calls).toEqual(['lockCover', 'lockScreen']);
  });

  it.each([
    ['permission is missing', { canCover: async () => false }],
    ['covering fails', { cover: async () => { throw new Error('DESKTOP_PRIVACY_UNAVAILABLE'); } }],
  ])('still locks the screen when %s', async (_label, overrides) => {
    const { calls, value } = target(overrides);
    await expect(answerLockKey(value)).resolves.toBe('locked');
    expect(calls).toContain('lockScreen');
  });

  it.each([
    ['the privacy screen is unavailable', {}],
    ['the cover cannot lock itself', { covered: () => true, lockCover: async () => false }],
  ])('reports a failed answer when %s and the screen lock fails', async (_label, overrides) => {
    const { value } = target({ canCover: async () => false, lockScreen: async () => false, ...overrides });
    await expect(answerLockKey(value)).resolves.toBe('failed');
  });

  it('does nothing once the screen is already locked', async () => {
    const { calls, value } = target({ screenLocked: () => true });
    await expect(answerLockKey(value)).resolves.toBe('ignored');
    expect(calls).toEqual([]);
  });
});
