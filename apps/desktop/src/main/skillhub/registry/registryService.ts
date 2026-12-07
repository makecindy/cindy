/**
 * registryService.ts — 组合 IO + lock，对外暴露语义化 API。
 * 写操作和会恢复主 registry 的读操作走 per-skillName 串行队列。
 */
import fs from 'node:fs';
import path from 'node:path';
import { getUserDataDir } from '../../userDataPath';
import { atomicWriteFileSync } from '../../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync } from '../../utils/readBoundedFile.js';
import { RegistryError, type StoredInstall, type StoredManifest } from './types.js';
import * as manifestIO from './manifestIO.js';
import { sanitizeSkillName } from './derivations.js';
import { withLock } from './lock.js';
import { migrateStoredManifest } from './migrations.js';

import { createLogger } from '../../logger';

const log = createLogger('registryService');

function backupRoot(): string {
  return path.join(getUserDataDir(), 'skillhub', 'manifests-backup');
}

function backupPath(skillName: string): string {
  return path.join(backupRoot(), `${sanitizeSkillName(skillName)}.json`);
}

async function writeManifestWithBackup(skillName: string, manifest: StoredManifest, check?: () => void, checkBackup = check): Promise<void> {
  if (check) {
    manifestIO.writeGuardedManifest(manifestIO.manifestPath(skillName), manifest, check);
    try { manifestIO.writeGuardedManifest(backupPath(skillName), manifest, checkBackup ?? check); }
    catch (err) { log.warn('Could not update compatibility registry backup:', err); }
    return;
  }
  await manifestIO.writeFileAtomic(skillName, manifest);
  try {
    await fs.promises.mkdir(backupRoot(), { recursive: true });
    await fs.promises.writeFile(backupPath(skillName), JSON.stringify(manifest, null, 2), 'utf-8');
  } catch (err) {
    // backup 只用于短期降级兼容，不能因为兜底保护失败影响正常安装/发布流程。
    log.warn(`write registry backup failed for ${skillName}:`, err);
  }
}

async function unlinkManifestWithBackup(skillName: string): Promise<void> {
  await manifestIO.unlinkFile(skillName);
  try {
    await fs.promises.unlink(backupPath(skillName));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') log.warn(`delete registry backup failed for ${skillName}:`, err);
  }
}

/**
 * strict is for a read that precedes a write: only a missing backup may mean "there is no
 * backup". A damaged or unreadable backup must stop the caller so both the registry and this
 * backup keep their records; display-only reads keep degrading to null.
 */
