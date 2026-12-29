import { nonportable } from './portableEntries.js';
import { historyModelLabel, projectFidelity } from '../session-share/projectReplay.pure.js';
import { projectHistoryProof, summarizeContext, validHistoryEvidence, type HistoryEvidence } from './projectReplayCore.js';
import {
  assertGitEntries,
  stageGitHistory,
  reconcileGitHistory,
  type ProjectGit,
} from './projectGitCore.js';
import {
  exclusion,
  listProjectTasks,
  matchesInventory,
  projectInventory,
  type ProjectInventory,
} from './projectInventoryCore.js';
import { checkProjectParent } from './projectBatchCore.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  assertMigrationFile,
  parsePeerAttachmentRef,
  parseSetupMemoryEntries,
  type MigrationFile,
  type ProjectCopyReport,
  type SetupMemoryEntry,
} from '@cindy/device-link';
import { resolveMemoryScopeKey, type MakerMemoryManager } from '@cindy/maker-core';
import { collectMediaUrls } from '../session-share/mediaUrlRewrite.pure.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import type { CommitShareImportRuntimeScope } from '../session-share/sessionShareImportCore.js';
import { inventoryWorktree } from '../worktree/recoveryArchiveIO.js';
import { withWorktreeResourceLocks } from '../worktree/resourceLock.js';
import { gitExec, GitExecError } from '../worktree/gitExec.js';
import { projectUsesGit } from './projectEnvironmentCore.js';
import { assertWorkspaceManifest, packWorkspace, restoreWorkspace, snapshotWorkspace } from './workspace.js';
import { compareProjectFiles } from './projectComparisonCore.js';
import { publishMissing, repositoryState } from './projectFilesCore.js';
import { destinationId, piProof, version } from './projectSessionsCore.js';
import type { TaskMigrationPorts } from './serviceCore.js';
import type { SourceSession } from './sourceInspectionCore.js';

type Snapshot = Awaited<ReturnType<typeof snapshotWorkspace>>;
export interface ProjectDemand {
  full: Set<MigrationFile>;
  partial: Map<MigrationFile, string[]>;
}
interface Tree<File> {
  source: string;
  snapshot: Snapshot;
  state: string;
  archive: File;
  repository?: File;
}
interface PiEvidence {
  digest: string;
  bytes: number;
  count: number;
}
interface Group<File = MigrationFile> {
  members: Array<{ id: string; tree: number; subdir?: string; digest: string; pi?: PiEvidence; evidence?: HistoryEvidence }>;
  team: boolean;
  file: File;
}
interface Bundle<File = MigrationFile> {
  version: 1;
  inventory?: ProjectInventory;
  history?: ProjectGit<File>;
  trees: Tree<File>[];
  groups: Group<File>[];
  notes: SetupMemoryEntry[];
  skipped: string[];
}
interface Common {
  db: Pick<DbClient, 'query' | 'queryOne'>;
  memory: MakerMemoryManager;
  check(): void;
}
export interface ProjectSender extends Common {
  projectDelta?: boolean;
  projectHistory?: boolean;
  projectReplay?: boolean;
  group(id: string): Promise<SourceSession[]>;
  send(file: string): Promise<MigrationFile>;
  exportShare: TaskMigrationPorts['exportSessionShare'];
}
export interface ProjectReceiver extends Common {
  demand?: ProjectDemand;
  deltas?: Map<MigrationFile, { snapshot: Snapshot; file: MigrationFile }>;
  exportShare: TaskMigrationPorts['exportSessionShare'];
  receive(file: MigrationFile, target: string): Promise<unknown>;
  scope: Omit<CommitShareImportRuntimeScope, 'migration'>;
  importer: Pick<TaskMigrationPorts, 'inspectShareFile' | 'commitShareImport' | 'cancelShareDraft'>;
  register(directory: string): Promise<void>;
  busy(id: string): boolean;
  notify(id: string): void;
  models(): Promise<
    NonNullable<NonNullable<CommitShareImportRuntimeScope['migration']>['agentPrefs']>
  >;
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function invalid(): never {
  throw new Error('MIGRATION_INVALID_MANIFEST');
}
const validId = (v: string) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);

async function piHistory(db: Common['db'], id: string) {
  const saved = await db.queryOne<{ sdk: string; count: number }>(
    "SELECT sdk_session_id AS sdk,(SELECT count(*) FROM messages WHERE session_id=?) AS count FROM sessions WHERE agent_kind='pi' AND agent_device_id IS NULL AND remote_host_id IS NULL AND id=?",
    [id, id],
  );
  if (!saved) return;
  const { digest, bytes, stamp } = await piProof(saved.sdk);
  return { proof: { digest, bytes, count: saved.count }, sdk: saved.sdk, stamp };
}

