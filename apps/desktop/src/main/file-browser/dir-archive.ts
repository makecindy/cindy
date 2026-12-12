import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';

export function packDirectory(
  dir: string,
  onSkip: () => void,
  scratchDirectory?: string,
): Readable {
  return tar.c(
    {
      cwd: dir,
      portable: true,
      follow: false,
      strict: false,
      onwarn: () => onSkip(),
      filter: (name) => !scratchDirectory || !isInside(scratchDirectory, path.resolve(dir, name)),
    },
    ['.'],
  ) as unknown as Readable;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export async function extractDirectoryArchive(
  input: Readable,
  dest: string,
  { signal, confineSymlinks = false }: { signal?: AbortSignal; confineSymlinks?: boolean } = {},
): Promise<number> {
  const root = await fsp.realpath(dest);
  const links: Array<{ name: string; target: string }> = [];
  let skipped = 0;
  await pipeline(
    input,
    tar.x({
      cwd: root,
      strict: false,
      preservePaths: false,
      onwarn: () => {
        skipped++;
      },
      filter: (name, entry) => {
        if ('type' in entry && entry.type === 'SymbolicLink') {
          links.push({ name, target: entry.linkpath ?? '' });
          return false;
        }
        return true;
      },
    }) as unknown as NodeJS.WritableStream,
    { signal },
  );
  for (const link of links) {
    signal?.throwIfAborted();
    try {
      const normalized = path.normalize(link.name);
      if (!link.target || path.isAbsolute(normalized) || normalized.split(path.sep).includes('..'))
        throw new Error('unsafe link');
      const at = path.join(root, normalized);
      if (
        confineSymlinks &&
        (path.posix.isAbsolute(link.target) ||
          path.win32.isAbsolute(link.target) ||
          !isInside(root, path.resolve(path.dirname(at), link.target)))
      )
        throw new Error('unsafe link target');
      if (!isInside(root, await fsp.realpath(path.dirname(at)))) throw new Error('unsafe link');
      await fsp.symlink(link.target, at);
    } catch {
      skipped++;
    }
  }
  if (confineSymlinks) {
    for (const link of links) {
      signal?.throwIfAborted();
      try {
        if (!isInside(root, await fsp.realpath(path.join(root, link.name))))
          throw new Error('unsafe link target');
      } catch {
        skipped++;
      }
    }
  }
  return skipped;
}
