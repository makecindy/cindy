import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { ActiveAppSession } from '../appSessionState.js';

export const FORGE_PACK_TICKET_TTL_MS = 10 * 60 * 1000;
export const FORGE_PACK_STAGING_SWEEP_GRACE_MS = 60 * 1000;
export const FORGE_PACK_STAGING_SWEEP_MAX_AGE_MS =
  FORGE_PACK_TICKET_TTL_MS + FORGE_PACK_STAGING_SWEEP_GRACE_MS;
const FORGE_PACK_LEASE_MARKER = '.cindy-forge-lease';

export type ForgePackOperationKind = 'install' | 'update';

export interface ForgePackIntegrityTicket {
  owner: ActiveAppSession;
  operationKind: ForgePackOperationKind;
  stagingPath: string;
  packageSha256: string;
  manifestId: string;
  packExpiresAt: number;
}

export interface StageBuiltGhostPackageInput {
  buf: Buffer;
  manifestId: string;
  owner: ActiveAppSession;
  operationKind: ForgePackOperationKind;
}

export interface StageBuiltGhostPackageResult {
  ticket: string;
  stagingPath: string;
  taskDir: string;
  packageSha256: string;
}

export interface ForgePackStagingController {
  stage(input: StageBuiltGhostPackageInput): StageBuiltGhostPackageResult;
  peek(token: string): ForgePackIntegrityTicket | null;
  consume(token: string): ForgePackIntegrityTicket | null;
  invalidate(token: string): boolean;
  releaseStaging(stagingPath: string): void;
  invalidateMismatchedOwners(current: ActiveAppSession): void;
  invalidateAll(): void;
}

export interface CreateForgePackStagingControllerOptions {
  getTempDir(): string;
  now?: () => number;
  ttlMs?: number;
  randomId?: () => string;
  scheduleTimeout?: (ms: number, callback: () => void) => { cancel(): void };
}

function isSameOwner(a: ActiveAppSession, b: ActiveAppSession): boolean {
  return a.mode === b.mode && a.dataOwnerId === b.dataOwnerId && a.generation === b.generation;
}

export function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function noFollowFlag(): number {
  return typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
}

function assertManagedDirectory(dirPath: string, expectedRealParent: string): void {
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('Forge pack staging parent is not a real directory');
  }
  const realDir = fs.realpathSync.native(dirPath);
  const realParent = fs.realpathSync.native(expectedRealParent);
  if (path.dirname(realDir) !== realParent) {
    throw new Error('Forge pack staging escaped its temp parent');
  }
}

function writeExclusiveNoFollow(filePath: string, buf: Buffer, managedParent: string): void {
  const parent = path.dirname(filePath);
  if (path.resolve(parent) !== path.resolve(managedParent)) {
    throw new Error('Forge pack staging file is not inside its task directory');
  }
  assertManagedDirectory(parent, path.dirname(parent));
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag();
  const fd = fs.openSync(filePath, flags, 0o600);
  let written = false;
  try {
    fs.writeSync(fd, buf);
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
    }
    written = true;
  } finally {
    fs.closeSync(fd);
    if (!written) {
      try {
        fs.unlinkSync(filePath);
      } catch {
      }
    }
  }
}

function rmTaskDir(taskDir: string): void {
  fs.rmSync(taskDir, { recursive: true, force: true });
}

function tryRmTaskDir(taskDir: string): void {
  try {
    rmTaskDir(taskDir);
  } catch {
  }
}

const FORGE_TASK_DIR_RE =
  /^cindy-forge-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function leaseMarkerPath(taskDir: string): string {
  return path.join(taskDir, FORGE_PACK_LEASE_MARKER);
}

function writeExclusiveLeaseMarker(taskDir: string): void {
  writeExclusiveNoFollow(leaseMarkerPath(taskDir), Buffer.from('\n'), taskDir);
}

