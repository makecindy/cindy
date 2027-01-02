import fs from 'node:fs';
import path from 'node:path';

const MAX_FILE_COUNT = 20;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_BYTES = 500 * 1024 * 1024;

export class UploadPathError extends Error {
  constructor() {
    super('upload files must stay inside the current session directory');
  }

  toResult() {
    return {
      ok: false,
      action: 'upload',
      errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
      message: '上传文件的真实路径超出当前任务允许的目录。请使用本机任务工作目录或本任务受管文件目录内已获授权文件的绝对路径，符号链接也按真实路径检查。',
      data: { error: 'UPLOAD_PATH_NOT_ALLOWED' },
    } as const;
  }
}

export class UploadSizeError extends Error {
  constructor(readonly scope: 'file' | 'batch', readonly limit: number, message: string) {
    super(message);
  }
}

function isInside(parent: string, child: string): boolean {
  const fold = (value: string) =>
    process.platform === 'win32' ? value.toLowerCase() : value;
  const relative = path.relative(fold(parent), fold(child));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function resolveUploadFiles(
  candidates: unknown,
  allowedRoots: string[],
  maxBytes = MAX_FILE_BYTES,
  maxTotalBytes = MAX_TOTAL_BYTES,
): Promise<string[]> {
  return resolveUploadFilesSync(candidates, allowedRoots, maxBytes, maxTotalBytes);
}

export function openRecipeInputFileSync(
  candidate: string,
  allowedRoots: string[],
  maxBytes = MAX_FILE_BYTES,
): number {
  const resolved = resolveUploadFilesSync([candidate], allowedRoots, maxBytes, maxBytes)[0];
  const expected = fs.lstatSync(resolved, { bigint: true });
  if (!expected.isFile() || expected.ino === 0n) throw new Error('recipe input identity is unavailable');
  const descriptor = fs.openSync(resolved, fs.constants.O_RDONLY
    | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true });
    const current = resolveUploadFilesSync([candidate], allowedRoots, maxBytes, maxBytes)[0];
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino
      || current !== resolved || opened.size > BigInt(maxBytes)) {
      throw new Error('recipe input changed during open');
    }
    return descriptor;
  } catch (error) {
    fs.closeSync(descriptor);
    throw error;
  }
}

export function readRecipeInputFileSync(candidate: string, allowedRoots: string[]): Buffer {
  const descriptor = openRecipeInputFileSync(candidate, allowedRoots);
  try {
    const size = fs.fstatSync(descriptor, { bigint: true }).size;
    if (size > BigInt(MAX_FILE_BYTES)) throw new Error('recipe input exceeds the byte limit');
    const bytes = Buffer.alloc(Number(size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    return bytes.subarray(0, offset);
  } finally { fs.closeSync(descriptor); }
}

export function createRecipeFileBroker(inputRoots: string[], sessionRoots: string[], temporaryRoot?: string) {
  return {
    read: (file: string) => readRecipeInputFileSync(file, inputRoots),
    open: (file: string) => openRecipeInputFileSync(file, inputRoots),
    directory: sessionRoots[0],
    temporaryRoot,
  };
}

export function resolveUploadFilesSync(
  candidates: unknown,
  allowedRoots: string[],
  maxBytes = MAX_FILE_BYTES,
  maxTotalBytes = MAX_TOTAL_BYTES,
): string[] {
  return resolveUploadBatchSync(candidates, allowedRoots, maxBytes, maxTotalBytes).files;
}

export function resolveUploadBatchSync(
  candidates: unknown,
  allowedRoots: string[],
  maxBytes: number,
  maxTotalBytes: number,
): { files: string[]; totalBytes: number } {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error('paths must contain at least one file');
  }
  if (candidates.length > MAX_FILE_COUNT) {
    throw new Error(`paths accepts at most ${MAX_FILE_COUNT} files`);
  }

  const roots: string[] = [];
  for (const root of allowedRoots) {
    if (!path.isAbsolute(root)) continue;
    try {
      const resolved = fs.realpathSync(root);
      const stat = fs.statSync(resolved);
      if (stat.isDirectory()) roots.push(resolved);
    } catch {
    }
  }
  if (roots.length === 0) {
    throw new Error('upload is unavailable without a local session directory');
  }

  const files: string[] = [];
  let totalBytes = 0;
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) {
      throw new Error('every upload path must be an absolute local file path');
    }
    let resolved: string;
    let stat;
    try {
      resolved = fs.realpathSync(candidate);
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`upload file does not exist: ${path.basename(candidate) || 'unnamed'}`);
    }
    if (!stat.isFile()) {
      throw new Error(`upload path is not a regular file: ${path.basename(resolved)}`);
    }
    if (!roots.some((root) => isInside(root, resolved))) {
      throw new UploadPathError();
    }
    if (stat.size > maxBytes) {
      throw new UploadSizeError('file', maxBytes, `upload file exceeds ${maxBytes} bytes: ${path.basename(resolved)}`);
    }
    totalBytes += stat.size;
    files.push(resolved);
  }
  if (totalBytes > maxTotalBytes) {
    throw new UploadSizeError('batch', maxTotalBytes, `upload batch exceeds ${maxTotalBytes} bytes`);
  }
  return { files, totalBytes };
}
