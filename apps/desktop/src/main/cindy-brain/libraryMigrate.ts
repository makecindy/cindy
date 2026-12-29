import * as fs from 'node:fs';
import * as path from 'node:path';
import { isLibraryPublishTempName } from './libraryVault.js';

import { validateLibraryCandidateLocation, type LibraryBindingDeps } from './libraryBinding.js';

export interface LibraryMigrateDeps extends LibraryBindingDeps {
  getDiskFreeBytes?(root: string): Promise<number | null>;
  checkSqliteHealthy(absPath: string): Promise<boolean>;
  destinationCreated?(): void;
  copySqlite(from: string, to: string): Promise<void>;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
  now?(): number;
}

export type LibraryMigrateResult =
  | { ok: true; fromRoot: string; toRoot: string; files: number; bytes: number; warnings: string[] }
  | { ok: false; phase: 'precheck' | 'copying' | 'verifying' | 'switching'; message: string };

async function collectManifest(root: string): Promise<Map<string, { bytes: number; sqlite: boolean }>> {
  const manifest = new Map<string, { bytes: number; sqlite: boolean }>();
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (dir === root && (err as NodeJS.ErrnoException).code === 'ENOENT') return manifest;
      throw new Error(`清单收集失败(目录不可读:${dir}):${err instanceof Error ? err.message : String(err)}`);
    }
    for (const entry of entries) {
      if (isLibraryPublishTempName(entry.name)) continue;
      if (dir === root && entry.name === '.cindy-library') continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        manifest.set(`${rel}/`, { bytes: 0, sqlite: false });
        stack.push(full);
      } else if (entry.isFile()) {
        let st: fs.Stats;
        try {
          st = await fs.promises.stat(full);
        } catch (err) {
          throw new Error(`清单收集失败(文件不可读:${rel}):${err instanceof Error ? err.message : String(err)}`);
        }
        manifest.set(rel, { bytes: st.size, sqlite: rel.toLowerCase().endsWith('.sqlite') });
      }
    }
  }
  return manifest;
}

async function copyPlain(from: string, to: string, assertCurrent?: () => void): Promise<void> {
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  assertCurrent?.();
  await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
}

export async function migrateGhostLibrary(req: {
  ghostId: string;
  fromRoot: string;
  candidate: string;
  deps: LibraryMigrateDeps;
  applyBinding(candidate: string): Promise<{ ok: boolean; message?: string }>;
  allowInsideManagedRoot?: boolean;
}): Promise<LibraryMigrateResult> {
  const { ghostId, fromRoot, candidate, deps } = req;
  const validation = await validateLibraryCandidateLocation({
    candidate,
    ghostId,
    deps,
    getDiskFreeBytes: deps.getDiskFreeBytes,
    allowInsideManagedRoot: req.allowInsideManagedRoot,
  });
  if (!validation.ok) return { ok: false, phase: 'precheck', message: validation.message };
  const toRoot = path.join(candidate, ghostId);
  try {
    await fs.promises.stat(toRoot);
    if (path.resolve(toRoot) !== path.resolve(fromRoot)) {
      return { ok: false, phase: 'precheck', message: '目标位置已存在同名目录;请换一个位置或先清理' };
    }
  } catch {
  }
  const manifest = await collectManifest(fromRoot);
  let totalBytes = 0;
  let totalFiles = 0;
  for (const [rel, info] of manifest) {
    if (rel.endsWith('/')) continue;
    totalBytes += info.bytes;
    totalFiles += 1;
  }
  if (deps.getDiskFreeBytes) {
    let free: number | null = null;
    try {
      free = await deps.getDiskFreeBytes(candidate);
    } catch {
      free = null;
    }
    if (free !== null && free < totalBytes * 1.2 + 256 * 1024 * 1024) {
      return { ok: false, phase: 'precheck', message: `目标磁盘空间不足(需要至少约 ${Math.ceil((totalBytes * 1.2) / 1024 / 1024)} MB 余量)` };
    }
  }
  try {
    if (path.resolve(toRoot) !== path.resolve(fromRoot)) {
      deps.assertCurrent?.();
      await fs.promises.mkdir(toRoot);
      deps.destinationCreated?.();
    }
    for (const [rel, info] of manifest) {
      deps.assertCurrent?.();
      const sidecar = /^(.*\.sqlite)-(?:wal|shm|journal)$/i.exec(rel);
      if (sidecar && manifest.get(sidecar[1])?.sqlite) continue;
      if (rel.endsWith('/')) {
        await fs.promises.mkdir(path.join(toRoot, rel), { recursive: true });
        continue;
      }
      const from = path.join(fromRoot, ...rel.split('/'));
      const to = path.join(toRoot, ...rel.split('/'));
      if (info.sqlite) {
        await fs.promises.mkdir(path.dirname(to), { recursive: true });
        deps.assertCurrent?.();
        await deps.copySqlite(from, to);
      } else {
        await copyPlain(from, to, deps.assertCurrent);
      }
      const stTo = await fs.promises.stat(to);
      if (!info.sqlite && stTo.size !== info.bytes) {
        return { ok: false, phase: 'verifying', message: `校验失败(大小不一致):${rel}` };
      }
      if (info.sqlite && !(await deps.checkSqliteHealthy(to))) {
        return { ok: false, phase: 'verifying', message: `数据库完整性校验失败:${rel}` };
      }
    }
  } catch (err) {
    return { ok: false, phase: 'copying', message: `复制失败:${err instanceof Error ? err.message : String(err)}` };
  }
  deps.assertCurrent?.();
  const binding = await req.applyBinding(candidate);
  if (!binding.ok) {
    return { ok: false, phase: 'switching', message: binding.message ?? '位置记录更新失败' };
  }
  const stamp = deps.now?.() ?? Date.now();
  if (path.resolve(toRoot) !== path.resolve(fromRoot)) {
    try {
      deps.assertCurrent?.();
      await fs.promises.rename(fromRoot, `${fromRoot}.migrated-${stamp}`);
    } catch (err) {
      deps.log?.warn('library migrate: grace rename failed (old copy kept in place)', {
        ghostId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  deps.log?.info('library migrated', { ghostId, files: totalFiles, bytes: totalBytes });
  return { ok: true, fromRoot, toRoot, files: totalFiles, bytes: totalBytes, warnings: validation.warnings };
}
