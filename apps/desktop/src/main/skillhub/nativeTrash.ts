import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { getAppDataDir } from '../userDataPath.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isStandaloneSkillPath } from './localSkillTarget.js';
import { isSkillMutationToken } from './sharedMutationLease.js';
import { fileIdentity } from './uninstallJournal.js';

/** The native half can trash only the exact physical standalone Skill approved by Host. */
export function assertNativeSkillTrashTarget(source: string, identity: string): void {
  if (!path.isAbsolute(source) || path.normalize(source) !== source || !isStandaloneSkillPath(source)) {
    throwIpcError('PERMISSION_DENIED', 'Skill is outside its installation root');
  }
  try {
    if (fs.realpathSync.native(source) === source && fileIdentity(source) === identity) return;
  } catch {
    // Any uncertainty about the original object makes the receipt unusable.
  }
  throwIpcError('PRECONDITION_FAILED', 'Skill changed after confirmation');
}

function nativeSkillTrashLockPath(token: string): string {
  if (!isSkillMutationToken(token)) throwIpcError('INVALID_PARAMS', 'Invalid Skill uninstall receipt');
  // Host and Electron independently resolve the same per-user app-data root.
  return path.join(getAppDataDir(), 'Cindy', 'shared-skill-mutation-locks', 'native-trash', token + '.lock');
}

export interface NativeTrashLock {
  token: string;
  document: string;
  nonce: string;
  pid: number;
}

