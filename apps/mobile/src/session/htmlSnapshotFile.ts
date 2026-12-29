import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { File, FileMode, Paths } from 'expo-file-system';
import { PEER_FILE_DISK_RESERVE_BYTES } from '@/device-link/peerFileRegistry';
import { assertHtmlSnapshotActive } from './htmlDirectorySnapshot';
import { withSnapshotHtmlCsp } from './htmlPreviewCsp';
import { INLINE_TEXT_PREVIEW_BYTES } from './textPreviewPages';

const BLOCK = 128 * 1024;

function validateUtf8(decoder: TextDecoder, bytes: Uint8Array, last: boolean): number {
  let end = bytes.length;
  if (!last) {
    let i = end - 1;
    while (i > end - 4 && (bytes[i]! & 0xc0) === 0x80) i--;
    const lead = bytes[i]!;
    const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (i + length > end) end = i;
  }
  decoder.decode(bytes.subarray(0, end));
  return end;
}

export async function prepareSnapshotFile(
  file: File, mime: string, signal: AbortSignal, cacheOriginal?: () => Promise<unknown>,
): Promise<string | undefined> {
  assertHtmlSnapshotActive(signal);
  if (mime !== 'text/html') {
    await cacheOriginal?.();
    assertHtmlSnapshotActive(signal);
    return;
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const size = file.size;
  if (size <= INLINE_TEXT_PREVIEW_BYTES) {
    const bytes = await file.bytes();
    const html = decoder.decode(bytes);
    assertHtmlSnapshotActive(signal);
    await cacheOriginal?.();
    assertHtmlSnapshotActive(signal);
    file.writeSync(withSnapshotHtmlCsp(html));
    return bytesToHex(sha256(bytes));
  }
  if (Paths.availableDiskSpace < size + PEER_FILE_DISK_RESERVE_BYTES) throw new Error('PREVIEW_DISK_FULL');
  const guarded = new File(file.parentDirectory, file.name + '-guarded');
  const hash = sha256.create();
  guarded.create();
  try {
    const input = file.open(FileMode.ReadOnly);
    try {
      const output = guarded.open(FileMode.WriteOnly);
      try {
        await output.writeBytes(new TextEncoder().encode(withSnapshotHtmlCsp('')));
        for (let offset = 0; offset < size;) {
          assertHtmlSnapshotActive(signal);
          input.offset = offset;
          const length = Math.min(BLOCK, size - offset);
          const bytes = await input.readBytes(length);
          assertHtmlSnapshotActive(signal);
          if (bytes.length !== length) throw new Error('PREVIEW_CHANGED');
          const end = validateUtf8(decoder, bytes, offset + length === size);
          hash.update(bytes.subarray(0, end));
          const bom = offset === 0 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
          await output.writeBytes(bytes.subarray(bom ? 3 : 0, end));
          offset += end;
        }
      } finally { output.close(); }
    } finally { input.close(); }
    assertHtmlSnapshotActive(signal);
    await cacheOriginal?.();
    assertHtmlSnapshotActive(signal);
    file.delete();
    await guarded.move(file);
    return bytesToHex(hash.digest());
  } catch (error) {
    try { guarded.delete(); } catch {}
    throw error;
  }
}
