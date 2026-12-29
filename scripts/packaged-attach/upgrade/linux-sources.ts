import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, readdir, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { guestEffectTool } from './mac-guest-tool.ts';
import type { LinuxOutcome } from './linux-update-log.ts';

export type Proc = { pid: number; ppid: number; sid: number; start: number; exe: string; argv: string[] };
type Launch = { parents: number[]; release: string; after: number };

const capabilities = ['native-launch-events','renderer-at-spi','original-invocation','click-correlation','synthetic-owner','model-queue-latches'];
export const linuxProfile = { rounds: ['safe','continuity','updater-retry','manual-reopen'], faultRounds: ['updater-retry','manual-reopen'],
  fault: 'singleton-hold', tool: guestEffectTool, capabilities };
const blocked = (reason: string) => ({ status: 'blocked' as const, reason });
const secretBus = /^(?:org\.freedesktop\.secrets|org\.gnome\.keyring|org\.kde\.kwalletd\d*)$/;

export function inside(dir: string, file: string) {
  const relative = path.relative(dir, file);
  return !!relative && relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative);
}

export async function readProc(pid: number, root = '/proc', hz = 100): Promise<Proc | undefined> {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const own = (name: string) => path.join(root, String(pid), name);
  try {
    const stat = await readFile(own('stat'), 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(' ');
    const boot = /^btime (\d+)$/m.exec(await readFile(path.join(root, 'stat'), 'utf8'));
    assert.ok(boot && fields.length >= 20, 'unreadable process table');
    if (fields[0] === 'Z') return;
    return { pid, ppid: Number(fields[1]), sid: Number(fields[3]), start: Number(boot[1]) + Number(fields[19]) / hz,
      exe: await realpath(own('exe')), argv: (await readFile(own('cmdline'), 'utf8')).split('\0').filter(Boolean) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

export function bindLaunch(proc: Proc | undefined, want: Launch) {
  assert.ok(proc, 'launched process missing');
  assert.ok(want.parents.includes(proc.ppid), 'launch has another parent');
  assert.equal(proc.sid, proc.pid, 'launch shares another session');
  assert.ok(inside(want.release, proc.exe), 'launch runs another release');
  assert.ok(Math.floor(proc.start) >= want.after, 'launch predates its log line');
  return { pid: proc.pid, birth: String(proc.start) };
}

export function oldExit(code: number | null, signal: NodeJS.Signals | null) {
  if (code === 0 && signal === null) return 'self' as const;
  assert.equal(signal, 'SIGKILL', 'old window failed');
  return 'forced' as const;
}

export async function sessionBus(run: (file: string, args: string[], options: { timeout: number }) => Promise<{ stdout: string }> = promisify(execFile)) {
  const list = async (method: string) => [...(await run('dbus-send', ['--session', '--print-reply', '--dest=org.freedesktop.DBus',
    '/org/freedesktop/DBus', 'org.freedesktop.DBus.' + method], { timeout: 5000 })).stdout.matchAll(/^\s+string "([^"\n]+)"$/gm)].map(m => m[1]);
  return { names: await list('ListNames'), activatable: await list('ListActivatableNames') };
}

export function linuxPreflight(input: { packages: boolean; display: boolean; bus: { names: string[]; activatable: string[] };
  prefix: string; observers: string[]; singleton?: { peer: number; attempt: number; alive: number } }) {
  if (!input.packages) return blocked('linux-package-pair-missing');
  if (!input.display) return blocked('linux-gui-missing');
  if ([...input.bus.names, ...input.bus.activatable].some(name => secretBus.test(name))) return blocked('credential-isolation-unproven');
  if (input.observers.some(file => file === input.prefix || inside(input.prefix, file))) return blocked('observer-inside-installation');
  const s = input.singleton, hold = !!s && s.peer === s.attempt && s.alive < 5;
  return { status: 'ready' as const, capabilities: [...capabilities, ...(hold ? ['singleton-hold'] : [])] };
}

export async function installState(prefix: string) {
  const link = (name: string) => readlink(path.join(prefix, name)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const names = (await readdir(path.join(prefix, 'releases'))).sort();
  const marker = createHash('sha256').update(await readFile(path.join(prefix, '.cindy-user-install'))).digest('hex');
  return { layout: { current: await link('current'), previous: await link('previous'), marker, releases: names.filter(n => !n.startsWith('.stage.')) },
    stage: names.filter(n => n.startsWith('.stage.')) };
}

export async function corruptStaged(file: string, userData: string) {
  assert.ok(inside(await realpath(userData), await realpath(file)), 'staged package outside test userData');
  const handle = await open(file, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const { size } = await handle.stat(), at = Math.floor(size / 2), byte = Buffer.alloc(1);
    assert.ok(size > 0 && (await handle.read(byte, 0, 1, at)).bytesRead === 1);
    byte[0] ^= 0xff;
    await handle.write(byte, 0, 1, at);
    assert.equal((await handle.stat()).size, size, 'staged package size changed while corrupting');
    return { at, size };
  } finally { await handle.close(); }
}

type InstallFailure = { outcome: LinuxOutcome; staged: number; stagedAfter: number; old?: Proc; parents: number[]; oldRelease: string;
  before: Awaited<ReturnType<typeof installState>>; after: Awaited<ReturnType<typeof installState>> };
export function verifyInstallFailure(e: InstallFailure) {
  assert.ok(e.outcome.kind === 'install-failed', 'install did not fail');
  assert.deepEqual(e.outcome.installer, ['Package SHA-256 mismatch.'], 'install failure has another cause');
  assert.equal(e.stagedAfter, e.staged, 'staged package size changed');
  const old = bindLaunch(e.old, { parents: e.parents, release: e.oldRelease, after: e.outcome.failedAt });
  assert.deepEqual(e.after.layout, e.before.layout, 'installation changed');
  assert.deepEqual(e.after.stage, [], 'staging residue');
  return { status: 'install-failed-old-relaunched' as const, ...old };
}

export async function verifySuccessor(e: { outcome: LinuxOutcome; w1?: Proc; parents: number[]; prefix: string; release: string }) {
  assert.ok(e.outcome.kind === 'installed', 'install failed');
  assert.ok(e.outcome.verifiedPid !== null, 'relaunch not verified');
  assert.equal(await realpath(path.join(e.prefix, 'current')), e.release, 'current still points elsewhere');
  const bound = bindLaunch(e.w1, { parents: e.parents, release: e.release, after: e.outcome.startedAt });
  assert.equal(bound.pid, e.outcome.verifiedPid, 'successor is not the verified relaunch');
  assert.ok(!e.outcome.exits.some(exit => exit.pid === bound.pid), 'verified relaunch already exited');
  if (!e.w1!.argv.includes('--password-store=basic')) return blocked('credential-isolation-unproven');
  return { status: 'replaced' as const, ...bound };
}
