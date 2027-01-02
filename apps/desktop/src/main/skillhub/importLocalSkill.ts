import { stageIo } from './installStage.js';
import { renameSyncWithRetry } from '../utils/atomicWriteFile.js';
import { renameWithTransientRetry } from '../utils/renameWithTransientRetry.js';

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';

import {
  assertGhostSkillProjectionBoundaryStableForOwner,
  withSharedGlobalSkillProjectionMutation,
} from '../authBoundaryQuarantine.js';
import { createLogger, maskPath } from '../logger';
import {
  prepareSharedGlobalSkillLinks,
  prepareSharedProjectSkillLinks,
  projectWorkingDirFromSkillPath,
  shouldProjectToClaudeSkills,
} from '../maker-host/shared-global-skills.js';
import { computeFolderHash } from './folderHash';
import {
  classifyImportSourcePath,
  extractSkillMetadataFromMd,
  findZipSkillPackageRoot,
  fitsUncompressedBudget,
  relativizeZipEntry,
  resolveImportInstallPath,
  type ImportLocalErrorCode,
  type SkillImportMetadata,
} from './importLocalSkill.pure.js';
import { getSkillInstallLockOwner, tryAcquireSkillInstallLock } from './installLock';
import { acquireSharedSkillMutationLease, type SkillMutationRelease } from './sharedMutationLease';
import { ensureSymlinkToShared, type SkillInstallPorts } from './installService';
import { registryService } from './registry';

const log = createLogger('skillhub:importLocal');

const MAX_SKILL_ZIP = 200 * 1024 * 1024;
const MAX_SKILL_UNCOMPRESSED = 500 * 1024 * 1024;
const MAX_SKILL_MD = 2 * 1024 * 1024;
const MAX_SKILL_ZIP_ENTRIES = 10_000;

export interface InspectLocalParams {
  filePath: string;
}

export interface LocalSkillImportOwner {
  userId: string | null;
  dataOwnerId: string | null;
  assertCurrent(): void;
  beforePublish?(): Promise<void>;
}

export interface ImportLocalParams {
  filePath: string;
  installPath?: string;
  force?: boolean;
  owner?: LocalSkillImportOwner;
}

export type InspectLocalResult =
  | { success: true; name: string; description: string; version: string }
  | { success: false; errorCode: ImportLocalErrorCode; message: string };

export type ImportLocalResult =
  | {
      success: true;
      name: string;
      description: string;
      version: string;
      absolutePath: string;
      projectWorkingDir?: string;
    }
  | { success: false; errorCode: ImportLocalErrorCode; message: string };

function rand(): string {
  return crypto.randomBytes(4).toString('hex');
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

function isSubPathOrSame(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function safeJoin(dest: string, relPath: string): string | null {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(dest, normalized);
  return isSubPathOrSame(dest, resolved) ? resolved : null;
}

function busyMessage(skillName: string): string {
  const owner = getSkillInstallLockOwner(skillName);
  if (owner === 'market-install') return `${skillName} 正在从市场安装中，请稍后再导入`;
  if (owner === 'market-uninstall') return `${skillName} 正在卸载中，请稍后再导入`;
  if (owner === 'learn-apply') return `${skillName} 正在应用学习产物，请稍后再导入`;
  if (owner === 'local-import') return `${skillName} 正在导入中`;
  return `${skillName} 正在被其它安装任务占用`;
}

function getDeclaredUncompressedSize(entry: JSZip.JSZipObject): number | null {
  const raw = (entry as { _data?: { uncompressedSize?: unknown } })._data?.uncompressedSize;
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

async function readZipEntryLimited(
  entry: JSZip.JSZipObject,
  maxBytes: number,
): Promise<Buffer> {
  const declared = getDeclaredUncompressedSize(entry);
  if (declared != null && declared > maxBytes) {
    throw new Error(`zip entry 解压后大小超过上限：${maxBytes} bytes`);
  }

  const stream = entry.nodeStream('nodebuffer') as unknown as NodeJS.ReadableStream & {
    destroy?: (error?: Error) => void;
  };
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      stream.destroy?.(err);
      reject(err);
    };
    stream.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        fail(new Error(`zip entry 解压后大小超过上限：${maxBytes} bytes`));
        return;
      }
      chunks.push(buf);
    });
    stream.on('error', (err: Error) => fail(err));
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
  });
}

