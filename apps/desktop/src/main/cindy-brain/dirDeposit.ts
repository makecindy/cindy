import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  GHOST_DIR_DEPOSIT_TTL_MS,
  GHOST_FETCH_DIR_UPLOAD_MAX_BYTES_PER_FILE,
  GHOST_FETCH_DIR_UPLOAD_MAX_FILES,
  GHOST_FETCH_DIR_UPLOAD_MAX_TOTAL_BYTES,
  GHOST_SAVE_DEPOSIT_MAX_TOTAL_BYTES,
  GHOST_SAVE_DEPOSIT_MAX_USES,
  GHOST_SAVE_DEPOSIT_TTL_MS,
} from '../../shared/ghost.js';

export interface CollectedDirFile {
  absPath: string;
  relPath: string;
  size: number;
}

export interface DirDepositReceipt {
  token: string;
  file_count: number;
  total_bytes: number;
  rel_paths: string[];
}

export interface TakenDirDeposit {
  files: Array<{ relPath: string; size: number; read(): Promise<Uint8Array> }>;
  totalBytes: number;
}

const EXCLUDE_DIR_NAMES = new Set([
  'node_modules', '.git', '.svn', '.hg', '.idea', '.vscode', '.DS_Store',
  '__pycache__', '.next', '.turbo', '.cache',
]);

const EXCLUDE_FILE_NAMES = new Set([
  '.DS_Store', 'Thumbs.db', '.gitignore', '.gitattributes', '.npmrc',
]);

function isEnvFile(name: string): boolean {
  return name === '.env' || name.startsWith('.env.');
}

export function isDepositExcludedFileName(name: string): boolean {
  return EXCLUDE_FILE_NAMES.has(name) || isEnvFile(name);
}

export async function collectDirFiles(
  rootRealPath: string,
): Promise<{ ok: true; files: CollectedDirFile[]; totalBytes: number } | { ok: false; message: string }> {
  const changed = '目录路径在扫描期间发生变化，请重新确认';
  const files: CollectedDirFile[] = [];
  let totalBytes = 0;

  const walk = async (current: string): Promise<string | null> => {
    let entries: fs.Dirent[];
    try {
      if (!sameRealPath(await fs.promises.realpath(current), current)) return changed;
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (EXCLUDE_DIR_NAMES.has(entry.name)) continue;
        const err = await walk(abs);
        if (err) return err;
      } else if (entry.isFile()) {
        if (EXCLUDE_FILE_NAMES.has(entry.name) || isEnvFile(entry.name)) continue;
        let size: number;
        try {
          const stat = await fs.promises.lstat(abs);
          if (!stat.isFile()) continue;
          size = stat.size;
        } catch {
          continue;
        }
        if (size > GHOST_FETCH_DIR_UPLOAD_MAX_BYTES_PER_FILE) {
          return `单文件超过限额 ${GHOST_FETCH_DIR_UPLOAD_MAX_BYTES_PER_FILE} 字节:${path.relative(rootRealPath, abs)}`;
        }
        const rel = path.relative(rootRealPath, abs).split(path.sep).join('/');
        files.push({ absPath: abs, relPath: rel, size });
        totalBytes += size;
        if (files.length > GHOST_FETCH_DIR_UPLOAD_MAX_FILES) {
          return `每次最多上传 ${GHOST_FETCH_DIR_UPLOAD_MAX_FILES} 个文件。请移除无关文件或选择更小的目录后重试。`;
        }
        if (totalBytes > GHOST_FETCH_DIR_UPLOAD_MAX_TOTAL_BYTES) {
          return `总体积超过限额 ${GHOST_FETCH_DIR_UPLOAD_MAX_TOTAL_BYTES} 字节`;
        }
      }
    }
    const resolved = await fs.promises.realpath(current).catch(() => null);
    return resolved && sameRealPath(resolved, current) ? null : changed;
  };

  const err = await walk(rootRealPath);
  if (err) return { ok: false, message: err };
  if (files.length === 0) return { ok: false, message: '目录中没有可上传的文件' };
  return { ok: true, files, totalBytes };
}

