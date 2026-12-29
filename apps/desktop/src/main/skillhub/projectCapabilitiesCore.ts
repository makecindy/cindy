import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { rememberVerifiedCheckout } from '../cindy-brain/ghostWorkdirPrefs.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertProjectRootSync, resolvePersistedProjectRoot, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import { collapseWorktreeDirForGrouping, groupingWorktreeRoot } from '@cindy/maker-shared/worktree-paths';
import { readAtResourceRootGrants } from '../projectDirectoryStore.js';
import { listRegisteredProjectPaths, registrationGeneration } from '../localDb/ipc/recentWorkdirsCore.js';
import { getDbClient } from '../localDb/client/current.js';
import { createReadOnlyGitBudget, readOnlyGitExec } from '../worktree/readOnlyGit.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { physicalIdentity, projectRootKey } from './skillScanGrants.js';
import { isPathWithin } from './skillPathPolicy.js';
import { ownerPathPolicy } from './skillOwnerPolicyCore.js';
import { tryAcquireSkillInstallLock } from './installLock.js';
import { isPluginManagedSkillPath } from './localSkillTarget.js';
import { projectDisabledKeys, readDisabledSkillPathsForListing, setCindySkillEnabled, setProjectSkillDisabled, skillActivationKey } from './activationPreferences.js';
import type { ScanResult, Skill } from './scanner.js';

export type ProjectSelection = { directory: string; view: string };
export type ProjectSkillUpdate = { contextId: string; id: string; disabled: boolean };
export type ProjectSkillRow = {
  id: string; name: string; description: string; source: string;
  exclusive: boolean; globallyDisabled: boolean; disabled: boolean;
};
export type ProjectSkillList = { contextId: string; skills: ProjectSkillRow[] };
const picks = new WeakMap<object, { scope: string; root: ProjectRootIdentity }>();
export function rememberCapabilityPick(frame: object, scope: string, root: ProjectRootIdentity) {
  if (scope === activeOwnerScopeKey() && !isAppSessionBoundaryPending()) picks.set(frame, { scope, root });
}

export function capabilityPick(frame: object) {
  const pick = picks.get(frame);
  return pick?.scope === activeOwnerScopeKey() ? pick?.root : undefined;
}

type Caller = { picked?: ProjectRootIdentity; owner: string | null; document: string; check(): void };
type Entry = { skill: Skill; identity: string; aliases: string[]; exclusive: boolean };

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Select the main project first');
}

export function matchesPrimaryCheckout(git: string, common: string, top: string, expectedCommon: string,
  expectedTop: string, relative = path.relative): boolean {
  return relative(git, expectedCommon) === '' && relative(common, expectedCommon) === '' && relative(top, expectedTop) === '';
}