async function history(db: Common['db'], id: string, onMedia?: () => void, evidence?: HistoryEvidence, imported = false) {
  if (evidence) {
    const proof = await projectHistoryProof(db, id, imported && !!evidence.replay);
    if (proof.mediaReferences) onMedia?.();
    if (proof.mediaReferences !== evidence.mediaReferences || proof.messages !== evidence.messages) return '';
    return proof.digest;
  }
  const rows = await db.query<{ content: string }>(
    `SELECT m.role,m.content,m.tool_use_id,m.created_at,m.rewind_at,s.agent_kind,s.status,s.orca_role
     FROM messages m JOIN sessions s ON s.id=m.session_id WHERE m.session_id = ?
     AND m.created_at > COALESCE(s.cleared_at,-1) ORDER BY m.created_at,m.rowid`,
    [id],
  );
  if (onMedia && rows.some((row) => collectMediaUrls(row.content).length)) onMedia();
  if (!rows.length) throw new Error('MIGRATION_INVALID_TRANSCRIPT');
  return hash(rows);
}

function fullExport(result: Awaited<ReturnType<ProjectSender['exportShare']>>, workers: number, replay = 0) {
  return (
    result.status === 'ok' &&
    result.fidelity === projectFidelity(workers + 1, replay) &&
    !result.mediaMissing &&
    !result.mediaDropped &&
    !result.missingTranscripts.length &&
    result.orcaWorkers === workers
  );
}

async function worktrees(root: string) {
  const dirs = [root];
  try {
    const listing = (await gitExec(['worktree', 'list', '--porcelain', '-z'], root)).stdout;
    for (const record of listing.split('\0\0')) {
      if (!record.startsWith('worktree ') || record.includes('\0prunable')) continue;
      const item = await fs.realpath(record.split('\0')[0].slice(9));
      if (!dirs.includes(item)) dirs.push(item);
    }
  } catch (e) {
    if (!(e instanceof GitExecError && e.stderr.includes('not a git repository'))) throw e;
  }
  return dirs;
}

export async function projectRoots(root: string, preflight?: () => Promise<void>) {
  if ((await fs.realpath(root)) !== root || !(await fs.lstat(root, { bigint: true })).isDirectory())
    invalid();
  if (!(await projectUsesGit(root))) return [root];
  await preflight?.();
  const roots = await worktrees(root);
  if (roots.some((dir) => path.dirname(dir) === dir)) invalid();
  return roots;
}

async function projectNotes(memory: MakerMemoryManager, root: string) {
  const notes: SetupMemoryEntry[] = [];
  const skipped: string[] = [];
  const reader = await memory.getStore(root, { createIfMissing: false, skipDisabledCheck: true });
  for (const item of (await reader?.list({ strict: true })) ?? []) {
    const { type, title, description } = item.frontmatter;
    if (item.freeform || type === 'digest') skipped.push(item.filename);
    else notes.push({ type, title, description, name: item.slug, body: item.body });
  }
  const core = await reader?.readCoreMemory();
  if (core) skipped.push(core.filename);
  return { notes, skipped };
}

async function excludedGitRefs(root: string, trees: Tree<string>[]) {
  if (!trees[0]?.snapshot.git && !trees[0]?.snapshot.unbornHeadRef) return [];
  const packed = new Set(
    trees.map(({ snapshot }) => snapshot.git?.headRef ?? snapshot.unbornHeadRef),
  );
  const { stdout } = await gitExec(
    ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags', 'refs/stash'],
    root,
  );
  return stdout.split('\n').filter((ref) => ref && !packed.has(ref));
}

function checkSubdirectory(snapshot: Snapshot, name: string) {
  if (
    typeof name !== 'string' ||
    nonportable(name) ||
    !Object.hasOwn(snapshot.archive.files, name) ||
    snapshot.archive.files[name].kind !== 'directory'
  )
    invalid();
}

function memberDirectory(root: string, subdir?: string) {
  if (!subdir) return root;
  return (path.posix.isAbsolute(root) ? path.posix : path.win32).join(root, subdir);
}

