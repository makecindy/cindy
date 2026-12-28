import { isLexicallyAllowedSkillPath, isPathWithin, resolveAllowedExistingSkillPath, resolveExistingSkillPathForGrant } from './skillPathPolicy';
export { resolveExistingSkillPathForGrant } from './skillPathPolicy';
import { readDisabledSkillPathsForListing, renameSkillWithActivation } from './activationPreferences';
import { skillInstallLockKey, tryAcquireSkillInstallLock } from './installLock';
import { acquireSharedSkillMutationLease, type SkillMutationRelease } from './sharedMutationLease';

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatterDocument, stringifyFrontmatterDocument } from '@cindy/frontmatter';
import type { ListCustomizationsResult, Maker, PiRuntimeCapabilityStatus } from '@cindy/maker-core';
import type { BuiltInSkillDescriptor } from '../maker-host/built-in-skills';
import { registryService, type StoredInstall } from './registry';
import { getAppDataDir, getUserDataDir } from '../userDataPath';
import { buildSkillList, type SkillListProjectionInput } from './skillListProjection';
import { isIgnoredSkillPackagePath } from './packageIgnore';

import { createLogger } from '../logger';
import { renameSyncWithRetry, stageExclusiveFileSync } from '../utils/atomicWriteFile.js';
import { isRewritableText } from '../utils/rewritableText.js';
import { assertRewritableSkillMd } from '../utils/skillMdEncoding.js';

const log = createLogger('skillhub:scanner');

export type SkillKind = 'skill' | 'command' | 'agent';
export type SkillScope = 'global' | 'project';

export interface SkillFileEntry {
  name: string;
  kind: 'file' | 'dir';
}

export interface Skill {
  cindyEnabled?: boolean;
  canUninstall?: boolean;
  managedByPlugin?: boolean;
  builtIn?: boolean;
  uninstallLinkOnly?: boolean;
  discoveryPaths?: string[];
  id: string;
  urlKey: string;
  sourceKey?: string;
  requiresSourceKey?: boolean;
  engine: 'claude-code' | 'codex' | 'pi';
  linkedEngines: Array<{
    engine: 'claude-code' | 'codex' | 'pi';
    label: string;
    runtimeStatus?: PiRuntimeCapabilityStatus;
  }>;
  kind: SkillKind;
  scope: SkillScope;
  name: string;
  description?: string;
  absolutePath: string;
  discoveredPath: string;
  mdPath: string;
  files: SkillFileEntry[];
  frontmatter?: Record<string, unknown>;
  parseError?: string;
  projectRoot?: string;
  projectHash?: string;
  registryEntry: StoredInstall | null;
  registrySkillName?: string;
}

export type SourceStatus =
  | { state: 'ok'; count: number }
  | { state: 'missing' }
  | { state: 'error'; message: string };

export interface SourceReport {
  kind: SkillKind;
  scope: SkillScope;
  projectRoot?: string;
  path: string;
  status: SourceStatus;
}

export interface ScanResult {
  learnSkillEnabled?: boolean;
  skills: Skill[];
  sources: SourceReport[];
}

export interface ProjectInput {
  projectRoot: string;
  hash: string;
}

export async function scanAllSkills(
  params: { projects?: ProjectInput[]; requireComplete?: boolean },
  maker: Pick<Maker, 'listCustomizations'>,
  managedSkillRoots: readonly string[] = [],
  builtInSkills: readonly BuiltInSkillDescriptor[] = [],
  projectSkillList: (input: SkillListProjectionInput) => ScanResult | Promise<ScanResult> = buildSkillList,
): Promise<ScanResult> {
  const projects = params.projects ?? [];
  let listed: ListCustomizationsResult;
  try {
    listed = await maker.listCustomizations({
      workingDirs: projects.filter((p) => p.projectRoot && path.isAbsolute(p.projectRoot)).map((p) => p.projectRoot),
      forceReload: false,
    });
  } catch (err) {
    log.error('maker.listCustomizations failed', err);
    listed = { items: [], errors: [{ message: err instanceof Error ? err.message : String(err) }] };
  }
  if (params.requireComplete && listed.errors.length) throw new Error('Incomplete Skill scan');
  let registryEntries: Awaited<ReturnType<typeof registryService.listAllInstalls>> = [];
  try { registryEntries = await registryService.listAllInstalls({ readOnly: true }); }
  catch (err) {
    if (params.requireComplete) throw err;
    log.warn('registry list failed, fallback to empty:', err);
  }
  return projectSkillList({ projects, listed, registryEntries, managedSkillRoots, builtInSkills,
    disabledPaths: readDisabledSkillPathsForListing(), userDataDir: getUserDataDir(), appDataDir: getAppDataDir() });
}

