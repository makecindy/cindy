import { createHash } from 'node:crypto';
import { readLinuxClipboardSnapshot, releaseLinuxClipboard } from './linuxClipboardNative';
import {
  clearGnomeClipboard,
  gnomeClipboardReady,
  readGnomeClipboardVersion,
} from './linuxGnomeClipboard';

type Snapshot = Awaited<ReturnType<typeof readLinuxClipboardSnapshot>>;

function snapshotVersion(snapshot: Snapshot): string {
  const digest = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  return BigInt(`0x${digest}`).toString(10);
}

export async function linuxClipboardVersion(): Promise<string> {
  if (gnomeClipboardReady()) return readGnomeClipboardVersion();
  return snapshotVersion(await readLinuxClipboardSnapshot());
}
export async function clearLinuxClipboard(version: string, check: () => void): Promise<string> {
  if (gnomeClipboardReady()) return clearGnomeClipboard(version, check);
  const before = snapshotVersion(await readLinuxClipboardSnapshot());
  check();
  if (before !== version || !(await releaseLinuxClipboard()))
    throw new Error('DESKTOP_CLIPBOARD_CHANGED');
  const after = await readLinuxClipboardSnapshot();
  check();
  if (after.formats.length) throw new Error('DESKTOP_CLIPBOARD_CHANGED');
  return snapshotVersion(after);
}
export async function linuxSelection(): Promise<string> {
  if (gnomeClipboardReady()) {
    await readGnomeClipboardVersion();
    return '';
  }
  const text = (await readLinuxClipboardSnapshot(true)).content.text ?? '';
  if (text.length > 16384) throw new Error('CLIPBOARD_TOO_LONG');
  return text;
}
