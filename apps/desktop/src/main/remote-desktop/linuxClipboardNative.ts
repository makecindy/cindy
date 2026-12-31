import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { RemoteClipboardContent } from '@cindy/device-link';
import { isLinuxDesktopUnlocked } from './linuxSessionLock';
import { isX11Clipboard, readX11ClipboardSnapshot, writeX11Clipboard } from './linuxX11Clipboard';
import {
  gnomeClipboardReady,
  readGnomeClipboardSnapshot,
  stopGnomeClipboard,
  writeGnomeClipboard,
} from './linuxGnomeClipboard';
import {
  hasWlPasteBinary,
  readWaylandDataControlSnapshot,
  resolveLinuxClipboardBinary,
  spawnWaylandDataControlWriter,
} from './linuxWaylandDataControl';

export function supportsHyprlandClipboard(): boolean {
  if (process.platform !== 'linux' || !process.env.HYPRLAND_INSTANCE_SIGNATURE) return false;
  return hasWlPasteBinary();
}
export function supportsLinuxClipboard(): boolean {
  return isX11Clipboard() || gnomeClipboardReady() || supportsHyprlandClipboard();
}
interface LockOptions {
  checkLock?: boolean;
}
async function assertUnlocked(checkLock: boolean): Promise<void> {
  if (checkLock && !(await isLinuxDesktopUnlocked()))
    throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
}
export async function readLinuxClipboardSnapshot(
  primary = false,
  { checkLock = true }: LockOptions = {},
): Promise<{ formats: string[]; content: RemoteClipboardContent }> {
  if (isX11Clipboard()) return readX11ClipboardSnapshot(primary, { checkLock });
  if (gnomeClipboardReady()) return readGnomeClipboardSnapshot(primary);
  if (!supportsHyprlandClipboard()) throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
  return readWaylandDataControlSnapshot({
    primary,
    beforeRead: () => assertUnlocked(checkLock),
    afterRead: () => assertUnlocked(checkLock),
  });
}
const RELEASE_SIGTERM_TIMEOUT_MS = 1000;
const RELEASE_SIGKILL_TIMEOUT_MS = 500;

function hasProcessExited(child: ChildProcessWithoutNullStreams): boolean {
  return typeof child.exitCode === 'number' || typeof child.signalCode === 'string';
}

function signalProcess(child: ChildProcessWithoutNullStreams, signal?: NodeJS.Signals): boolean {
  try {
    return signal ? child.kill(signal) : child.kill();
  } catch {
    return false;
  }
}

let writer: ChildProcessWithoutNullStreams | null = null;
let writerExitListener: (() => void) | null = null;

function clearTrackedWriter(target?: ChildProcessWithoutNullStreams): void {
  if (!writer || (target && writer !== target)) return;
  if (writerExitListener) {
    writer.off('exit', writerExitListener);
    writerExitListener = null;
  }
  writer = null;
}

export function stopLinuxClipboardWriter(): void {
  const owner = writer;
  clearTrackedWriter();
  owner?.kill();
  stopGnomeClipboard();
}
export async function releaseLinuxClipboard(): Promise<boolean> {
  const owner = writer;
  if (!owner || isX11Clipboard()) return false;
  if (hasProcessExited(owner)) {
    clearTrackedWriter(owner);
    return false;
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let giveUpTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (exited: boolean) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (giveUpTimer) clearTimeout(giveUpTimer);
      owner.off('exit', onExit);
      clearTrackedWriter(owner);
      resolve(exited);
    };
    const onExit = () => finish(true);
    owner.once('exit', onExit);
    killTimer = setTimeout(() => {
      killTimer = null;
      if (hasProcessExited(owner)) {
        finish(true);
        return;
      }
      signalProcess(owner, 'SIGKILL');
      if (settled) return;
      if (hasProcessExited(owner)) {
        finish(true);
        return;
      }
      giveUpTimer = setTimeout(() => {
        giveUpTimer = null;
        finish(hasProcessExited(owner));
      }, RELEASE_SIGKILL_TIMEOUT_MS);
    }, RELEASE_SIGTERM_TIMEOUT_MS);
    signalProcess(owner);
    if (!settled && hasProcessExited(owner)) {
      finish(true);
    }
  });
}
interface WriteLockOptions extends LockOptions {
  includeSelection?: boolean;
}
export async function writeLinuxClipboard(
  content: RemoteClipboardContent,
  current: () => boolean,
  { checkLock = true, includeSelection = false }: WriteLockOptions = {},
): Promise<void> {
  if (isX11Clipboard()) return writeX11Clipboard(content, current, { checkLock, includeSelection });
  if (gnomeClipboardReady()) return writeGnomeClipboard(content, current);
  const executable = await resolveLinuxClipboardBinary();
  await assertUnlocked(checkLock);
  if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
  const child = await spawnWaylandDataControlWriter(executable, content);
  let childExited = hasProcessExited(child);
  const onEarlyExit = () => {
    childExited = true;
  };
  if (!childExited) child.once('exit', onEarlyExit);
  try {
    await assertUnlocked(checkLock);
    if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
    const previous = writer;
    clearTrackedWriter();
    previous?.kill();
    child.off('exit', onEarlyExit);
    if (childExited || hasProcessExited(child)) {
      return;
    }
    const onExit = () => {
      clearTrackedWriter(child);
    };
    writer = child;
    writerExitListener = onExit;
    child.once('exit', onExit);
  } catch (error) {
    child.off('exit', onEarlyExit);
    child.kill();
    throw error;
  }
}