interface SkillReadGrant {
  attestedRoot?: string;
  grantedRoot?: string;
}

export async function readSkillContent(params: { mdPath: string } & SkillReadGrant): Promise<{
  success: boolean;
  content?: string;
  error?: string;
}> {
  const { mdPath, attestedRoot } = params;
  if (!mdPath || !path.isAbsolute(mdPath)) {
    return { success: false, error: 'mdPath must be an absolute path' };
  }

  if (!mdPath.toLowerCase().endsWith('.md')) {
    return { success: false, error: 'only .md files may be read via this channel' };
  }

  const resolvedMdPath = resolveReadableExistingSkillPath(mdPath, params);
  if (!resolvedMdPath) {
    return { success: false, error: 'path is not under a recognized skills directory' };
  }
  if (isIgnoredSkillFilePath(attestedRoot ? resolvedMdPath : mdPath, attestedRoot)) {
    return { success: false, error: 'path is excluded from SkillHub packages' };
  }

  try {
    const raw = fs.readFileSync(resolvedMdPath, 'utf-8');
    const parsed = parseFrontmatterDocument(raw);
    return { success: true, content: parsed.content };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const PREVIEW_SIZE_CAP = 1024 * 1024;

export async function readSkillSiblingFile(params: { filePath: string } & SkillReadGrant): Promise<{
  success: boolean;
  content?: string;
  error?: string;
}> {
  const { filePath, attestedRoot } = params;
  if (!filePath || !path.isAbsolute(filePath)) {
    return { success: false, error: 'filePath must be an absolute path' };
  }

  const resolvedFilePath = resolveReadableExistingSkillPath(filePath, params);
  if (!resolvedFilePath) {
    return { success: false, error: 'path is not under a recognized skills directory' };
  }

  try {
    if (isIgnoredSkillFilePath(attestedRoot ? resolvedFilePath : filePath, attestedRoot)) {
      return { success: false, error: 'path is excluded from SkillHub packages' };
    }

    const stat = fs.statSync(resolvedFilePath);
    if (!stat.isFile()) {
      return { success: false, error: 'path is not a file' };
    }
    if (stat.size > PREVIEW_SIZE_CAP) {
      return { success: false, error: `文件超过 ${Math.round(PREVIEW_SIZE_CAP / 1024)} KB,无法在面板中预览` };
    }
    const content = fs.readFileSync(resolvedFilePath, 'utf-8');
    return { success: true, content };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function listSkillFolderChildren(params: { dirPath: string } & SkillReadGrant): Promise<{
  success: boolean;
  entries?: SkillFileEntry[];
  error?: string;
}> {
  const { dirPath, attestedRoot } = params;
  if (!dirPath || !path.isAbsolute(dirPath)) {
    return { success: false, error: 'dirPath must be an absolute path' };
  }

  const resolvedDirPath = resolveReadableExistingSkillPath(dirPath, params);
  if (!resolvedDirPath) {
    return { success: false, error: 'path is not under a recognized skills directory' };
  }

  try {
    const stat = fs.statSync(resolvedDirPath);
    if (!stat.isDirectory()) {
      return { success: false, error: 'path is not a directory' };
    }
    const listedDirPath = attestedRoot ? resolvedDirPath : dirPath;
    const skillRoot = attestedRoot
      ? fs.realpathSync.native(attestedRoot)
      : findSkillRootForPath(dirPath);
    const namespaceRoot = attestedRoot ? null : findNamespaceRootForPath(dirPath);
    const entries: SkillFileEntry[] = fs
      .readdirSync(resolvedDirPath, { withFileTypes: true })
      .filter((s) => {
        const childPath = path.join(listedDirPath, s.name);
        return !isIgnoredSkillPathWithRoots(childPath, skillRoot, namespaceRoot);
      })
      .map((s) => ({
        name: s.name,
        kind: s.isDirectory() ? ('dir' as const) : ('file' as const),
      }))
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    return { success: true, entries };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const EDIT_SIZE_CAP_READ = 256 * 1024;
const EDIT_SIZE_CAP_WRITE = 1024 * 1024;

function resolveReadableExistingSkillPath(
  absolutePath: string,
  { attestedRoot, grantedRoot }: SkillReadGrant,
): string | null {
  try {
    const realTarget = attestedRoot ? fs.realpathSync.native(path.resolve(absolutePath))
      : resolveAllowedExistingSkillPath(absolutePath);
    if (!realTarget || (grantedRoot && !isPathWithin(grantedRoot, realTarget))) return null;
    if (attestedRoot && (!path.isAbsolute(attestedRoot) || !isPathWithin(fs.realpathSync.native(attestedRoot), realTarget))) return null;
    return realTarget;
  } catch { return null; }
}

export function isExistingSkillPathGranted(
  absolutePath: string,
  grantedRoots: ReadonlySet<string>,
): boolean {
  const realTarget = resolveExistingSkillPathForGrant(absolutePath);
  if (!realTarget) return false;
  for (const root of grantedRoots) {
    if (isPathWithin(root, realTarget)) return true;
  }
  return false;
}

function hasSkillManifest(skillDir: string): boolean {
  return ['SKILL.md', 'skill.md'].some((name) => {
    try {
      return fs.statSync(path.join(skillDir, name)).isFile();
    } catch {
      return false;
    }
  });
}

interface SkillPathMarker {
  markerRoot: string;
  segments: string[];
  flatKind: boolean;
}

function parseSkillPathMarker(absolutePath: string): SkillPathMarker | null {
  const normalizedPath = path.resolve(absolutePath).replace(/\\/g, '/');
  const markerMatch = /\/(?:\.claude\/(?:skills|commands|agents)|\.agents\/skills|\.codex\/skills|\.pi\/skills|codex-home\/skills)\//.exec(normalizedPath);
  if (!markerMatch) return null;

  const segments = normalizedPath
    .slice((markerMatch.index ?? 0) + markerMatch[0].length)
    .split('/')
    .filter(Boolean);
  if (segments.length === 0) return null;

  return {
    markerRoot: path.normalize(
      normalizedPath.slice(0, (markerMatch.index ?? 0) + markerMatch[0].length - 1),
    ),
    segments,
    flatKind: markerMatch[0].includes('/commands/') || markerMatch[0].includes('/agents/'),
  };
}

function findNamespaceRootForPath(absolutePath: string): string | null {
  const marker = parseSkillPathMarker(absolutePath);
  return marker ? path.join(marker.markerRoot, marker.segments[0]) : null;
}

function findSkillRootForPath(absolutePath: string): string | null {
  const marker = parseSkillPathMarker(absolutePath);
  if (!marker) return null;
  const { markerRoot, segments } = marker;
  const firstSegment = segments[0];
  const firstRoot = path.join(markerRoot, firstSegment);

  if (marker.flatKind) return firstRoot;

  if (firstSegment.startsWith('.')) return markerRoot;

  if (hasSkillManifest(firstRoot)) return firstRoot;
  const secondSegment = segments[1];
  if (secondSegment && !secondSegment.startsWith('.')) {
    const secondRoot = path.join(firstRoot, secondSegment);
    if (hasSkillManifest(secondRoot)) return secondRoot;
  }

  return firstSegment.startsWith('.') || isIgnoredSkillPackagePath(firstSegment)
    ? markerRoot
    : firstRoot;
}

function skillPackageRelPath(rootDir: string | null, childPath: string, fallbackName: string): string {
  if (!rootDir) return fallbackName;
  const rel = path.relative(rootDir, childPath).split(path.sep).join('/');
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : fallbackName;
}

function isIgnoredSkillPathWithRoots(
  filePath: string,
  skillRoot: string | null,
  namespaceRoot: string | null,
): boolean {
  if (namespaceRoot && path.basename(namespaceRoot).startsWith('.')) return true;
  if (!skillRoot) {
    return isIgnoredSkillPackagePath(
      skillPackageRelPath(namespaceRoot, filePath, path.basename(filePath)),
    );
  }
  if (isIgnoredSkillPackagePath(skillPackageRelPath(skillRoot, filePath, path.basename(filePath)))) {
    return true;
  }
  if (namespaceRoot && skillRoot !== namespaceRoot) {
    const namespacePrefix = skillPackageRelPath(namespaceRoot, path.dirname(skillRoot), '');
    if (namespacePrefix && isIgnoredSkillPackagePath(namespacePrefix)) return true;
  }
  return false;
}

function isIgnoredSkillFilePath(filePath: string, attestedRoot?: string): boolean {
  if (attestedRoot) {
    try {
      const realRoot = fs.realpathSync.native(attestedRoot);
      return isIgnoredSkillPackagePath(skillPackageRelPath(realRoot, filePath, path.basename(filePath)));
    } catch {
      return true;
    }
  }
  return isIgnoredSkillPathWithRoots(
    filePath,
    findSkillRootForPath(filePath),
    findNamespaceRootForPath(filePath),
  );
}

export async function readSkillRawFile(params: { filePath: string } & SkillReadGrant): Promise<{
  success: boolean;
  content?: string;
  error?: string;
}> {
  const { filePath, attestedRoot } = params;
  if (!filePath || !path.isAbsolute(filePath)) {
    return { success: false, error: 'filePath must be an absolute path' };
  }
  if (path.normalize(filePath).split(path.sep).includes('..')) {
    return { success: false, error: 'filePath contains traversal segments' };
  }
  const resolvedFilePath = resolveReadableExistingSkillPath(filePath, params);
  if (!resolvedFilePath) {
    return { success: false, error: 'path is not under a recognized skills directory' };
  }
  if (isIgnoredSkillFilePath(attestedRoot ? resolvedFilePath : filePath, attestedRoot)) {
    return { success: false, error: 'path is excluded from SkillHub packages' };
  }
  try {
    const stat = fs.statSync(resolvedFilePath);
    if (!stat.isFile()) return { success: false, error: 'path is not a file' };
    if (stat.size > EDIT_SIZE_CAP_READ) {
      return { success: false, error: `文件超过 ${Math.round(EDIT_SIZE_CAP_READ / 1024)} KB,请用外部编辑器` };
    }
    const content = fs.readFileSync(resolvedFilePath, 'utf-8');
    return { success: true, content };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function sameEntry(file: string, previous: fs.BigIntStats): boolean {
  const current = fs.lstatSync(file, { bigint: true });
  return current.dev === previous.dev && current.ino === previous.ino && !current.isSymbolicLink();
}

function removeSkillStage(file: string): void {
  try { fs.unlinkSync(file); } catch { }
}

export interface SkillFileCommit {
  realPath: string;
  dev: string;
  ino: string;
}

export async function writeSkillFile(params: { filePath: string; content: string }, assertWritable?: () => void,
  onCommitted?: (commit: SkillFileCommit) => void): Promise<{ success: boolean; error?: string }> {
  const { filePath, content } = params;
  if (!filePath || !path.isAbsolute(filePath)) {
    return { success: false, error: 'filePath must be an absolute path' };
  }
  if (!isLexicallyAllowedSkillPath(filePath)) {
    return { success: false, error: 'path is not under a recognized skills directory' };
  }
  let file: fs.BigIntStats;
  try {
    file = fs.lstatSync(filePath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { success: false, error: code === 'ENOENT' || code === 'ENOTDIR'
      ? '文件不存在,本期不允许创建新文件' : 'Could not verify the Skill file' };
  }
  if (file.isSymbolicLink()) return { success: false, error: 'refusing to write through a symbolic link' };
  if (!file.isFile()) return { success: false, error: 'path is not a file' };
  const resolvedFilePath = resolveAllowedExistingSkillPath(filePath);
  if (!resolvedFilePath) return { success: false, error: 'path is not under a recognized skills directory' };
  if (isIgnoredSkillFilePath(filePath)) return { success: false, error: 'path is excluded from SkillHub packages' };
  if (Buffer.byteLength(content, 'utf-8') > EDIT_SIZE_CAP_WRITE) {
    return { success: false, error: `内容超过 ${Math.round(EDIT_SIZE_CAP_WRITE / 1024)} KB,拒绝写入` };
  }
  assertWritable?.();
  let temporary: string | undefined;
  try {
    if (!sameEntry(resolvedFilePath, file)) throw new Error('Skill content changed; refresh and retry');
    const existingStat = fs.statSync(resolvedFilePath);
    if (existingStat.size > EDIT_SIZE_CAP_WRITE) {
      return { success: false, error: `文件超过 ${Math.round(EDIT_SIZE_CAP_WRITE / 1024)} KB,请用外部编辑器` };
    }
    const bytes = fs.readFileSync(resolvedFilePath);
    if (!isRewritableText(bytes)) {
      return { success: false, error: '文件不是 UTF-8 编码，无法保存，原文件未改动' };
    }
    temporary = stageExclusiveFileSync(resolvedFilePath, content, Number(file.mode & 0o777n), '.xdt-tmp');
    const staged = fs.lstatSync(temporary, { bigint: true });
    assertWritable?.();
    if (resolveAllowedExistingSkillPath(filePath) !== resolvedFilePath
      || !sameEntry(filePath, file) || !sameEntry(resolvedFilePath, file)) {
      throw new Error('Skill content changed; refresh and retry');
    }
    renameSyncWithRetry(temporary, resolvedFilePath, true);
    temporary = undefined;
    onCommitted?.({ realPath: resolvedFilePath, dev: staged.dev.toString(), ino: staged.ino.toString() });
    return { success: true };
  } catch (err) {
    assertWritable?.();
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (temporary) removeSkillStage(temporary);
  }
}

export async function renameLocalSkill(params: {
  absolutePath: string;
  newName: string;
}, canMutate: () => boolean = () => true, assertSource?: () => void,
  onDirectoryMoved?: (destination: string) => void): Promise<{ success: true; newAbsolutePath: string } | { success: false; error: string }> {
  const { absolutePath, newName } = params;

  if (!absolutePath || !path.isAbsolute(absolutePath)) {
    return { success: false, error: 'absolutePath must be an absolute path' };
  }
  if (path.normalize(absolutePath).split(path.sep).includes('..')) {
    return { success: false, error: 'absolutePath contains traversal segments' };
  }
  if (!resolveAllowedExistingSkillPath(absolutePath)) {
    return { success: false, error: 'path is not under a recognized skills directory' };
  }
  if (!/^[a-z0-9-]+$/.test(newName)) {
    return { success: false, error: '新名字格式必须是 [a-z0-9-]+' };
  }

  let stat: fs.BigIntStats;
  try {
    stat = fs.lstatSync(absolutePath, { bigint: true });
  } catch {
    return { success: false, error: '目录不存在' };
  }
  if (stat.isSymbolicLink()) {
    return { success: false, error: '符号链接 skill 不支持重命名' };
  }
  if (!stat.isDirectory()) {
    return { success: false, error: 'absolutePath 不是目录' };
  }

  const oldName = path.basename(absolutePath);
  if (oldName === newName) {
    return { success: true, newAbsolutePath: absolutePath };
  }

  const parentDir = path.dirname(absolutePath);
  const newAbsolutePath = path.join(parentDir, newName);

  if (fs.lstatSync(newAbsolutePath, { bigint: true, throwIfNoEntry: false })) {
    return { success: false, error: `本地已存在同名 skill: ${newName}` };
  }

  const oldSkillMd = path.join(absolutePath, 'SKILL.md');
  let skillMdStat: fs.BigIntStats;
  try {
    skillMdStat = fs.lstatSync(oldSkillMd, { bigint: true });
  } catch {
    return { success: false, error: 'SKILL.md 不存在,无法改名' };
  }
  if (skillMdStat.isSymbolicLink()) {
    return { success: false, error: '符号链接 SKILL.md 不支持重命名' };
  }
  if (!skillMdStat.isFile()) {
    return { success: false, error: 'SKILL.md 不存在,无法改名' };
  }

  const releases: Array<() => void> = [];
  for (const name of new Set([oldName, newName].map(skillInstallLockKey))) {
    const release = tryAcquireSkillInstallLock(name, 'local-rename');
    if (!release) {
      releases.forEach((unlock) => unlock());
      return { success: false, error: 'Skill is busy; retry after the current operation' };
    }
    releases.push(release);
  }
  const newSkillMd = path.join(newAbsolutePath, 'SKILL.md');
  const backupPath = `${newSkillMd}.xdt-rename-${randomUUID()}`;
  let renamed = false;
  let backedUp = false;
  let temporary: string | undefined;
  const checkScope = () => {
    if (!canMutate()) throw new Error('Skill mutation context changed');
  };
  const checkSource = () => { checkScope(); assertSource?.(); };
  let releaseShared: SkillMutationRelease | null = null;
  try {
    releaseShared = await acquireSharedSkillMutationLease([oldName, newName], undefined, { beforeAttempt: checkSource });
    checkSource();
    if (!releaseShared) return { success: false, error: 'Skill is busy; retry after the current operation' };
    await renameSkillWithActivation(absolutePath, newAbsolutePath, () => {
      const verify = () => {
        checkSource();
        if (!sameEntry(absolutePath, stat) || fs.lstatSync(newAbsolutePath, { bigint: true, throwIfNoEntry: false })
          || !sameEntry(oldSkillMd, skillMdStat)) {
          throw new Error('Skill content changed; refresh and retry');
        }
      };
      verify();
      const bytes = fs.readFileSync(oldSkillMd);
      assertRewritableSkillMd(bytes);
      const parsed = parseFrontmatterDocument(bytes.toString('utf-8'));
      const data = (parsed.data && typeof parsed.data === 'object' ? parsed.data : {}) as Record<string, unknown>;
      data.name = newName;
      temporary = stageExclusiveFileSync(oldSkillMd, stringifyFrontmatterDocument(parsed.content, data), Number(skillMdStat.mode & 0o777n), '.xdt-tmp');
      verify();
      renameSyncWithRetry(absolutePath, newAbsolutePath, true);
      renamed = true;
      temporary = path.join(newAbsolutePath, path.basename(temporary));
      onDirectoryMoved?.(newAbsolutePath);
      checkScope();
      renameSyncWithRetry(newSkillMd, backupPath, true);
      backedUp = true;
      checkScope();
      renameSyncWithRetry(temporary, newSkillMd, true);
      temporary = undefined;
    }, () => {
      if (renamed) checkScope();
      else checkSource();
      return true;
    });
    try { fs.unlinkSync(backupPath); } catch { }
    return { success: true, newAbsolutePath };
  } catch (err) {
    if (renamed) {
      try {
        if (backedUp) renameSyncWithRetry(backupPath, newSkillMd, true);
        if (temporary) { removeSkillStage(temporary); temporary = undefined; }
        renameSyncWithRetry(newAbsolutePath, absolutePath, true);
      } catch (rollbackError) {
        return { success: false, error: `Skill rename and rollback failed: ${String(rollbackError)}` };
      }
    }
    return { success: false, error: `Skill rename failed: ${String(err)}` };
  } finally {
    if (temporary) removeSkillStage(temporary);
    await releaseShared?.();
    releases.forEach((unlock) => unlock());
  }
}