export async function resolveProjectSelection(directory: string, check: () => void, picked?: ProjectRootIdentity) {
  const key = projectRootKey(directory);
  if (!key || directory.length > 32768) throwIpcError('INVALID_PARAMS', 'Invalid project');
  check();
  const client = getDbClient();
  const generation = registrationGeneration(client);
  const paths = await listRegisteredProjectPaths(client);
  check();
  const roots = readAtResourceRootGrants(paths).filter(grant => !grant.attachmentScope);
  const find = (dir: string) => roots.find(({ root }) => projectRootKey(root.path) === projectRootKey(dir))?.root;
  const selected = find(directory) ?? (picked?.path === directory ? picked : undefined) ?? find(collapseWorktreeDirForGrouping(directory));
  if (!selected) unavailable();
  const selectedRoot = await resolvePersistedProjectRoot(selected);
  const cwd = fs.realpathSync.native(directory);
  if (!isPathWithin(selectedRoot.canonical, cwd)) unavailable();
  const identity = physicalIdentity(directory);
  const requiredRoots = new Set([projectRootKey(selectedRoot.path)]);
  const assertDirectory = () => {
    if (client !== getDbClient() || physicalIdentity(directory) !== identity) unavailable();
    let cursor = generation;
    while (cursor.removal) {
      if (requiredRoots.has(projectRootKey(cursor.removal.path))) unavailable();
      cursor = cursor.removal.next;
    }
    if (cursor !== registrationGeneration(client)) unavailable();
    assertProjectRootSync(selectedRoot);
  };
  const assertSelection = () => { check(); assertDirectory(); };
  assertSelection();
  const checkout = groupingWorktreeRoot(directory) ?? directory;
  const inferred = collapseWorktreeDirForGrouping(directory);
  const marker = path.join(checkout, '.git');
  const stat = fs.lstatSync(marker, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) unavailable();
  if (!stat?.isFile()) {
    if (projectRootKey(selectedRoot.path) !== key || (inferred !== directory && !find(inferred))) unavailable();
    return { projectRoot: inferred, worktreeRoot: checkout, workingDir: directory, check: assertSelection };
  }
  const markerIdentity = physicalIdentity(marker);
  const gitPointer = readBoundedFileNoFollowSync(marker, 32768)?.toString('utf8');
  const linked = gitPointer && /^gitdir: ([^\r\n]+)\r?\n?$/.exec(gitPointer)?.[1];
  if (!linked) unavailable();
  const linkedPath = path.resolve(checkout, linked);
  const budget = createReadOnlyGitBudget({ timeoutMs: 5000, assertBeforeSpawn: assertSelection });
  const locate = async (dir: string) => {
    const { stdout } = await readOnlyGitExec(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'], dir, budget);
    const parts = stdout.trimEnd().split(/\r?\n/);
    if (parts.length !== 3 || !parts.every(dir => path.isAbsolute(dir))) unavailable();
    return parts;
  };
  const [git, common, top] = await locate(checkout);
  const checkMarker = () => {
    assertSelection();
    if (physicalIdentity(marker) !== markerIdentity
      || readBoundedFileNoFollowSync(marker, 32768)?.toString('utf8') !== gitPointer) unavailable();
  };
  checkMarker();
  if (path.relative(git, common) === '') {
    if (projectRootKey(selectedRoot.path) !== key || inferred !== directory
      || path.relative(top, cwd) !== '' || path.relative(git, linkedPath) !== '') unavailable();
    return { projectRoot: directory, worktreeRoot: checkout, workingDir: directory, check: checkMarker };
  }
  const permitted = roots.filter(({ root }) => isPathWithin(path.join(root.path, '.git', 'worktrees'), linkedPath)
    || isPathWithin(path.join(root.canonical, '.git', 'worktrees'), linkedPath));
  if (permitted.length !== 1) unavailable();
  const registered = await resolvePersistedProjectRoot(permitted[0].root);
  requiredRoots.add(projectRootKey(registered.path));
  assertSelection();
  const physicalLink = fs.realpathSync.native(linkedPath);
  if (!isPathWithin(path.join(registered.canonical, '.git', 'worktrees'), physicalLink)) unavailable();
  if (path.relative(physicalLink, git) !== '' || path.relative(path.join(registered.canonical, '.git'), common) !== '') unavailable();
  if (path.basename(common) !== '.git' || path.relative(top, fs.realpathSync.native(checkout)) !== '') unavailable();
  const main = registered;
  if (inferred !== directory && projectRootKey(inferred) !== projectRootKey(main.path)) unavailable();
  if (!isPathWithin(main.canonical, common) || !isPathWithin(common, git)
    || !isPathWithin(main.canonical, fs.realpathSync.native(git)) || !isPathWithin(main.canonical, fs.realpathSync.native(common))) unavailable();
  const [mainGit, mainCommon, mainTop] = await locate(main.path);
  if (!matchesPrimaryCheckout(mainGit, mainCommon, mainTop, common, main.canonical)) unavailable();
  const { stdout } = await readOnlyGitExec(['worktree', 'list', '--porcelain', '-z'], main.path, budget);
  const matches = stdout.split('\0\0').filter(block => block.split('\0')[0] === 'worktree ' + top);
  if (matches.length !== 1 || matches[0].includes('\0prunable')) unavailable();
  const verifyDirectory = () => {
    assertDirectory();
    assertProjectRootSync(main);
    if (physicalIdentity(marker) !== markerIdentity
      || readBoundedFileNoFollowSync(marker, 32768)?.toString('utf8') !== gitPointer) unavailable();
  };
  const verify = () => { check(); verifyDirectory(); };
  verify();
  const relation = { projectRoot: main.path, worktreeRoot: checkout, workingDir: directory };
  rememberVerifiedCheckout({ ...relation, check: verifyDirectory });
  return { ...relation, check: verify };
}

export async function prepareProjectCapabilities(opts: {
  workingDir: string; projectDir?: string | null; workspaceKind?: string | null;
  remoteHostId?: string | null; agentDeviceId?: string | null;
}) {
  if (opts.remoteHostId || opts.agentDeviceId || opts.workspaceKind !== 'project' || !opts.workingDir
    || groupingWorktreeRoot(opts.workingDir)) return;
  const owner = activeOwnerScopeKey();
  const check = () => {
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) unavailable();
  };
  const marker = await fs.promises.lstat(path.join(opts.workingDir, '.git')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!marker?.isFile()) return;
  check();
  const paths = await listRegisteredProjectPaths();
  check();
  if (!paths.some(dir => projectRootKey(dir) === projectRootKey(opts.workingDir))) return;
  if (!opts.projectDir || projectRootKey(opts.workingDir) === projectRootKey(opts.projectDir)) {
    const link = readBoundedFileNoFollowSync(path.join(opts.workingDir, '.git'), 32768)?.toString('utf8') ?? '';
    check();
    const git = /^gitdir: (.+)$/m.exec(link)?.[1];
    if (!git || !paths.some(dir => isPathWithin(path.join(dir, '.git', 'worktrees'), path.resolve(opts.workingDir, git)))) return;
  }
  const target = await resolveProjectSelection(opts.workingDir, check);
  if (opts.projectDir && projectRootKey(opts.projectDir) !== projectRootKey(opts.workingDir)
    && projectRootKey(opts.projectDir) !== projectRootKey(target.projectRoot)) unavailable();
}

