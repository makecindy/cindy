import { Directory, File, FileMode, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { Zip, ZipPassThrough } from 'fflate';
import type { PayloadToolFile } from '@cindy/maker-shared/payload-summary';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { releasePeerMedia } from '@/device-link/peerFileRegistry';
import type { DownloadedFile } from './fileDownloadStore';
import type { MobileResolvedRemoteMedia } from './remoteMedia';
import { copyRemoteFile } from './remoteMediaDiskCacheExpo';
import { nativeFileShare } from './nativeFileShare';

export { nativeFileShare };

export function distinctShareNames(files: readonly PayloadToolFile[]) {
  const used = new Set<string>();
  const key = (value: string) => value.normalize('NFC').toLowerCase();
  return files.map(file => {
    const original = (file.name || file.title).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
    if (!original || original === '.' || original === '..') throw new Error('INVALID_FILE_NAME');
    const dot = original.lastIndexOf('.');
    const base = dot > 0 ? original.slice(0, dot) : original;
    const ext = dot > 0 ? original.slice(dot) : '';
    let name = original;
    for (let n = 2; used.has(key(name)); n++) name = base + ' (' + n + ')' + ext;
    used.add(key(name));
    return name;
  });
}

async function zipFiles(files: { file: File; name: string }[], directory: Directory, check: () => void) {
  if (files.reduce((sum, { file }) => sum + file.size, 0) >= 0xffff0000) throw new Error('ZIP_TOO_LARGE');
  const output = new File(directory, 'Cindy-' + Date.now() + '.zip');
  output.create();
  const handle = output.open(FileMode.WriteOnly);
  try {
    const zip = new Zip((error, chunk) => {
      if (error) throw error;
      handle.writeBytesSync(chunk);
    });
    for (const { file: source, name } of files) {
      const entry = new ZipPassThrough(name);
      zip.add(entry);
      const reader = source.open(FileMode.ReadOnly);
      try {
        let remaining = source.size;
        if (remaining === 0) {
          check();
          entry.push(new Uint8Array(0), true);
        }
        while (remaining > 0) {
          const data = await reader.readBytes(Math.min(256 * 1024, remaining));
          check();
          if (!data.length) throw new Error('FILE_TRUNCATED');
          remaining -= data.length;
          entry.push(data, remaining === 0);
        }
      } finally {
        reader.close();
      }
    }
    zip.end();
  } finally {
    handle.close();
  }
  return output;
}

function ownerGuard(cancelled: () => boolean) {
  const owner = getMobileAuthOwner();
  const check = () => {
    if (cancelled() || owner.switching || !isMobileAuthOwnerCurrent(owner)) throw new Error('SHARE_CANCELLED');
  };
  check();
  return check;
}

function createDeliveryDirectory() {
  const root = new Directory(Paths.cache, 'remote-media-share');
  root.create({ intermediates: true, idempotent: true });
  const now = Date.now();
  for (const item of root.list()) {
    if (item instanceof Directory && /^delivery-\d+-/.test(item.name) && now - Number(item.name.split('-')[1]) > 86_400_000) {
      try { item.delete(); } catch { continue; }
    }
  }
  const directory = new Directory(root, 'delivery-' + now + '-' + Math.random().toString(36).slice(2));
  directory.create();
  return directory;
}

const removeDirectory = (directory: Directory) => {
  try { directory.delete(); } catch { }
};

export async function stageDeliveredFile(
  file: Pick<PayloadToolFile, 'title' | 'name'>,
  fetch: () => Promise<MobileResolvedRemoteMedia>,
  signal: AbortSignal,
  onProgress?: (loaded: number, total: number) => void,
): Promise<DownloadedFile> {
  const check = ownerGuard(() => signal.aborted);
  const [name] = distinctShareNames([{ title: file.title, name: file.name, url: '' }]);
  const resolved = await fetch();
  let directory: Directory | undefined;
  let release: (() => void) | undefined;
  try {
    check();
    release = resolved.protectLocalFile?.();
    directory = createDeliveryDirectory();
    const target = await copyRemoteFile(resolved.url, new File(directory, name!), signal, undefined, onProgress);
    check();
    const size = target.size;
    if (!target.exists || !Number.isSafeInteger(size) || size < 0 || size !== resolved.size) throw new Error('FILE_TRUNCATED');
    const staged = directory;
    return { uri: target.uri, name: name!, mimeType: resolved.mimeType, discard: () => removeDirectory(staged) };
  } catch (error) {
    if (directory) removeDirectory(directory);
    throw error;
  } finally {
    release?.();
    if (resolved.url.startsWith('file://')) releasePeerMedia(resolved.url);
  }
}

export async function presentDeliveredFiles(
  files: readonly DownloadedFile[], cancelled: () => boolean, onPresent?: () => void,
) {
  const check = ownerGuard(cancelled);
  const multiple = nativeFileShare();
  if (files.length === 1) {
    onPresent?.();
    await Sharing.shareAsync(files[0]!.uri, { mimeType: files[0]!.mimeType });
    return;
  }
  const names = distinctShareNames(files.map(file => ({ title: file.name, url: file.uri })));
  const zip = !multiple || files.length > 20;
  const directory = zip || names.some((name, index) => name !== files[index]!.name) ? createDeliveryDirectory() : undefined;
  let handedOff = false;
  try {
    if (zip) {
      const output = await zipFiles(files.map((file, index) => ({ file: new File(file.uri), name: names[index]! })), directory!, check);
      check();
      onPresent?.();
      await Sharing.shareAsync(output.uri, { mimeType: 'application/zip' });
    } else {
      const uris: string[] = [];
      for (const [index, file] of files.entries()) {
        if (names[index] === file.name) { uris.push(file.uri); continue; }
        const renamed = new File(directory!, names[index]!);
        await new File(file.uri).copy(renamed);
        check();
        uris.push(renamed.uri);
      }
      onPresent?.();
      await multiple(uris);
    }
    handedOff = true;
  } finally {
    if (!handedOff && directory) removeDirectory(directory);
  }
}
