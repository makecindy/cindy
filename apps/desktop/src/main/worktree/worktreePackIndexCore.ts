import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireLocalWorkBudget } from '../../../../../scripts/shared/local-work-budget.mjs';
import { gitExec, type GitExecOpts } from './gitExec';

const MIN_UNINDEXED_PACKS = 128;
const RECHECK_MS = 15 * 60_000;
const lastCheck = new Map<string, number>();
let busy = false;

async function stalePackIndex(baseRepo: string): Promise<boolean> {
  const git = path.join(baseRepo, '.git');
  const objects = path.join(git, 'objects');
  const pack = path.join(objects, 'pack');
  const uid = process.getuid?.();
  for (const dir of [baseRepo, git, objects, pack]) {
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) return false;
  }
  const index = path.join(pack, 'multi-pack-index');
  if (!(await fs.lstat(index)).isFile()) return false;
  const file = await fs.open(index, 'r');
  const header = Buffer.alloc(12);
  try {
    if ((await file.read(header, 0, header.length, 0)).bytesRead !== header.length
      || header.toString('ascii', 0, 4) !== 'MIDX' || header[4] !== 1 || header[7] !== 0) return false;
  } finally {
    await file.close();
  }
  const indexed = header.readUInt32BE(8);
  const entries = await fs.readdir(pack, { withFileTypes: true });
  let count = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.name.endsWith('.lock') || entry.name.endsWith('.bitmap')
      || entry.name === 'multi-pack-index.d') return false;
    if (entry.isFile() && /^pack-(?:[a-f0-9]{40}|[a-f0-9]{64})\.idx$/.test(entry.name)) count++;
  }
  if (count - indexed < MIN_UNINDEXED_PACKS) return false;
  for (const marker of ['commondir', 'gc.pid', 'objects/maintenance.lock']) {
    try {
      await fs.lstat(path.join(git, marker));
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return true;
}

export async function refreshWorktreePackIndex(
  baseRepo: string,
  assertCurrent: () => void,
  exec = gitExec,
): Promise<void> {
  if (busy || process.env.GIT_DIR || process.env.GIT_COMMON_DIR || process.env.GIT_OBJECT_DIRECTORY
    || process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES || process.env.GIT_WORK_TREE) return;
  const now = performance.now();
  const last = lastCheck.get(baseRepo);
  if (last !== undefined && now - last < RECHECK_MS) return;
  lastCheck.delete(baseRepo);
  if (lastCheck.size >= 64) lastCheck.delete(lastCheck.keys().next().value!);
  lastCheck.set(baseRepo, now);
  busy = true;
  try {
    if (!(await stalePackIndex(baseRepo))) return;
    const opts: GitExecOpts = {
      disableAutoMaintenance: true,
      disableFsMonitor: true,
      lowPriority: true,
      repairSafeDirectory: false,
      assertBeforeSpawn: assertCurrent,
      extraEnv: { GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    };
    const { stdout } = await exec(['config', '--get', '--bool', '--default', 'true', 'core.multiPackIndex'], baseRepo, opts);
    if (stdout.trim() !== 'true') return;
    const lease = await acquireLocalWorkBudget({
      label: 'git', requested: 1, interactive: false, signal: AbortSignal.timeout(10_000),
    });
    try {
      if (!(await stalePackIndex(baseRepo))) return;
      await exec(['multi-pack-index', 'write', '--no-bitmap'], baseRepo, { ...opts, timeoutMs: 120_000 });
    } finally {
      await lease.release();
    }
  } catch {
  } finally {
    busy = false;
  }
}
