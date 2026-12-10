import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { access, lstat, mkdir, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { check, digest, machine, physical, powershell, fileArgs } from './package-checks.ts';

type Rename = (from: string, to: string) => { status: number | null; stderr: string };
export async function pathRejection(source: string, target: string, rename: Rename) {
  async function snapshot(file: string) {
    const s = await stat(file, { bigint: true });
    return [s.dev, s.ino, await digest(file)].join(':');
  }
  const before = await Promise.all([source, target].map(snapshot));
  const r = rename(source, target);
  check(r.status === 1 && r.stderr.trim().endsWith('source and destination must be distinct siblings'), 'wrong-path-rejection');
  for (const [i, file] of [source, target].entries()) check(await snapshot(file) === before[i], 'rejection-modified-file');
}

async function withHeld(file: string, first: number, probe: () => Promise<void>) {
  const nonce = randomUUID();
  const identity = (await stat(file, { bigint: true })).ino.toString(16).padStart(16, '0');
  const child = spawn(powershell(), fileArgs('hold-file.ps1', file, nonce),
    { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, timeout: 20000 });
  child.stdin.on('error', () => {});
  const closed = once(child, 'close');
  void closed.catch(() => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    check((await lines.next()).value === 'held ' + nonce + ' ' + identity + ' ' + first, 'lock-not-held');
    await probe();
    check(child.exitCode === null, 'holder-exited');
    child.stdin.end(nonce + '\n');
    check((await lines.next()).value === 'released ' + nonce && (await closed)[0] === 0, 'release-failed');
  } finally { child.stdin.destroy(); if (child.exitCode === null) child.kill(); await closed; }
}

export async function volume(directory: string, inspect: (cmd: string, dir: string) => { status: number | null; stdout: string } = (cmd, directory) =>
  spawnSync(powershell(), ['-NoProfile', '-NonInteractive', '-Command', cmd],
    { env: { ...process.env, CINDY_PROBE_DIR: directory }, encoding: 'utf8', timeout: 10000 })) {
  await physical(directory);
  const cmd = '$ErrorActionPreference="Stop"; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' +
    '$OutputEncoding = [Console]::OutputEncoding; $v=Get-Volume -FilePath $env:CINDY_PROBE_DIR; ' +
    'if ($v.DriveType -ne "Fixed") { exit 3 }; [Console]::Out.WriteLine((ConvertTo-Json -InputObject @($v.UniqueId,$v.FileSystemType.ToString()) -Compress))';
  const r = inspect(cmd, directory);
  if (r.status !== 0) return null;
  const [id, type] = JSON.parse(r.stdout);
  check(typeof id === 'string' && id.length > 0, 'volume-identity');
  return { id: createHash('sha256').update(id.toLowerCase()).digest('hex'), type };
}

async function seedPair(source: string, target: string) { await writeFile(source, 'N'); await writeFile(target, 'A'); }

export async function lockCases(source: string, target: string, rename: Rename, hold = withHeld) {
  const targetLock: { targetOutcome: 'replaced' | 'denied' | 'failed'; targetErrorCode: number | null } = {
    targetOutcome: 'failed', targetErrorCode: null,
  };
  async function unchanged() {
    return await readFile(source, 'utf8') === 'N' && await readFile(target, 'utf8') === 'A';
  }
  async function published() {
    return await readFile(target, 'utf8') === 'N' && !await lstat(source).catch(err => {
      if (err.code !== 'ENOENT') throw err; return null;
    });
  }
  const sharing = (r: ReturnType<Rename>) => r.status === 1 && /\(os error 32\)/.test(r.stderr);
  await seedPair(source, target);
  await hold(source, 78, async () => {
    check(sharing(rename(source, target)), 'source-sharing-violation-missing');
    check(await unchanged(), 'changed-while-locked');
  });
  check(rename(source, target).status === 0, 'retry-failed'); check(await published(), 'retry-did-not-replace');
  await seedPair(source, target);
  await hold(target, 65, async () => {
    const r = rename(source, target);
    if (r.status === 0) {
      if (await published()) targetLock.targetOutcome = 'replaced';
      return;
    }
    const match = /\(os error (\d+)\)/.exec(r.stderr ?? '');
    targetLock.targetErrorCode = match ? Number(match[1]) : null;
    if (r.status === 1 && (targetLock.targetErrorCode === 5 || targetLock.targetErrorCode === 32)) {
      if (await unchanged()) targetLock.targetOutcome = 'denied';
    }
  });
  const targetDenied = targetLock.targetOutcome === 'denied';
  if (targetDenied) {
    check(rename(source, target).status === 0, 'target-retry-failed');
    check(await published(), 'retry-did-not-replace');
  }
  const status = targetLock.targetOutcome === 'failed' ? 'failed' : 'passed';
  return { status, sourceErrorCode: 32, targetDenied, ...targetLock };
}

export type WindowsTarget = 'win32-x64' | 'win32-arm64';
export async function verifyHelper(entry: string, expectedHash: string, target: WindowsTarget) {
  check(target === 'win32-x64' || target === 'win32-arm64', 'unknown-windows-target');
  const expectedMachine = target === 'win32-x64' ? 0x8664 : 0xaa64;
  check(await machine(entry) === expectedMachine && await digest(entry) === expectedHash, 'wrong-helper');
}

export async function probeHelper(packageRoot: string, expectedHash: string, targetPlatform: WindowsTarget, scratch: string, second?: string) {
  if (process.platform !== 'win32') return { status: 'blocked', reason: 'requires-windows' };
  const entry = await physical(path.join(packageRoot, 'resources/tools/windows-atomic-rename/cindy-windows-atomic-rename.exe'));
  await verifyHelper(entry, expectedHash, targetPlatform);
  const first = await volume(scratch);
  if (first?.type !== 'NTFS') return { status: 'blocked', reason: 'requires-ntfs' };
  const dir = await mkdtemp(path.join(scratch, 'rename-'));
  let other: string | undefined;
  const rename: Rename = (from, to) => spawnSync(entry, [from, to], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 5000 });
  const source = path.join(dir, 'next'), target = path.join(dir, 'active');
  try {
    const locks = await lockCases(source, target, rename);
    if (locks.status === 'failed') return locks;
    const sub = path.join(dir, 'sub'); await mkdir(sub);
    await seedPair(source, target);
    const alt = path.join(sub, 'target'); await writeFile(alt, 'B');
    await pathRejection(source, alt, rename);
    let crossVolume = 'blocked';
    const secondVolume = second ? await volume(second) : null;
    if (second && secondVolume?.type === 'NTFS' && secondVolume.id !== first.id) {
      other = await mkdtemp(path.join(second, 'rename-'));
      const dst = path.join(other, 'target'); await writeFile(dst, 'B');
      await pathRejection(source, dst, rename); crossVolume = 'passed';
    }
    for (const [name, link] of [['old', 'active-link'], ['new', 'next-link']]) {
      await mkdir(path.join(dir, name)); await writeFile(path.join(dir, name, 'entry'), name);
      await symlink(path.join(dir, name), path.join(dir, link), 'junction');
    }
    const active = path.join(dir, 'active-link'), next = path.join(dir, 'next-link');
    const fd = await open(path.join(active, 'entry'), 'r');
    try {
      const child = spawn(entry, [next, active], { cwd: dir, timeout: 5000, windowsHide: true });
      let finished = false;
      const done = once(child, 'close').finally(() => { finished = true; });
      void done.catch(() => {});
      try { while (!finished) await access(path.join(active, 'entry')); } finally { check((await done)[0] === 0, 'junction-replace'); }
      check(await fd.readFile('utf8') === 'old' && await readFile(path.join(active, 'entry'), 'utf8') === 'new', 'junction-read');
    } finally { await fd.close(); }
    return { ...locks, status: crossVolume, source: 'passed', volumes: [first, secondVolume], oldHandle: 'passed', differentParent: 'passed', crossVolume,
      ...(crossVolume === 'blocked' ? { reason:'second-ntfs-volume-missing' } : {}) };
  } finally {
    await rm(dir, { recursive: true, force: true });
    if (other) await rm(other, { recursive: true, force: true });
  }
}