async function readBackupManifest(skillName: string, strict = false): Promise<StoredManifest | null> {
  try {
    const raw = await fs.promises.readFile(backupPath(skillName), 'utf-8');
    let parsed: StoredManifest;
    try {
      parsed = JSON.parse(raw) as StoredManifest;
    } catch (err) {
      if (strict) throw new RegistryError('REGISTRY_IO_FAILED', `backup manifest ${backupPath(skillName)} is not valid JSON`, err);
      log.warn(`read registry backup failed for ${skillName}:`, err);
      return null;
    }
    if (parsed.skillName !== skillName) {
      if (strict) throw new RegistryError('REGISTRY_CORRUPTED', `backup manifest skillName mismatch for ${skillName}`);
      log.warn(`backup manifest skillName mismatch for ${skillName}`);
      return null;
    }
    if (strict) manifestIO.assertStoredManifestShape(parsed, backupPath(skillName));
    return migrateStoredManifest(parsed).manifest;
  } catch (err) {
    if (strict) {
      if (err instanceof RegistryError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      throw new RegistryError('REGISTRY_IO_FAILED', `read registry backup failed for ${skillName}`, err);
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') log.warn(`read registry backup failed for ${skillName}:`, err);
    return null;
  }
}

async function assertMissingInstallPath(installPath: string): Promise<void> {
  let parent = path.dirname(installPath);
  for (;;) {
    const stat = await fs.promises.stat(parent).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (stat?.isDirectory()) return;
    if (stat) throw new Error('Install path has a non-directory ancestor');
    const next = path.dirname(parent);
    if (next === parent) throw new Error('Install root is unavailable');
    parent = next;
  }
}

/** Only a missing path means "not installed"; a strict read must not treat I/O errors as absence. */
async function hasLiveInstallPath(manifest: StoredManifest, strict = false): Promise<boolean> {
  for (const installPath of Object.keys(manifest.installs)) {
    try {
      await fs.promises.access(installPath);
      return true;
    } catch (err) {
      if (!strict) continue;
      try {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        await assertMissingInstallPath(installPath);
      } catch (cause) {
        throw new RegistryError('REGISTRY_IO_FAILED', `could not check registry install path ${installPath}`, cause);
      }
    }
  }
  return false;
}

async function listBackupSkillNames(): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(backupRoot(), { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') log.warn('list registry backup failed:', err);
    return [];
  }
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const skillName = entry.name.slice(0, -'.json'.length);
    try {
      names.push(sanitizeSkillName(skillName));
    } catch {
      log.warn(`非法 backup 文件名，跳过: ${entry.name}`);
    }
  }
  return names;
}

type RegistryReadOptions = { strict?: boolean; check?: () => void; expected?: unknown };

async function readManifestWithBackup(skillName: string, readOnly = false, { strict = false, check }: RegistryReadOptions = {}): Promise<StoredManifest | null> {
  check?.();
  if (check) manifestIO.assertRegistryPath(manifestIO.manifestPath(skillName));
  const manifest = await manifestIO.readFile(skillName, { strict });
  if (manifest) {
    const migrated = migrateStoredManifest(manifest);
    if (migrated.changed && !readOnly) await writeManifestWithBackup(skillName, migrated.manifest);
    return migrated.manifest;
  }

  // 短期兼容：用户可能降级到旧版后再升回新版。旧版 orphan cleanup 在
  // ~/.agents 实体目录 + ~/.claude symlink 场景下可能误删主 registry 文件。
  // backup 不被旧版识别；新版读到主文件缺失时恢复它，避免 SkillHub 安装记录永久丢失。
  if (check) manifestIO.assertRegistryPath(backupPath(skillName));
  const backup = await readBackupManifest(skillName, strict);
  if (!backup) return null;
  if (!(await hasLiveInstallPath(backup, strict))) return null;
  if (!readOnly) await writeManifestWithBackup(skillName, backup);
  return backup;
}

/**
 * 新增或覆盖一条 install 记录。
 * 文件不存在 → 自动新建 + 写 schemaVersion + skillName 自校验字段
 * 同 (skillName, installPath) 已存在 → 覆盖该条目
 * 文件存在但 skillName 字段不一致 → 抛 RegistryError('REGISTRY_CORRUPTED')
 */
export async function addInstall(
  skillName: string,
  installPath: string,
  entry: StoredInstall,
  options: RegistryReadOptions = {},
): Promise<void> {
  const { check, strict, expected } = options;
  const normalizedPath = path.normalize(installPath);

  await withLock(skillName, async () => {
    const existing = await readManifestWithBackup(skillName, !!strict, options);
    if (strict && existing?.installs[normalizedPath]) {
      if (expected === null) return;
      throw new RegistryError('REGISTRY_IO_FAILED', 'Install changed while preparing the registry update');
    }
    let manifest: StoredManifest;
    if (!existing) {
      manifest = {
        schemaVersion: 1,
        skillName,
        installs: { [normalizedPath]: { ...entry, catalogScopeMigrated: true } },
      };
    } else {
      manifest = {
        ...existing,
        installs: {
          ...existing.installs,
          [normalizedPath]: { ...entry, catalogScopeMigrated: true },
        },
      };
    }
    await writeManifestWithBackup(skillName, manifest, check);
    return true;
  });
}

/**
 * 部分更新一条 install 记录（只更新指定字段）。
 * installPath 不存在 → 抛 RegistryError('REGISTRY_IO_FAILED', 'install entry not found')
 */
export async function updateInstall(
  skillName: string,
  installPath: string,
  partial: Partial<Pick<StoredInstall, 'version' | 'folderHash' | 'updatedAt' | 'authorId' | 'origin' | 'autoSynced' | 'catalogScope'>>,
  options: RegistryReadOptions = {},
): Promise<boolean> {
  const { check, strict, expected } = options;
  const normalizedPath = path.normalize(installPath);

  return withLock(skillName, async () => {
    const existing = await readManifestWithBackup(skillName, !!strict, options);
    if (!existing || !existing.installs[normalizedPath]) {
      throw new RegistryError(
        'REGISTRY_IO_FAILED',
        `install entry not found: ${skillName} @ ${normalizedPath}`,
      );
    }
    const previous = existing.installs[normalizedPath];
    if (expected !== undefined && JSON.stringify(previous) !== JSON.stringify(expected)) return false;
    const updated: StoredManifest = {
      ...existing,
      installs: {
        ...existing.installs,
        [normalizedPath]: { ...previous, ...partial, ...(strict && previous.origin ? { origin: previous.origin } : {}) },
      },
    };
    await writeManifestWithBackup(skillName, updated, check);
    return true;
  });
}

export async function commitPublishedInstall(
  skillName: string,
  installPath: string,
  entry: StoredInstall & { origin: 'published' },
  expected: unknown,
  options: { checkScope: () => void; checkSource: () => void; repairOnly: boolean; receiptAuthorId: string },
  prepareLocal: () => Promise<() => void>,
): Promise<void> {
  const { checkScope, checkSource, repairOnly, receiptAuthorId } = options;
  const normalizedPath = path.normalize(installPath);
  await withLock(skillName, async () => {
    const existing = await readManifestWithBackup(skillName, true, { strict: true, check: checkScope });
    const previous = existing?.installs[normalizedPath];
    const alreadyPublished = previous?.origin === entry.origin && previous.version === entry.version
      && (previous.authorId === entry.authorId || previous.authorId === receiptAuthorId) && previous.folderHash === entry.folderHash
      && (!Object.hasOwn(entry, 'catalogScope') || previous.catalogScope === entry.catalogScope);
    if (!alreadyPublished && (repairOnly || JSON.stringify(previous ?? null) !== JSON.stringify(expected ?? null))) return;
    if (!alreadyPublished) checkSource();
    const applyLocal = await prepareLocal();
    if (!alreadyPublished) {
      await writeManifestWithBackup(skillName, {
        schemaVersion: 1, skillName,
        installs: {
          ...existing?.installs,
          [normalizedPath]: { ...previous, ...entry, installedAt: previous?.installedAt ?? entry.installedAt, catalogScopeMigrated: true },
        },
      }, checkSource, checkScope);
    }
    checkScope();
    applyLocal();
  });
}

/**
 * 删除一条 install 记录。
 * 如果是该 skill 最后一条 install → 整个文件 unlink
 * 不存在的 (name, path) → no-op，不抛错
 */
export async function removeInstall(
  skillName: string,
  installPath: string,
  condition?: { expected: StoredInstall; canMutate: () => boolean; shouldRemove: () => boolean; guarded?: boolean },
): Promise<void> {
  const normalizedPath = path.normalize(installPath);

  await withLock(skillName, async () => {
    const existing = await readManifestWithBackup(skillName, condition?.guarded);
    if (condition) {
      if (!condition.canMutate()) throw new Error('Skill mutation context changed');
      if (JSON.stringify(existing?.installs[normalizedPath]) !== JSON.stringify(condition.expected) || !condition.shouldRemove()) return;
    }
    if (!existing || !existing.installs[normalizedPath]) {
      return; // no-op
    }

    const installs = { ...existing.installs };
    delete installs[normalizedPath];

    if (condition?.guarded) {
      const files = [backupPath(skillName), manifestIO.manifestPath(skillName)];
      for (const file of files) {
        for (const target of [path.dirname(path.dirname(file)), path.dirname(file), file, file + '.bak']) {
          if (fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink()) {
            throw new RegistryError('REGISTRY_IO_FAILED', 'Invalid registry path');
          }
        }
      }
      for (const file of files) {
        if (!condition.canMutate() || !condition.shouldRemove()) throw new Error('Skill mutation context changed');
        if (Object.keys(installs).length) atomicWriteFileSync(file, JSON.stringify({ ...existing, installs }, null, 2));
        else {
          for (const target of [file + '.bak', file]) {
            try { fs.unlinkSync(target); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          }
        }
      }
    } else if (Object.keys(installs).length === 0) {
      // 最后一条 → 删整个文件
      await unlinkManifestWithBackup(skillName);
    } else {
      await writeManifestWithBackup(skillName, { ...existing, installs });
    }
  });
}

/**
 * 读取整个 manifest。
 * 文件不存在返 null。JSON 损坏 → 返 null + console.warn（降级，不抛）
 */
export async function readManifest(skillName: string, { readOnly = false } = {}): Promise<StoredManifest | null> {
  try {
    return readOnly ? await readManifestWithBackup(skillName, true)
      : await withLock(skillName, () => readManifestWithBackup(skillName));
  } catch (err) {
    if (err instanceof RegistryError && err.code === 'REGISTRY_IO_FAILED') {
      log.warn('readManifest IO error:', err);
      return null;
    }
    throw err;
  }
}

/**
 * 便利方法：readManifest + 取 installs[normalize(installPath)]
 */
export async function getInstall(
  skillName: string,
  installPath: string,
  options: RegistryReadOptions = {},
): Promise<StoredInstall | null> {
  const manifest = options.check ? await readManifestWithBackup(skillName, true, options)
    : options.strict ? await withLock(skillName, () => readManifestWithBackup(skillName, false, options))
      : await readManifest(skillName);
  if (!manifest) return null;
  const normalizedPath = path.normalize(installPath);
  return manifest.installs[normalizedPath] ?? null;
}

/**
 * 一次性扫描 manifests/ 目录，展平所有 install 记录。
 * 单文件 JSON 损坏 → 跳过 + 记日志，不影响其他文件读取
 * readOnly 仅消费 profile 内主/备份元数据，不探测 installPath 或执行恢复写入。
 */
export async function listAllInstalls(options: { readOnly?: boolean } = {}): Promise<
  Array<{ skillName: string; installPath: string; entry: StoredInstall }>
> {
  const filesByName = new Map<string, StoredManifest>();
  for (const { skillName } of await manifestIO.listAllFiles()) {
    const manifest = await (options.readOnly
      ? manifestIO.readFile(skillName).then((value) => value ? migrateStoredManifest(value).manifest : null)
      : withLock(skillName, () => readManifestWithBackup(skillName))).catch((err) => {
      log.warn(`read registry manifest failed for ${skillName}:`, err);
      return null;
    });
    if (manifest) filesByName.set(skillName, manifest);
  }
  for (const skillName of await listBackupSkillNames()) {
    if (filesByName.has(skillName)) continue;
    const restored = await (options.readOnly
      ? readBackupManifest(skillName)
      : withLock(skillName, () => readManifestWithBackup(skillName))).catch((err) => {
      log.warn(`restore registry from backup failed for ${skillName}:`, err);
      return null;
    });
    if (restored) filesByName.set(skillName, restored);
  }
  const result: Array<{ skillName: string; installPath: string; entry: StoredInstall }> = [];
  for (const [skillName, manifest] of filesByName) {
    for (const [installPath, entry] of Object.entries(manifest.installs)) {
      result.push({ skillName, installPath, entry });
    }
  }
  return result;
}

/** Re-point installs from one catalog after the server moves that record. */
export async function updateCatalogScopeForSkill(
  skillName: string,
  catalogScope: StoredInstall['catalogScope'],
  previousCatalogScope: StoredInstall['catalogScope'],
  options: RegistryReadOptions & { authorIds?: readonly string[] } = {},
): Promise<void> {
  await withLock(skillName, async () => {
    const existing = await readManifestWithBackup(skillName, !!options.strict, options);
    if (!existing) return;
    const updatedAt = Math.floor(Date.now() / 1000);
    let changed = false;
    const installs = Object.fromEntries(Object.entries(existing.installs).map(([installPath, entry]) => {
      if (entry.catalogScope !== previousCatalogScope || (options.authorIds && !options.authorIds.includes(entry.authorId))) return [installPath, entry];
      changed = true;
      return [installPath, { ...entry, catalogScope, updatedAt }];
    }));
    if (changed) await writeManifestWithBackup(skillName, { ...existing, installs }, options.check);
  });
}

/** Guarded transaction writes must preserve all existing installs, even when
 * the main manifest is missing and the previous writer left a backup. */
export async function commitGuardedInstall(
  skillName: string,
  installPath: string,
  check: () => void,
  prepare: (previous: StoredInstall | undefined, registryPath: string) => StoredInstall,
  alternates: readonly string[] = [],
  beforePrepare?: () => Promise<void>,
): Promise<void> {
  await withLock(skillName, async () => {
    check();
    const main = manifestIO.manifestPath(skillName);
    const backup = backupPath(skillName);
    for (const file of [main, backup]) {
      for (const dir of [path.dirname(path.dirname(file)), path.dirname(file)]) {
        const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
        if (stat && !stat.isDirectory()) throw new RegistryError('REGISTRY_IO_FAILED', 'Invalid registry directory');
      }
      for (const entry of [file, file + '.bak']) {
        const stat = fs.lstatSync(entry, { bigint: true, throwIfNoEntry: false });
        if (stat && !stat.isFile()) throw new RegistryError('REGISTRY_IO_FAILED', 'Invalid registry file');
      }
    }
    let raw: string | undefined;
    for (const file of [main, main + '.bak', backup, backup + '.bak']) {
      try {
        const bytes = readBoundedFileNoFollowSync(file, 8 * 1024 * 1024);
        if (!bytes) throw new RegistryError('REGISTRY_CORRUPTED', 'Unverified Skill registry');
        raw = bytes.toString('utf8');
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const previous = raw ? JSON.parse(raw) as StoredManifest : undefined;
    if (raw !== undefined && (previous?.schemaVersion !== 1 || previous.skillName !== skillName
      || !previous.installs || typeof previous.installs !== 'object' || Array.isArray(previous.installs))) {
      throw new RegistryError('REGISTRY_CORRUPTED', 'Invalid Skill install registry');
    }
    const matches = [...new Set([installPath, ...alternates])]
      .filter(key => previous && Object.hasOwn(previous.installs, key));
    if (matches.length > 1) throw new RegistryError('REGISTRY_IO_FAILED', 'Ambiguous Skill install registry keys');
    const registryPath = matches[0] ?? installPath;
    const entry = previous?.installs[registryPath];
    const migrated = entry && migrateStoredManifest({
      schemaVersion: 1, skillName, installs: { [registryPath]: entry },
    }).manifest.installs[registryPath];
    if (beforePrepare) {
      await beforePrepare();
      check();
    }
    const next = prepare(migrated, registryPath);
    const installs = { ...previous?.installs, [registryPath]: { ...next, catalogScopeMigrated: true } };
    const json = JSON.stringify({ schemaVersion: 1, skillName, installs });
    for (const file of [main, backup]) {
      check();
      atomicWriteFileSync(file, json, { durable: true });
    }
  });
}
