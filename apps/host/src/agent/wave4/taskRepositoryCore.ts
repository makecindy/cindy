import { lstatSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pinTransferEntry } from '../../../../desktop/src/main/device-link/remoteAttachmentCore.js';
import { gitExec } from '../../../../desktop/src/main/worktree/gitExec.js';
import {
  checkGitDescription, maxRepository, readTaskBundle, taskGitStamp, type TaskGit,
} from '../../../../desktop/src/main/task-migration/taskGitCore.js';

type Check = () => void;
const maxPackedRefs = 4 * 1024 ** 2;
type ReadFile = (file: string, limit: number, check: Check) => Promise<Buffer>;
function invalid(): never { throw new Error('MIGRATION_INVALID_MANIFEST'); }
function changed(): never { throw new Error('MIGRATION_WORKSPACE_CHANGED'); }
function unsupported(): never { throw new Error('MIGRATION_TASK_UNSUPPORTED'); }

export function localRepository(project: string) {
  const meta = path.join(project, '.git');
  if (!lstatSync(meta, { bigint: true, throwIfNoEntry: false })) return;
  const stamp = taskGitStamp(project);
  const allowed = /^(?:HEAD|config|index|description|hooks|info|logs|objects|refs|packed-refs|branches|COMMIT_EDITMSG|FETCH_HEAD|ORIG_HEAD)$/;
  if (readdirSync(meta).some(name => !allowed.test(name))) unsupported();
  for (const entry of ['HEAD', 'index', 'config']) {
    if (!lstatSync(path.join(meta, entry), { bigint: true, throwIfNoEntry: false })?.isFile()) unsupported();
  }
  for (const entry of ['objects/info/alternates', 'objects/info/http-alternates', 'info/grafts',
      'info/sparse-checkout', 'refs/replace', 'refs/remotes']) {
    if (lstatSync(path.join(meta, entry), { bigint: true, throwIfNoEntry: false })) unsupported();
  }
  return stamp;
}

async function isolatedGit(stage: string, check: Check) {
  if (Object.keys(process.env).some(key =>
    /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|INDEX_FILE|CONFIG_PARAMETERS|EXEC_PATH|TEMPLATE_DIR)$/i.test(key))) unsupported();
  const cwd = path.join(stage, 'local');
  const hooks = path.join(stage, 'local-hooks');
  const config = path.join(stage, 'local-config');
  check();
  await fs.mkdir(cwd, { mode: 0o700 });
  await fs.mkdir(hooks, { mode: 0o700 });
  await fs.writeFile(config, '', { flag: 'wx', mode: 0o600 });
  const pins = [pinTransferEntry(cwd, true), pinTransferEntry(hooks, true), pinTransferEntry(config)];
  const current = () => {
    check();
    for (const pin of pins) pin();
    if (readdirSync(hooks).length || lstatSync(config, { bigint: true }).size) changed();
  };
  async function run(args: string[], input?: Buffer) {
    current();
    const { stdout } = await gitExec(['-c', 'core.hooksPath=' + hooks, '-c', 'commit.gpgSign=false', ...args], cwd, {
      input, disableAutoMaintenance: true, repairSafeDirectory: false, disableFsMonitor: true, assertBeforeSpawn: current,
      extraEnv: {
        GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0',
        GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
        GIT_TERMINAL_PROMPT: '0', GIT_DEFAULT_HASH: 'sha1', GIT_DEFAULT_REF_FORMAT: 'files',
        GIT_AUTHOR_NAME: 'Cindy', GIT_COMMITTER_NAME: 'Cindy',
        GIT_AUTHOR_EMAIL: 'task@localhost', GIT_COMMITTER_EMAIL: 'task@localhost',
      },
    });
    current();
    return stdout.trimEnd();
  }
  await run(['init', '--template=', '--object-format=sha1']);
  return { run, meta: path.join(cwd, '.git'), current };
}