function forgePackLeaseAgeMs(taskDir: string, nowMs: number): number | null {
  const marker = leaseMarkerPath(taskDir);
  try {
    const stat = fs.lstatSync(marker);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return Math.max(0, nowMs - Number(stat.mtimeMs));
  } catch {
    try {
      const dirStat = fs.lstatSync(taskDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
      return Math.max(0, nowMs - Number(dirStat.mtimeMs));
    } catch {
      return null;
    }
  }
}

export function sweepStaleForgePackStagingDirs(
  tempRoot: string,
  options?: { now?: number; maxAgeMs?: number },
): void {
  const nowMs = options?.now ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? FORGE_PACK_STAGING_SWEEP_MAX_AGE_MS;
  let realTempRoot: string;
  try {
    realTempRoot = fs.realpathSync.native(tempRoot);
  } catch {
    return;
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(realTempRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const name of entries) {
    if (!FORGE_TASK_DIR_RE.test(name)) continue;
    const taskDir = path.join(realTempRoot, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(taskDir);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    try {
      assertManagedDirectory(taskDir, realTempRoot);
    } catch {
      continue;
    }
    const ageMs = forgePackLeaseAgeMs(taskDir, nowMs);
    if (ageMs === null || ageMs < maxAgeMs) continue;
    tryRmTaskDir(taskDir);
  }
}

export function createForgePackStagingController(
  options: CreateForgePackStagingControllerOptions,
): ForgePackStagingController {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? FORGE_PACK_TICKET_TTL_MS;
  const randomId = options.randomId ?? (() => crypto.randomUUID());
  const scheduleTimeout =
    options.scheduleTimeout ??
    ((ms, callback) => {
      const handle = setTimeout(callback, ms);
      return { cancel: () => clearTimeout(handle) };
    });

  type Entry = {
    ticket: ForgePackIntegrityTicket;
    expiresAt: number;
    timeout: { cancel(): void };
  };
  const tickets = new Map<string, Entry>();

  const drop = (token: string, removeFiles: boolean): boolean => {
    const entry = tickets.get(token);
    if (!entry) return false;
    tickets.delete(token);
    entry.timeout.cancel();
    if (removeFiles) {
      rmTaskDir(path.dirname(entry.ticket.stagingPath));
    }
    return true;
  };

  return {
    stage(input) {
      const tempRoot = options.getTempDir();
      const taskDir = path.join(tempRoot, `cindy-forge-${randomId()}`);
      fs.mkdirSync(taskDir, { recursive: false, mode: 0o700 });
      try {
        fs.chmodSync(taskDir, 0o700);
      } catch {
      }
      assertManagedDirectory(taskDir, tempRoot);
      const stagingPath = path.join(taskDir, 'package.cindy');
      try {
        writeExclusiveNoFollow(stagingPath, input.buf, taskDir);
      } catch (error) {
        rmTaskDir(taskDir);
        throw error;
      }
      const token = randomId();
      const packageSha256 = sha256Hex(input.buf);
      const timeout = scheduleTimeout(ttlMs, () => {
        drop(token, true);
      });
      const expiresAt = now() + ttlMs;
      const ticket: ForgePackIntegrityTicket = {
        owner: {
          mode: input.owner.mode,
          dataOwnerId: input.owner.dataOwnerId,
          generation: input.owner.generation,
        },
        operationKind: input.operationKind,
        stagingPath,
        packageSha256,
        manifestId: input.manifestId,
        packExpiresAt: expiresAt,
      };
      try {
        writeExclusiveLeaseMarker(taskDir);
      } catch (error) {
        timeout.cancel();
        rmTaskDir(taskDir);
        throw error;
      }
      tickets.set(token, { ticket, expiresAt, timeout });
      return { ticket: token, stagingPath, taskDir, packageSha256 };
    },

    peek(token) {
      const entry = tickets.get(token);
      if (!entry) return null;
      if (entry.expiresAt <= now()) {
        drop(token, true);
        return null;
      }
      return entry.ticket;
    },

    consume(token) {
      const entry = tickets.get(token);
      if (!entry) return null;
      tickets.delete(token);
      entry.timeout.cancel();
      if (entry.expiresAt <= now()) {
        rmTaskDir(path.dirname(entry.ticket.stagingPath));
        return null;
      }
      return entry.ticket;
    },

    invalidate(token) {
      return drop(token, true);
    },

    releaseStaging(stagingPath) {
      rmTaskDir(path.dirname(stagingPath));
    },

    invalidateMismatchedOwners(current) {
      for (const [token, entry] of [...tickets]) {
        if (!isSameOwner(entry.ticket.owner, current)) drop(token, true);
      }
    },

    invalidateAll() {
      for (const token of [...tickets.keys()]) drop(token, true);
    },
  };
}

let productionController: ForgePackStagingController | null = null;
let getProductionTempDir: (() => string) | null = null;

export function configureForgePackStagingForTests(
  options: CreateForgePackStagingControllerOptions,
): ForgePackStagingController {
  productionController?.invalidateAll();
  productionController = createForgePackStagingController(options);
  getProductionTempDir = options.getTempDir;
  return productionController;
}

export function resetForgePackStagingForTests(): void {
  productionController?.invalidateAll();
  productionController = null;
  getProductionTempDir = null;
}

export function bindForgePackStagingTempDir(getTempDir: () => string): void {
  getProductionTempDir = getTempDir;
}

export function getForgePackStagingController(): ForgePackStagingController {
  return getController();
}

export function getForgePackStagingControllerIfConfigured(): ForgePackStagingController | null {
  if (!productionController && !getProductionTempDir) return null;
  return getController();
}

function getController(): ForgePackStagingController {
  if (!productionController) {
    if (!getProductionTempDir) {
      throw new Error('Forge pack staging temp dir is not configured');
    }
    const getTempDir = getProductionTempDir;
    sweepStaleForgePackStagingDirs(getTempDir());
    productionController = createForgePackStagingController({
      getTempDir,
    });
  }
  return productionController;
}

export function stageBuiltGhostPackage(
  input: StageBuiltGhostPackageInput,
): StageBuiltGhostPackageResult {
  return getController().stage(input);
}

export function completeForgePackStaging(input: {
  buf: Buffer;
  manifestId: string;
  owner: ActiveAppSession;
  operationKind: ForgePackOperationKind;
  authorCindyPath: string;
}): {
  ticket: string;
  installPath: string;
  agentCindyPath: string;
  packageSha256: string;
} {
  const staged = stageBuiltGhostPackage({
    buf: input.buf,
    manifestId: input.manifestId,
    owner: input.owner,
    operationKind: input.operationKind,
  });
  return {
    ticket: staged.ticket,
    installPath: staged.stagingPath,
    agentCindyPath: path.basename(input.authorCindyPath),
    packageSha256: staged.packageSha256,
  };
}

export function peekForgePackTicket(token: string): ForgePackIntegrityTicket | null {
  return getController().peek(token);
}

export function consumeForgePackTicket(token: string): ForgePackIntegrityTicket | null {
  return getController().consume(token);
}

export function invalidateForgePackTicket(token: string): boolean {
  return productionController?.invalidate(token) ?? false;
}

export function releaseForgePackStaging(stagingPath: string): void {
  productionController?.releaseStaging(stagingPath);
}

export function invalidateForgePackTicketsForOwner(current: ActiveAppSession): void {
  productionController?.invalidateMismatchedOwners(current);
}
