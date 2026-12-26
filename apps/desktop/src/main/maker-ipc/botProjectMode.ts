import type { ProjectAliasScope } from '../localDb/ipc/projectAliasesCore.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';

import { MEMORY_STORAGE_MIGRATION_RECEIPT, MemoryError, type MemoryScopeDirectory, parseFilename } from '@cindy/maker-core';
import { createSnapshotDetailed } from '../git-snapshot/gitSnapshotService.js';
import { normalizeRecentWorkdirPath } from '../localDb/ipc/recentWorkdirsCore.js';
import { createLogger } from '../logger.js';
import { gitExec, GitExecError } from '../worktree/gitExec.js';
import { detectCwd } from '../worktree/WorktreeManager.js';
import { botProfileDir, botProfileMemoryDir, ensureBotWorkspaceDir } from './botProfileFolder.js';
import {
  hasTeammateUpgraded,
  TEAMMATE_MEMORY_MOVE_RECEIPT_FILE,
  legacyTeammateProjectMemoryDir,
  type TeammateMemoryDir,
  teammateProjectMemoryDir,
  unlinkedTeammateProjectMemoryDir,
} from './botProjectMemory.js';
import { BOT_PROJECT_GITIGNORE, ensureTeammateProjectIgnored, isTeammateProjectIgnoreReady } from './botProjectGitignore.js';
import { setBotProjectSkillsDir } from './botSkillStore.js';
import { TEAMMATE_TEMPLATE_VERSION, applyTeammateTemplate, type ReadPreviousTemplate } from './botProjectTemplate.js';
import type { ProjectScheduleConfig } from '../scheduler-host/project-automation-loader.js';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import type { BotProjectRepositoryStatus } from '../../shared/botProjectMode.js';

const log = createLogger('maker-ipc:bot-project-mode');