export function isPathInsideDir(parentAbs: string, childAbs: string): boolean {
  const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rel = path.relative(fold(path.resolve(parentAbs)), fold(path.resolve(childAbs)));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function sameRealPath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

interface VaultEntry {
  callId?: string;
  ghostId: string;
  rootRealPath: string;
  files: CollectedDirFile[];
  totalBytes: number;
  expiresAt: number;
}

async function readDepositedFile(
  rootRealPath: string,
  file: CollectedDirFile,
): Promise<Uint8Array> {
  const rootBefore = fs.realpathSync.native(rootRealPath);
  const fileBefore = fs.realpathSync.native(file.absPath);
  if (
    !sameRealPath(rootBefore, rootRealPath) ||
    !isPathInsideDir(rootRealPath, fileBefore)
  ) {
    throw new Error('目录过户路径在出票后发生变化');
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const handle = await fs.promises.open(file.absPath, flags);
  try {
    const openedStat = await handle.stat();
    if (!openedStat.isFile()) throw new Error('目录过户目标不再是文件');

    const rootAfter = fs.realpathSync.native(rootRealPath);
    const fileAfter = fs.realpathSync.native(file.absPath);
    const pathStat = fs.statSync(file.absPath);
    if (
      !sameRealPath(rootAfter, rootRealPath) ||
      !isPathInsideDir(rootRealPath, fileAfter) ||
      pathStat.dev !== openedStat.dev ||
      pathStat.ino !== openedStat.ino
    ) {
      throw new Error('目录过户路径在出票后发生变化');
    }

    const bytes = await handle.readFile();
    return new Uint8Array(bytes);
  } finally {
    await handle.close();
  }
}

export const DIR_DEPOSIT_PATH_CHANGED_MESSAGE = '路径在授权后发生变化，请重新确认';

export class DirDepositVault {
  private readonly entries = new Map<string, VaultEntry>();
  constructor(private readonly now: () => number = Date.now) {}

  async deposit(params: {
    ghostId: string;
    callId?: string;
    dirAbs: string;
    workdirAbs: string | null;
    userGranted?: boolean;
    expectedRealPath?: string;
  }): Promise<{ ok: true; receipt: DirDepositReceipt } | { ok: false; message: string }> {
    const { ghostId, dirAbs, workdirAbs, userGranted, expectedRealPath } = params;
    if (!path.isAbsolute(dirAbs)) {
      return { ok: false, message: `dir 必须是绝对路径,得到:${dirAbs}` };
    }
    if (!workdirAbs && !userGranted) {
      return { ok: false, message: '目录必须位于当前会话的工作目录内(不许过户 workdir 之外的路径)' };
    }
    let realDir: string;
    try {
      realDir = fs.realpathSync.native(dirAbs);
    } catch {
      return { ok: false, message: `目录不存在:${dirAbs}` };
    }
    if (expectedRealPath && !sameRealPath(realDir, expectedRealPath)) {
      return { ok: false, message: DIR_DEPOSIT_PATH_CHANGED_MESSAGE };
    }
    let realWorkdir: string | null = null;
    if (workdirAbs) {
      try {
        realWorkdir = fs.realpathSync.native(workdirAbs);
      } catch {
        realWorkdir = null;
      }
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(realDir);
    } catch {
      return { ok: false, message: `目录不存在:${dirAbs}` };
    }
    if (!userGranted && (!realWorkdir || !isPathInsideDir(realWorkdir, realDir))) {
      return { ok: false, message: '目录必须位于当前会话的工作目录内(不许过户 workdir 之外的路径)' };
    }
    let collected: { ok: true; files: CollectedDirFile[]; totalBytes: number } | { ok: false; message: string };
    if (stat.isFile()) {
      const name = path.basename(realDir);
      if (EXCLUDE_FILE_NAMES.has(name) || isEnvFile(name)) {
        return { ok: false, message: `该文件类型不允许过户:${name}` };
      }
      if (stat.size > GHOST_FETCH_DIR_UPLOAD_MAX_BYTES_PER_FILE) {
        return { ok: false, message: `单文件超过限额 ${GHOST_FETCH_DIR_UPLOAD_MAX_BYTES_PER_FILE} 字节:${name}` };
      }
      collected = { ok: true, files: [{ absPath: realDir, relPath: name, size: stat.size }], totalBytes: stat.size };
    } else if (stat.isDirectory()) {
      collected = await collectDirFiles(realDir);
    } else {
      return { ok: false, message: `路径不是目录或文件:${dirAbs}` };
    }
    if (!collected.ok) return collected;

    this.sweep();
    const token = randomUUID();
    this.entries.set(token, {
      ghostId,
      callId: params.callId,
      rootRealPath: realDir,
      files: collected.files,
      totalBytes: collected.totalBytes,
      expiresAt: this.now() + GHOST_DIR_DEPOSIT_TTL_MS,
    });
    return {
      ok: true,
      receipt: {
        token,
        file_count: collected.files.length,
        total_bytes: collected.totalBytes,
        rel_paths: collected.files.map((f) => f.relPath),
      },
    };
  }

  take(ghostId: string, token: string, callId?: string): TakenDirDeposit | null {
    this.sweep();
    const entry = this.entries.get(token);
    if (!entry || entry.ghostId !== ghostId || (callId !== undefined && entry.callId !== callId)) return null;
    this.entries.delete(token);
    if (this.now() > entry.expiresAt) return null;
    return {
      totalBytes: entry.totalBytes,
      files: entry.files.map((f) => ({
        relPath: f.relPath,
        size: f.size,
        read: () => readDepositedFile(entry.rootRealPath, f),
      })),
    };
  }

  private sweep(): void {
    const now = this.now();
    for (const [token, entry] of this.entries) {
      if (now > entry.expiresAt) this.entries.delete(token);
    }
  }
}

let vaultSingleton: DirDepositVault | null = null;

export function getDirDepositVault(): DirDepositVault {
  if (!vaultSingleton) vaultSingleton = new DirDepositVault();
  return vaultSingleton;
}

export interface SaveDepositReceipt {
  token: string;
  dir_name: string;
}

interface SaveVaultEntry {
  onSaved?: (target: string, size: number) => void;
  ghostId: string;
  dirAbs: string;
  usesLeft: number;
  bytesLeft: number;
  expiresAt: number;
}

const WINDOWS_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function sanitizeSaveFileName(raw: string | undefined): string {
  const base = (raw ?? '').split(/[\\/]/).pop() ?? '';
  let cleaned = base
    // eslint-disable-next-line no-control-regex -- 控制字符是显式清洗目标
    .replace(/[\u0000-\u001f<>:"|?*]/g, '')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .trim();
  if (!cleaned || cleaned === '..') return 'download';
  if (cleaned.length > 128) cleaned = cleaned.slice(-128);
  if (WINDOWS_RESERVED_BASENAME_RE.test(cleaned)) cleaned = `_${cleaned}`;
  return cleaned;
}

function dedupeFileName(fileName: string, n: number): string {
  if (n === 0) return fileName;
  const ext = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - ext.length);
  return `${stem} (${n})${ext}`;
}

async function writeNewSaveFile(
  dirRealPath: string,
  fileName: string,
  bytes: Uint8Array,
): Promise<string | null> {
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  for (let n = 0; n < 10_000; n++) {
    let currentRoot: string;
    try {
      currentRoot = fs.realpathSync.native(dirRealPath);
    } catch {
      return null;
    }
    if (!sameRealPath(currentRoot, dirRealPath)) return null;

    const candidate = dedupeFileName(fileName, n);
    const target = path.join(dirRealPath, candidate);
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(target, flags, 0o666);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      return null;
    }

    let openedStat: fs.Stats | null = null;
    let result: string | null = null;
    let closeFailed = false;
    try {
      openedStat = await handle.stat();
      const rootAfter = fs.realpathSync.native(dirRealPath);
      const targetAfter = fs.realpathSync.native(target);
      const pathStat = fs.statSync(target);
      if (
        !openedStat.isFile() ||
        !sameRealPath(rootAfter, dirRealPath) ||
        !sameRealPath(path.dirname(targetAfter), dirRealPath) ||
        pathStat.dev !== openedStat.dev ||
        pathStat.ino !== openedStat.ino
      ) {
        return null;
      }
      await handle.writeFile(bytes);

      const writtenStat = await handle.stat();
      const rootAfterWrite = fs.realpathSync.native(dirRealPath);
      const targetAfterWrite = fs.realpathSync.native(target);
      const pathStatAfterWrite = fs.statSync(target);
      if (
        !writtenStat.isFile() ||
        !sameRealPath(rootAfterWrite, dirRealPath) ||
        !sameRealPath(path.dirname(targetAfterWrite), dirRealPath) ||
        writtenStat.dev !== openedStat.dev ||
        writtenStat.ino !== openedStat.ino ||
        pathStatAfterWrite.dev !== writtenStat.dev ||
        pathStatAfterWrite.ino !== writtenStat.ino
      ) {
        return null;
      }
      result = candidate;
    } catch {
    } finally {
      if (result !== null) {
        try {
          await handle.close();
        } catch {
          closeFailed = true;
          result = null;
        }
      }

      if (result === null) {
        if (openedStat?.isFile()) {
          try {
            await handle.truncate(0);
          } catch {
          }
        }

        try {
          await handle.close();
        } catch {
        }

        if (openedStat?.isFile()) {
          try {
            const currentStat = await fs.promises.lstat(target);
            if (
              currentStat.dev === openedStat.dev &&
              currentStat.ino === openedStat.ino
            ) {
              await fs.promises.unlink(target);
            }
          } catch {
          }
        }
      }
    }
    if (closeFailed) return null;
    if (result !== null) return result;
    return null;
  }
  return null;
}

export class SaveDepositVault {
  private readonly entries = new Map<string, SaveVaultEntry>();
  constructor(private readonly now: () => number = Date.now) {}

  deposit(params: {
    ghostId: string;
    dirAbs: string;
    workdirAbs: string | null;
    userGranted?: boolean;
    expectedRealPath?: string;
    onSaved?: SaveVaultEntry['onSaved'];
  }): { ok: true; receipt: SaveDepositReceipt } | { ok: false; message: string } {
    const { ghostId, dirAbs, workdirAbs, userGranted, expectedRealPath } = params;
    if (!path.isAbsolute(dirAbs)) {
      return { ok: false, message: `save_dir 必须是绝对路径,得到:${dirAbs}` };
    }
    if (!workdirAbs && !userGranted) {
      return { ok: false, message: '落盘目录必须位于当前会话的工作目录内' };
    }
    let realDir: string;
    try {
      realDir = fs.realpathSync.native(dirAbs);
    } catch {
      return { ok: false, message: `目录不存在:${dirAbs}(落盘目录需要预先存在)` };
    }
    if (expectedRealPath && !sameRealPath(realDir, expectedRealPath)) {
      return { ok: false, message: '路径在授权后发生变化，请重新确认' };
    }
    let realWorkdir: string | null = null;
    if (workdirAbs) {
      try {
        realWorkdir = fs.realpathSync.native(workdirAbs);
      } catch {
        realWorkdir = null;
      }
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(realDir);
    } catch {
      return { ok: false, message: `目录不存在:${dirAbs}` };
    }
    if (!stat.isDirectory()) {
      return { ok: false, message: `save_dir 不是目录:${dirAbs}` };
    }
    if (!userGranted && (!realWorkdir || !isPathInsideDir(realWorkdir, realDir))) {
      return { ok: false, message: '落盘目录必须位于当前会话的工作目录内(不许写 workdir 之外)' };
    }
    this.sweep();
    const token = randomUUID();
    this.entries.set(token, {
      ghostId,
      dirAbs: realDir,
      onSaved: params.onSaved,
      usesLeft: GHOST_SAVE_DEPOSIT_MAX_USES,
      bytesLeft: GHOST_SAVE_DEPOSIT_MAX_TOTAL_BYTES,
      expiresAt: this.now() + GHOST_SAVE_DEPOSIT_TTL_MS,
    });
    return { ok: true, receipt: { token, dir_name: path.basename(realDir) } };
  }

  async write(
    ghostId: string,
    token: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<{ fileName: string } | null> {
    this.sweep();
    const entry = this.entries.get(token);
    if (!entry || entry.ghostId !== ghostId) return null;
    if (this.now() > entry.expiresAt) {
      this.entries.delete(token);
      return null;
    }
    if (entry.usesLeft <= 0 || bytes.byteLength > entry.bytesLeft) return null;
    const finalName = await writeNewSaveFile(
      entry.dirAbs,
      sanitizeSaveFileName(fileName),
      bytes,
    );
    if (!finalName) return null;
    entry.usesLeft -= 1;
    entry.bytesLeft -= bytes.byteLength;
    if (entry.usesLeft <= 0 || entry.bytesLeft <= 0) this.entries.delete(token);
    entry.onSaved?.(path.join(entry.dirAbs, finalName), bytes.byteLength);
    return { fileName: finalName };
  }

  private sweep(): void {
    const now = this.now();
    for (const [token, entry] of this.entries) {
      if (now > entry.expiresAt) this.entries.delete(token);
    }
  }
}

let saveVaultSingleton: SaveDepositVault | null = null;

export function getSaveDepositVault(): SaveDepositVault {
  if (!saveVaultSingleton) saveVaultSingleton = new SaveDepositVault();
  return saveVaultSingleton;
}
