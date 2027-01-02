import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';
import { installIdentity, samePersistedInstallIdentity } from '../installStage';
import { recoverSkillInstalls, runInstallTransaction } from '../installTransaction';
import { settleLearnLegacyInstall } from '../learnLegacyInstall';
import { acquireSharedSkillMutationLease } from '../sharedMutationLease';
import {
  compareFileIdentity,
  fileIdentity,
  readUninstallCleanup,
  samePersistedFileIdentity,
  writeUninstallCleanup,
} from '../uninstallJournal';
import { retryUninstallCleanup, uninstall, type SkillUninstallPorts } from '../installService';
import { registryService } from '../registry';

function createDevRenumberer(root: string) {
  const realDev = fs.lstatSync(root, { bigint: true }).dev;
  let shift = 0n;
  const perPathShift = new Map<string, bigint>();
  const openFds = new Map<number, string>();
  const origLstat = fs.lstatSync;
  const origStat = fs.statSync;
  const origFstat = fs.fstatSync;
  const origOpen = fs.openSync;
  const origClose = fs.closeSync;
  const origRealpath = fs.realpathSync.native;
  const extraShiftFor = (target: unknown, follow: boolean): bigint => {
    if (typeof target !== 'string') return 0n;
    let resolved = path.resolve(target);
    if (follow) {
      try { resolved = origRealpath(resolved); } catch {}
    }
    let extra = 0n;
    for (const [prefix, delta] of perPathShift) {
      if (resolved === prefix || resolved.startsWith(prefix + path.sep)) extra += delta;
    }
    return extra;
  };
  const rewrite = <T>(stat: T, target?: unknown, follow = false): T => {
    const total = shift + extraShiftFor(target, follow);
    if (total === 0n || !stat || typeof stat !== 'object' || !('dev' in stat)) return stat;
    const entry = stat as { dev: bigint | number };
    if (BigInt(entry.dev) !== realDev) return stat;
    entry.dev = typeof entry.dev === 'bigint' ? realDev + total : Number(realDev + total);
    return stat;
  };
  fs.lstatSync = ((...args: Parameters<typeof fs.lstatSync>) =>
    rewrite(Reflect.apply(origLstat, fs, args), args[0], false)) as typeof fs.lstatSync;
  fs.statSync = ((...args: Parameters<typeof fs.statSync>) =>
    rewrite(Reflect.apply(origStat, fs, args), args[0], true)) as typeof fs.statSync;
  fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
    const fd = Reflect.apply(origOpen, fs, args);
    if (typeof args[0] === 'string') openFds.set(fd, path.resolve(args[0]));
    return fd;
  }) as typeof fs.openSync;
  fs.closeSync = ((...args: Parameters<typeof fs.closeSync>) => {
    openFds.delete(args[0]);
    return Reflect.apply(origClose, fs, args);
  }) as typeof fs.closeSync;
  fs.fstatSync = ((...args: Parameters<typeof fs.fstatSync>) =>
    rewrite(Reflect.apply(origFstat, fs, args), openFds.get(args[0]), false)) as typeof fs.fstatSync;
  syncBuiltinESMExports();
  return {
    bump(files: readonly string[] = []) {
      const before = files.map((file) => fs.lstatSync(file, { bigint: true }));
      shift += 7n;
      for (const [index, file] of files.entries()) {
        const after = fs.lstatSync(file, { bigint: true });
        expect(after.dev).not.toBe(before[index]!.dev);
        expect(after.ino).toBe(before[index]!.ino);
        expect(after.birthtimeNs).toBe(before[index]!.birthtimeNs);
      }
    },
    bumpPath(prefixes: readonly string[]) {
      for (const prefix of prefixes) {
        const key = path.resolve(prefix);
        perPathShift.set(key, (perPathShift.get(key) ?? 0n) + 11n);
      }
    },
    restore() {
      fs.lstatSync = origLstat;
      fs.statSync = origStat;
      fs.fstatSync = origFstat;
      fs.openSync = origOpen;
      fs.closeSync = origClose;
      syncBuiltinESMExports();
    },
  };
}

let tempRoot: string;
let fakeHome: string;
let userData: string;
let appData: string;
let origHome: string | undefined;
let origUserProfile: string | undefined;