async function writeIfMissing(filePath: string, content: string): Promise<boolean> {
  try {
    await fs.writeFile(filePath, content, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

async function readEntries(dir: string) {
  return fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

async function sameContent(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([fs.readFile(a), fs.readFile(b)]);
  return left.equals(right);
}

async function besideName(file: string): Promise<string> {
  const ext = path.extname(file);
  const stem = file.slice(0, file.length - ext.length);
  for (let index = 1; ; index++) {
    const candidate = `${stem}-from-v1${index === 1 ? '' : `-${index}`}${ext}`;
    if (!await fs.lstat(candidate).then(() => true, () => false)) return candidate;
  }
}

async function besideDir(dir: string): Promise<string> {
  for (let index = 1; ; index++) {
    const candidate = `${dir}-from-v1${index === 1 ? '' : `-${index}`}`;
    const kind = await kindAt(candidate);
    if (kind === null || kind === 'dir') return candidate;
  }
}

async function copyMemoryRecords(source: TeammateMemoryDir, targetDir: string, assertWritable?: () => void): Promise<number> {
  const sourceDir = typeof source === 'string' ? source : source.dir;
  const checkSource = () => {
    if (typeof source !== 'string' && !source.isCurrent()) throw new MemoryError('invalid-scope', 'Legacy memory directory changed during migration');
  };
  checkSource();
  const entries = await readEntries(sourceDir);
  let copied = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !parseFilename(entry.name)) continue;
    assertWritable?.();
    await fs.mkdir(targetDir, { recursive: true });
    try {
      assertWritable?.();
      const from = path.join(sourceDir, entry.name);
      const to = path.join(targetDir, entry.name);
      if (typeof source === 'string') {
        await fs.copyFile(from, to, fsConstants.COPYFILE_EXCL);
      } else {
        checkSource();
        const staged = path.join(targetDir, entry.name + '.' + process.pid + '.' + randomUUID() + '.tmp');
        try {
          await fs.copyFile(from, staged, fsConstants.COPYFILE_EXCL);
          assertWritable?.();
          checkSource();
          await fs.copyFile(staged, to, fsConstants.COPYFILE_EXCL);
        } finally {
          await fs.rm(staged, { force: true });
        }
      }
      copied++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  checkSource();
  return copied;
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function kindAt(file: string): Promise<'file' | 'dir' | 'other' | null> {
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  return stat.isSymbolicLink() ? 'other' : stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other';
}

async function mergeSkillTree(sourceRoot: string, source: string, target: string, skipped: string[],
  ancestors: Set<string>, assertWritable?: () => void): Promise<number> {
  const realSource = await fs.realpath(source);
  if (ancestors.has(realSource)) return 0;
  ancestors.add(realSource);
  try {
    return await mergeSkillEntries(sourceRoot, source, target, skipped, ancestors, assertWritable);
  } finally {
    ancestors.delete(realSource);
  }
}

async function mergeSkillEntries(sourceRoot: string, source: string, target: string, skipped: string[],
  ancestors: Set<string>, assertWritable?: () => void): Promise<number> {
  let written = 0;
  for (const entry of await readEntries(source)) {
    const from = path.join(source, entry.name);
    let to = path.join(target, entry.name);
    let real = from;
    let stat = await fs.lstat(from);
    if (stat.isSymbolicLink()) {
      const resolved = await fs.realpath(from).catch(() => null);
      if (!resolved || !inside(sourceRoot, resolved)) {
        skipped.push(path.relative(path.dirname(sourceRoot), from));
        continue;
      }
      real = resolved;
      stat = await fs.stat(resolved);
    }
    if (!stat.isDirectory() && !stat.isFile()) continue;
    const kind = stat.isDirectory() ? 'dir' : 'file';
    const existing = await kindAt(to);
    if (existing !== null && existing !== kind) to = kind === 'dir' ? await besideDir(to) : await besideName(to);
    if (kind === 'dir') {
      if (ancestors.has(real)) continue;
      assertWritable?.();
      await fs.mkdir(to, { recursive: true });
      written += await mergeSkillTree(sourceRoot, real, to, skipped, ancestors, assertWritable);
      continue;
    }
    try {
      assertWritable?.();
      await fs.copyFile(real, to, fsConstants.COPYFILE_EXCL);
      written++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (await sameContent(real, to)) continue;
      const siblings = (await readEntries(target)).filter((item) => item.isFile()).map((item) => path.join(target, item.name))
        .filter((file) => file !== to && path.basename(file).startsWith(`${path.basename(to, path.extname(to))}-from-v1`));
      let present = false;
      for (const sibling of siblings) if (await sameContent(real, sibling)) present = true;
      if (present) continue;
      const fallback = await besideName(to);
      assertWritable?.();
      await fs.copyFile(real, fallback, fsConstants.COPYFILE_EXCL);
      written++;
    }
  }
  return written;
}

async function copySkillFolders(sourceDir: string, workspace: string, assertWritable?: () => void): Promise<{ copied: number; skippedLinks: string[]; targetDir: string }> {
  let copied = 0;
  const skippedLinks: string[] = [];
  let targetDir = path.join(workspace, '.agents', 'skills');
  for (const dir of [path.join(workspace, '.agents'), targetDir]) {
    const kind = await kindAt(dir);
    if (kind !== null && kind !== 'dir') { targetDir = await besideDir(path.join(workspace, 'skills')); break; }
  }
  const root = await fs.realpath(sourceDir).catch(() => sourceDir);
  for (const entry of await readEntries(sourceDir)) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (await kindAt(path.join(path.dirname(sourceDir), 'disabled-skills', entry.name)) !== null) continue;
    const skillRoot = path.join(root, entry.name);
    let target = path.join(targetDir, entry.name);
    const existing = await kindAt(target);
    if (existing !== null && existing !== 'dir') target = await besideDir(target);
    assertWritable?.();
    await fs.mkdir(target, { recursive: true });
    if (await mergeSkillTree(skillRoot, skillRoot, target, skippedLinks, new Set(), assertWritable) > 0) copied++;
  }
  return { copied, skippedLinks, targetDir };
}

export { BOT_PROJECT_LOCAL_GITIGNORE, BOT_PROJECT_MEMORY_GITIGNORE, ensureTeammateProjectIgnored } from './botProjectGitignore.js';

async function isOwnRepository(workspace: string): Promise<boolean> {
  return fs.lstat(path.join(workspace, '.git')).then(() => true, () => false);
}

async function snapshotTeammateProject(botId: string, workspace: string, label: string, assertWritable?: () => void): Promise<void> {
  if (!await isOwnRepository(workspace)) return;
  if (!await isTeammateProjectIgnoreReady(workspace).catch(() => false)) {
    log.info('teammate project version deferred until its .gitignore is completed', { botId, label });
    return;
  }
  try {
    assertWritable?.();
    await createSnapshotDetailed(workspace, { label, meta: { sessionId: 'bot-project', kind: 'manual' }, assertCurrent: assertWritable });
  } catch (error) {
    assertWritable?.();
    log.warn('teammate project snapshot failed', { botId, error: String(error) });
  }
}

export async function moveTeammateMemoryIntoProject(input: {
  botId: string;
  ownerRoot: string;
  workspace: string;
  assertWritable?: () => void;
}): Promise<number | null> {
  const receipt = path.join(botProfileDir(input.ownerRoot, input.botId), TEAMMATE_MEMORY_MOVE_RECEIPT_FILE);
  if (await fs.lstat(receipt).then(() => true, () => false)) return null;
  const target = unlinkedTeammateProjectMemoryDir(input.workspace);
  let source: MemoryScopeDirectory | null;
  try {
    source = await legacyTeammateProjectMemoryDir(input.ownerRoot, input.workspace);
  } catch (error) {
    if (error instanceof MemoryError && error.code === 'invalid-scope') return null;
    throw error;
  }
  const copied = source ? await copyMemoryRecords(source, target, input.assertWritable) : 0;
  input.assertWritable?.();
  await fs.mkdir(target, { recursive: true });
  input.assertWritable?.();
  await writeIfMissing(path.join(target, MEMORY_STORAGE_MIGRATION_RECEIPT),
    `${JSON.stringify({ schemaVersion: 1, migratedAt: new Date().toISOString() })}\n`);
  if (copied > 0) await snapshotTeammateProject(input.botId, input.workspace, 'Move teammate memory into the project', input.assertWritable);
  input.assertWritable?.();
  await fs.writeFile(receipt, `${JSON.stringify({ version: 1, movedAt: new Date().toISOString(), copied }, null, 2)}\n`, 'utf8');
  if (copied > 0) log.info('teammate memory moved into its project', { botId: input.botId, copied });
  return copied;
}

export function templateFromProjectHistory(workspace: string): ReadPreviousTemplate {
  return async (relative, sha256) => {
    if (!await isOwnRepository(workspace)) return null;
    const file = relative.split(path.sep).join('/');
    const { stdout } = await gitExec(['log', '--format=%H', '--diff-filter=AM', '-n', sha256 ? '50' : '1', '--', file], workspace, { timeoutMs: 10_000 });
    for (const commit of stdout.split('\n').map(line => line.trim()).filter(Boolean)) {
      const shown = await gitExec(['show', `${commit}:${file}`], workspace, { timeoutMs: 10_000 }).catch(() => null);
      if (shown && (!sha256 || createHash('sha256').update(shown.stdout).digest('hex') === sha256)) return shown.stdout;
    }
    return null;
  };
}

export async function ensureTeammateTemplate(input: { botId: string; displayName: string; workspace: string }): Promise<boolean> {
  const applied = await applyTeammateTemplate(input.workspace, input.displayName, undefined, undefined,
    templateFromProjectHistory(input.workspace));
  if (applied) await snapshotTeammateProject(input.botId, input.workspace, `Apply teammate template v${TEAMMATE_TEMPLATE_VERSION}`);
  return applied;
}

async function inspectWorkspaceRepository(workspace: string, repairSafeDirectory = true): Promise<'ready' | 'unborn' | 'missing' | 'unavailable'> {
  const before = await detectCwd(workspace, { repairSafeDirectory });
  const probeOptions = { timeoutMs: 10_000, repairSafeDirectory };
  if (!before.gitInstalled) return 'unavailable';
  const [ownRoot, repoRoot] = await Promise.all([
    fs.realpath(workspace),
    before.repoRoot ? fs.realpath(before.repoRoot).catch(() => before.repoRoot) : Promise.resolve(null),
  ]);
  if (before.isGitRepo && repoRoot === ownRoot) {
    try {
      await gitExec(['rev-parse', '--verify', 'HEAD^{commit}'], workspace, probeOptions);
      return 'ready';
    } catch (error) {
      if (!(error instanceof GitExecError) || error.exitCode !== 128
        || error.timedOut || error.aborted || error.cleanupUnconfirmed) throw error;
      const { stdout } = await gitExec(['symbolic-ref', '--quiet', 'HEAD'], workspace, probeOptions);
      const branch = stdout.trim();
      if (!branch.startsWith('refs/heads/')) throw error;
      try {
        await gitExec(['show-ref', '--verify', '--quiet', branch], workspace, probeOptions);
      } catch (refError) {
        if (!(refError instanceof GitExecError) || refError.exitCode !== 1
          || refError.stderr.trim() || refError.timedOut || refError.aborted || refError.cleanupUnconfirmed) throw refError;
        return 'unborn';
      }
      throw error;
    }
  }
  const gitEntry = await fs.lstat(path.join(workspace, '.git')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (gitEntry) throw new Error('Existing buddy repository could not be read');
  return 'missing';
}

export async function readWorkspaceRepositoryStatus(workspace: string): Promise<BotProjectRepositoryStatus> {
  try {
    const state = await inspectWorkspaceRepository(workspace, false);
    if (state === 'ready' || state === 'unavailable') return state;
    if (state === 'missing') return 'not-ready';
    for (const identity of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
      await gitExec(['var', identity], workspace, { timeoutMs: 10_000, repairSafeDirectory: false, extraEnv: { LC_ALL: 'C' } });
    }
    return 'not-ready';
  } catch (error) {
    if (error instanceof GitExecError && error.exitCode === 128
      && /identity unknown|unable to auto-detect|empty ident|no (?:name|email) was given/i.test(error.stderr)) return 'needs-identity';
    return 'failed';
  }
}

const repositoryPreparations = new Map<string, Promise<'initialized' | 'already-git' | 'unavailable'>>();

export function ensureWorkspaceRepository(workspace: string, assertWritable?: () => void): Promise<'initialized' | 'already-git' | 'unavailable'> {
  assertWritable?.();
  const key = path.resolve(workspace);
  const pending = repositoryPreparations.get(key);
  if (pending) return pending;
  const attempt = initializeWorkspaceRepository(workspace, assertWritable).finally(() => {
    if (repositoryPreparations.get(key) === attempt) repositoryPreparations.delete(key);
  });
  repositoryPreparations.set(key, attempt);
  return attempt;
}

async function initializeWorkspaceRepository(workspace: string, assertWritable?: () => void): Promise<'initialized' | 'already-git' | 'unavailable'> {
  const state = await inspectWorkspaceRepository(workspace, !assertWritable);
  if (state === 'unavailable') return state;
  if (state === 'ready') return 'already-git';
  if (await ensureTeammateProjectIgnored({ workspace, assertWritable }) === 'failed') {
    assertWritable?.();
    throw new Error('Buddy project .gitignore could not be completed');
  }
  if (state === 'missing') {
    assertWritable?.();
    await writeIfMissing(path.join(workspace, '.gitignore'), BOT_PROJECT_GITIGNORE);
    await gitExec(['init'], workspace, {
      timeoutMs: 10_000, assertBeforeSpawn: assertWritable, ...(assertWritable ? { repairSafeDirectory: false } : {}),
    });
  }
  await createInitialWorkspaceSnapshot(workspace, assertWritable);
  return 'initialized';
}

async function createInitialWorkspaceSnapshot(workspace: string, assertWritable?: () => void): Promise<void> {
  const snapshot = await createSnapshotDetailed(workspace, {
    label: 'Start teammate project',
    meta: { sessionId: 'bot-project', kind: 'manual' },
    allowEmpty: true,
    assertCurrent: assertWritable,
  });
  if (!snapshot.commit) throw new Error('Buddy initial version was not created');
}

export const BOT_PROJECT_MEMORY_REVIEW_ID = 'teammate-memory-review';

const MEMORY_REVIEW_INSTRUCTIONS = `. Keep only durable, useful knowledge in this project's memory and reusable, proven procedures in its skills. Search existing files first: update a related record or skill instead of adding a duplicate. Review related existing material for duplication, contradictions, obsolete status and unnecessary detail; keep concise facts and actionable steps, not conversation logs or one-off task progress. Preserve the owner's rules and intent. Before merging or removing content, verify the evidence and keep a recoverable copy or a targeted Git commit; leave uncertain items intact. Read .cindy/memory/README.md before memory maintenance. Skills live in .agents/skills; keep SKILL.md focused and move detailed examples to on-demand references when useful. Do not invent a skill just because a review ran. If no meaningful improvement is justified, finish quietly.`;

export type BotDefaultProjectSchedule = Omit<ProjectScheduleConfig,
  'followTeammateModel' | 'model' | 'agentKind' | 'modelAgentKind' | 'modelAgentDeviceId'
  | 'providerId' | 'agentDeviceId' | 'effort' | 'fastMode'>;

export function createBotDefaultProjectSchedule(
  defaults: BotDefaultProjectSchedule,
  current?: ProjectScheduleConfig,
): ProjectScheduleConfig {
  return { ...defaults, ...current,
    followTeammateModel: current ? current.followTeammateModel : true };
}

export function botProjectMemoryReview(input: {
  botId: string;
  displayName: string;
  route?: BotModelRoute | null;
  timezone: string;
  title: string;
}): BotDefaultProjectSchedule {
  const name = input.displayName.trim() || input.botId;
  return {
    id: BOT_PROJECT_MEMORY_REVIEW_ID,
    name: input.title.replace('{{name}}', name),
    prompt: `Review ${name}'s conversations since the last completed review (teammate id ${input.botId})${MEMORY_REVIEW_INSTRUCTIONS}`,
    cronExpr: '30 3 * * *',
    timezone: input.timezone,
    recurring: true,
    persistentSession: true,
    silentWhenIdle: true,
  };
}

export async function ensureBotProjectAutomations(_input: {
  botId: string;
  displayName: string;
  workingDir: string;
  route?: BotModelRoute | null;
  addMissing?: boolean;
}): Promise<boolean> {
  return false;
}

export interface BotProjectPreparation {
  workingDir: string;
  repository: 'initialized' | 'already-git' | 'unavailable' | 'failed';
  registered: boolean;
  memoriesCopied: number;
  skillsCopied: number;
  skippedSkillLinks: string[];
}

export interface BotProjectWorkspaceInput {
  aliasScope?: ProjectAliasScope;
  botId: string;
  displayName: string;
  ownerRoot: string;
  legacyUserDataDir?: string;
  assertWritable?: () => void;
}

export async function prepareBotProjectWorkspace(
  input: BotProjectWorkspaceInput,
  nameBotProject: ReturnType<typeof createBotProjectNamer>,
): Promise<BotProjectPreparation> {
  const { assertWritable } = input;
  assertWritable?.();
  const workspace = await ensureBotWorkspaceDir(input.ownerRoot, input.botId, input.legacyUserDataDir, assertWritable);
  const ignore = await ensureTeammateProjectIgnored({ botId: input.botId, workspace, assertWritable });
  const moved = await moveTeammateMemoryIntoProject({ botId: input.botId, ownerRoot: input.ownerRoot, workspace, assertWritable });
  const alreadyUpgraded = await hasTeammateUpgraded(input.ownerRoot, input.botId);
  const v1Copied = alreadyUpgraded ? 0 : await copyMemoryRecords(botProfileMemoryDir(input.ownerRoot, input.botId), teammateProjectMemoryDir(workspace), assertWritable);
  const memoriesCopied = (moved ?? 0) + v1Copied;
  const skills = alreadyUpgraded
    ? { copied: 0, targetDir: path.join(workspace, '.agents', 'skills'), skippedLinks: [] }
    : await copySkillFolders(path.join(botProfileDir(input.ownerRoot, input.botId), 'skills'), workspace, assertWritable);
  if (skills.copied > 0 && skills.targetDir !== path.join(workspace, '.agents', 'skills')) {
    skills.skippedLinks.push(`.agents/skills is a link, so the skills were put in ${path.relative(workspace, skills.targetDir)}/`);
  }
  const templated = await applyTeammateTemplate(workspace, input.displayName, undefined, undefined, templateFromProjectHistory(workspace), assertWritable);
  assertWritable?.();
  await writeIfMissing(path.join(workspace, 'CLAUDE.md'), '@AGENTS.md\n');
  assertWritable?.();
  setBotProjectSkillsDir(input.ownerRoot, input.botId, true);
  let repository: BotProjectPreparation['repository'];
  try {
    repository = ignore === 'ready' ? await ensureWorkspaceRepository(workspace, assertWritable) : 'failed';
    if (repository === 'already-git' && v1Copied > 0) {
      await snapshotTeammateProject(input.botId, workspace, 'Copy teammate memories into the project', assertWritable);
    }
    if (repository === 'already-git' && templated) {
      await snapshotTeammateProject(input.botId, workspace, `Apply teammate template v${TEAMMATE_TEMPLATE_VERSION}`, assertWritable);
    }
  } catch (error) {
    assertWritable?.();
    log.warn('teammate project repository setup failed', { botId: input.botId, error: String(error) });
    repository = 'failed';
  }
  const projectDir = normalizeRecentWorkdirPath(workspace);
  if (projectDir) {
    assertWritable?.();
    if (input.aliasScope) await nameBotProject(input.botId, projectDir, input.displayName, undefined, input.aliasScope);
    else await nameBotProject(input.botId, projectDir, input.displayName);
  }
  return { workingDir: workspace, repository, registered: false, memoriesCopied, skillsCopied: skills.copied, skippedSkillLinks: skills.skippedLinks };
}

export function botProjectName(displayName: string): string {
  return `Buddy ${displayName.trim()}`;
}

export function createBotProjectNamer(aliases: {
  list(client?: ProjectAliasScope['client']): Promise<readonly { projectKey: string; alias: string }[]>;
  upsert(projectKey: string, alias: string, platform?: NodeJS.Platform, scope?: ProjectAliasScope): Promise<unknown>;
}) {
  return async function nameBotProject(botId: string, projectDir: string, displayName: string, previousName?: string, scope?: ProjectAliasScope): Promise<void> {
    const name = displayName.trim();
    if (!name) return;
    const projectKey = `local:${projectDir}`;
    scope?.assertCurrent();
    const entries = scope ? await aliases.list(scope.client) : await aliases.list().catch(() => []);
    scope?.assertCurrent();
    const current = entries.find((row) => row.projectKey === projectKey)?.alias?.trim() ?? '';
    const replaceable = new Set(['', name, `Teammate ${name}`,
      ...(previousName?.trim() ? [previousName.trim(), botProjectName(previousName), `Teammate ${previousName.trim()}`] : [])]);
    if (!replaceable.has(current) || current === botProjectName(name)) return;
    if (scope) {
      await aliases.upsert(projectKey, botProjectName(name), undefined, scope);
      scope.assertCurrent();
      return;
    }
    await aliases.upsert(projectKey, botProjectName(name)).catch((error) => {
      log.warn('teammate project name failed', { botId, error: String(error) });
    });
  };
}
