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
let writer: ChildProcessWithoutNullStreams | null = null;
export function stopLinuxClipboardWriter(): void {
  writer?.kill();
  writer = null;
  stopGnomeClipboard();
}
export async function releaseLinuxClipboard(): Promise<boolean> {
  const owner = writer;
  if (!owner || isX11Clipboard()) return false;
  await new Promise<void>((resolve) => {
    owner.once('exit', () => resolve());
    owner.kill();
  });
  return true;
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
  try {
    await assertUnlocked(checkLock);
    if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
    writer?.kill();
    writer = child;
    child.once('exit', () => {
      if (writer === child) writer = null;
    });
  } catch (error) {
    child.kill();
    throw error;
  }
}