async function moveDir(src: string, dst: string): Promise<void> {
  try {
    await renameWithTransientRetry(src, dst, { assertCurrent: () => true });
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
  }
  await fs.promises.cp(src, dst, { recursive: true, verbatimSymlinks: true });
  await fs.promises.rm(src, { recursive: true, force: true });
}

function renameSyncWin32Transient(from: string, to: string, beforeRename: () => void): void {
  if (process.platform === 'win32') {
    renameSyncWithRetry(from, to, true, beforeRename);
    return;
  }
  beforeRename();
  fs.renameSync(from, to);
}

async function movePersistentBackup(tempDir: string, skillName: string, userDataDir: string): Promise<void> {
  const root = path.join(userDataDir, 'skillhub', 'backups', skillName);
  await fs.promises.mkdir(root, { recursive: true });
  const dest = path.join(root, `${Date.now()}-${rand()}`);
  await moveDir(tempDir, dest);
}

function directoryIdentity(entry: fs.BigIntStats | undefined): string | undefined {
  return entry?.isDirectory() && entry.ino ? [entry.dev, entry.ino, entry.birthtimeNs].join(':') : undefined;
}

interface LoadedPackage {
  metadata: SkillImportMetadata;
  materialize: (stagingDir: string, check?: () => void) => Promise<void>;
}

export async function loadPackageFromPath(filePath: string, verifiedBytes?: Buffer): Promise<
  | { ok: true; pkg: LoadedPackage }
  | { ok: false; errorCode: ImportLocalErrorCode; message: string }
