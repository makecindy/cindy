import { promises as fs } from 'node:fs';
import path from 'node:path';

export class PathBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathBoundaryError';
  }
}

function isInside(parent: string, child: string): boolean {
  if (parent === child) return true;
  const rel = path.relative(parent, child);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function realpathNearestExisting(p: string): Promise<string> {
  let current = p;
  for (;;) {
    try {
      return await fs.realpath(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        throw new PathBoundaryError(`无法解析路径的任何父目录: ${p}`);
      }
      current = parent;
    }
  }
}

export async function resolvePathInsideRoot(
  root: string,
  inputPath: string,
): Promise<string> {
  if (typeof root !== 'string' || root.trim().length === 0) {
    throw new PathBoundaryError('当前会话无 workingDir,拒绝文件路径操作');
  }
  if (typeof inputPath !== 'string' || inputPath.length === 0) {
    throw new PathBoundaryError('文件路径为空');
  }

  const rootAbs = path.resolve(root);
  const targetAbs = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(rootAbs, inputPath);

  if (!isInside(rootAbs, targetAbs)) {
    throw new PathBoundaryError(
      `路径越界: "${inputPath}" 解析后不在 workingDir (${rootAbs}) 内`,
    );
  }

  let rootReal: string;
  try {
    rootReal = await fs.realpath(rootAbs);
  } catch {
    throw new PathBoundaryError(`workingDir 不存在或不可访问: ${rootAbs}`);
  }
  const ancestorReal = await realpathNearestExisting(targetAbs);
  if (!isInside(rootReal, ancestorReal)) {
    throw new PathBoundaryError(
      `路径经 symlink 越界: "${inputPath}" 指向 workingDir 之外`,
    );
  }

  return targetAbs;
}

export function pathNotAllowedResult(message: string): {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
} {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ ok: false, errorCode: 'PATH_NOT_ALLOWED', data: { message } }),
      },
    ],
    isError: true,
  };
}
