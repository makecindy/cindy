import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const ownerName = 'owner.json';
const cleanupFailureName = 'cleanup-failed.json';
const transientRemovalErrors = new Set(['EACCES', 'EBUSY', 'ENOTEMPTY', 'EPERM']);
const exec = promisify(execFile);

function retired(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  return false;
}

export async function waitForPdfParserStop(pid: number) {
  const deadline = performance.now() + 1_000;
  do {
    if (retired(pid)) return;
    if (process.platform === 'darwin') {
      const status = await exec('/bin/ps', ['-p', String(pid), '-o', 'stat='], { timeout: 200 }).catch(() => null);
      if (status?.stdout.trim().startsWith('Z')) return;
    } else if (process.platform === 'linux') {
      const status = await readFile('/proc/' + pid + '/stat', 'utf8').catch(() => '');
      if (status.slice(status.lastIndexOf(')') + 1).startsWith(' Z ')) return;
    }
    await delay(25);
  } while (performance.now() < deadline);
  throw new Error('PDF parser exit could not be confirmed');
}

async function rootDirectory() {
  const root = path.join(await realpath(os.tmpdir()), 'cindy-review-pdf-' + (process.getuid?.() ?? 'user'));
  await mkdir(root, { mode: 0o700, recursive: true });
  const st = await lstat(root, { bigint: true });
  if (!st.isDirectory() || (process.getuid && (st.uid !== BigInt(process.getuid()) || (st.mode & 0o077n) !== 0n))) {
    throw new Error('PDF temporary directory is not private');
  }
  return root;
}

export async function createPdfWorkspace() {
  const root = await rootDirectory();
  const cwd = await mkdtemp(path.join(root, 'job-' + process.pid + '-'));
  const st = await lstat(cwd, { bigint: true });
  const owner = { pid: process.pid, dev: String(st.dev), ino: String(st.ino) };
  try {
    await writeFile(path.join(cwd, ownerName), JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    await rmdir(cwd).catch(() => {});
    throw error;
  }
  return pdfWorkspace(cwd, owner);
}

export function pdfWorkspace(cwd: string, owner: { pid: number; dev: string; ino: string }) {
  return {
    cwd, owner,
    remove: () => removePdfWorkspace(cwd, owner),
    recordWorker: (workerPid: number) => writeFile(path.join(cwd, ownerName),
      JSON.stringify({ ...owner, workerPid }), { mode: 0o600 }),
    recordCleanupFailure: async (workerPid: number | undefined, error: unknown) => {
      if (!workerPid || !await verifyPdfWorkspace(cwd, owner)) return;
      const code = (error as NodeJS.ErrnoException | null)?.code ?? '';
      await writeFile(path.join(cwd, cleanupFailureName), JSON.stringify({ ...owner, workerPid,
        cleanupError: transientRemovalErrors.has(code) ? code : 'PDF_WORKSPACE_CLEANUP_FAILED',
      }), { flag: 'wx', mode: 0o600 });
    },
  };
}

async function verifyPdfWorkspace(cwd: string, identity: { dev: string; ino: string }) {
  const st = await lstat(cwd, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!st) return false;
  if (!st.isDirectory() || String(st.dev) !== identity.dev || String(st.ino) !== identity.ino) {
    throw new Error('PDF workspace identity changed');
  }
  return true;
}

async function removePdfWorkspace(cwd: string, identity: { dev: string; ino: string }) {
  for (let attempt = 1; ; attempt++) {
    try {
      if (await verifyPdfWorkspace(cwd, identity)) await rm(cwd, { force: true, recursive: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt === 8 || !code || !transientRemovalErrors.has(code)) throw error;
      await delay(40 * attempt);
    }
  }
}

export async function collectRetiredPdfWorkspaces() {
  const root = await rootDirectory();
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const match = /^job-(\d+)-[A-Za-z0-9]+$/.exec(entry.name);
    if (!entry.isDirectory() || !match || !retired(Number(match[1]))) continue;
    const dir = path.join(root, entry.name);
    try {
      const st = await lstat(dir, { bigint: true });
      if (!st.isDirectory() || st.ino === 0n) continue;
      for (const name of [ownerName, cleanupFailureName]) {
        const marker = path.join(dir, name);
        const info = await lstat(marker, { bigint: true }).catch(() => null);
        if (!info?.isFile() || info.size > 512n) continue;
        const owner = await readFile(marker, 'utf8').then(text => JSON.parse(text)).catch(() => null);
        if (!owner) continue;
        if (retired(owner.workerPid) && owner.pid === Number(match[1]) && owner.dev === String(st.dev) && owner.ino === String(st.ino)) {
          await removePdfWorkspace(dir, owner);
          break;
        }
      }
    } catch { continue; }
  }
}

export function pdfEnvironment(cwd: string) {
  const env: NodeJS.ProcessEnv = { TMPDIR: cwd, TEMP: cwd, TMP: cwd };
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'LANG', 'LC_ALL'] as const) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}
