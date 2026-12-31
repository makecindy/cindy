import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { pinDirectory, replacePinnedSibling } from '../utils/pinnedDirectory.js';

export type StagedAttachmentWriter = (target: FileHandle) => Promise<void>;

export async function stagePinnedAttachment(profile: string, directory: string, name: string, input: {
  copyTo: StagedAttachmentWriter; expectedSize: bigint; assertWritable?: () => void;
  published?(file: string, stat: fs.BigIntStats): void;
}) {
  if (!name || path.basename(name) !== name) throw new Error('Invalid attachment name');
  const relative = path.relative(profile, directory);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes('..')) throw new Error('Invalid attachment root');
  const parts = relative.split(path.sep);
  const pins = [pinDirectory(profile, profile, { allowChildChanges: true })];
  try {
    let current = profile;
    for (const [index, part] of parts.entries()) {
      input.assertWritable?.();
      try { fs.mkdirSync(path.join(pins.at(-1)!.path, part), { mode: 0o700 }); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
      current = path.join(current, part);
      pins.push(pinDirectory(profile, current, index < parts.length - 1 ? { allowChildChanges: true } : undefined));
    }
    const parent = pins.at(-1)!;
    const leaf = randomUUID() + '-' + name + '.bin';
    const target = path.join(parent.path, leaf);
    const temp = target + '.part';
    input.assertWritable?.();
    const handle = await fs.promises.open(temp, 'wx');
    let owned: fs.BigIntStats | null = null;
    try {
      try {
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile() || !opened.ino) throw new Error('Invalid staged file');
        owned = opened;
        await input.copyTo(handle);
        if ((await handle.stat({ bigint: true })).size !== input.expectedSize) throw new Error('Invalid staged file');
      } finally { await handle.close(); }
      const stat = owned;
      const live = pinDirectory(profile, directory);
      try {
        if (live.stat.dev !== parent.stat.dev || live.stat.ino !== parent.stat.ino) throw new Error('Attachment root changed');
        input.assertWritable?.();
        if (!isSame(temp, stat)) throw new Error('Invalid staged file');
        replacePinnedSibling(temp, target, stat.ino, true);
        const current = ownedFile(target);
        if (!current || current.dev !== stat.dev || current.ino !== stat.ino) throw new Error('Invalid staged file');
        try {
          if (input.published) input.published(path.join(directory, leaf), current);
          else input.assertWritable?.();
        }
        catch (error) { unlinkIfSame(target, stat); throw error; }
        return path.join(directory, leaf);
      } finally { live.close(); }
    } finally { if (owned) unlinkIfSame(temp, owned); }
  } finally { for (const pin of pins.reverse()) pin.close(); }
}

function ownedFile(file: string): fs.BigIntStats | null {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    return stat.isFile() && stat.nlink === 1n && stat.ino ? stat : null;
  } catch { return null; }
}

function isSame(file: string, expected: fs.BigIntStats): boolean {
  const current = ownedFile(file);
  return !!current && current.dev === expected.dev && current.ino === expected.ino;
}

function unlinkIfSame(file: string, expected: fs.BigIntStats): void {
  if (isSame(file, expected)) fs.unlinkSync(file);
}

function isMissing(error: unknown, directory: string): boolean {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
  try { fs.lstatSync(directory, { bigint: true }); return false; }
  catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT'; }
}

export async function removePinnedMediaPath(profile: string, file: string, recursive: boolean, check: () => void) {
  let parent;
  try { parent = pinDirectory(profile, path.dirname(file)); }
  catch (err) { if (isMissing(err, path.dirname(file))) return; throw err; }
  try {
    const target = path.join(parent.path, path.basename(file));
    const stat = await fs.promises.lstat(target, { bigint: true }).catch(err => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return null;
    });
    if (!stat) return;
    if (stat.isSymbolicLink() || (!recursive && !stat.isFile())) throw new Error('Unexpected media cache entry');
    async function remove(logical: string, entry: string, expected: fs.BigIntStats) {
      const verify = (actual: fs.BigIntStats) => {
        if (!expected.ino || expected.ino !== actual.ino || expected.dev !== actual.dev) throw Error('Media cache entry changed');
      };
      check();
      if (expected.isDirectory()) {
        const pin = pinDirectory(profile, logical);
        try {
          verify(pin.stat);
          for (const name of await fs.promises.readdir(pin.path)) {
            const child = path.join(pin.path, name);
            await remove(path.join(logical, name), child, await fs.promises.lstat(child, { bigint: true }));
          }
        } finally { pin.close(); }
      }
      check();
      const current = fs.lstatSync(entry, { bigint: true });
      verify(current);
      if (expected.isDirectory()) fs.rmdirSync(entry);
      else fs.unlinkSync(entry);
      return current;
    }
    return await remove(file, target, stat);
  } finally { parent.close(); }
}

export async function cleanupStagedAttachments(profile: string, directory: string, paths: readonly string[], canRemove: (file: string) => boolean) {
  for (const file of paths) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.bin'
      || path.relative(directory, path.dirname(file)) !== '' || !canRemove(file)) continue;
    await removePinnedMediaPath(profile, file, false, () => {
      if (!canRemove(file)) throw new Error('Attachment cleanup expired');
    });
  }
}

export function captureAttachmentOwner(read: () => string, pending: () => boolean) {
  const initial = read();
  return () => { if (pending() || read() !== initial) throw new Error('Attachment owner changed'); };
}
