import { globalShortcut } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { comboToElectronAccelerator } from '../../shared/appShortcuts';
import { getAppShortcutStore, isAppShortcutRecordingActive, subscribeAppShortcutRecording } from '../app-shortcuts';
import { createLogger } from '../logger';
import { resolveDesktopInputBinary } from './inputHost';
import {
  holdSystemLockShortcut,
  isSystemLockShortcutHeld,
  subscribeSystemLockShortcutHold,
  SYSTEM_LOCK_ACCELERATOR,
} from './systemLockShortcut';

const log = createLogger('remote-desktop:away-lock-keys');
export { SYSTEM_LOCK_ACCELERATOR };
export const LOCK_KEYS_RETRY_MS = 60_000;
export const LOCK_KEY_DEBOUNCE_MS = 800;
const HEARTBEAT_MS = 2_000;

export type LockKeySource = 'touch-id' | 'shortcut';

export interface LockKeyTarget {
  screenLocked(): boolean;
  covered(): boolean;
  lockCover(): Promise<boolean>;
  canCover(): Promise<boolean>;
  cover(): Promise<void>;
  lockScreen(): Promise<unknown>;
}

export async function answerLockKey(target: LockKeyTarget): Promise<'ignored' | 'covered' | 'locked'> {
  if (target.screenLocked()) return 'ignored';
  if (target.covered()) {
    if (!(await target.lockCover())) await target.lockScreen();
    return 'locked';
  }
  try {
    if (await target.canCover()) {
      await target.cover();
      return 'covered';
    }
  } catch (error) {
    log.warn('lock key cover failed; locking instead', error);
  }
  await target.lockScreen();
  return 'locked';
}

export interface LockKeysRuntime {
  resolveBinary(): Promise<string>;
  spawn(binary: string): ChildProcessWithoutNullStreams;
  now(): number;
}

const defaultRuntime: LockKeysRuntime = {
  resolveBinary: resolveDesktopInputBinary,
  spawn: (binary) => spawn(binary, ['--lock-keys'], { stdio: 'pipe', windowsHide: true }),
  now: Date.now,
};

export interface AwayGuardLockKeys {
  sync(): void;
  stop(): void;
}

export function installAwayGuardLockKeys(
  wanted: () => boolean,
  pressed: (source: LockKeySource) => unknown,
  runtime: LockKeysRuntime = defaultRuntime,
): AwayGuardLockKeys {
  if (process.env.XDT_DISABLE_GLOBAL_SHORTCUTS === '1') return { sync: () => {}, stop: () => {} };
  const store = getAppShortcutStore();
  let stopped = false;
  let shortcut = false;
  let shortcutRetryAt = 0;
  let child: ChildProcessWithoutNullStreams | null = null;
  let starting = false;
  let helperRetryAt = 0;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let pressedAt = -Infinity;
  const press = (source: LockKeySource): Promise<void> | undefined => {
    const now = runtime.now();
    if (now - pressedAt < LOCK_KEY_DEBOUNCE_MS) return;
    pressedAt = now;
    const result = pressed(source);
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      return Promise.resolve(result).then(() => {}, () => {});
    }
    return undefined;
  };

  const shortcutTaken = () => {
    const combo = store.getEffectiveMap().get('away-guard')?.[0];
    return !!combo && comboToElectronAccelerator(combo, 'darwin') === SYSTEM_LOCK_ACCELERATOR;
  };
  const releaseShortcut = () => {
    if (!shortcut) return;
    globalShortcut.unregister(SYSTEM_LOCK_ACCELERATOR);
    shortcut = false;
  };
  const syncShortcut = (on: boolean) => {
    if (!on || isAppShortcutRecordingActive() || isSystemLockShortcutHeld() || shortcutTaken())
      return releaseShortcut();
    if (shortcut || runtime.now() < shortcutRetryAt) return;
    try {
      shortcut = globalShortcut.register(SYSTEM_LOCK_ACCELERATOR, () => {
        void press('shortcut');
      });
    } catch (error) {
      log.warn('system lock shortcut registration failed', error);
      shortcut = false;
    }
    if (!shortcut) {
      shortcutRetryAt = runtime.now() + LOCK_KEYS_RETRY_MS;
      log.warn('system lock shortcut unavailable');
    }
  };

  const stopHelper = () => {
    const current = child;
    child = null;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    current?.kill();
  };
  const attach = (spawned: ChildProcessWithoutNullStreams) => {
    child = spawned;
    let ready = false;
    let buffer = '';
    let fallbackHold: (() => void) | null = null;
    const write = (command: string) => {
      if (spawned.stdin.writable) spawned.stdin.write(`${command}\n`);
    };
    heartbeat = setInterval(() => write('ping'), HEARTBEAT_MS);
    heartbeat.unref?.();
    spawned.stderr.resume();
    spawned.stdin.on('error', () => {});
    spawned.on('error', (error) => log.warn('lock key helper failed', error));
    spawned.stdout.on('data', (data: Buffer) => {
      buffer += data.toString();
      if (buffer.length > 1024) buffer = '';
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (line === 'ready') {
          ready = true;
          log.info('lock keys ready');
        } else if (line === 'touch-id') {
          if (child !== spawned) continue;
          const handling = press('touch-id');
          if (handling) {
            void handling.finally(() => {
              if (child === spawned) write('ack');
            });
          } else {
            write('ack');
          }
        } else if (line === 'fallback-lock') {
          fallbackHold ??= holdSystemLockShortcut();
          log.warn('lock key went unanswered; locked the screen instead');
        } else if (line === 'permission' || line === 'error') {
          log.warn('lock key helper stopped', { reason: line });
        }
      }
    });
    spawned.once('close', () => {
      fallbackHold?.();
      fallbackHold = null;
      if (child !== spawned) return;
      child = null;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      helperRetryAt = runtime.now() + (ready ? HEARTBEAT_MS : LOCK_KEYS_RETRY_MS);
    });
  };
  const startHelper = async () => {
    if (child || starting || runtime.now() < helperRetryAt) return;
    starting = true;
    let spawned: ChildProcessWithoutNullStreams;
    try {
      spawned = runtime.spawn(await runtime.resolveBinary());
    } catch (error) {
      helperRetryAt = runtime.now() + LOCK_KEYS_RETRY_MS;
      log.warn('lock key helper unavailable', error);
      return;
    } finally {
      starting = false;
    }
    if (stopped || !wanted()) {
      spawned.stdin.on('error', () => {});
      spawned.kill();
      return;
    }
    attach(spawned);
  };

  const sync = () => {
    if (stopped) return;
    const on = wanted();
    syncShortcut(on);
    if (on) void startHelper();
    else stopHelper();
  };
  const changed = () => {
    if (shortcutTaken() || isAppShortcutRecordingActive()) releaseShortcut();
    setTimeout(sync, 0);
  };
  const holdChanged = () => {
    if (stopped) return;
    if (isSystemLockShortcutHeld()) releaseShortcut();
    else syncShortcut(wanted());
  };
  const unsubscribe = store.subscribe(changed);
  const unsubscribeRecording = subscribeAppShortcutRecording(changed);
  const unsubscribeHold = subscribeSystemLockShortcutHold(holdChanged);
  sync();
  return {
    sync,
    stop: () => {
      stopped = true;
      unsubscribe();
      unsubscribeRecording();
      unsubscribeHold();
      releaseShortcut();
      stopHelper();
    },
  };
}
