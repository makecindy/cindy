import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, renameSyncWithRetry } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { getUserDataDir } from '../userDataPath.js';
import { computeFolderHash } from './folderHash.js';
import { isCindySkillEnabled, setCindySkillEnabled } from './activationPreferences.js';
import { clearIgnoredAutoSyncSkill } from './autoSyncPreferences.js';
import { shouldProjectToClaudeSkills } from '../maker-host/shared-global-skills.js';
import { createLogger } from '../logger.js';
import { trackManualTeammateWrite } from '../maker-ipc/memoryTidyWriteActivityCore.js';
import os from 'node:os';
import { isValidImportSkillName } from './importLocalSkill.pure.js';
import { installIdentity, installIdentityDev, missing, samePersistedInstallIdentity } from './installStage.js';
import { isStandaloneSkillPath } from './localSkillTarget.js';
import { registryService, type StoredInstall } from './registry/index.js';
import { acquireSharedSkillMutationLease, isSkillMutationToken, type SkillMutationRelease } from './sharedMutationLease.js';
import {
  inspectLearnLegacyInstall, inspectLearnTargetIdentity, learnLegacyBackupLocations, learnProjectionIdentity, settleLearnLegacyInstall,
  stageLearnLegacyInstall, validLearnLegacyInstall,
  type LearnLegacyInstall,
} from './learnLegacyInstall.js';

const log = createLogger('skillhub:install-transaction');
const sameRunInstallTokens = new Set<string>();

export interface InstallTransactionGuard {
  ownerId: string;
  check(): void;
  settle(): void;
  ensureParent(): void;
  beforeSwitch(): void;
  original: string | null;
  registryAlternates?: readonly string[];
  beforeRegistryPrepare?(): Promise<void>;
}

interface InstallReceipt {
  version: 1 | 2;
  owner: string;
  token: string;
  name: string;
  target: string;
  parent: string;
  original: string | null;
  staged: string | null;
  entry?: StoredInstall;
  registryPath?: string;
  cloudUserId?: string;
  done?: true;
  skipBackup: boolean;
  legacyLearn?: LearnLegacyInstall;
}

function journalRoot() {
  return path.join(getUserDataDir(), 'skillhub', 'install-switches');
}

function receiptPaths(receipt: InstallReceipt) {
  const dir = path.dirname(receipt.target);
  return {
    journal: path.join(journalRoot(), receipt.token + '.json'),
    stage: path.join(dir, '.xdt-installing-' + receipt.token),
    backup: path.join(dir, '.xdt-replacing-' + receipt.token),
  };
}

function backupArchivePath(name: string, token: string) {
  return path.join(getUserDataDir(), 'skillhub', 'backups', name, token);
}

function committedBackupPath(receipt: InstallReceipt): string | undefined {
  const legacy = receipt.legacyLearn && learnLegacyBackupLocations(
    receipt.legacyLearn, receipt.target, receipt.name, receipt.token, receipt.owner,
  );
  if (!legacy && (!receipt.original || receipt.skipBackup)) return;
  const adjacent = legacy?.adjacent ?? receiptPaths(receipt).backup;
  const archive = legacy?.archive ?? backupArchivePath(receipt.name, receipt.token);
  const source = fs.lstatSync(adjacent, { bigint: true });
  for (let dir = path.dirname(archive); ; dir = path.dirname(dir)) {
    const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (stat) return stat.dev === source.dev ? archive : adjacent;
  }
}

function checkJournalRoot() {
  installIdentity(path.dirname(journalRoot()), true);
  installIdentity(journalRoot(), true);
}

function save(receipt: InstallReceipt, check: () => void) {
  check();
  checkJournalRoot();
  const { journal } = receiptPaths(receipt);
  installIdentity(journal, false);
  installIdentity(journal + '.bak', false);
  atomicWriteFileSync(journal, JSON.stringify(receipt), { durable: true });
}