export function readNativeTrashLock(token: string): NativeTrashLock | null {
  try {
    const bytes = readBoundedFileNoFollowSync(nativeSkillTrashLockPath(token), 1024);
    const lock = bytes && JSON.parse(bytes.toString()) as NativeTrashLock;
    if (!lock || lock.token !== token || !/^[0-9A-Za-z_-]{1,64}$/.test(lock.document)
      || !isSkillMutationToken(lock.nonce) || !Number.isSafeInteger(lock.pid) || lock.pid < 1) {
      throwIpcError('PRECONDITION_FAILED', 'Native Skill trash lock is invalid');
    }
    return lock;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function nativeTrashLockBusy(token: string): boolean {
  const lock = readNativeTrashLock(token);
  if (!lock) return false;
  try { process.kill(lock.pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

export async function withNativeSkillTrashLock<T>(token: string, document: string, check: () => void,
  work: (nonce: string, checkLock: () => void) => Promise<T>): Promise<T> {
  const file = nativeSkillTrashLockPath(token);
  check();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (fs.realpathSync.native(path.dirname(file)) !== path.dirname(file)) {
    throwIpcError('PRECONDITION_FAILED', 'Native Skill trash lock directory changed');
  }
  const lock = { token, document, nonce: randomUUID(), pid: process.pid };
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  let published = false;
  const ownsPath = () => {
    const held = fs.fstatSync(fd, { bigint: true });
    const entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (held.ino === 0n || held.ino !== entry?.ino || held.dev !== entry.dev) return false;
    if (!published) return true;
    const current = readNativeTrashLock(token);
    return current?.nonce === lock.nonce && current.document === lock.document && current.pid === lock.pid;
  };
  try {
    fs.writeFileSync(fd, JSON.stringify(lock));
    published = true;
    return await work(lock.nonce, () => {
      if (!ownsPath()) throwIpcError('PRECONDITION_FAILED', 'Native Skill trash lock changed');
    });
  } finally {
    // The unpredictable private path fences non-cooperating ordinary writers. A
    // malicious process with the same UID is outside this path-based contract.
    try { if (ownsPath()) fs.unlinkSync(file); }
    finally { fs.closeSync(fd); }
  }
}

export function nativeTrashStage(source: string, token: string): string {
  return path.join(path.dirname(source), '.cindy-uninstall-' + token);
}

export const NATIVE_TRASH_TTL_MS = 30_000;
const EXECUTION_MARGIN_MS = 250;

export type NativeTrashRequest =
  | { phase: 'prepare'; absolutePath: string; skillId?: string; identity: string }
  | { phase: 'claim'; token: string; identity: string; nonce: string }
  | { phase: 'begin'; token: string; identity: string; nonce: string }
  | { phase: 'settle'; token: string };

export async function runNativeSkillUninstall(raw: unknown, ports: {
  check(): void;
  confirm(name: string, source: string): Promise<boolean>;
  document: string;
  invoke(input: NativeTrashRequest): Promise<unknown>;
  trashItem(source: string): Promise<void>;
  wallNow?(): number;
  monotonicNow?(): number;
}) {
  const params = raw as { absolutePath?: unknown; skillId?: unknown } | null;
  if (typeof params?.absolutePath !== 'string' || params.absolutePath.length > 32768 ||
    (params.skillId !== undefined && (typeof params.skillId !== 'string' || params.skillId.length > 512))) {
    throwIpcError('INVALID_PARAMS', 'Invalid Skill selection');
  }
  ports.check();
  const source = params.absolutePath;
  const identity = fileIdentity(source);
  if (!identity) throwIpcError('NOT_FOUND', 'Skill is unavailable');
  assertNativeSkillTrashTarget(source, identity);
  if (!await ports.confirm(path.basename(source), source)) return { success: false, errorCode: 'CANCELLED', message: '' };
  ports.check();
  assertNativeSkillTrashTarget(source, identity);
  const prepared = await ports.invoke({ phase: 'prepare', absolutePath: source, skillId: params.skillId, identity }) as { token?: unknown };
  if (!isSkillMutationToken(prepared?.token)) throwIpcError('PRECONDITION_FAILED', 'Skill uninstall receipt is unavailable');
  const { token } = prepared;
  const wallNow = ports.wallNow ?? Date.now;
  const monotonicNow = ports.monotonicNow ?? (() => performance.now());
  let begun = false;
  try {
    await withNativeSkillTrashLock(token, ports.document, ports.check, async (nonce, checkLock) => {
      const permit = await ports.invoke({ phase: 'claim', token, identity, nonce }) as {
        path?: unknown; identity?: unknown; expiresAt?: unknown; parentIdentity?: unknown;
      };
      const checkTarget = () => {
        ports.check();
        assertNativeSkillTrashTarget(source, identity);
        if (fileIdentity(path.dirname(source)) !== permit.parentIdentity) {
          throwIpcError('PRECONDITION_FAILED', 'Skill installation root changed');
        }
      };
      if (permit.path !== source || permit.identity !== identity || typeof permit.expiresAt !== 'number' || permit.expiresAt <= wallNow()) {
        throwIpcError('PRECONDITION_FAILED', 'Skill uninstall receipt changed');
      }
      checkTarget();
      const deadline = monotonicNow() + NATIVE_TRASH_TTL_MS - EXECUTION_MARGIN_MS;
      const execution = await ports.invoke({ phase: 'begin', token, identity, nonce }) as { stageIdentity: string; expiresAt: number };
      begun = true;
      const checkBudget = () => {
        if (monotonicNow() >= deadline || !Number.isFinite(execution.expiresAt) || wallNow() >= execution.expiresAt) {
          throwIpcError('PRECONDITION_FAILED', 'Skill trash execution lease expired');
        }
      };
      checkTarget();
      const stage = nativeTrashStage(source, token);
      const staged = path.join(stage, path.basename(source));
      const checkStage = () => {
        ports.check();
        checkLock();
        checkBudget();
        if (fileIdentity(stage) !== execution.stageIdentity
          || fs.realpathSync.native(stage) !== stage) {
          throwIpcError('PRECONDITION_FAILED', 'Skill trash execution lease changed');
        }
      };
      checkStage();
      if (fileIdentity(staged)) throwIpcError('PRECONDITION_FAILED', 'Skill trash staging path is occupied');
      fs.renameSync(source, staged);
      checkStage();
      if (fileIdentity(staged) !== identity || fs.realpathSync.native(staged) !== staged) {
        throwIpcError('PRECONDITION_FAILED', 'Staged Skill changed');
      }
      // The OS resolves a path. A private 0700 directory with an unpredictable
      // name isolates this move from editors, sync tools, and other app instances.
      // It cannot isolate a malicious process with the same UID.
      checkBudget();
      await ports.trashItem(staged);
    });
  } catch (error) {
    if (!begun) throw error;
    // A partial move or an OS error must settle from the persisted identities.
  }
  return ports.invoke({ phase: 'settle', token });
}

/**
 * A legacy receipt that reconciled to "confirm" hands its source back for a fresh,
 * confirmed uninstall. The retry is complete only when that uninstall removed the
 * Skill without leaving new cleanup; the renderer always refreshes so a cancel or a
 * new receipt replaces the old notice instead of reporting a finished cleanup.
 */
export async function continueNativeSkillCleanupRetry(
  source: string,
  uninstall: (raw: { absolutePath: string }) => Promise<unknown>,
  notifyChanged: () => void,
): Promise<{ complete: boolean }> {
  try {
    const result = await uninstall({ absolutePath: source }) as { success?: unknown; cleanupToken?: unknown } | null;
    return { complete: result?.success === true && result.cleanupToken === undefined };
  } finally {
    notifyChanged();
  }
}