export async function stageProject(
  roots: string[],
  scratch: string,
  ports: Omit<ProjectSender, 'send'>,
) {
  const { check, db } = ports;
  const bundle: Bundle<string> = { version: 1, trees: [], groups: [], notes: [], skipped: [] };
  const [root] = roots;
  check();
  if (hash(await projectRoots(root)) !== hash(roots)) invalid();
  if ((await resolveMemoryScopeKey(root)) !== root)
    throw new Error('MIGRATION_PROJECT_SCOPE_MISMATCH');
  const memory = await projectNotes(ports.memory, root);
  bundle.notes = memory.notes;
  bundle.skipped.push(...memory.skipped);
  if (bundle.notes.length) parseSetupMemoryEntries(bundle.notes);
  for (const dir of roots) {
    check();
    if (scratch.startsWith(dir + path.sep)) throw new Error('MIGRATION_OVERLAPPING_DIRECTORIES');
    const part = await fs.mkdtemp(path.join(scratch, 'tree-'));
    const state = hash(await repositoryState(dir));
    const snapshot: Snapshot = await projectUsesGit(dir)
      ? await snapshotWorkspace(dir, part, randomUUID())
      : { version: 1, ...await packWorkspace(dir, part, randomUUID(), []) };
    if (snapshot.gitMove || state !== hash(await repositoryState(dir))) invalid();
    check();
    bundle.trees.push({
      source: dir,
      snapshot,
      state,
      archive: path.join(part, snapshot.archive.file),
      ...(snapshot.git ? { repository: path.join(part, 'repository.bundle') } : {}),
    });
  }
  check();
  const main = bundle.trees[0].snapshot;
  let verifyHistory: (() => Promise<void>) | undefined;
  if (ports.projectHistory && (main.git || main.unbornHeadRef)) {
    const staged = await stageGitHistory(
      root,
      scratch,
      main.git?.headRef ?? main.unbornHeadRef ?? null,
      check,
    );
    bundle.history = staged.history;
    verifyHistory = staged.verify;
  } else {
    bundle.skipped.push(...(await excludedGitRefs(root, bundle.trees)));
  }
  const tasks = await listProjectTasks(db, roots);
  const indexed = new Map(tasks.map((task) => [task.id, task]));
  const packed = new Set<string>();
  const allowReplay = ports.projectHistory && ports.projectReplay;
  for (const task of tasks) {
    check();
    if (task.orcaRole === 'worker' || exclusion(task, ports.projectHistory, allowReplay)) continue;
    try {
      const rows =
        !ports.projectHistory && task.status === 'archived' && !task.orcaRole
          ? [task]
          : await ports.group(task.id);
      if (rows[0]?.id !== task.id || (rows.length > 1 && task.orcaRole !== 'lead')) invalid();
      const members = [];
      const seen = new Set<string>();
      for (const row of rows) {
        const entry = indexed.get(row.id);
        if (
          !entry ||
          exclusion(entry, ports.projectHistory, allowReplay) ||
          entry.workingDir !== row.workingDir ||
          (row.id !== task.id && entry.orcaRole !== 'worker') ||
          packed.has(row.id) ||
          seen.has(row.id)
        )
          invalid();
        seen.add(row.id);
        const dir = await fs.realpath(row.workingDir);
        let tree = roots.indexOf(dir);
        let subdir: string | undefined;
        if (tree < 0 && ports.projectHistory && dir === row.workingDir) {
          for (const [i, candidate] of roots.entries())
            if (
              dir.startsWith(candidate + path.sep) &&
              (tree < 0 || candidate.length > roots[tree].length)
            )
              tree = i;
          if (tree < 0) invalid();
          subdir = path.relative(roots[tree], dir).split(path.sep).join('/');
          checkSubdirectory(bundle.trees[tree].snapshot, subdir);
        }
        if (tree < 0 || !validId(row.id)) invalid();
        const proof = allowReplay ? await projectHistoryProof(db, row.id) : undefined;
        const replay = entry.remoteModel ? 'remote' as const : entry.agentKind === 'acp' ? 'plugin' as const : undefined;
        if (replay && proof && !proof.resumable) invalid();
        const evidence: HistoryEvidence | undefined = proof && {
          messages: proof.messages, mediaReferences: proof.mediaReferences,
          ...(replay && { replay, model: historyModelLabel(entry.model) }),
        };
        members.push({
          id: row.id,
          tree,
          subdir,
          digest: proof?.digest ?? await history(db, row.id),
          pi: replay ? undefined : (await piHistory(db, row.id))?.proof,
          evidence,
        });
      }
      const targetPath = path.join(scratch, randomUUID() + '.cshare');
      const projectReplayIds = allowReplay ? new Set(members.filter(m => m.evidence?.replay).map(m => m.id)) : undefined;
      const share = await ports.exportShare(
        { sessionId: task.id, targetPath, migration: true, projectReplayIds },
        check,
      );
      if (!fullExport(share, members.length - 1, projectReplayIds?.size)) invalid();
      for (const member of members) if (member.digest !== (await history(db, member.id, undefined, member.evidence))) invalid();
      check();
      for (const member of members) packed.add(member.id);
      bundle.groups.push({ members, team: task.orcaRole === 'lead', file: targetPath });
    } catch {
      check();
      continue;
    }
  }
  check();
  if (hash(memory) !== hash(await projectNotes(ports.memory, root)))
    throw new Error('MIGRATION_WORKSPACE_CHANGED');
  if (hash(roots) !== hash(await projectRoots(root)))
    throw new Error('MIGRATION_WORKSPACE_CHANGED');
  if (hash(tasks) !== hash(await listProjectTasks(db, roots)))
    throw new Error('MIGRATION_SESSION_CHANGED');
  if (verifyHistory) {
    for (const tree of bundle.trees) {
      check();
      if (tree.state !== hash(await repositoryState(tree.source)))
        throw new Error('MIGRATION_WORKSPACE_CHANGED');
    }
    await verifyHistory();
  }
  bundle.inventory = projectInventory(tasks, packed, allowReplay);
  check();
  return bundle;
}

