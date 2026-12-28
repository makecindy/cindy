import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const GiB = 1024 ** 3;
const CLAIM = /^([1-9]\d*)-[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/;

export function isWorkBudgetCI(env = process.env) {
  return [env.CI, env.GITHUB_ACTIONS].some(value => value && !/^(0|false|)$/i.test(value.trim()));
}

export function localWorkCapacity({
  cores = os.availableParallelism(),
  memory = os.totalmem(),
  free = os.freemem(),
  load = os.loadavg()[0],
} = {}) {
  const ceiling = Math.max(1, Math.min(14, cores - 1, Math.floor(memory / (2 * GiB))));
  const underPressure = load >= cores || free < Math.min(2 * GiB, memory * 0.05);
  return underPressure ? Math.max(1, Math.ceil(ceiling / 2)) : ceiling;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function dropClaim(slot, owner) {
  await fs.rm(path.join(slot, owner), { force: true });
  try {
    await fs.rmdir(slot);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

async function clearAbandonedWaiters(lockDir) {
  for (const entry of await fs.readdir(lockDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('pending-')) continue;
    const owner = entry.name.slice('pending-'.length);
    const pid = Number(CLAIM.exec(owner)?.[1]);
    if (!Number.isSafeInteger(pid) || alive(pid)) continue;
    await dropClaim(path.join(lockDir, entry.name), owner);
  }
}

async function tryClaim(slot, prepared) {
  try {
    const owners = await fs.readdir(slot);
    if (owners.length === 1) {
      const pid = Number(CLAIM.exec(owners[0])?.[1]);
      if (!Number.isSafeInteger(pid) || alive(pid)) return false;
      await dropClaim(slot, owners[0]);
    } else if (owners.length) return false;
    else await fs.rmdir(slot);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
  try {
    await fs.rename(prepared, slot);
    return true;
  } catch (error) {
    if (['ENOTEMPTY', 'EEXIST'].includes(error.code)) return false;
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)
      && await fs.stat(slot).then(stat => stat.isDirectory(), () => false)) return false;
    throw error;
  }
}

export async function acquireLocalWorkBudget({
  label,
  requested,
  interactive = false,
  signal,
  onWait,
  env = process.env,
  lockDir = path.join(os.tmpdir(), 'cindy-work-v1-' + (process.getuid?.() ?? 'local')),
  capacity = localWorkCapacity,
} = {}) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(requested) || requested < 1) throw new RangeError('Invalid worker count');
  const ci = isWorkBudgetCI(env);
  if (ci || env.VITEST_WORKER_ID || env.NODE_TEST_CONTEXT) return { workers: ci ? requested : 1, async release() {} };

  await fs.mkdir(lockDir, { mode: 0o700, recursive: true });
  const directory = await fs.lstat(lockDir);
  if (!directory.isDirectory() || (process.getuid && directory.uid !== process.getuid())) {
    throw new Error('Expected a private local work directory');
  }
  await clearAbandonedWaiters(lockDir);
  const owner = process.pid + '-' + randomUUID();
  const prepared = path.join(lockDir, 'pending-' + owner);
  const held = [];
  const release = async () => {
    await Promise.all(held.splice(0).map(slot => dropClaim(slot, owner)));
  };
  let notice = onWait;
  const started = Date.now();
  try {
    await fs.mkdir(prepared);
    await fs.writeFile(path.join(prepared, owner), label);
    while (true) {
      signal?.throwIfAborted();
      const limit = capacity();
      if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid worker budget');
      const first = interactive || limit === 1 ? 0 : 1;
      for (let index = first; index < limit; index++) {
        const slot = path.join(lockDir, String(index));
        if (!await tryClaim(slot, prepared)) continue;
        held.push(slot);
        signal?.throwIfAborted();
        if (held.length >= requested || index === limit - 1) break;
        await fs.mkdir(prepared);
        await fs.writeFile(path.join(prepared, owner), label);
      }
      if (held.length > 0) break;
      if (notice && Date.now() - started >= 1000) {
        notice(label);
        notice = undefined;
      }
      await delay(200 + Math.random() * 100, undefined, { signal });
    }
    await dropClaim(prepared, owner);
    signal?.throwIfAborted();
    return { workers: held.length, release };
  } catch (error) {
    await Promise.all([release(), dropClaim(prepared, owner)]);
    throw error;
  }
}