export function createProjectPluginContexts() {
  const active = new Map<string, { picked?: ProjectRootIdentity; document: string; id: string; directory: string; root: string; check(): void }>();
  async function select(caller: Caller, input: ProjectSelection) {
    if (!caller.owner || !input || typeof input.directory !== 'string' || typeof input.view !== 'string' || !input.view || input.view.length > 128) unavailable();
    const key = JSON.stringify([caller.document, input.view]);
    const id = randomUUID();
    const expires = Date.now() + 300000;
    const check = () => {
      caller.check();
      if (active.get(key)?.id !== id || Date.now() >= expires) unavailable();
    };
    active.delete(key);
    active.set(key, { picked: caller.picked, document: caller.document, id, directory: input.directory, root: '', check: unavailable });
    if (active.size > 64) active.delete(active.keys().next().value!);
    const target = await resolveProjectSelection(input.directory, check, caller.picked);
    target.check();
    active.set(key, { picked: caller.picked, document: caller.document, id, directory: input.directory, root: target.projectRoot, check: target.check });
    return { contextId: id, target };
  }
  async function resolve(caller: Caller, input: ProjectSkillUpdate) {
    if (!input || typeof input.id !== 'string' || !input.id.trim() || typeof input.disabled !== 'boolean') unavailable();
    const context = [...active.values()].find(item => item.id === input.contextId && item.document === caller.document);
    if (!context) unavailable();
    context.check();
    const target = await resolveProjectSelection(context.directory, caller.check, context.picked);
    context.check();
    if (target.projectRoot !== context.root) unavailable();
    return { ...target, check() { context.check(); target.check(); } };
  }
  return {
    async select(caller: Caller, input: ProjectSelection) {
      try { return await select(caller, input); }
      catch (error) {
        if (isIpcError(error)) throw error;
        throwIpcError('PRECONDITION_FAILED', 'Project selection unavailable');
      }
    },
    async resolve(caller: Caller, input: ProjectSkillUpdate) {
      try { return await resolve(caller, input); }
      catch (error) {
        if (isIpcError(error)) throw error;
        throwIpcError('PRECONDITION_FAILED', 'Project selection changed');
      }
    },
  };
}

