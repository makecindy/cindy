import path from 'node:path';

export function relativeOutputParentPath(rootDir: string, parentDir: string): string | null {
  const lexicalRoot = path.resolve(rootDir);
  const lexicalParent = path.resolve(parentDir);
  const relative = path.relative(lexicalRoot, lexicalParent);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return relative;
}

export function relativePathSegments(
  relative: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  return pathApi.normalize(relative).split(pathApi.sep).filter(Boolean);
}

export interface DocsOutputParentIdentity {
  realPath: string;
  dev: bigint;
  ino: bigint;
}

export interface DocsOutputRootIdentity {
  realPath: string;
  dev: bigint;
  ino: bigint;
}

export interface DocsOutputWriteRequest {
  expectedRoot: DocsOutputRootIdentity;
  expectedParent: DocsOutputParentIdentity | null;
  parentRelativePath: string;
  targetName: string;
  data: Uint8Array;
  overwrite: boolean;
}

export type DocsOutputWriteResult =
  | { ok: true }
  | {
      ok: false;
      errorCode: 'FILE_EXISTS' | 'PATH_NOT_ALLOWED' | 'ATOMIC_PUBLISH_UNSUPPORTED' | 'INTERNAL';
      message: string;
    };
