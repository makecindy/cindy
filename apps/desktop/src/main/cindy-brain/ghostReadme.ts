import fs from 'node:fs';
import path from 'node:path';

import {
  collectGhostReadmeImagePaths,
  ghostIconMimeType,
  GHOST_README_IMAGE_MAX_BYTES,
  GHOST_README_IMAGES_MAX_TOTAL_BYTES,
  GHOST_README_MAX_BYTES,
  GHOST_README_MAX_IMAGES,
  type GhostReadmeContent,
} from '@cindy/plugin-protocol';

import { ghostReadmePathFor, type GhostManifest } from '../../shared/ghost.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { resolveGhostContentPath } from './ghostContentTree.js';

const utf8 = new TextDecoder('utf-8', { fatal: true });

interface PackageReads {
  directory(path: string): void;
  read(path: string, limit: number): Promise<{ bytes: Buffer }>;
}

export async function readGhostReadmeFromDir(
  dir: string,
  manifest: GhostManifest,
  locale: string | null | undefined,
  reads?: PackageReads,
): Promise<GhostReadmeContent | null> {
  const readmePath = ghostReadmePathFor(manifest, locale);
  if (!readmePath) return null;
  let root: string;
  try {
    root = reads ? dir : await fs.promises.realpath(dir);
  } catch {
    return null;
  }
  const markdownBytes = await readPackageFile(dir, root, readmePath, GHOST_README_MAX_BYTES, reads);
  if (!markdownBytes) return null;
  let markdown: string;
  try {
    markdown = utf8.decode(markdownBytes).replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
  if (markdown.trim().length === 0) return null;

  const images: Record<string, string> = {};
  let count = 0;
  let totalBytes = 0;
  for (const imagePath of collectGhostReadmeImagePaths(markdown, readmePath)) {
    if (count >= GHOST_README_MAX_IMAGES) break;
    const mime = ghostIconMimeType(imagePath);
    if (!mime) continue;
    const bytes = await readPackageFile(dir, root, imagePath, GHOST_README_IMAGE_MAX_BYTES, reads);
    if (!bytes || totalBytes + bytes.length > GHOST_README_IMAGES_MAX_TOTAL_BYTES) continue;
    images[imagePath] = `data:${mime};base64,${bytes.toString('base64')}`;
    count += 1;
    totalBytes += bytes.length;
  }
  reads?.directory(root);
  return { path: readmePath, markdown, images };
}

async function readPackageFile(
  dir: string,
  root: string,
  relPath: string,
  maxBytes: number,
  reads?: PackageReads,
): Promise<Buffer | null> {
  try {
    if (reads) {
      const target = path.resolve(dir, relPath);
      const relative = path.relative(root, target);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
      reads.directory(root);
      const { bytes } = await reads.read(target, maxBytes);
      reads.directory(root);
      return bytes;
    }
    const absPath = await resolveGhostContentPath(dir, relPath, {
      expect: 'file',
      label: 'ghost readme',
    });
    return await readBoundedFileNoFollow(absPath, maxBytes, {
      containWithin: root,
      nonBlocking: true,
      rejectHardLinks: true,
    });
  } catch {
    return null;
  }
}

export async function checkGhostReadmeForPack(
  dir: string,
  manifest: GhostManifest,
): Promise<string | null> {
  if (!manifest.readme) return null;
  const root = await fs.promises.realpath(dir);
  for (const readmePath of new Set(Object.values(manifest.readme))) {
    const bytes = await readPackageFile(dir, root, readmePath, GHOST_README_MAX_BYTES);
    if (!bytes) {
      return `详细介绍 ${readmePath} 不存在、不是普通文件或超过 ${GHOST_README_MAX_BYTES} 字节上限`;
    }
    let markdown: string;
    try {
      markdown = utf8.decode(bytes);
    } catch {
      return `详细介绍 ${readmePath} 必须是 UTF-8 文本`;
    }
    let count = 0;
    let totalBytes = 0;
    for (const imagePath of collectGhostReadmeImagePaths(markdown, readmePath)) {
      let size: number;
      try {
        const stat = await fs.promises.lstat(path.join(dir, ...imagePath.split('/')));
        if (!stat.isFile()) throw new Error('not a file');
        size = stat.size;
      } catch {
        return `详细介绍 ${readmePath} 引用的图片不存在:${imagePath}`;
      }
      if (size > GHOST_README_IMAGE_MAX_BYTES) {
        return `详细介绍图片 ${imagePath} 超过 ${GHOST_README_IMAGE_MAX_BYTES} 字节上限`;
      }
      count += 1;
      totalBytes += size;
      if (count > GHOST_README_MAX_IMAGES) {
        return `详细介绍 ${readmePath} 引用的图片超过 ${GHOST_README_MAX_IMAGES} 张`;
      }
      if (totalBytes > GHOST_README_IMAGES_MAX_TOTAL_BYTES) {
        return `详细介绍 ${readmePath} 的图片合计超过 ${GHOST_README_IMAGES_MAX_TOTAL_BYTES} 字节上限`;
      }
    }
  }
  return null;
}
