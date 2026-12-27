import { Directory, File, FileMode, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { Zip, ZipPassThrough } from 'fflate';
import type { PayloadToolFile } from '@cindy/maker-shared/payload-summary';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { releasePeerMedia } from '@/device-link/peerFileRegistry';
import type { ResolveRemoteMediaFn } from './remoteMedia';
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

async function zipFiles(files: File[], directory: Directory, check: () => void) {
  if (files.reduce((sum, file) => sum + file.size, 0) >= 0xffff0000) throw new Error('ZIP_TOO_LARGE');
  const output = new File(directory, 'Cindy-' + Date.now() + '.zip');
  output.create();
  const handle = output.open(FileMode.WriteOnly);
  try {
    const zip = new Zip((error, chunk) => {
      if (error) throw error;
      handle.writeBytesSync(chunk);
    });
    for (const source of files) {
      const entry = new ZipPassThrough(source.name);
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

export interface StagedDeliveredFile {
  uri: string;
  name: string;
  mimeType: string;
  discard(): void;
}

function stagingRoot() {
  const root = new Directory(Paths.cache, 'remote-media-share');
  root.create({ intermediates: true, idempotent: true });
  return root;
}

function createStagingDirectory(prefix: 'delivery' | 'save') {
  const root = stagingRoot();
  const now = Date.now();
  for (const item of root.list()) {
    if (item instanceof Directory && /^(?:delivery|save)-\d+-/.test(item.name) && now - Number(item.name.split('-')[1]) > 86_400_000) {
      try { item.delete(); } catch { continue; }
    }
  }
  const directory = new Directory(root, prefix + '-' + now + '-' + Math.random().toString(36).slice(2));
  directory.create();
  return directory;
}

export async function shareDeliveredFiles(
  files: readonly PayloadToolFile[], resolve: ResolveRemoteMediaFn,
  signal: AbortSignal, progress: (index: number, fraction?: number) => void,
  onPresent?: () => void,
) {
  const owner = getMobileAuthOwner();
  const check = () => {
    if (signal.aborted || owner.switching || !isMobileAuthOwnerCurrent(owner)) throw new Error('SHARE_CANCELLED');
  };
  check();
  const names = distinctShareNames(files);
  const directory = createStagingDirectory('delivery');
  let handedOff = false;
  try {
    const staged: File[] = [];
    let mimeType: string | undefined;
    for (const [index, file] of files.entries()) {
      check();
      progress(index);
      const onProgress = (loaded: number, total: number) =>
        progress(index, total > 0 ? Math.min(1, loaded / total) : undefined);
      const resolved = await resolve({ kind: 'file', url: file.url, previewable: false }, { signal, front: true, onProgress });
      mimeType = resolved.mimeType;
      let release: (() => void) | undefined;
      try {
        check();
        release = resolved.protectLocalFile?.();
        const target = await copyRemoteFile(resolved.url, new File(directory, names[index]!), signal, undefined, onProgress);
        check();
        const stagedSize = target.size;
        if (!target.exists || !Number.isSafeInteger(stagedSize) || stagedSize < 0 || stagedSize !== resolved.size) throw new Error('FILE_TRUNCATED');
        staged.push(target);
      } finally {
        release?.();
        if (resolved.url.startsWith('file://')) releasePeerMedia(resolved.url);
      }
    }
    check();
    const multiple = nativeFileShare();
    if (multiple && staged.length > 1 && staged.length <= 20) {
      onPresent?.();
      await multiple(staged.map(file => file.uri));
    } else {
      const single = staged.length === 1;
      const output = single ? staged[0]! : await zipFiles(staged, directory, check);
      check();
      onPresent?.();
      await Sharing.shareAsync(output.uri, { mimeType: single ? mimeType : 'application/zip' });
    }
    handedOff = true;
  } finally {
    if (!handedOff) {
      try { directory.delete(); } catch { }
    }
  }
}

export async function stageDeliveredFileForSave(
  file: Pick<PayloadToolFile, 'title' | 'name' | 'url'>,
  resolve: ResolveRemoteMediaFn,
  signal: AbortSignal,
  onProgress?: (loaded: number, total: number) => void,
): Promise<StagedDeliveredFile> {
  const owner = getMobileAuthOwner();
  const check = () => {
    if (signal.aborted || owner.switching || !isMobileAuthOwnerCurrent(owner)) throw new Error('SHARE_CANCELLED');
  };
  check();
  const [name] = distinctShareNames([{ title: file.title, name: file.name, url: file.url }]);
  const directory = createStagingDirectory('save');
  let release: (() => void) | undefined;
  let discard = () => {
    try { directory.delete(); } catch { }
  };
  try {
    check();
    const resolved = await resolve({ kind: 'file', url: file.url, previewable: false }, { signal, front: true, onProgress });
    try {
      check();
      release = resolved.protectLocalFile?.();
      const target = await copyRemoteFile(resolved.url, new File(directory, name!), signal, undefined, onProgress);
      check();
      const stagedSize = target.size;
      if (!target.exists || !Number.isSafeInteger(stagedSize) || stagedSize < 0 || stagedSize !== resolved.size) throw new Error('FILE_TRUNCATED');
      const uri = target.uri;
      const mimeType = resolved.mimeType?.trim() || 'application/octet-stream';
      return { uri, name: name!, mimeType, discard };
    } finally {
      release?.();
      if (resolved.url.startsWith('file://')) releasePeerMedia(resolved.url);
    }
  } catch (error) {
    discard();
    throw error;
  }
}
