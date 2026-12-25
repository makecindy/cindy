import fs from 'node:fs';
import path from 'node:path';

import {
  GHOST_VIDEO_REF_IMAGE_MAX_TOTAL_BYTES_BY_REF_MODE,
  type GhostVideoRefMode,
} from '../../shared/ghost.js';

export type StatSizeFn = (absPath: string) => Promise<number>;

export type RefImageBudgetOptions = {
  statSize?: StatSizeFn;
  maxTotalBytes?: number | null;
};

const defaultStatSize: StatSizeFn = async (absPath) =>
  (await fs.promises.stat(absPath)).size;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export async function readImageFileAsDataUri(absPath: string): Promise<string> {
  const mime = IMAGE_MIME_BY_EXT[path.extname(absPath).toLowerCase()];
  if (!mime) throw new Error(`参考图格式不支持:${path.extname(absPath) || '(无扩展名)'}`);
  const bytes = await fs.promises.readFile(absPath);
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

function toMb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1);
}

function resolveBudget(
  refMode: GhostVideoRefMode,
  opts: RefImageBudgetOptions,
): number | null {
  return opts.maxTotalBytes !== undefined
    ? opts.maxTotalBytes
    : GHOST_VIDEO_REF_IMAGE_MAX_TOTAL_BYTES_BY_REF_MODE[refMode];
}

export async function assertRefImagesWithinBudget(
  absPaths: readonly string[],
  refMode: GhostVideoRefMode,
  opts: RefImageBudgetOptions = {},
): Promise<void> {
  if (absPaths.length === 0) return;
  const maxTotalBytes = resolveBudget(refMode, opts);
  if (maxTotalBytes === null) return;
  const statSize = opts.statSize ?? defaultStatSize;
  const sizes = await Promise.all(absPaths.map((p) => statSize(p)));
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total > maxTotalBytes) {
    throw new Error(
      `参考图总大小 ${toMb(total)}MB 超过单次上限 ${toMb(maxTotalBytes)}MB` +
        `(本次 ${absPaths.length} 张),请换更小的图或减少张数`,
    );
  }
}

export async function readRefImagesWithinBudget<T>(
  absPaths: readonly string[],
  readOne: (absPath: string) => Promise<T>,
  refMode: GhostVideoRefMode,
  opts: RefImageBudgetOptions = {},
): Promise<T[]> {
  await assertRefImagesWithinBudget(absPaths, refMode, opts);
  return Promise.all(absPaths.map((p) => readOne(p)));
}