export async function publishProject(
  staged: Bundle<string>,
  scratch: string,
  send: ProjectSender['send'],
) {
  const { history, ...rest } = staged;
  const bundle: Bundle = { ...rest, trees: [], groups: [] };
  if (history) bundle.history = { ...history, file: await send(history.file) };
  for (const { archive, repository, ...tree } of staged.trees) {
    bundle.trees.push({
      ...tree,
      archive: await send(archive),
      ...(repository ? { repository: await send(repository) } : {}),
    });
  }
  for (const group of staged.groups) bundle.groups.push({ ...group, file: await send(group.file) });
  const file = path.join(scratch, 'manifest.json');
  const body = JSON.stringify(bundle);
  await fs
    .writeFile(file, body, { mode: 0o600, flag: 'wx' })
    .catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST' || (await fs.readFile(file, 'utf8')) !== body) throw error;
    });
  return send(file);
}

export async function offerProject(roots: string[], scratch: string, ports: ProjectSender) {
  return publishProject(await stageProject(roots, scratch, ports), scratch, ports.send);
}

function direct(file: MigrationFile) {
  assertMigrationFile(file);
  for (const part of 'parts' in file ? file.parts : [file]) {
    const ref = parsePeerAttachmentRef(part.ref);
    if (!ref || ref.size !== part.size || ref.sha256 !== part.sha256) invalid();
  }
}

export async function readProjectOffer(
  source: string,
  file: MigrationFile,
  scratch: string,
  receive: ProjectReceiver['receive'],
) {
  direct(file);
  if (file.size > 64 * 1024 * 1024) invalid();
  const manifest = path.join(scratch, 'manifest.json');
  await receive(file, manifest);
  const bundle: Bundle = JSON.parse(await fs.readFile(manifest, 'utf8'));
  if (
    bundle.version !== 1 ||
    !Array.isArray(bundle.trees) ||
    bundle.trees[0]?.source !== source ||
    bundle.trees.length > 128 ||
    !Array.isArray(bundle.groups) ||
    !Array.isArray(bundle.notes) ||
    !Array.isArray(bundle.skipped) ||
    bundle.skipped.some((x) => typeof x !== 'string')
  )
    invalid();
  if (bundle.notes.length) bundle.notes = parseSetupMemoryEntries(bundle.notes);
  if (bundle.history !== undefined) {
    const main = bundle.trees[0].snapshot;
    if (!main.git && !main.unbornHeadRef) invalid();
    assertGitEntries(bundle.history);
    if (
      bundle.history.refs.some(
        ({ name }) => name === main.git?.headRef || name === main.unbornHeadRef,
      )
    )
      invalid();
    direct(bundle.history.file);
  }
  for (const tree of bundle.trees) {
    assertWorkspaceManifest(tree.snapshot);
    if (
      tree.snapshot.gitMove ||
      !!tree.snapshot.git !== !!tree.repository ||
      !Array.isArray(tree.snapshot.skipped)
    )
      invalid();
    direct(tree.archive);
    if (tree.repository) direct(tree.repository);
  }
  const seen = new Set<string>();
  for (const group of bundle.groups) {
    direct(group.file);
    if (!Array.isArray(group.members) || !group.members.length || typeof group.team !== 'boolean')
      invalid();
    if (!group.team && group.members.length !== 1) invalid();
    if (group.members.some(m => !!m.evidence) && !group.members.every(m => !!m.evidence)) invalid();
    for (const member of group.members) {
      if (
        !validId(member.id) ||
        seen.has(member.id) ||
        !Number.isInteger(member.tree) ||
        !bundle.trees[member.tree] ||
        !/^[a-f0-9]{64}$/.test(member.digest)
      )
        invalid();
      if (
        member.evidence !== undefined &&
        (!validHistoryEvidence(member.evidence) || (member.pi && member.evidence.replay))
      ) invalid();
      if (
        member.pi &&
        (!/^[a-f0-9]{64}$/.test(member.pi.digest) ||
          !Number.isSafeInteger(member.pi.bytes) ||
          member.pi.bytes <= 0 ||
          !Number.isSafeInteger(member.pi.count) ||
          member.pi.count <= 0)
      )
        invalid();
      if (member.subdir !== undefined)
        checkSubdirectory(bundle.trees[member.tree].snapshot, member.subdir);
      seen.add(member.id);
    }
  }
  if (
    bundle.inventory !== undefined &&
    (!bundle.inventory || !matchesInventory(bundle.inventory, bundle.groups.length, seen.size))
  )
    invalid();
  return bundle;
}

type Resolution = 'separate' | 'keep' | 'merge';
const localId = (sourceId: string, dir: string) => destinationId(JSON.stringify([sourceId, dir]));
const exists = async (dir: string) =>
  fs.lstat(dir, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return null;
  });