function readReceipt(token: string): InstallReceipt | null {
  if (!isSkillMutationToken(token)) return null;
  const journal = path.join(journalRoot(), token + '.json');
  for (const file of [journal, journal + '.bak']) {
    try {
      const bytes = readBoundedFileNoFollowSync(file, 128 * 1024, { containWithin: journalRoot() });
      if (!bytes) throw new Error('Invalid Skill install receipt');
      const receipt = JSON.parse(bytes.toString()) as InstallReceipt;
      const basename = path.basename(receipt.target);
      const targetName = process.platform === 'win32' ? basename.toLowerCase() : basename;
      if ((receipt.version !== 1 && receipt.version !== 2) || receipt.token !== token || !receipt.owner
        || !isValidImportSkillName(receipt.name) || !path.isAbsolute(receipt.target)
        || !isStandaloneSkillPath(receipt.target) || targetName !== receipt.name
        || typeof receipt.parent !== 'string' || typeof receipt.skipBackup !== 'boolean'
        || (receipt.original !== null && typeof receipt.original !== 'string')
        || (receipt.staged !== null && typeof receipt.staged !== 'string')
        || (receipt.entry && !receipt.staged)
        || (receipt.version === 1 && receipt.legacyLearn !== undefined)
        || (receipt.version === 2 && !validLearnLegacyInstall(receipt.legacyLearn, receipt.target, receipt.name))
        || (receipt.legacyLearn?.projection !== undefined && receipt.legacyLearn.projection !== receipt.original)
        || (receipt.registryPath !== undefined && (!receipt.entry || typeof receipt.registryPath !== 'string'
          || !path.isAbsolute(receipt.registryPath) || !isStandaloneSkillPath(receipt.registryPath)
          || (process.platform === 'win32' ? path.basename(receipt.registryPath).toLowerCase() : path.basename(receipt.registryPath)) !== receipt.name))) {
        throw new Error('Invalid Skill install receipt');
      }
      return receipt;
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  return null;
}

function requireParent(receipt: InstallReceipt, expectedParent = receipt.parent) {
  if (installIdentity(path.dirname(receipt.target), true) !== expectedParent) {
    throwIpcError('PRECONDITION_FAILED', 'Skill installation root changed');
  }
}

function complete(receipt: InstallReceipt, lease: SkillMutationRelease, check: () => void) {
  check();
  checkJournalRoot();
  lease.complete(receipt.token);
  const { journal } = receiptPaths(receipt);
  for (const file of [journal + '.bak', journal]) {
    try { fs.unlinkSync(file); } catch (error) { if (!missing(error)) throw error; }
  }
  sameRunInstallTokens.delete(receipt.token);
}

async function projectInstalledSkill(target: string, check: () => void) {
  const discovery = path.dirname(path.dirname(target));
  const root = path.dirname(discovery);
  const fromClaude = path.basename(discovery) === '.claude';
  if (!fromClaude && root === fs.realpathSync.native(os.homedir()) && !await shouldProjectToClaudeSkills()) return;
  check();
  const other = path.join(root, fromClaude ? '.agents' : '.claude');
  const parent = path.join(other, 'skills');
  for (const dir of [other, parent]) installIdentity(dir, true);
  const link = path.join(parent, path.basename(target));
  if (fs.lstatSync(link, { bigint: true, throwIfNoEntry: false })) return;
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  check();
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

async function settle(
  receipt: InstallReceipt,
  lease: SkillMutationRelease,
  check: () => void,
  publishedCheck?: () => void,
  recovering = false,
  allowRebootDevDrift = false,
) {
  if (receipt.done) { complete(receipt, lease, check); return undefined; }
  const { target, original, staged, entry, name, token } = receipt;
  const { stage, backup } = receiptPaths(receipt);
  const matches = (live: string | null, expected: string | null) =>
    expected !== null && (allowRebootDevDrift ? samePersistedInstallIdentity(live, expected) : live === expected);
  check();
  const liveParent = installIdentity(path.dirname(receipt.target), true);
  if (!matches(liveParent, receipt.parent)) {
    throwIpcError('PRECONDITION_FAILED', 'Skill installation root changed');
  }
  const pinnedParent = liveParent!;
  const liveParentDev = installIdentityDev(pinnedParent);
  const recordedParentDev = installIdentityDev(receipt.parent);
  const matchesChild = (live: string | null, expected: string | null) => {
    if (!matches(live, expected)) return false;
    if (!allowRebootDevDrift || !live || !expected) return true;
    const expectedDev = installIdentityDev(expected);
    if (recordedParentDev !== null && expectedDev === recordedParentDev) {
      return installIdentityDev(live) === liveParentDev;
    }
    return true;
  };
  const verify = () => { check(); requireParent(receipt, pinnedParent); };
  verify();
  const identity = (file: string) => receipt.legacyLearn?.projection
    ? learnProjectionIdentity(file, target, name)
    : installIdentity(file, true);
  const atTarget = identity(target);
  const atStage = installIdentity(stage, true);
  const atBackup = identity(backup);
  const targetIsOriginal = Boolean(atTarget && matchesChild(atTarget, original));
  const targetIsStaged = Boolean(atTarget && matchesChild(atTarget, staged));
  const stageIsStaged = Boolean(atStage && matchesChild(atStage, staged));
  const backupIsOriginal = Boolean(atBackup && matchesChild(atBackup, original));
  if ((atTarget && !targetIsOriginal && !targetIsStaged) || (atStage && !stageIsStaged)
    || (atBackup && !backupIsOriginal)) throw new Error('Skill install objects changed during recovery');
  const liveStaged = targetIsStaged ? atTarget! : (stageIsStaged ? atStage! : staged);
  const liveOriginal = backupIsOriginal ? atBackup! : (targetIsOriginal ? atTarget! : original);

  let backupPath: string | undefined;
  if (entry) {
    if (!staged || !targetIsStaged || atStage) throw new Error('Committed Skill is missing');
    if (!publishedCheck) await registryService.commitGuardedInstall(name, receipt.registryPath ?? target, () => {
      verify();
      if (installIdentity(target, true) !== liveStaged) throw new Error('Committed Skill identity changed');
      if (receipt.registryPath && fs.realpathSync.native(receipt.registryPath) !== target) {
        throw new Error('Committed Skill registry path changed');
      }
    }, () => entry);
    const checkTarget = () => {
      verify();
      if (installIdentity(target, true) !== liveStaged) throw new Error('Committed Skill identity changed');
    };
    try {
      checkTarget();
      if (receipt.cloudUserId) {
        if (!original && !isCindySkillEnabled(target)) {
          await setCindySkillEnabled(target, true, () => { checkTarget(); return true; });
        }
        await clearIgnoredAutoSyncSkill(name, receipt.cloudUserId, () => { checkTarget(); return true; });
      }
    } catch {
      log.warn('Skill installed; discovery or preference refresh incomplete');
    }
    try {
      await projectInstalledSkill(target, () => { publishedCheck?.(); checkTarget(); });
    } catch (error) {
      log.warn('Skill installed; discovery link refresh incomplete');
      if (recovering && (error as NodeJS.ErrnoException)?.code === 'EBUSY') throw error;
    }
    checkTarget();
    if (receipt.legacyLearn) {
      backupPath = settleLearnLegacyInstall(receipt.legacyLearn, target, name, token, receipt.owner, true, checkTarget, allowRebootDevDrift);
    }
    if (atBackup && identity(backup) !== atBackup) throw new Error('Previous Skill changed');
    if (atBackup && receipt.legacyLearn?.projection) fs.unlinkSync(backup);
    else if (atBackup && receipt.skipBackup) fs.rmSync(backup, { recursive: true });
    else if (atBackup) {
      const previousBackup = backupPath;
      backupPath ??= backup;
      const dest = backupArchivePath(name, token);
      try {
        for (const dir of [path.join(getUserDataDir(), 'skillhub'), path.dirname(path.dirname(dest)), path.dirname(dest)]) {
          installIdentity(dir, true);
        }
        verify();
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        if (installIdentity(dest, true) || installIdentity(backup, true) !== liveOriginal) throw new Error('Backup path changed');
        verify();
        renameSyncWithRetry(backup, dest, true);
        backupPath = previousBackup ?? dest;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      }
    }
  } else {
    if (receipt.legacyLearn) settleLearnLegacyInstall(receipt.legacyLearn, target, name, token, receipt.owner, false, verify, allowRebootDevDrift);
    if (original && !atBackup && !targetIsOriginal) throw new Error('Previous Skill is missing');
    const preserveReplacement = (from: string, expected: string | null) => {
      const conflict = path.join(path.dirname(target), '.xdt-install-conflict-' + token);
      verify();
      if (installIdentity(from, true) !== expected || installIdentity(conflict, true)) {
        throw new Error('Skill rollback preservation path changed');
      }
      renameSyncWithRetry(from, conflict, true);
      log.warn('Skill rollback preserved the replacement beside the installation');
    };
    if (staged && targetIsStaged) preserveReplacement(target, atTarget);
    if (atBackup) {
      verify();
      if (identity(target) || identity(backup) !== atBackup) throw new Error('Skill rollback target changed');
      renameSyncWithRetry(backup, target, true);
    }
    if (atStage) {
      verify();
      if (installIdentity(stage, true) !== atStage) throw new Error('Skill staging directory changed');
      if (recovering) preserveReplacement(stage, atStage);
      else fs.rmSync(stage, { recursive: true });
    }
  }

  save({ ...receipt, done: true }, verify);
  complete(receipt, lease, check);
  return backupPath;
}

export async function runInstallTransaction(
  guard: InstallTransactionGuard,
  lease: SkillMutationRelease,
  target: string,
  materialize: (stage: string, check: () => void) => Promise<void>,
  metadata: (folderHash: string, previous?: StoredInstall) => StoredInstall,
  { name, skipBackup = false, cloudUserId, onCommit, preserveLearnLegacy = false }: {
    name: string; skipBackup?: boolean; cloudUserId?: string; onCommit?: (backupPath: string | undefined) => void;
    preserveLearnLegacy?: boolean;
  },
): Promise<string | undefined> {
  guard.check();
  guard.ensureParent();
  const parent = installIdentity(path.dirname(target), true);
  const targetIdentity = () => preserveLearnLegacy
    ? inspectLearnTargetIdentity(target, name)
    : installIdentity(target, true);
  if (!parent || targetIdentity() !== guard.original) {
    throwIpcError('PRECONDITION_FAILED', 'Skill destination changed; refresh and retry');
  }
  const inspectedLegacy = preserveLearnLegacy ? inspectLearnLegacyInstall(target, name) : undefined;
  const legacyLearn = inspectedLegacy && Object.keys(inspectedLegacy).length ? inspectedLegacy : undefined;
  const receipt: InstallReceipt = { version: legacyLearn ? 2 : 1, token: randomUUID(), owner: guard.ownerId, name, target, parent,
    original: guard.original, staged: null, skipBackup, cloudUserId, ...(legacyLearn ? { legacyLearn } : {}) };
  const { stage, backup } = receiptPaths(receipt);
  const check = () => { guard.check(); requireParent(receipt); };
  try {
    check();
    fs.mkdirSync(stage, { mode: 0o700 });
    receipt.staged = installIdentity(stage, true);
    if (!receipt.staged) throw new Error('Skill staging identity unavailable');
    sameRunInstallTokens.add(receipt.token);
    save(receipt, check);
    lease.retainUntilComplete(receipt.token);
    const checkStage = () => {
      check();
      if (installIdentity(stage, true) !== receipt.staged) throw new Error('Skill staging directory changed');
    };
    await materialize(stage, checkStage);
    const hash = await computeFolderHash(stage);
    checkStage();

    const backupPath = await trackManualTeammateWrite(
      { path: target },
      () => registryService.commitGuardedInstall(name, target, () => {
        check();
        if (receipt.entry && installIdentity(target, true) !== receipt.staged) throw new Error('Skill switch lost its target');
      }, (previous, registryPath) => {
        checkStage();
        guard.beforeSwitch();
        if (targetIdentity() !== receipt.original || installIdentity(backup, true)) {
          throwIpcError('PRECONDITION_FAILED', 'Skill destination changed; refresh and retry');
        }
        if (inspectedLegacy) stageLearnLegacyInstall(inspectedLegacy, target, name, receipt.token, receipt.owner, checkStage);
        if (receipt.original) {
          if (legacyLearn?.projection && learnProjectionIdentity(target, target, name) !== receipt.original) {
            throw new Error('Learn Skill projection changed before switch');
          }
          renameSyncWithRetry(target, backup, true);
          checkStage();
        }
        renameSyncWithRetry(stage, target, true);
        const entry = metadata(hash, previous);
        if (registryPath !== target) {
          if (fs.realpathSync.native(registryPath) !== target) throw new Error('Skill registry path changed');
          receipt.registryPath = registryPath;
        }
        const committedBackup = onCommit && preserveLearnLegacy ? committedBackupPath(receipt) : undefined;
        save({ ...receipt, entry }, check);
        receipt.entry = entry;
        onCommit?.(committedBackup);
        return entry;
      }, guard.registryAlternates, guard.beforeRegistryPrepare).then(() => settle(receipt, lease, guard.settle, guard.check)),
    );
    return backupPath;
  } catch (error) {
    try {
      guard.settle();
      const persisted = readReceipt(receipt.token);
      if (persisted) await settle(persisted, lease, guard.settle);
      else {
        sameRunInstallTokens.delete(receipt.token);
        if (receipt.staged && installIdentity(stage, true) === receipt.staged) fs.rmdirSync(stage);
      }
    } catch { }
    throw error;
  }
}

export async function recoverSkillInstalls(
  owner: string, check: () => void, onError: (error: unknown) => void, onInstalled?: (target: string) => void,
) {
  check();
  checkJournalRoot();
  let files: string[];
  try { files = fs.readdirSync(journalRoot()); } catch (error) { if (missing(error)) return; throw error; }
  const tokens = new Set(files.map(file => file.replace(/\.json(?:\.bak)?$/, '')).filter(isSkillMutationToken));
  for (const token of tokens) {
    check();
    try {
      const receipt = readReceipt(token);
      if (receipt?.owner !== owner) continue;
      const lease = await acquireSharedSkillMutationLease([receipt.name], token, { beforeAttempt: check });
      if (!lease) continue;
      try {
        const current = readReceipt(token);
        if (current?.owner === owner) {
          await settle(current, lease, check, undefined, true, !sameRunInstallTokens.has(current.token));
          if (current.entry) onInstalled?.(current.target);
        } else if (!current) {
          sameRunInstallTokens.delete(token);
        }
      } finally { await lease(); }
    } catch (error) { onError(error); }
  }
}