export function createProjectSkills(ports: {
  scan(directory: string): Promise<ScanResult>;
  managedRoots(): readonly string[];
}) {
  type Context = { picked?: ProjectRootIdentity; document: string; id: string; expires: number; entries: Map<string, Entry>;
    directory: string; root: string; check(): void };
  const contexts = new Map<string, Context>();
  const managed = (skill: Skill) => skill.managedByPlugin || isPluginManagedSkillPath(skill.absolutePath, ports.managedRoots());

  async function list(caller: Caller, input: ProjectSelection): Promise<ProjectSkillList> {
    if (!caller.owner || !input || typeof input.directory !== 'string' || typeof input.view !== 'string' || !input.view || input.view.length > 128) unavailable();
    const key = JSON.stringify([caller.document, input.view]);
    contexts.delete(key);
    const context: Context = { picked: caller.picked, document: caller.document, directory: input.directory, id: randomUUID(), expires: Date.now() + 300000,
      entries: new Map(), root: '', check: unavailable };
    contexts.set(key, context);
    if (contexts.size > 64) contexts.delete(contexts.keys().next().value!);
    const current = () => {
      caller.check();
      if (contexts.get(key) !== context || Date.now() >= context.expires) unavailable();
    };
    const target = await resolveProjectSelection(input.directory, current, caller.picked);
    const policy = ownerPathPolicy(caller.owner);
    if (policy.foreign(target.workingDir) || policy.foreign(target.projectRoot)) unavailable();
    const result = await ports.scan(target.workingDir);
    target.check();
    if (result.sources.some(source => source.kind === 'skill' && source.status.state === 'error')) {
      throwIpcError('PRECONDITION_FAILED', 'Incomplete Skill scan');
    }
    const disabled = projectDisabledKeys(target.projectRoot);
    const global = new Set(readDisabledSkillPathsForListing());
    const seen = new Set<string>();
    const skills: ProjectSkillRow[] = [];
    for (const skill of result.skills.filter(s => s.kind === 'skill').sort((a,b) => a.scope.localeCompare(b.scope))) {
      if (managed(skill) || policy.foreignSkill(skill)) continue;
      const exclusive = skill.scope === 'project';
      if (exclusive && (projectRootKey(skill.projectRoot) !== projectRootKey(target.workingDir)
        || !isPathWithin(fs.realpathSync.native(target.workingDir), fs.realpathSync.native(skill.absolutePath)))) continue;
      const source = skillActivationKey(skill.absolutePath);
      if (seen.has(source)) continue;
      seen.add(source);
      const identity = physicalIdentity(skill.absolutePath);
      const aliases = skill.discoveryPaths ?? [skill.discoveredPath];
      if (!aliases.every(alias => physicalIdentity(alias) === identity)) unavailable();
      const id = createHash('sha256').update(skill.id).update(source).digest('hex');
      if (context.entries.has(id)) unavailable();
      context.entries.set(id, { skill, identity, aliases, exclusive });
      skills.push({ id, name: skill.name, description: skill.description ?? '',
        source: skill.builtIn ? 'builtin' : skill.engine, exclusive,
        globallyDisabled: !exclusive && global.has(source), disabled: exclusive ? global.has(source) : disabled.has(source) });
    }
    context.check = target.check;
    context.root = target.projectRoot;
    return { contextId: context.id, skills };
  }

  async function set(caller: Caller, input: ProjectSkillUpdate) {
    const context = [...contexts.values()].find(item => item.id === input?.contextId && item.document === caller.document);
    const entry = context?.entries.get(input?.id);
    if (!context || !entry || !caller.owner || typeof input.disabled !== 'boolean') unavailable();
    const { skill, aliases, identity, exclusive } = entry;
    context.check();
    const target = await resolveProjectSelection(context.directory, caller.check, context.picked);
    const check = () => {
      context.check();
      target.check();
      if (context.root !== target.projectRoot || managed(skill) || physicalIdentity(skill.absolutePath) !== identity
        || aliases.some(alias => physicalIdentity(alias) !== identity)) unavailable();
      return true;
    };
    check();
    const release = tryAcquireSkillInstallLock(skill.name, 'market-uninstall');
    if (!release) throwIpcError('PRECONDITION_FAILED', 'Skill is being changed');
    try {
      if (exclusive) await setCindySkillEnabled(skill.absolutePath, !input.disabled, check, aliases);
      else await setProjectSkillDisabled(target.projectRoot, skill.absolutePath, input.disabled, aliases, check);
    } finally { release(); }
    return { disabled: input.disabled };
  }
  return {
    async list(caller: Caller, input: ProjectSelection) {
      try { return await list(caller, input); }
      catch (error) {
        if (isIpcError(error)) throw error;
        throwIpcError('INTERNAL', 'Project Skills unavailable');
      }
    },
    async set(caller: Caller, input: ProjectSkillUpdate) {
      try { return await set(caller, input); }
      catch (error) {
        if (isIpcError(error)) throw error;
        throwIpcError('INTERNAL', 'Could not save Skill state');
      }
    },
  };
}