async function mergeClean(staged: string, local: string, check: () => void) {
  const run = async (cwd: string, args: string[]) =>
    (await gitExec(['-c', 'core.hooksPath=/dev/null', ...args], cwd)).stdout.trim();
  for (const dir of [staged, local]) {
    if (await run(dir, ['status', '--porcelain', '--ignored', '--untracked-files=all']))
      throw new Error('MIGRATION_WORKSPACE_CHANGED');
  }
  check();
  const left = await run(staged, ['rev-parse', 'HEAD']);
  const right = await run(local, ['rev-parse', 'HEAD']);
  if (![left, right].every((v) => /^[a-f0-9]{40,64}$/.test(v))) invalid();
  await run(staged, ['fetch', '--no-tags', '--no-write-fetch-head', '--', local, right]);
  const tree = await run(staged, ['merge-tree', '--write-tree', left, right]);
  if (!/^[a-f0-9]{40,64}$/.test(tree)) invalid();
  check();
  const commit = await run(staged, [
    '-c',
    'user.name=Cindy',
    '-c',
    'user.email=cindy@localhost',
    'commit-tree',
    tree,
    '-p',
    left,
    '-p',
    right,
    '-m',
    'Merge project copies',
  ]);
  await run(staged, ['read-tree', '-m', '-u', left, commit]);
  await run(staged, ['update-ref', 'HEAD', commit, left]);
  if (await run(staged, ['status', '--porcelain'])) invalid();
}

async function reconcileNotes(
  bundle: Bundle,
  dir: string,
  ports: ProjectReceiver,
  write: boolean,
  report: ProjectCopyReport,
) {
  if (!bundle.notes.length) return;
  if ((await exists(dir)) && (await resolveMemoryScopeKey(dir)) !== dir) invalid();
  const reader = await ports.memory.getStore(dir, {
    createIfMissing: false,
    skipDisabledCheck: true,
  });
  const local = (await reader?.list({ strict: true })) ?? [];
  for (const entry of bundle.notes) {
    ports.check();
    const previous = local.find(
      (item) => item.slug === entry.name && item.frontmatter.type === entry.type,
    );
    if (previous) {
      if (
        previous.frontmatter.title !== entry.title ||
        previous.frontmatter.description !== entry.description ||
        previous.body !== entry.body
      )
        report.conflicts.push(previous.filename);
      else report.matchedNotes = (report.matchedNotes ?? 0) + 1;
    } else if (write) {
      const store = await ports.memory.getStore(dir, { skipDisabledCheck: true });
      const saved = await store.createMissing(entry, ports.check);
      const restored = await store.read(saved.filename);
      if (
        restored.body !== entry.body ||
        restored.frontmatter.title !== entry.title ||
        restored.frontmatter.description !== entry.description
      )
        throw new Error('MIGRATION_MEMORY_VERIFY_FAILED');
      report.matchedNotes = (report.matchedNotes ?? 0) + 1;
    }
  }
}

