import fs from 'node:fs/promises';
import path from 'node:path';
import { gitExec } from '../worktree/gitExec.js';

type Ref = { name: string; oid: string };
type Stash = { message: string; oid: string };
interface Entries {
  refs: Ref[];
  stash: Stash[];
}
export interface ProjectGit<File> extends Entries {
  file: File;
}

function invalid(): never {
  throw new Error('MIGRATION_INVALID_MANIFEST');
}
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const reference = /^(?:refs\/heads|refs\/tags)\//;
const fold = (name: string) => name.normalize('NFC').toLowerCase();

function run(root: string, args: string[], check: () => void, input?: string) {
  check();
  return gitExec(['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', ...args], root, {
    assertBeforeSpawn: check,
    input,
    disableAutoMaintenance: true,
    disableFsMonitor: true,
    extraEnv: { GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
  }).then(({ stdout }) => {
    check();
    return stdout;
  });
}

export function assertGitEntries(entries: Entries) {
  if (
    !entries ||
    !Array.isArray(entries.refs) ||
    !Array.isArray(entries.stash) ||
    entries.refs.length + entries.stash.length > 100_000
  )
    invalid();
  const seen = new Set<string>();
  for (const ref of entries.refs) {
    if (
      !ref ||
      typeof ref.name !== 'string' ||
      !reference.test(ref.name) ||
      /[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{|\.$/.test(ref.name) ||
      ref.name.split('/').some((x) => !x || x.startsWith('.') || x.endsWith('.lock')) ||
      typeof ref.oid !== 'string' ||
      !oidPattern.test(ref.oid) ||
      seen.has(ref.name)
    )
      invalid();
    seen.add(ref.name);
  }
  for (const entry of entries.stash) {
    if (
      !entry ||
      typeof entry.oid !== 'string' ||
      !oidPattern.test(entry.oid) ||
      typeof entry.message !== 'string' ||
      /[\x00\r\n]/.test(entry.message)
    )
      invalid();
  }
}

export async function readGitEntries(root: string, check: () => void): Promise<Entries> {
  const refs: Ref[] = [];
  const stash: Stash[] = [];
  const output = await run(
    root,
    [
      'for-each-ref',
      '--format=%(refname)%09%(objectname)%09%(symref)',
      'refs/heads',
      'refs/tags',
      'refs/stash',
    ],
    check,
  );
  for (const line of output.split('\n')) {
    if (!line) continue;
    const [name, oid, target] = line.split('\t');
    if (target) throw new Error('MIGRATION_INVALID_REPOSITORY');
    if (name !== 'refs/stash') {
      refs.push({ name, oid });
      continue;
    }
    const logs = await run(root, ['reflog', 'show', '--format=%H%x09%gs', 'refs/stash'], check);
    for (const row of logs.split('\n').reverse()) {
      if (!row) continue;
      const i = row.indexOf('\t');
      if (i < 0) invalid();
      stash.push({ oid: row.slice(0, i), message: row.slice(i + 1) });
    }
    if (!stash.length) stash.push({ oid, message: 'stash' });
    if (stash.at(-1)?.oid !== oid) throw new Error('MIGRATION_WORKSPACE_CHANGED');
  }
  const entries = { refs, stash };
  assertGitEntries(entries);
  return entries;
}

function objects(entries: Entries) {
  return [...new Set([...entries.refs, ...entries.stash].map((entry) => entry.oid))];
}

export async function stageGitHistory(
  root: string,
  scratch: string,
  current: string | null,
  check: () => void,
) {
  const original = await readGitEntries(root, check);
  const verify = async () => {
    if (JSON.stringify(await readGitEntries(root, check)) !== JSON.stringify(original))
      throw new Error('MIGRATION_WORKSPACE_CHANGED');
  };
  const entries = {
    refs: original.refs.filter((entry) => entry.name !== current),
    stash: original.stash,
  };
  const ids = objects(entries);
  if (!ids.length) return { verify, history: undefined };
  const store = await fs.mkdtemp(path.join(scratch, 'history-'));
  const file = path.join(scratch, 'history.bundle');
  const source = (
    await run(root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], check)
  ).trimEnd();
  if (!path.isAbsolute(source) || /[\r\n]/.test(source)) invalid();
  await run(
    store,
    [
      'init',
      '--bare',
      '--template=',
      '--object-format=' + (ids[0].length === 64 ? 'sha256' : 'sha1'),
    ],
    check,
  );
  await fs.writeFile(path.join(store, 'objects', 'info', 'alternates'), source + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  await run(
    store,
    ['update-ref', '--stdin'],
    check,
    ids.map((oid, i) => 'create refs/cindy/history/' + i + ' ' + oid + '\n').join(''),
  );
  await run(store, ['bundle', 'create', file, '--all'], check);
  return { verify, history: { ...entries, file } };
}

function missingStash(local: Stash[], incoming: Stash[]) {
  const counts = new Map<string, number>();
  for (const { oid } of local) counts.set(oid, (counts.get(oid) ?? 0) + 1);
  return incoming.filter(({ oid }) => {
    const n = counts.get(oid) ?? 0;
    if (!n) return true;
    counts.set(oid, n - 1);
    return false;
  });
}

function compare(local: Entries, incoming: Entries) {
  const known = new Map(local.refs.map((ref) => [ref.name, ref.oid]));
  const existing = new Set(local.refs.map((ref) => fold(ref.name)));
  const pending: Ref[] = [];
  const conflicts: string[] = [];
  const parents = new Set<string>();
  const rememberParents = (name: string) => {
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1))
      parents.add(name.slice(0, i));
  };
  for (const name of existing) rememberParents(name);
  for (const entry of incoming.refs) {
    const { name, oid } = entry;
    if (known.get(name) === oid) continue;
    const key = fold(name);
    if (
      existing.has(key) ||
      parents.has(key) ||
      key.split('/').some((_, i, parts) => i > 1 && existing.has(parts.slice(0, i).join('/')))
    ) {
      conflicts.push(name);
      continue;
    }
    existing.add(key);
    rememberParents(key);
    pending.push(entry);
  }
  return { pending, conflicts, stash: missingStash(local.stash, incoming.stash) };
}

export async function reconcileGitHistory<File>(
  root: string,
  incoming: ProjectGit<File>,
  empty: boolean,
  check: () => void,
  apply?: {
    scratch: string;
    receive(file: File, dest: string): Promise<unknown>;
    verify(): Promise<void>;
  },
  countMissing?: (missing: number) => void,
) {
  const read = () => readGitEntries(root, check);
  const local = empty ? { refs: [], stash: [] } : await read();
  const plan = compare(local, incoming);
  countMissing?.(plan.pending.length + plan.stash.length + plan.conflicts.length);
  if (!apply || !(plan.pending.length || plan.stash.length)) return plan.conflicts;
  const file = path.join(apply.scratch, 'references.bundle');
  await apply.receive(incoming.file, file);
  await apply.verify();
  const git = (args: string[], input?: string) => run(root, args, check, input);
  const raw = await git(['bundle', 'unbundle', file]);
  const listed = raw.trimEnd().split('\n');
  const expected = objects(incoming).map((oid, i) => oid + ' refs/cindy/history/' + i);
  if (JSON.stringify(listed.sort()) !== JSON.stringify(expected.sort())) invalid();
  const ids = objects(incoming);
  const types = (await git(['cat-file', '--batch-check=%(objecttype)'], ids.join('\n') + '\n'))
    .trimEnd()
    .split('\n');
  const type = new Map(ids.map((id, i) => [id, types[i]]));
  if (
    incoming.refs.some(
      ({ name, oid }) => name.startsWith('refs/heads/') && type.get(oid) !== 'commit',
    ) ||
    incoming.stash.some(({ oid }) => type.get(oid) !== 'commit')
  )
    invalid();
  await apply.verify();
  if (plan.pending.length) {
    await git(
      ['update-ref', '--no-deref', '--stdin', '-z'],
      plan.pending.map(({ name, oid }) => 'create ' + name + '\0' + oid + '\0').join(''),
    );
  }
  let previous = local.stash.at(-1)?.oid;
  for (const item of plan.stash) {
    await apply.verify();
    await git([
      '-c',
      'user.name=Cindy',
      '-c',
      'user.email=cindy@localhost',
      'update-ref',
      '--no-deref',
      '--create-reflog',
      '-m',
      item.message || 'stash',
      'refs/stash',
      item.oid,
      previous ?? '0'.repeat(item.oid.length),
    ]);
    previous = item.oid;
  }
  const final = compare(await read(), incoming);
  countMissing?.(final.pending.length + final.stash.length + final.conflicts.length);
  if (final.pending.length || final.stash.length) throw new Error('MIGRATION_WORKSPACE_CHANGED');
  return final.conflicts;
}