export async function captureRepository(
  project: string, stamp: string, stage: string, id: string, check: Check, read: ReadFile,
) {
  const source = path.join(project, '.git');
  if (taskGitStamp(project) !== stamp) changed();
  const { run, meta, current } = await isolatedGit(stage, check);
  const config = (await read(path.join(source, 'config'), 65536, current)).toString().replace(/^\uFEFF/, '');
  if (/^\s*\[\s*(?:remote|include|extensions|submodule|filter)/im.test(config) ||
      /^\s*(?:worktree|bare\s*=\s*true|repositoryformatversion\s*=\s*[^0\s])/im.test(config)) unsupported();
  if (!/^\s*\[core\]/im.test(config)) unsupported();
  const original = (await read(path.join(source, 'HEAD'), 256, current)).toString().trimEnd();
  const headRef = original.startsWith('ref: ') ? original.slice(5) : null;
  const ref = 'refs/cindy/migration/' + id;
  const head = headRef ? await readBranch(headRef) : original;
  checkGitDescription({ ref, head, headRef, indexTree: head }, id);
  async function readBranch(name: string) {
    if (!/^refs\/heads\/[\w.-]+(?:\/[\w.-]+)*$/.test(name) || name.includes('..')) unsupported();
    const loose = path.join(source, name);
    if (lstatSync(loose, { bigint: true, throwIfNoEntry: false })) return (await read(loose, 64, current)).toString().trimEnd();
    const packed = path.join(source, 'packed-refs');
    if (!lstatSync(packed, { bigint: true, throwIfNoEntry: false })) unsupported();
    const lines = (await read(packed, maxPackedRefs, current)).toString().split('\n')
      .filter(line => /^[0-9a-f]{40} /.test(line) && line.slice(41) === name);
    if (lines.length !== 1) unsupported();
    return lines[0].slice(0, 40);
  }
  let remaining = maxRepository;
  async function copy(name: string) {
    const bytes = await read(path.join(source, name), remaining, current);
    remaining -= bytes.length;
    await fs.writeFile(path.join(meta, name), bytes, { flag: 'wx', mode: 0o600 });
  }
  await copy('index');
  for (const sub of readdirSync(path.join(source, 'objects'))) {
    if (sub === 'info') continue;
    if (sub !== 'pack' && !/^[0-9a-f]{2}$/.test(sub)) unsupported();
    const dir = 'objects/' + sub;
    if (sub !== 'pack') await fs.mkdir(path.join(meta, dir), { mode: 0o700 });
    for (const name of readdirSync(path.join(source, dir))) {
      if (!(sub === 'pack' ? /^pack-[0-9a-f]{40}\.(?:idx|pack|rev)$/ : /^[0-9a-f]{38}$/).test(name)) unsupported();
      await copy(dir + '/' + name);
    }
  }
  if (taskGitStamp(project) !== stamp) changed();
  const indexed = await run(['ls-files', '--stage', '-z']);
  if (indexed.split('\0').some(line => line && !/^100(?:644|755) [a-f0-9]{40} 0\t/.test(line))) unsupported();
  const indexTree = await run(['write-tree']);
  const git = { head, headRef, indexTree, ref };
  checkGitDescription(git, id);
  const tip = await run(['commit-tree', indexTree, '-p', head, '-m', 'Task index recovery']);
  await run(['update-ref', ref, tip]);
  const bundle = path.join(stage, 'repository.bundle');
  await run(['-c', 'pack.window=0', 'bundle', 'create', '--version=2', bundle, ref]);
  const repository = await read(bundle, maxRepository, current);
  readTaskBundle(repository, git, id);
  return { git, repository };
}

export async function restoreRepository(
  stage: string, bytes: Buffer, git: TaskGit, id: string, dir: string, check: Check, read: ReadFile,
  capture?: (file: string, directory: boolean) => void,
) {
  check();
  const { pack, tip } = readTaskBundle(bytes, git, id);
  const { run, meta, current } = await isolatedGit(stage, check);
  await run(['index-pack', '--strict', '--stdin'], pack);
  if (await run(['show', '-s', '--format=%T %P', tip]) !== git.indexTree + ' ' + git.head) invalid();
  if (git.headRef) {
    await run(['check-ref-format', git.headRef]);
    await run(['update-ref', git.headRef, git.head]);
    await run(['symbolic-ref', 'HEAD', git.headRef]);
  } else await run(['update-ref', '--no-deref', 'HEAD', git.head]);
  await run(['read-tree', git.indexTree]);
  for (const tree of [git.head, git.indexTree]) {
    const listing = await run(['ls-tree', '-r', '-z', tree]);
    if (listing.split('\0').some(line => line && !/^100(?:644|755) blob /.test(line))) invalid();
  }
  const installed: Check[] = [];
  async function publish(from: string, target: string, parent: Check) {
    parent();
    await fs.mkdir(target, { mode: 0o700 });
    const pin = pinTransferEntry(target, true);
    const guard = () => { parent(); pin(); };
    capture?.(target, true);
    const entries = await fs.readdir(from, { withFileTypes: true });
    installed.push(() => {
      pin();
      if (readdirSync(target).length !== entries.length) changed();
    });
    for (const entry of entries) {
      const file = path.join(from, entry.name);
      const dest = path.join(target, entry.name);
      if (entry.isDirectory()) await publish(file, dest, guard);
      else {
        const body = await read(file, maxRepository, guard);
        guard();
        let mode = 0o600;
        if (from === meta && entry.name === 'index' && process.platform !== 'win32') {
          const parent = lstatSync(target);
          if ((parent.mode & 0o077) || parent.uid !== process.getuid?.()) changed();
          mode = lstatSync(file).mode & 0o644;
        }
        await fs.writeFile(dest, body, { flag: 'wx', mode });
        guard();
        const original = lstatSync(dest, { bigint: true });
        const filePin = pinTransferEntry(dest);
        installed.push(() => {
          filePin();
          if (original.ctimeNs !== lstatSync(dest, { bigint: true }).ctimeNs) changed();
        });
        if (!(await read(dest, maxRepository, guard)).equals(body)) changed();
        capture?.(dest, false);
      }
    }
    guard();
  }
  await publish(meta, path.join(dir, '.git'), current);
  const stamp = taskGitStamp(dir);
  for (const verify of installed) verify();
  current();
  return stamp;
}