async function reconcileGroup(
  group: Group,
  dirs: string[],
  bundle: Bundle,
  ports: ProjectReceiver,
  report: ProjectCopyReport,
  claimed: Set<string>,
  scratch?: string,
  auditScratch?: string,
) {
  const { db, check, importer } = ports;
  const members = group.members.map(({ id, tree, subdir, digest, pi, evidence }) => ({
    pi, evidence,
    sourceSessionId: id,
    sessionId: localId(id, memberDirectory(dirs[tree], subdir)),
    workingDir: memberDirectory(dirs[tree], subdir),
    projectDir: subdir ? dirs[tree] : undefined,
    digest,
  }));
  const [lead, ...workers] = members;
  const replay = members.filter(m => m.evidence?.replay);
  const fidelity = projectFidelity(members.length, replay.length);
  const projectReplayIds = lead.evidence ? new Set(replay.map(m => m.sourceSessionId)) : undefined;
  let tail: Awaited<ReturnType<typeof piHistory>>;
  let needsExport = members.some((member) => !member.pi);
  const withMedia = () => {
    needsExport = true;
  };
  let existingId = '';
  const verify = async (allowTail = false) => {
    const found: string[] = [];
    for (const member of members) {
      const saved = await db.queryOne<{
        id: string;
        dir: string;
        status: string;
        restricted: number;
      }>(
        `SELECT id, working_dir AS dir, status,
          (workspace_kind <> 'project' OR source NOT IN ('desktop','shared') OR remote_host_id IS NOT NULL
            OR agent_device_id IS NOT NULL OR EXISTS (SELECT 1 FROM bot_session_links b WHERE b.session_id=sessions.id))
            AS restricted FROM sessions WHERE id IN (?,?) ORDER BY id = ? DESC LIMIT 1`,
        [member.sessionId, member.sourceSessionId, member.sessionId],
      );
      if (!saved && allowTail && !group.team && member.pi) {
        const candidates = await db.query<{ id: string }>(
          `SELECT id FROM sessions WHERE working_dir=? AND workspace_kind='project' AND status IN ('active','archived')
           AND agent_kind='pi' AND orca_role IS NULL AND source IN ('desktop','shared') AND remote_host_id IS NULL
           AND agent_device_id IS NULL AND NOT EXISTS (SELECT 1 FROM bot_session_links b WHERE b.session_id=sessions.id)
           AND (SELECT count(*) FROM messages WHERE session_id=sessions.id)=?`,
          [member.workingDir, member.pi.count],
        );
        for (const candidate of candidates) {
          if (
            claimed.has(candidate.id) ||
            (await history(db, candidate.id, withMedia, member.evidence, true)) !== member.digest
          )
            continue;
          if ((await piHistory(db, candidate.id))?.proof.digest !== member.pi.digest) continue;
          existingId = candidate.id;
          claimed.add(candidate.id);
          return 'same';
        }
      }
      if (!saved) continue;
      if (saved.restricted !== 0 || claimed.has(saved.id)) return 'conflict';
      if (saved.dir !== member.workingDir || !['active', 'archived'].includes(saved.status))
        return 'conflict';
      if (member.pi) {
        const local = await piHistory(db, saved.id);
        if (!local) return 'conflict';
        if (local.proof.digest !== member.pi.digest) {
          if (
            !allowTail ||
            group.team ||
            saved.id !== member.sessionId ||
            ports.busy(saved.id) ||
            local.proof.count >= member.pi.count ||
            local.proof.bytes >= member.pi.bytes
          )
            return 'conflict';
          tail = local;
          return 'new';
        }
      }
      if ((await history(db, saved.id, withMedia, member.evidence, true)) !== member.digest) return 'conflict';
      claimed.add(saved.id);
      found.push(saved.id);
    }
    if (!found.length) return 'new';
    if (found.length !== members.length) return 'conflict';
    existingId = found[0];
    if (group.team) {
      const linked = await db.query<{ id: string }>(
        `SELECT w.session_id AS id FROM orca_workers w JOIN orca_teams t ON t.id=w.team_id
         WHERE t.lead_session_id=?`,
        [found[0]],
      );
      if (hash(linked.map((row) => row.id).sort()) !== hash(found.slice(1).sort()))
        return 'conflict';
    }
    return 'same';
  };
  const state = await verify(true);
  if (state === 'conflict') report.conflicts.push(lead.sourceSessionId);
  if (state === 'same') {
    const verifyIn = scratch ?? auditScratch;
    if (verifyIn && needsExport) {
      check();
      const targetPath = path.join(verifyIn, randomUUID() + '.cshare');
      const result = await ports.exportShare(
        { sessionId: existingId, targetPath, migration: true,
          projectReplayIds: projectReplayIds ? new Set(replay.map(m => m.sessionId)) : undefined },
        check,
      );
      check();
      if (!fullExport(result, workers.length, replay.length)) invalid();
    }
    report.unchanged++;
    report.matchedWorkers = (report.matchedWorkers ?? 0) + workers.length;
  }
  if (state === 'new') ports.demand?.full.add(group.file);
  if (state !== 'new' || !scratch) return;
  check();
  const file = path.join(scratch, randomUUID() + '.cshare');
  await ports.receive(group.file, file);
  const draft = await importer.inspectShareFile(file);
  try {
    if (
      draft.encrypted ||
      draft.preview.fidelity !== fidelity ||
      draft.preview.workspaceKind !== 'project' ||
      draft.preview.originalWorkingDir !==
        memberDirectory(bundle.trees[group.members[0].tree].source, group.members[0].subdir) ||
      draft.preview.orcaWorkerCount !== workers.length
    )
      invalid();
    check();
    const agentPrefs = replay.length === members.length ? {} : await ports.models();
    const prefs = lead.evidence?.replay ? { permissionMode: 'ask' } : agentPrefs[draft.preview.agentKind];
    if (!prefs) {
      report.modelRequired = true;
      throw new Error('MIGRATION_TARGET_MODEL_UNAVAILABLE');
    }
    const result = await importer.commitShareImport(
      { draftId: draft.draftId, workingDir: lead.workingDir, overwrite: false, draftPrefs: prefs },
      {
        ...ports.scope,
        assertStillValid: check,
        migration: {
          sessionId: lead.sessionId,
          workingDir: lead.workingDir,
          preserveProjectStatus: true,
          projectSourceId: lead.sourceSessionId,
          projectReplayIds,
          projectRoots: new Map(
            members.flatMap((m) => (m.projectDir ? [[m.sessionId, m.projectDir] as const] : [])),
          ),
          ...(tail ? { projectTail: { count: tail.proof.count, sdk: tail.sdk } } : {}),
          async verifyProjectPi(file) {
            if (lead.pi && (await piProof(file)).digest !== lead.pi.digest) invalid();
            if (tail && (await piProof(file, tail.proof.bytes)).digest !== tail.proof.digest)
              throw new Error('MIGRATION_SESSION_CHANGED');
          },
          beforeCommit: () => {
            check();
            if (tail && (ports.busy(lead.sessionId) || version(tail.sdk).stamp !== tail.stamp))
              throw new Error('MIGRATION_SESSION_CHANGED');
          },
          ...(group.team ? { workers, agentPrefs } : {}),
        },
      },
    );
    check();
    if (
      result.fidelity !== fidelity ||
      result.sessionId !== lead.sessionId ||
      result.orcaWorkers !== workers.length ||
      (await verify()) !== 'same'
    )
      invalid();
    for (const item of members) ports.notify(item.sessionId);
    report.restored++;
    report.matchedWorkers = (report.matchedWorkers ?? 0) + workers.length;
  } finally {
    importer.cancelShareDraft(draft.draftId);
  }
}