> {
  const abs = path.resolve(filePath);
  if (!verifiedBytes && !(await pathExists(abs))) {
    return { ok: false, errorCode: 'INVALID_FILE', message: '文件不存在' };
  }

  const kindResult = classifyImportSourcePath(abs);
  if ('error' in kindResult) {
    return { ok: false, errorCode: 'INVALID_FILE', message: kindResult.error };
  }

  if (kindResult.kind === 'md') {
    let content: string;
    try {
      const st = verifiedBytes ? { size: verifiedBytes.length } : await fs.promises.stat(abs, { bigint: true });
      if (st.size > MAX_SKILL_MD) {
        return {
          ok: false,
          errorCode: 'EXTRACT_FAILED',
          message: `SKILL.md 过大：${st.size} bytes（上限 ${MAX_SKILL_MD}）`,
        };
      }
      content = verifiedBytes?.toString('utf-8') ?? await fs.promises.readFile(abs, 'utf-8');
    } catch (err) {
      return {
        ok: false,
        errorCode: 'INVALID_FILE',
        message: `读取文件失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (Buffer.byteLength(content, 'utf-8') > MAX_SKILL_MD) {
      return {
        ok: false,
        errorCode: 'EXTRACT_FAILED',
        message: `SKILL.md 过大（上限 ${MAX_SKILL_MD} bytes）`,
      };
    }
    const meta = extractSkillMetadataFromMd(content);
    if (!meta.ok) return meta;
    return {
      ok: true,
      pkg: {
        metadata: meta.metadata,
        materialize: async (stagingDir, check) => {
          const io = stageIo(check);
          await io.mkdir(stagingDir);
          await io.write(path.join(stagingDir, 'SKILL.md'), content);
        },
      },
    };
  }

  let zipBuf: Buffer;
  try {
    const st = verifiedBytes ? { size: verifiedBytes.length } : await fs.promises.stat(abs, { bigint: true });
    if (st.size > MAX_SKILL_ZIP) {
      return {
        ok: false,
        errorCode: 'EXTRACT_FAILED',
        message: `文件过大：${st.size} bytes（上限 ${MAX_SKILL_ZIP}）`,
      };
    }
    zipBuf = verifiedBytes ?? await fs.promises.readFile(abs);
  } catch (err) {
    return {
      ok: false,
      errorCode: 'INVALID_FILE',
      message: `读取压缩包失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(zipBuf);
  } catch (err) {
    return {
      ok: false,
      errorCode: 'EXTRACT_FAILED',
      message: `无法解析压缩包：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const entries = Object.values(zip.files);
  if (entries.length > MAX_SKILL_ZIP_ENTRIES) {
    return {
      ok: false,
      errorCode: 'EXTRACT_FAILED',
      message: `zip entry 数量超过上限：${entries.length}/${MAX_SKILL_ZIP_ENTRIES}`,
    };
  }

  const rootResult = findZipSkillPackageRoot(entries.map((e) => e.name));
  if ('error' in rootResult) {
    return { ok: false, errorCode: 'MISSING_SKILL_MD', message: rootResult.error };
  }
  const { packageRoot } = rootResult;

  const skillMdEntryName = packageRoot ? `${packageRoot}SKILL.md` : 'SKILL.md';
  const skillMdAlt = packageRoot ? `${packageRoot}skill.md` : 'skill.md';
  const skillEntry =
    entries.find((e) => e.name.replace(/\\/g, '/') === skillMdEntryName) ??
    entries.find((e) => e.name.replace(/\\/g, '/') === skillMdAlt) ??
    entries.find((e) => {
      const rel = relativizeZipEntry(e.name, packageRoot);
      return rel === 'SKILL.md' || rel === 'skill.md';
    });

  if (!skillEntry || skillEntry.dir) {
    return { ok: false, errorCode: 'MISSING_SKILL_MD', message: '压缩包中未找到 SKILL.md' };
  }

  const declaredSizes: number[] = [];
  for (const entry of entries) {
    if (entry.dir) continue;
    const rel = relativizeZipEntry(entry.name, packageRoot);
    if (rel == null || rel === '') continue;
    const declared = getDeclaredUncompressedSize(entry);
    if (declared == null) continue;
    declaredSizes.push(declared);
  }
  if (!fitsUncompressedBudget(declaredSizes, MAX_SKILL_UNCOMPRESSED)) {
    return {
      ok: false,
      errorCode: 'EXTRACT_FAILED',
      message: `zip 解压后大小超过上限：${MAX_SKILL_UNCOMPRESSED} bytes`,
    };
  }

  const skillMdDeclared = getDeclaredUncompressedSize(skillEntry);
  if (skillMdDeclared != null && skillMdDeclared > MAX_SKILL_MD) {
    return {
      ok: false,
      errorCode: 'EXTRACT_FAILED',
      message: `SKILL.md 过大：${skillMdDeclared} bytes（上限 ${MAX_SKILL_MD}）`,
    };
  }

  let skillMdContent: string;
  try {
    const skillMdBuf = await readZipEntryLimited(skillEntry, MAX_SKILL_MD);
    skillMdContent = skillMdBuf.toString('utf8');
  } catch (err) {
    return {
      ok: false,
      errorCode: 'EXTRACT_FAILED',
      message: `读取 SKILL.md 失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const meta = extractSkillMetadataFromMd(skillMdContent);
  if (!meta.ok) return meta;

  return {
    ok: true,
    pkg: {
      metadata: meta.metadata,
      materialize: async (stagingDir, check) => {
        const io = stageIo(check);
        await io.mkdir(stagingDir);
        let totalUncompressedBytes = 0;
        for (const entry of entries) {
          const rel = relativizeZipEntry(entry.name, packageRoot);
          if (rel == null || rel === '') continue;
          const dest = safeJoin(stagingDir, rel);
          if (!dest) {
            throw new Error(`非法 zip entry 路径：${entry.name}`);
          }
          if (entry.dir) {
            await io.mkdir(dest);
            continue;
          }
          await io.mkdir(path.dirname(dest));
          const remaining = MAX_SKILL_UNCOMPRESSED - totalUncompressedBytes;
          if (remaining <= 0) {
            throw new Error(`zip 解压后大小超过上限：${MAX_SKILL_UNCOMPRESSED} bytes`);
          }
          const buf = await readZipEntryLimited(entry, remaining);
          totalUncompressedBytes += buf.byteLength;
          if (totalUncompressedBytes > MAX_SKILL_UNCOMPRESSED) {
            throw new Error(`zip 解压后大小超过上限：${MAX_SKILL_UNCOMPRESSED} bytes`);
          }
          await io.write(dest, buf);
        }
        const lowerMd = path.join(stagingDir, 'skill.md');
        const canonicalMd = path.join(stagingDir, 'SKILL.md');
        if ((await pathExists(lowerMd)) && !(await pathExists(canonicalMd))) {
          await io.rename(lowerMd, canonicalMd);
        }
        if (!(await pathExists(canonicalMd))) {
          throw new Error('解压后未找到 SKILL.md');
        }
      },
    },
  };
}

function resolveFinalDir(
  name: string,
  installPath?: string,
): { finalDir: string } | { errorCode: ImportLocalErrorCode; message: string } {
  return resolveImportInstallPath(name, installPath, os.homedir());
}

async function reconcileProjectLinks(...skillPaths: string[]): Promise<string | undefined> {
  const projectWorkingDir = skillPaths
    .map((skillPath) => projectWorkingDirFromSkillPath(skillPath))
    .find((workingDir): workingDir is string => Boolean(workingDir));
  if (!projectWorkingDir || path.resolve(projectWorkingDir) === path.resolve(os.homedir())) {
    return undefined;
  }
  try {
    const linkResult = await prepareSharedProjectSkillLinks({ workingDir: projectWorkingDir });
    for (const warning of linkResult.warnings) {
      log.warn('[importLocal] shared project skill link warning:', warning);
    }
  } catch (err) {
    log.warn('[importLocal] prepare shared project skill links failed:', err);
  }
  return projectWorkingDir;
}

export async function inspectLocalSkill(params: InspectLocalParams): Promise<InspectLocalResult> {
  if (typeof params?.filePath !== 'string' || !params.filePath.trim()) {
    return { success: false, errorCode: 'INVALID_FILE', message: '缺少 filePath' };
  }
  const loaded = await loadPackageFromPath(params.filePath.trim());
  if (!loaded.ok) {
    return { success: false, errorCode: loaded.errorCode, message: loaded.message };
  }
  const { name, description, version } = loaded.pkg.metadata;
  return { success: true, name, description, version };
}

export async function importLocalSkill(
  ports: Pick<SkillInstallPorts, 'userDataDir' | 'getCurrentDataOwnerId' | 'getCurrentUserId'>,
  params: ImportLocalParams,
): Promise<ImportLocalResult> {
  if (typeof params?.filePath !== 'string' || !params.filePath.trim()) {
    return { success: false, errorCode: 'INVALID_FILE', message: '缺少 filePath' };
  }

  const loaded = await loadPackageFromPath(params.filePath.trim());
  if (!loaded.ok) {
    return { success: false, errorCode: loaded.errorCode, message: loaded.message };
  }
  const { metadata, materialize } = loaded.pkg;
  const { name, description, version } = metadata;

  const resolved = resolveFinalDir(name, params.installPath);
  if ('errorCode' in resolved) {
    return { success: false, errorCode: resolved.errorCode, message: resolved.message };
  }
  const finalDir = resolved.finalDir;

  if (await pathExists(finalDir)) {
    if (!params.force) {
      return {
        success: false,
        errorCode: 'CONFLICT_USER_OWNED',
        message: `目标位置已存在 ${name}/`,
      };
    }
  }

  const owner = params.owner;
  owner?.assertCurrent();
  const authorId = owner ? owner.userId : ports.getCurrentUserId();
  const releaseLock = tryAcquireSkillInstallLock(name, 'local-import');
  if (!releaseLock) {
    return { success: false, errorCode: 'BUSY', message: busyMessage(name) };
  }

  const stagingDir = path.join(path.dirname(finalDir), `.xdt-importing-${name}-${rand()}`);
  let replaceDir: string | null = null;
  let replacementIdentity: string | undefined;
  let publishedIdentity: string | undefined;
  let releaseShared: SkillMutationRelease | null = null;

  const rollback = async () => {
    try {
      const current = fs.lstatSync(finalDir, { bigint: true, throwIfNoEntry: false });
      if (publishedIdentity && directoryIdentity(current) === publishedIdentity && !fs.lstatSync(stagingDir, { bigint: true, throwIfNoEntry: false })) {
        renameSyncWin32Transient(finalDir, stagingDir, () => {
          if (directoryIdentity(fs.lstatSync(finalDir, { bigint: true, throwIfNoEntry: false })) !== publishedIdentity
            || fs.lstatSync(stagingDir, { bigint: true, throwIfNoEntry: false })) {
            throw new Error('Published skill directory changed during rollback');
          }
        });
      }
      if (replaceDir && replacementIdentity && !fs.lstatSync(finalDir, { bigint: true, throwIfNoEntry: false })
        && directoryIdentity(fs.lstatSync(replaceDir, { bigint: true, throwIfNoEntry: false })) === replacementIdentity) {
        const backupDir = replaceDir;
        renameSyncWin32Transient(backupDir, finalDir, () => {
          if (fs.lstatSync(finalDir, { bigint: true, throwIfNoEntry: false })
            || directoryIdentity(fs.lstatSync(backupDir, { bigint: true, throwIfNoEntry: false })) !== replacementIdentity) {
            throw new Error('Backup skill directory changed during rollback');
          }
        });
      }
      if (!publishedIdentity || directoryIdentity(fs.lstatSync(stagingDir, { bigint: true, throwIfNoEntry: false })) === publishedIdentity) {
        await fs.promises.rm(stagingDir, { recursive: true, force: true });
      }
    } catch (err) {
      log.error('[importLocal] rollback failed:', err);
    }
  };
  let ownerChange: unknown = null;
  const assertOwner = () => {
    try {
      owner?.assertCurrent();
    } catch (err) {
      ownerChange ??= err;
      throw err;
    }
  };
  const assertOwnerOrRollback = async () => {
    try {
      if (owner?.beforePublish) await owner.beforePublish();
      assertOwner();
    } catch (err) {
      await rollback();
      throw err;
    }
  };

  try {
    releaseShared = await acquireSharedSkillMutationLease([name]);
    if (!releaseShared) return { success: false, errorCode: 'BUSY', message: busyMessage(name) };
    try {
      await materialize(stagingDir);
    } catch (err) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      return {
        success: false,
        errorCode: 'EXTRACT_FAILED',
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (owner?.beforePublish) await assertOwnerOrRollback();
    try {
      const stagingIdentity = directoryIdentity(fs.lstatSync(stagingDir, { bigint: true }));
      if (!stagingIdentity) throw new Error('Could not identify staged skill directory');
      const existing = fs.lstatSync(finalDir, { bigint: true, throwIfNoEntry: false });
      assertOwner();
      if (existing) {
        if (!params.force) {
          await rollback();
          return { success: false, errorCode: 'CONFLICT_USER_OWNED', message: `目标位置已存在 ${name}/` };
        }
        replacementIdentity = directoryIdentity(existing);
        if (!replacementIdentity) throw new Error('Could not identify installed skill directory');
        const backupDir = path.join(path.dirname(finalDir), `.xdt-replacing-${name}-${rand()}`);
        replaceDir = backupDir;
        renameSyncWin32Transient(finalDir, backupDir, () => {
          assertOwner();
          if (directoryIdentity(fs.lstatSync(finalDir, { bigint: true, throwIfNoEntry: false })) !== replacementIdentity
            || fs.lstatSync(backupDir, { bigint: true, throwIfNoEntry: false })) {
            throw new Error('Installed skill directory changed before replacement');
          }
        });
      }
      renameSyncWin32Transient(stagingDir, finalDir, () => {
        assertOwner();
        if (directoryIdentity(fs.lstatSync(stagingDir, { bigint: true, throwIfNoEntry: false })) !== stagingIdentity
          || fs.lstatSync(finalDir, { bigint: true, throwIfNoEntry: false })) {
          throw new Error('Skill directory changed before install switch');
        }
      });
      publishedIdentity = stagingIdentity;
    } catch (err) {
      await rollback();
      if (ownerChange) throw ownerChange;
      return {
        success: false,
        errorCode: 'WRITE_FAILED',
        message: `写入失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const folderHash = (await computeFolderHash(finalDir).catch(() => null)) ?? '';
    const nowSec = Math.floor(Date.now() / 1000);
    let registryPath = path.normalize(finalDir);
    try {
      registryPath = path.normalize(await fs.promises.realpath(finalDir));
    } catch {
    }
    await assertOwnerOrRollback();
    try {
      await registryService.addInstall(name, registryPath, {
        version,
        authorId: authorId ?? '',
        folderHash,
        installedAt: nowSec,
        updatedAt: nowSec,
        origin: 'imported',
      }, owner ? { check: assertOwner, ...(owner.beforePublish && { beforePublish: owner.beforePublish }) } : undefined);
    } catch (err) {
      log.error('[importLocal] registry.addInstall failed, rolling back:', err);
      await rollback();
      if (ownerChange) throw ownerChange;
      return {
        success: false,
        errorCode: 'WRITE_FAILED',
        message: `注册失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (replaceDir) {
      try {
        await movePersistentBackup(replaceDir, name, ports.userDataDir());
      } catch (err) {
        log.warn(`[importLocal] persist backup failed, left at ${maskPath(replaceDir)}:`, err);
      }
      replaceDir = null;
    }

    assertOwner();
    if (!params.installPath && await shouldProjectToClaudeSkills()) {
      const claudeLink = path.join(os.homedir(), '.claude', 'skills', name);
      try {
        if (owner) await ensureSymlinkToShared(claudeLink, finalDir, assertOwner);
        else await ensureSymlinkToShared(claudeLink, finalDir);
      } catch (err) {
        if (ownerChange) throw ownerChange;
        log.warn('[importLocal] claude symlink failed (non-fatal):', claudeLink, err);
      }
    }

    assertOwner();
    const projectWorkingDir = await releaseShared.run(() => reconcileProjectLinks(finalDir));
    assertOwner();
    try {
      const ownerId = owner ? owner.dataOwnerId : ports.getCurrentDataOwnerId();
      const linkResult = await withSharedGlobalSkillProjectionMutation(ownerId, () =>
        releaseShared!.run(() => prepareSharedGlobalSkillLinks({
          assertOwnerStable: () => {
            assertGhostSkillProjectionBoundaryStableForOwner(ownerId);
            assertOwner();
          },
        })),
      );
      for (const warning of linkResult.warnings) {
        log.warn('[importLocal] shared global skill link warning:', warning);
      }
    } catch (err) {
      if (owner) {
        assertOwner();
        throw err;
      }
      log.warn('[importLocal] prepare shared global skill links failed:', err);
    }

    assertOwner();
    return {
      success: true,
      name,
      description,
      version,
      absolutePath: finalDir,
      ...(projectWorkingDir ? { projectWorkingDir } : {}),
    };
  } finally {
    await releaseShared?.();
    releaseLock();
  }
}
