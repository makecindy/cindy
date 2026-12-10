import { createHash } from 'node:crypto';
import { readLinuxClipboardSnapshot } from './linuxClipboardNative';
import { gnomeClipboardReady, readGnomeClipboardVersion } from './linuxGnomeClipboard';

export async function linuxClipboardVersion(): Promise<string> {
  if (gnomeClipboardReady()) return readGnomeClipboardVersion();
  const snapshot = await readLinuxClipboardSnapshot();
  const digest = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  return BigInt(`0x${digest}`).toString(10);
}
export async function linuxSelection(): Promise<string> {
  if (gnomeClipboardReady()) {
    await readGnomeClipboardVersion();
    return '';
  }
  const text = (await readLinuxClipboardSnapshot(true)).content.text ?? '';
  if (text.length > 16384) throw new Error('DESKTOP_CLIPBOARD_COPY_FAILED');
  return text;
}