export async function reconcileProject(
  bundle: Bundle,
  target: string,
  ports: ProjectReceiver,
  apply?: { scratch: string; resolution: Resolution },
  pins = new Map<string, string>(),
  auditScratch?: string,
) {
  const { check } = ports;
  const split = apply && apply.resolution !== 'keep';
  const destination = split ? target + '-' + randomUUID().slice(0, 8) : target;
  const dirs = bundle.trees.map((tree, i) =>
    i ? destination + '-worktree-' + hash(tree.source).slice(0, 10) : destination,
  );
  const report: ProjectCopyReport = {
    source: bundle.trees[0].source,
    sessionContext: summarizeContext(bundle.groups),
    destination,
    missing: 0,
    added: 0,
    identical: 0,
    localOnly: 0,
    conflicts: [],
    skipped: [...bundle.skipped],
    ...(bundle.inventory
      ? { omitted: bundle.inventory.omitted }
      : { inventoryUnknown: true as const }),
    sessions: bundle.inventory?.sessions ?? bundle.groups.length,
    restored: 0,
    unchanged: 0,
    workers:
      bundle.inventory?.workers ?? bundle.groups.reduce((n, g) => n + g.members.length - 1, 0),
    memory: bundle.notes.length,
    worktrees: dirs.length - 1,
    matchedNotes: 0,
    matchedWorkers: 0,
    totalEntries: bundle.trees.reduce((n, tree) => n + Object.keys(tree.snapshot.archive.files).length, 0),
    ...(bundle.history && { gitHistory: {
      branches: bundle.history.refs.filter(ref => ref.name.startsWith('refs/heads/')).length,
      tags: bundle.history.refs.filter(ref => ref.name.startsWith('refs/tags/')).length,
      stash: bundle.history.stash.length,
      missing: bundle.history.refs.length + bundle.history.stash.length,
    } }),
    repositoryConflict: false,
    complete: false,
  };
  const countMissing = (count: number) => { if (report.gitHistory) report.gitHistory.missing = count; };
  return withWorktreeResourceLocks([...new Set([target, ...dirs])], async () => {
    const pin = async (dir: string) => {
      check();
      const stat = await exists(dir);
      if (stat && (!stat.isDirectory() || (await fs.realpath(dir)) !== dir)) invalid();
      const key = stat ? stat.dev + ':' + stat.ino : '';
      if (pins.has(dir) && pins.get(dir) !== key) throw new Error('MIGRATION_DIRECTORY_CHANGED');
      pins.set(dir, key);
      return !!stat;
    };
    await checkProjectParent(path.dirname(target), pins, check, !!apply);
    await pin(path.dirname(target));
    if (split) await pin(target);
    for (const dir of dirs) await pin(dir);
    for (const [i, tree] of bundle.trees.entries()) {
      const dir = dirs[i];
      const present = await pin(dir);
      if (split && present) invalid();
      const { snapshot } = tree;
      const before = present ? await inventoryWorktree(dir) : {};
      const plan = compareProjectFiles(snapshot, before);
      const empty = !present || !(await fs.readdir(dir)).length;
      const compatible = (empty && !auditScratch) || hash(await repositoryState(dir)) === tree.state;
      if (!compatible) report.repositoryConflict = true;
      const prefix = i ? path.basename(dir) + '/' : '';
      report.localOnly += plan.targetOnly.length;
      report.identical += plan.identical.length;
      report.missing += plan.missing.length;
      report.conflicts.push(...plan.conflicts.map((name) => prefix + name));
      report.skipped.push(...plan.skipped.map((item) => prefix + item.path));
      if (i === 0 && bundle.history && !apply && compatible) {
        report.conflicts.push(...(await reconcileGitHistory(dir, bundle.history, empty, check, undefined, countMissing)));
      }
      if (ports.demand && compatible) {
        if (empty) {
          ports.demand.full.add(tree.archive);
          if (tree.repository) ports.demand.full.add(tree.repository);
        } else if (plan.missing.length) ports.demand.partial.set(tree.archive, plan.missing);
        if (i === 0 && bundle.history && report.gitHistory?.missing)
          ports.demand.full.add(bundle.history.file);
      }
      if (!apply || !compatible) continue;
      const merge = i === 0 && apply.resolution === 'merge';
      if (empty || plan.missing.length || merge) {
        check();
        const part = await fs.mkdtemp(path.join(apply.scratch, 'receive-'));
        const delta = ports.deltas?.get(tree.archive);
        if (delta && (empty || split || plan.missing.some(name => !Object.hasOwn(delta.snapshot.archive.files, name))))
          throw new Error('MIGRATION_WORKSPACE_CHANGED');
        await ports.receive(delta?.file ?? tree.archive, path.join(part, snapshot.archive.file));
        if (!delta && tree.repository)
          await ports.receive(tree.repository, path.join(part, 'repository.bundle'));
        check();
        await checkProjectParent(path.dirname(target), pins, check, false);
        await pin(path.dirname(target));
        await pin(dir);
        if (!present) {
          await fs.mkdir(dir, { mode: 0o700 });
          pins.delete(dir);
          await pin(dir);
        }
        if (empty) {
          await restoreWorkspace(snapshot, part, dir);
        } else {
          const staged = await fs.mkdtemp(path.join(part, 'stage-'));
          await restoreWorkspace(delta?.snapshot ?? snapshot, part, staged);
          await pin(dir);
          if (hash(await repositoryState(dir)) !== tree.state) invalid();
          await publishMissing(dir, staged, snapshot, plan.missing, check);
        }
        await pin(dir);
        const after = compareProjectFiles(snapshot, await inventoryWorktree(dir));
        report.added += plan.missing.length - after.missing.length;
        if (
          hash(await repositoryState(dir)) !== tree.state ||
          after.missing.length ||
          after.conflicts.some((name) => !plan.conflicts.includes(name))
        )
          throw new Error('MIGRATION_WORKSPACE_CHANGED');
        if (merge) {
          await pin(target);
          try {
            await mergeClean(dir, target, check);
          } catch {
            check();
            report.repositoryConflict = true;
            return report;
          }
        }
      }
      await pin(dir);
      if (i === 0 && bundle.history) {
        report.conflicts.push(
          ...(await reconcileGitHistory(dir, bundle.history, false, check, {
            scratch: apply.scratch,
            receive: ports.receive,
            verify: async () => {
              await pin(dir);
              const git = path.join(dir, '.git');
              if (!(await pin(git))) invalid();
            },
          }, countMissing)),
        );
      }
      await ports.register(dir);
    }
    if (apply && report.repositoryConflict) return report;
    await pin(destination);
    await reconcileNotes(bundle, destination, ports, !!apply, report);
    const claimed = new Set<string>();
    for (const group of bundle.groups) {
      check();
      for (const member of group.members) await pin(dirs[member.tree]);
      try {
        for (const member of group.members) {
          if (!member.subdir) continue;
          const present = await pin(memberDirectory(dirs[member.tree], member.subdir));
          if (apply && !present) invalid();
        }
        await reconcileGroup(group, dirs, bundle, ports, report, claimed, apply?.scratch, auditScratch);
      } catch {
        check();
        report.skipped.push(group.members[0].id);
      }
    }
    check();
    report.complete =
      !!apply &&
      !report.inventoryUnknown &&
      !Object.keys(report.omitted ?? {}).length &&
      !report.modelRequired &&
      !report.conflicts.length &&
      !report.skipped.length &&
      !report.repositoryConflict &&
      report.matchedNotes === report.memory &&
      report.matchedWorkers === report.workers &&
      !report.gitHistory?.missing &&
      report.restored + report.unchanged === report.sessions;
    return report;
  });
}