beforeEach(() => {
  tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'skill-restart-dev-')));
  fakeHome = path.join(tempRoot, 'home');
  userData = path.join(tempRoot, 'userdata');
  appData = path.join(tempRoot, 'appdata');
  fs.mkdirSync(path.join(fakeHome, '.agents', 'skills'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.claude', 'skills'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.codex', 'skills'), { recursive: true });
  fs.mkdirSync(path.join(userData, 'skillhub', 'install-switches'), { recursive: true });
  fs.mkdirSync(path.join(userData, 'skillhub', 'uninstall-cleanups'), { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  origHome = process.env.HOME;
  origUserProfile = process.env.USERPROFILE;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
  configureUserDataDir(userData);
  configureAppDataDir(appData);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (origHome === undefined) delete process.env.HOME;
  else process.env.HOME = origHome;
  if (origUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = origUserProfile;
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('restart-stable Skill install and uninstall recovery', () => {
  it('matches persisted install and uninstall identities across st_dev drift only on non-Windows and preserves unsafe legacy strictness', () => {
    const file = path.join(fakeHome, '.agents', 'skills', 'id-check');
    fs.mkdirSync(file, { recursive: true });
    const dirId = installIdentity(file, true)!;
    const journalId = fileIdentity(file)!;
    const stat = fs.lstatSync(file, { bigint: true });
    const driftedDirId = `${stat.dev + 9n}:${stat.ino}:${stat.birthtimeNs}`;
    const driftedJournalId = JSON.stringify([
      'bigint-v1',
      String(stat.dev + 9n),
      String(stat.ino),
      String(stat.birthtimeNs),
      false,
    ]);
    const differentBirthJournalId = JSON.stringify([
      'bigint-v1',
      String(stat.dev + 9n),
      String(stat.ino),
      String(stat.birthtimeNs + 1n),
      false,
    ]);

    expect(samePersistedInstallIdentity(dirId, dirId)).toBe(true);
    expect(samePersistedFileIdentity(journalId, journalId)).toBe(true);
    expect(compareFileIdentity(file, driftedJournalId)).toBe('different');
    expect(compareFileIdentity(file, differentBirthJournalId, false, { allowRebootDevDrift: true })).toBe('different');

    const ns = stat.birthtimeNs;
    const rem = ((ns % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n;
    const legacyMs = Number((ns - rem) / 1_000_000_000n) * 1000 + Number(rem) / 1e6;
    const legacySafeDrifted = JSON.stringify([Number(stat.dev) + 9, Number(stat.ino), legacyMs, false]);
    const legacyUnsafeDrifted = JSON.stringify([Number(stat.dev) + 9, Number(2n ** 63n + 1n), legacyMs, false]);

    if (process.platform === 'win32') {
      expect(samePersistedInstallIdentity(dirId, driftedDirId)).toBe(false);
      expect(samePersistedFileIdentity(journalId, driftedJournalId)).toBe(false);
      expect(compareFileIdentity(file, driftedJournalId, false, { allowRebootDevDrift: true })).toBe('different');
      expect(compareFileIdentity(file, legacySafeDrifted, false, { allowRebootDevDrift: true })).toBe('different');
    } else {
      expect(samePersistedInstallIdentity(dirId, driftedDirId)).toBe(true);
      expect(samePersistedFileIdentity(journalId, driftedJournalId)).toBe(true);
      expect(compareFileIdentity(file, driftedJournalId, false, { allowRebootDevDrift: true })).toBe('same');
      if (Number.isSafeInteger(Number(stat.ino))) {
        expect(compareFileIdentity(file, legacySafeDrifted, false, { allowRebootDevDrift: true })).toBe('same');
      }
      expect(compareFileIdentity(file, legacyUnsafeDrifted, false, { allowRebootDevDrift: true })).toBe('different');
    }

    const zeroBirthDirSameDev = `${stat.dev}:${stat.ino}:0`;
    const zeroBirthDirDrifted = `${stat.dev + 9n}:${stat.ino}:0`;
    expect(samePersistedInstallIdentity(zeroBirthDirSameDev, zeroBirthDirSameDev)).toBe(true);
    expect(samePersistedInstallIdentity(zeroBirthDirSameDev, zeroBirthDirDrifted)).toBe(false);

    const zeroBirthJournalSameDev = JSON.stringify(['bigint-v1', String(stat.dev), String(stat.ino), '0', false]);
    const zeroBirthJournalDrifted = JSON.stringify(['bigint-v1', String(stat.dev + 9n), String(stat.ino), '0', false]);
    expect(samePersistedFileIdentity(zeroBirthJournalSameDev, zeroBirthJournalSameDev)).toBe(true);
    expect(samePersistedFileIdentity(zeroBirthJournalSameDev, zeroBirthJournalDrifted)).toBe(false);

    const origLstat = fs.lstatSync;
    fs.lstatSync = ((...args: Parameters<typeof fs.lstatSync>) => {
      const result = Reflect.apply(origLstat, fs, args);
      if (result && typeof result === 'object' && 'birthtimeNs' in result) {
        (result as { birthtimeNs: bigint }).birthtimeNs = 0n;
      }
      return result;
    }) as typeof fs.lstatSync;
    syncBuiltinESMExports();
    try {
      expect(compareFileIdentity(file, zeroBirthJournalSameDev, false, { allowRebootDevDrift: true })).toBe('same');
      expect(compareFileIdentity(file, zeroBirthJournalDrifted, false, { allowRebootDevDrift: true })).toBe('different');
      const legacyZeroBirthDrifted = JSON.stringify([Number(stat.dev) + 9, Number(stat.ino), 0, false]);
      expect(compareFileIdentity(file, legacyZeroBirthDrifted, false, { allowRebootDevDrift: true })).toBe('different');
    } finally {
      fs.lstatSync = origLstat;
      syncBuiltinESMExports();
    }

    const unsafeIno = 2n ** 63n + 1n;
    const unsafeDev = 2n ** 54n + 1n;
    fs.lstatSync = ((...args: Parameters<typeof fs.lstatSync>) => {
      const result = Reflect.apply(origLstat, fs, args);
      if (result && typeof result === 'object' && 'ino' in result) {
        (result as { ino: bigint }).ino = unsafeIno;
      }
      return result;
    }) as typeof fs.lstatSync;
    syncBuiltinESMExports();
    try {
      const legacyUnsafeInoMatch = JSON.stringify([Number(stat.dev) + 9, Number(unsafeIno), legacyMs, false]);
      expect(compareFileIdentity(file, legacyUnsafeInoMatch, false, { allowRebootDevDrift: true })).toBe('different');
    } finally {
      fs.lstatSync = origLstat;
      syncBuiltinESMExports();
    }
    const legacyUnsafeDevDrifted = JSON.stringify([Number(unsafeDev), Number(stat.ino), legacyMs, false]);
    expect(compareFileIdentity(file, legacyUnsafeDevDrifted, false, { allowRebootDevDrift: true })).toBe('different');
  });

  it.skipIf(process.platform === 'win32')(
    'recovers uncommitted and committed install switch receipts after reboot st_dev drift while rejecting replaced entries and same-run drift',
    async () => {
      const dev = createDevRenumberer(tempRoot);
      try {
        const skillsParent = path.join(fakeHome, '.agents', 'skills');

        const tokenRollback = crypto.randomUUID();
        const skillRollback = 'reboot-rollback';
        const targetRollback = path.join(skillsParent, skillRollback);
        const backupRollback = path.join(skillsParent, '.xdt-replacing-' + tokenRollback);
        const stageRollback = path.join(skillsParent, '.xdt-installing-' + tokenRollback);
        fs.mkdirSync(backupRollback, { recursive: true });
        fs.writeFileSync(path.join(backupRollback, 'SKILL.md'), 'old-skill');
        fs.mkdirSync(stageRollback, { recursive: true });
        fs.writeFileSync(path.join(stageRollback, 'SKILL.md'), 'new-skill');

        const rollbackReceipt = {
          version: 1 as const,
          owner: 'owner-1',
          token: tokenRollback,
          name: skillRollback,
          target: targetRollback,
          parent: installIdentity(skillsParent, true)!,
          original: installIdentity(backupRollback, true)!,
          staged: installIdentity(stageRollback, true)!,
          skipBackup: false,
        };
        const rollbackLease = (await acquireSharedSkillMutationLease([skillRollback]))!;
        rollbackLease.retainUntilComplete(tokenRollback);
        await rollbackLease();
        fs.writeFileSync(
          path.join(userData, 'skillhub', 'install-switches', `${tokenRollback}.json`),
          JSON.stringify(rollbackReceipt),
        );

        const tokenCommit = crypto.randomUUID();
        const skillCommit = 'reboot-commit';
        const targetCommit = path.join(skillsParent, skillCommit);
        const backupCommit = path.join(skillsParent, '.xdt-replacing-' + tokenCommit);
        fs.mkdirSync(targetCommit, { recursive: true });
        fs.writeFileSync(path.join(targetCommit, 'SKILL.md'), 'committed-v2');
        fs.mkdirSync(backupCommit, { recursive: true });
        fs.writeFileSync(path.join(backupCommit, 'SKILL.md'), 'previous-v1');
        const commitReceipt = {
          version: 1 as const,
          owner: 'owner-1',
          token: tokenCommit,
          name: skillCommit,
          target: targetCommit,
          parent: installIdentity(skillsParent, true)!,
          original: installIdentity(backupCommit, true)!,
          staged: installIdentity(targetCommit, true)!,
          entry: {
            version: '2.0.0',
            authorId: 'author',
            origin: 'installed' as const,
            folderHash: 'abc',
            installedAt: 1,
            updatedAt: 2,
          },
          skipBackup: false,
        };
        const commitLease = (await acquireSharedSkillMutationLease([skillCommit]))!;
        commitLease.retainUntilComplete(tokenCommit);
        await commitLease();
        fs.writeFileSync(
          path.join(userData, 'skillhub', 'install-switches', `${tokenCommit}.json`),
          JSON.stringify(commitReceipt),
        );

        dev.bump([skillsParent, backupRollback, stageRollback, targetCommit, backupCommit]);

        const errors: unknown[] = [];
        const installedTargets: string[] = [];
        await recoverSkillInstalls('owner-1', () => {}, (err) => errors.push(err), (t) => installedTargets.push(t));
        expect(errors).toEqual([]);
        expect(installedTargets).toEqual([targetCommit]);

        expect(fs.readFileSync(path.join(targetRollback, 'SKILL.md'), 'utf8')).toBe('old-skill');
        expect(fs.existsSync(backupRollback)).toBe(false);
        expect(fs.existsSync(path.join(skillsParent, '.xdt-install-conflict-' + tokenRollback))).toBe(true);
        const reopenedRollbackLease = await acquireSharedSkillMutationLease([skillRollback]);
        expect(reopenedRollbackLease).not.toBeNull();
        await reopenedRollbackLease?.();

        expect(fs.readFileSync(path.join(targetCommit, 'SKILL.md'), 'utf8')).toBe('committed-v2');
        expect((await registryService.getInstall(skillCommit, targetCommit))?.version).toBe('2.0.0');
        expect(fs.readFileSync(path.join(userData, 'skillhub', 'backups', skillCommit, tokenCommit, 'SKILL.md'), 'utf8')).toBe('previous-v1');
        const reopenedCommitLease = await acquireSharedSkillMutationLease([skillCommit]);
        expect(reopenedCommitLease).not.toBeNull();
        await reopenedCommitLease?.();

        const tokenReplaced = crypto.randomUUID();
        const skillReplaced = 'replaced-backup';
        const targetReplaced = path.join(skillsParent, skillReplaced);
        const backupReplaced = path.join(skillsParent, '.xdt-replacing-' + tokenReplaced);
        fs.mkdirSync(backupReplaced, { recursive: true });
        fs.writeFileSync(path.join(backupReplaced, 'SKILL.md'), 'orig');
        const replacedReceipt = {
          version: 1 as const,
          owner: 'owner-1',
          token: tokenReplaced,
          name: skillReplaced,
          target: targetReplaced,
          parent: installIdentity(skillsParent, true)!,
          original: installIdentity(backupReplaced, true)!,
          staged: null,
          skipBackup: false,
        };
        fs.writeFileSync(
          path.join(userData, 'skillhub', 'install-switches', `${tokenReplaced}.json`),
          JSON.stringify(replacedReceipt),
        );
        dev.bump([skillsParent, backupReplaced]);
        fs.rmSync(backupReplaced, { recursive: true });
        fs.mkdirSync(backupReplaced, { recursive: true });
        fs.writeFileSync(path.join(backupReplaced, 'SKILL.md'), 'impostor');

        const replacedErrors: unknown[] = [];
        await recoverSkillInstalls('owner-1', () => {}, (err) => replacedErrors.push(err));
        expect(replacedErrors).toHaveLength(1);
        expect(String(replacedErrors[0])).toMatch(/Skill install objects changed during recovery/);
        expect(fs.existsSync(targetReplaced)).toBe(false);
        fs.unlinkSync(path.join(userData, 'skillhub', 'install-switches', `${tokenReplaced}.json`));

        const tokenChildMismatch = crypto.randomUUID();
        const skillChildMismatch = 'child-dev-mismatch';
        const targetChildMismatch = path.join(skillsParent, skillChildMismatch);
        const backupChildMismatch = path.join(skillsParent, '.xdt-replacing-' + tokenChildMismatch);
        fs.mkdirSync(backupChildMismatch, { recursive: true });
        fs.writeFileSync(path.join(backupChildMismatch, 'SKILL.md'), 'orig-child');
        const childMismatchReceipt = {
          version: 1 as const,
          owner: 'owner-1',
          token: tokenChildMismatch,
          name: skillChildMismatch,
          target: targetChildMismatch,
          parent: installIdentity(skillsParent, true)!,
          original: installIdentity(backupChildMismatch, true)!,
          staged: null,
          skipBackup: false,
        };
        fs.writeFileSync(
          path.join(userData, 'skillhub', 'install-switches', `${tokenChildMismatch}.json`),
          JSON.stringify(childMismatchReceipt),
        );
        dev.bump([skillsParent, backupChildMismatch]);
        dev.bumpPath([backupChildMismatch]);
        const childMismatchErrors: unknown[] = [];
        await recoverSkillInstalls('owner-1', () => {}, (err) => childMismatchErrors.push(err));
        expect(childMismatchErrors).toHaveLength(1);
        expect(String(childMismatchErrors[0])).toMatch(/Skill install objects changed during recovery/);
        expect(fs.existsSync(targetChildMismatch)).toBe(false);
        fs.unlinkSync(path.join(userData, 'skillhub', 'install-switches', `${tokenChildMismatch}.json`));

        const sameRunHoldTarget = path.join(skillsParent, 'same-run-hold-commit');
        fs.mkdirSync(sameRunHoldTarget, { recursive: true });
        fs.writeFileSync(path.join(sameRunHoldTarget, 'SKILL.md'), 'v1');
        const sameRunHoldOriginal = installIdentity(sameRunHoldTarget, true)!;
        const sameRunHoldLease = (await acquireSharedSkillMutationLease(['same-run-hold-commit']))!;
        let heldSettle = false;
        try {
          await expect(
            runInstallTransaction(
              {
                ownerId: 'owner-1',
                check: () => {},
                settle: () => {
                  heldSettle = true;
                  throw new Error('simulated same-run profile hold');
                },
                ensureParent: () => {},
                beforeSwitch: () => {},
                original: sameRunHoldOriginal,
              },
              sameRunHoldLease,
              sameRunHoldTarget,
              async (stageDir) => {
                fs.writeFileSync(path.join(stageDir, 'SKILL.md'), 'v2');
              },
              (folderHash) => ({
                version: '2.0.0',
                authorId: 'a',
                origin: 'installed',
                folderHash,
                installedAt: 1,
                updatedAt: 2,
              }),
              { name: 'same-run-hold-commit', skipBackup: true },
            ),
          ).rejects.toThrow(/simulated same-run profile hold/);
        } finally {
          await sameRunHoldLease();
        }
        expect(heldSettle).toBe(true);
        const switchDir = path.join(userData, 'skillhub', 'install-switches');
        const sameRunFiles = fs.readdirSync(switchDir).filter((f) => f.endsWith('.json'));
        expect(sameRunFiles).toHaveLength(1);
        const sameRunToken = sameRunFiles[0]!.replace(/\.json$/, '');
        const sameRunBackup = path.join(skillsParent, '.xdt-replacing-' + sameRunToken);
        dev.bump([skillsParent, sameRunHoldTarget, sameRunBackup]);
        const sameRunRecoverErrors: unknown[] = [];
        await recoverSkillInstalls('owner-1', () => {}, (err) => sameRunRecoverErrors.push(err));
        expect(sameRunRecoverErrors).toHaveLength(1);
        expect(fs.existsSync(sameRunBackup)).toBe(true);
        fs.unlinkSync(path.join(switchDir, sameRunFiles[0]!));

        const liveTarget = path.join(skillsParent, 'same-run-drift');
        const liveLease = (await acquireSharedSkillMutationLease(['same-run-drift']))!;
        try {
          await expect(
            runInstallTransaction(
              {
                ownerId: 'owner-1',
                check: () => {},
                settle: () => {},
                ensureParent: () => {},
                beforeSwitch: () => {},
                original: null,
              },
              liveLease,
              liveTarget,
              async (stageDir, checkStage) => {
                fs.writeFileSync(path.join(stageDir, 'SKILL.md'), 'live');
                dev.bump([skillsParent, stageDir]);
                checkStage();
              },
              (folderHash) => ({
                version: '1.0.0',
                authorId: 'a',
                origin: 'installed',
                folderHash,
                installedAt: 1,
                updatedAt: 1,
              }),
              { name: 'same-run-drift' },
            ),
          ).rejects.toThrow(/Skill installation root changed|Skill staging directory changed/);
        } finally {
          await liveLease();
        }
        expect(fs.existsSync(liveTarget)).toBe(false);
        expect(await registryService.getInstall('same-run-drift', liveTarget)).toBeNull();
      } finally {
        dev.restore();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'settles Learn legacy backups across reboot st_dev drift only when recovering and rejects same-run drift or replaced directories',
    () => {
      const dev = createDevRenumberer(tempRoot);
      try {
        const skillName = 'learn-skill';
        const target = path.join(fakeHome, '.agents', 'skills', skillName);
        fs.mkdirSync(target, { recursive: true });
        fs.writeFileSync(path.join(target, 'SKILL.md'), 'new-learn');

        const claudeParent = path.join(fakeHome, '.claude', 'skills');
        const token = crypto.randomUUID();
        const adjacent = path.join(claudeParent, '.xdt-replacing-' + token);
        fs.mkdirSync(adjacent, { recursive: true });
        fs.writeFileSync(path.join(adjacent, 'SKILL.md'), 'legacy-claude');
        const legacyId = installIdentity(adjacent, true)!;

        dev.bump([target, claudeParent, adjacent]);

        expect(() =>
          settleLearnLegacyInstall({ '.claude': legacyId }, target, skillName, token, 'owner-1', false, () => {}),
        ).toThrow(/Legacy Learn backup changed during settlement/);

        let bumpedMidCheck = false;
        expect(() =>
          settleLearnLegacyInstall(
            { '.claude': legacyId },
            target,
            skillName,
            token,
            'owner-1',
            false,
            () => {
              if (!bumpedMidCheck) {
                bumpedMidCheck = true;
                dev.bump([adjacent]);
              }
            },
            true,
          ),
        ).toThrow(/Legacy Learn backup changed during settlement/);
        expect(fs.existsSync(adjacent)).toBe(true);

        settleLearnLegacyInstall({ '.claude': legacyId }, target, skillName, token, 'owner-1', false, () => {}, true);
        const restoredDir = path.join(claudeParent, skillName);
        expect(fs.readFileSync(path.join(restoredDir, 'SKILL.md'), 'utf8')).toBe('legacy-claude');

        const tokenCommit = crypto.randomUUID();
        const adjacentCommit = path.join(claudeParent, '.xdt-replacing-' + tokenCommit);
        fs.renameSync(restoredDir, adjacentCommit);
        const commitLegacyId = installIdentity(adjacentCommit, true)!;
        dev.bump([target, claudeParent, adjacentCommit]);

        const archivePath = settleLearnLegacyInstall(
          { '.claude': commitLegacyId },
          target,
          skillName,
          tokenCommit,
          'owner-1',
          true,
          () => {},
          true,
        );
        expect(archivePath).toBeTruthy();
        expect(fs.readFileSync(path.join(archivePath!, 'SKILL.md'), 'utf8')).toBe('legacy-claude');
        expect(fs.realpathSync.native(path.join(claudeParent, skillName))).toBe(target);
      } finally {
        dev.restore();
      }
    },
  );

  it(
    'cleans dangling uninstall symlinks across reboot st_dev drift on non-Windows while rejecting Windows dev drift, replaced links, and mid-recovery dev drift',
    async () => {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      const dev = createDevRenumberer(tempRoot);
      try {
        const skillsParent = path.join(fakeHome, '.agents', 'skills');
        const claudeParent = path.join(fakeHome, '.claude', 'skills');

        const basePorts = (): SkillUninstallPorts => ({
          getCurrentDataOwnerId: () => 'owner-1',
          getCurrentUserId: () => 'cloud-1',
          listIgnoredAutoSyncSkills: async () => new Set(),
          ignoreAutoSyncSkill: async () => {},
          clearIgnoredAutoSyncSkill: async () => {},
          isKnownAutoSyncCandidateSkill: async () => false,
        });

        const token = crypto.randomUUID();
        const skillDir = path.join(skillsParent, 'dangling-skill');
        fs.mkdirSync(skillDir, { recursive: true });
        const sourceId = fileIdentity(skillDir, true)!;
        const linkPath = path.join(claudeParent, 'dangling-skill');
        fs.symlinkSync(skillDir, linkPath, linkType);
        const linkValue = fs.readlinkSync(linkPath);
        const linkId = fileIdentity(linkPath)!;
        fs.rmSync(skillDir, { recursive: true });

        const lease = (await acquireSharedSkillMutationLease(['dangling-skill']))!;
        lease.retainUntilComplete(token);
        await lease();
        writeUninstallCleanup({
          version: 2,
          token,
          ownerId: 'owner-1',
          phase: 'removed',
          lockNames: ['dangling-skill'],
          skillName: 'dangling-skill',
          resolved: skillDir,
          sourceIdentity: sourceId,
          operationPath: skillDir,
          operationIdentity: sourceId,
          linkOnly: false,
          registryMatch: null,
          links: [{ path: linkPath, value: linkValue, identity: linkId }],
          activation: null,
          undoIgnore: false,
          deferIgnore: true,
          cloudUserId: null,
        });

        dev.bump([skillsParent, claudeParent, linkPath]);

        expect(await retryUninstallCleanup(basePorts(), token, () => true, false, false, false, true)).toBe(true);
        if (process.platform === 'win32') {
          expect(fs.lstatSync(linkPath, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
        } else {
          expect(fs.lstatSync(linkPath, { bigint: true, throwIfNoEntry: false })).toBeUndefined();
        }
        expect(readUninstallCleanup(token, false)).toBeNull();
        const reopened = await acquireSharedSkillMutationLease(['dangling-skill']);
        expect(reopened).not.toBeNull();
        await reopened?.();

        if (process.platform === 'win32') {
          const tokenSameDev = crypto.randomUUID();
          const sameDevSkill = path.join(skillsParent, 'same-dev-skill');
          fs.mkdirSync(sameDevSkill, { recursive: true });
          const sameDevSourceId = fileIdentity(sameDevSkill, true)!;
          const sameDevLink = path.join(claudeParent, 'same-dev-skill');
          fs.symlinkSync(sameDevSkill, sameDevLink, linkType);
          const sameDevLinkValue = fs.readlinkSync(sameDevLink);
          const sameDevLinkId = fileIdentity(sameDevLink)!;
          fs.rmSync(sameDevSkill, { recursive: true });

          const sameDevLease = (await acquireSharedSkillMutationLease(['same-dev-skill']))!;
          sameDevLease.retainUntilComplete(tokenSameDev);
          await sameDevLease();
          writeUninstallCleanup({
            version: 2,
            token: tokenSameDev,
            ownerId: 'owner-1',
            phase: 'removed',
            lockNames: ['same-dev-skill'],
            skillName: 'same-dev-skill',
            resolved: sameDevSkill,
            sourceIdentity: sameDevSourceId,
            operationPath: sameDevSkill,
            operationIdentity: sameDevSourceId,
            linkOnly: false,
            registryMatch: null,
            links: [{ path: sameDevLink, value: sameDevLinkValue, identity: sameDevLinkId }],
            activation: null,
            undoIgnore: false,
            deferIgnore: true,
            cloudUserId: null,
          });
          expect(await retryUninstallCleanup(basePorts(), tokenSameDev, () => true)).toBe(true);
          expect(fs.lstatSync(sameDevLink, { bigint: true, throwIfNoEntry: false })).toBeUndefined();
        }

        const tokenMidDrift = crypto.randomUUID();
        const skillMid = path.join(skillsParent, 'mid-drift-skill');
        fs.mkdirSync(skillMid, { recursive: true });
        const sourceMidId = fileIdentity(skillMid, true)!;
        const linkMid = path.join(claudeParent, 'mid-drift-skill');
        fs.symlinkSync(skillMid, linkMid, linkType);
        const linkMidValue = fs.readlinkSync(linkMid);
        const linkMidId = fileIdentity(linkMid)!;
        fs.rmSync(skillMid, { recursive: true });

        const leaseMid = (await acquireSharedSkillMutationLease(['mid-drift-skill']))!;
        leaseMid.retainUntilComplete(tokenMidDrift);
        await leaseMid();
        writeUninstallCleanup({
          version: 2,
          token: tokenMidDrift,
          ownerId: 'owner-1',
          phase: 'removed',
          lockNames: ['mid-drift-skill'],
          skillName: 'mid-drift-skill',
          resolved: skillMid,
          sourceIdentity: sourceMidId,
          operationPath: skillMid,
          operationIdentity: sourceMidId,
          linkOnly: false,
          registryMatch: null,
          links: [{ path: linkMid, value: linkMidValue, identity: linkMidId }],
          activation: null,
          undoIgnore: true,
          deferIgnore: true,
          cloudUserId: 'cloud-1',
        });

        dev.bump([claudeParent, linkMid]);
        const midDriftPorts: SkillUninstallPorts = {
          ...basePorts(),
          ignoreAutoSyncSkill: async () => {
            dev.bump([linkMid]);
          },
        };
        const midResult = await retryUninstallCleanup(midDriftPorts, tokenMidDrift, () => true, false, false, false, true);
        if (process.platform === 'win32') {
          expect(midResult).toBe(true);
        } else {
          expect(midResult).toBe(false);
          expect(readUninstallCleanup(tokenMidDrift, false)).not.toBeNull();
        }
        expect(fs.lstatSync(linkMid, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);

        if (process.platform !== 'win32') {
          const tokenLinkOnly = crypto.randomUUID();
          const skillLinkOnly = path.join(skillsParent, 'link-only-mid-drift');
          fs.mkdirSync(skillLinkOnly, { recursive: true });
          const sourceLinkOnlyId = fileIdentity(skillLinkOnly, true)!;
          const opLinkOnly = path.join(fakeHome, '.codex', 'skills', 'link-only-mid-drift');
          fs.symlinkSync(skillLinkOnly, opLinkOnly, linkType);
          const opLinkOnlyId = fileIdentity(opLinkOnly)!;
          const aliasLinkOnly = path.join(claudeParent, 'link-only-mid-drift');
          fs.symlinkSync(skillLinkOnly, aliasLinkOnly, linkType);
          const aliasLinkOnlyValue = fs.readlinkSync(aliasLinkOnly);
          const aliasLinkOnlyId = fileIdentity(aliasLinkOnly)!;

          const leaseLinkOnly = (await acquireSharedSkillMutationLease(['link-only-mid-drift']))!;
          leaseLinkOnly.retainUntilComplete(tokenLinkOnly);
          await leaseLinkOnly();
          writeUninstallCleanup({
            version: 2,
            token: tokenLinkOnly,
            ownerId: 'owner-1',
            phase: 'removed',
            lockNames: ['link-only-mid-drift'],
            skillName: 'link-only-mid-drift',
            resolved: skillLinkOnly,
            sourceIdentity: sourceLinkOnlyId,
            operationPath: opLinkOnly,
            operationIdentity: opLinkOnlyId,
            linkOnly: true,
            registryMatch: null,
            links: [{ path: aliasLinkOnly, value: aliasLinkOnlyValue, identity: aliasLinkOnlyId }],
            activation: null,
            undoIgnore: true,
            deferIgnore: true,
            cloudUserId: 'cloud-1',
          });

          dev.bump([skillsParent, claudeParent, skillLinkOnly, opLinkOnly, aliasLinkOnly]);
          const linkOnlyDriftPorts: SkillUninstallPorts = {
            ...basePorts(),
            ignoreAutoSyncSkill: async () => {
              dev.bumpPath([skillLinkOnly, opLinkOnly]);
            },
          };
          expect(
            await retryUninstallCleanup(linkOnlyDriftPorts, tokenLinkOnly, () => true, false, false, false, true),
          ).toBe(false);
          expect(fs.lstatSync(aliasLinkOnly, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
          expect(readUninstallCleanup(tokenLinkOnly, false)).not.toBeNull();

          const sameRunSkill = path.join(skillsParent, 'same-run-uninstall-retry');
          fs.mkdirSync(sameRunSkill, { recursive: true });
          fs.writeFileSync(path.join(sameRunSkill, 'SKILL.md'), 'same-run');
          const sameRunLink = path.join(claudeParent, 'same-run-uninstall-retry');
          fs.symlinkSync(sameRunSkill, sameRunLink, linkType);
          await registryService.addInstall('same-run-uninstall-retry', sameRunSkill, {
            version: '1.0.0',
            authorId: 'author',
            origin: 'installed',
            autoSynced: true,
            folderHash: '',
            installedAt: 1,
            updatedAt: 1,
          });
          let failIgnoreOnce = true;
          const sameRunUninstallPorts: SkillUninstallPorts = {
            ...basePorts(),
            trashItem: async (targetPath) => {
              fs.rmSync(targetPath, { recursive: true });
            },
            isKnownAutoSyncCandidateSkill: async () => true,
            ignoreAutoSyncSkill: async () => {
              if (failIgnoreOnce) {
                failIgnoreOnce = false;
                throw new Error('transient ignore failure');
              }
            },
          };
          const uninstalled = await uninstall(sameRunUninstallPorts, sameRunSkill, undefined, () => true);
          expect(uninstalled.success).toBe(true);
          expect(uninstalled.cleanupToken).toBeTruthy();
          expect(fs.lstatSync(sameRunLink, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
          dev.bump([claudeParent, sameRunLink]);
          await retryUninstallCleanup(sameRunUninstallPorts, uninstalled.cleanupToken!, () => true, false, false, false, true);
          expect(fs.lstatSync(sameRunLink, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
        }

        const tokenReplacedLink = crypto.randomUUID();
        const skillRep = path.join(skillsParent, 'replaced-link-skill');
        fs.mkdirSync(skillRep, { recursive: true });
        const sourceRepId = fileIdentity(skillRep, true)!;
        const linkRep = path.join(claudeParent, 'replaced-link-skill');
        fs.symlinkSync(skillRep, linkRep, linkType);
        const linkRepValue = fs.readlinkSync(linkRep);
        const linkRepId = fileIdentity(linkRep)!;
        fs.rmSync(skillRep, { recursive: true });

        const leaseRep = (await acquireSharedSkillMutationLease(['replaced-link-skill']))!;
        leaseRep.retainUntilComplete(tokenReplacedLink);
        await leaseRep();
        writeUninstallCleanup({
          version: 2,
          token: tokenReplacedLink,
          ownerId: 'owner-1',
          phase: 'removed',
          lockNames: ['replaced-link-skill'],
          skillName: 'replaced-link-skill',
          resolved: skillRep,
          sourceIdentity: sourceRepId,
          operationPath: skillRep,
          operationIdentity: sourceRepId,
          linkOnly: false,
          registryMatch: null,
          links: [{ path: linkRep, value: linkRepValue, identity: linkRepId }],
          activation: null,
          undoIgnore: false,
          deferIgnore: true,
          cloudUserId: null,
        });

        dev.bump([claudeParent, linkRep]);
        fs.unlinkSync(linkRep);
        fs.symlinkSync(skillRep, linkRep, linkType);
        expect(await retryUninstallCleanup(basePorts(), tokenReplacedLink, () => true, false, false, false, true)).toBe(true);
        expect(fs.lstatSync(linkRep, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
      } finally {
        dev.restore();
      }
    },
  );
});