export async function verifyRestoredProject(
  bundle: Bundle,
  report: ProjectCopyReport,
  ports: ProjectReceiver,
  pins: Map<string, string>,
  scratch: string,
) {
  try {
    const audit = await reconcileProject(bundle, report.destination, ports, undefined, pins, scratch);
    ports.check();
    report.checkedEntries = audit.identical;
    report.matchedNotes = audit.matchedNotes;
    report.matchedWorkers = audit.matchedWorkers;
    report.gitHistory = audit.gitHistory;
    report.repositoryConflict = audit.repositoryConflict;
    report.conflicts = audit.conflicts;
    report.skipped = audit.skipped;
    report.missing = audit.missing;
    report.checkedSessions = audit.unchanged;
    report.complete = !audit.inventoryUnknown && !Object.keys(audit.omitted ?? {}).length &&
      !audit.missing && !audit.repositoryConflict && !audit.skipped.length && !audit.conflicts.length &&
      !audit.gitHistory?.missing && audit.identical === audit.totalEntries &&
      audit.matchedNotes === audit.memory && audit.matchedWorkers === audit.workers &&
      audit.unchanged === audit.sessions;
    report.verification = report.complete ? 'verified' : 'changed';
  } catch (error) {
    ports.check();
    report.complete = false;
    delete report.checkedEntries;
    delete report.checkedSessions;
    delete report.matchedNotes;
    delete report.matchedWorkers;
    report.verification = error instanceof Error && error.message === 'MIGRATION_DIRECTORY_CHANGED'
      ? 'changed' : 'unavailable';
  }
  return report.complete;
}
