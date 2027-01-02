import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';

const TEST_ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-skillhub-win-rename-')));
const TEST_HOME = path.join(TEST_ROOT, 'home');
const TEST_USER_DATA = path.join(TEST_ROOT, 'userData');
fs.mkdirSync(TEST_HOME, { recursive: true });
fs.mkdirSync(TEST_USER_DATA, { recursive: true });
configureAppDataDir(TEST_USER_DATA);
configureUserDataDir(TEST_USER_DATA);

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => TEST_USER_DATA),
  },
  net: {
    fetch: vi.fn(),
  },
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('../../authManager', () => ({
  getCurrentUserId: vi.fn(() => 'user-1'),
  getCurrentDataOwnerId: vi.fn(() => 'user-1'),
}));

vi.mock('../../clientEndpointsService', () => ({
  getClientEndpoint: vi.fn(() => 'https://skillhub.test.invalid'),
}));

vi.mock('../../serverApiClient.desktop', () => ({
  serverApiFetch: vi.fn(),
}));

const registryMock = vi.hoisted(() => ({
  addInstall: vi.fn(),
  getInstall: vi.fn(),
  readManifest: vi.fn(),
  listAllInstalls: vi.fn(async () => []),
  removeInstall: vi.fn(),
}));

vi.mock('../registry', () => ({
  registryService: registryMock,
}));

vi.mock('../folderHash', () => ({
  computeFolderHash: vi.fn(async () => 'folder-hash'),
}));

vi.mock('../../maker-host/shared-global-skills.js', () => ({
  prepareSharedGlobalSkillLinks: vi.fn(async () => ({ warnings: [] })),
  prepareSharedProjectSkillLinks: vi.fn(async () => ({ warnings: [] })),
  projectWorkingDirFromSkillPath: vi.fn(() => null),
  shouldProjectToClaudeSkills: vi.fn(async () => true),
}));

vi.mock('../../authBoundaryQuarantine.js', () => ({
  withSharedGlobalSkillProjectionMutation: vi.fn(async (_ownerId: string | null, mutation: () => Promise<unknown>) => mutation()),
  assertGhostSkillProjectionBoundaryStableForOwner: vi.fn(),
}));

vi.mock('../../maker-ipc/memoryTidyWriteActivityCore.js', () => ({
  trackManualTeammateWrite: vi.fn(async (_opts: unknown, fn: () => Promise<unknown>) => fn()),
}));

import { ignoreAutoSyncSkill, listIgnoredAutoSyncSkills } from '../autoSyncPreferences';
import { SkillhubAutoSyncService } from '../autoSyncService';
import { importLocalSkill } from '../importLocalSkill';
import { cancelInstall, install, type SkillInstallPorts } from '../installService';
import { stageIo } from '../installStage';
import { nativeTrashStage, runNativeSkillUninstall } from '../nativeTrash';
import { fileIdentity } from '../uninstallJournal';

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    enumerable: true,
    value: platform,
  });
}

function errnoError(code: string, message = code): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function advanceFakeTimersUntilSettled<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  const tracked = promise.finally(() => { done = true; });
  tracked.catch(() => undefined);
  while (!done) {
    if (vi.getTimerCount() > 0) {
      await vi.advanceTimersToNextTimerAsync();
    } else {
      await yieldToEventLoop();
    }
  }
  return tracked;
}

async function makeZip(files: Record<string, string>): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) {
    zip.file(name, content);
  }
  return new Uint8Array(await zip.generateAsync({ type: 'nodebuffer' }));
}

function sha256(buf: Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createInstallPorts(zipBuf: Uint8Array, skillName: string, version = '1.0.0'): SkillInstallPorts {
  const url = 'https://cdn.skillhub.test.invalid/pkg.zip';
  const fileHash = sha256(zipBuf);
  return {
    userDataDir: () => TEST_USER_DATA,
    getCurrentUserId: () => 'user-1',
    getCurrentDataOwnerId: () => 'user-1',
    canUseSkillHubCloud: () => true,
    fetch: (async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          fileHash,
          fileSize: zipBuf.byteLength,
          zipSha256: fileHash,
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return {
          items: [{ slug: skillName, owner: { slug: 'author-1' }, isMine: false }],
        };
      }
      return { version };
    }) as SkillInstallPorts['fetch'],
    download: async (options) => {
      await fs.promises.writeFile(options.targetPath, zipBuf);
      return {
        path: options.targetPath,
        size: zipBuf.byteLength,
        sha256: fileHash,
        fromCache: false,
        durationMs: 1,
        resumedFromBytes: 0,
      };
    },
    clearIgnoredAutoSyncSkill: async () => undefined,
  };
}

function createImportPorts() {
  return {
    userDataDir: () => TEST_USER_DATA,
    getCurrentDataOwnerId: () => 'user-1',
    getCurrentUserId: () => 'user-1',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  registryMock.addInstall.mockReset().mockResolvedValue(undefined);
  registryMock.getInstall.mockReset().mockResolvedValue(null);
  registryMock.readManifest.mockReset().mockResolvedValue(null);
  registryMock.listAllInstalls.mockReset().mockResolvedValue([]);
  registryMock.removeInstall.mockReset().mockResolvedValue(undefined);
  vi.spyOn(os, 'homedir').mockReturnValue(TEST_HOME);
  setPlatform('win32');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', originalPlatformDescriptor);
});

afterAll(() => {
  fs.rmSync(TEST_ROOT, {
    recursive: true,
    force: true,
    maxRetries: process.platform === 'win32' ? 5 : 0,
    retryDelay: 20,
  });
});

describe('skillhub Windows transient rename retry', () => {
  describe('autoSyncPreferences.ts', () => {
    it('retries transient EPERM/EBUSY on Windows and succeeds on the third attempt', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const origRename = fs.promises.rename.bind(fs.promises);
      let attempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(to).endsWith('auto-sync-preferences.json')) {
          attempts += 1;
          if (attempts === 1) throw errnoError('EPERM');
          if (attempts === 2) throw errnoError('EBUSY');
        }
        return origRename(from, to);
      });

      await advanceFakeTimersUntilSettled(ignoreAutoSyncSkill('pref-retry-skill', 'user-1'));
      expect(attempts).toBe(3);
      const ignored = await listIgnoredAutoSyncSkills('user-1', true);
      expect(ignored.has('pref-retry-skill')).toBe(true);
      const prefDir = path.join(TEST_USER_DATA, 'skillhub');
      const leftovers = fs.readdirSync(prefDir).filter((name) => name.includes('auto-sync-preferences.json.') && name.endsWith('.tmp'));
      expect(leftovers).toEqual([]);
    });

    it('fails and cleans temp file on persistent Windows lock, and does not retry on macOS', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let winAttempts = 0;
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
        winAttempts += 1;
        throw errnoError('EACCES');
      });

      await expect(
        advanceFakeTimersUntilSettled(ignoreAutoSyncSkill('pref-stuck-skill', 'user-1')),
      ).rejects.toMatchObject({ code: 'EACCES' });
      expect(winAttempts).toBe(7);
      const prefDir = path.join(TEST_USER_DATA, 'skillhub');
      const leftovers = fs.readdirSync(prefDir).filter((name) => name.includes('auto-sync-preferences.json.') && name.endsWith('.tmp'));
      expect(leftovers).toEqual([]);

      setPlatform('darwin');
      let macAttempts = 0;
      renameSpy.mockImplementation(async () => {
        macAttempts += 1;
        throw errnoError('EBUSY');
      });
      await expect(ignoreAutoSyncSkill('pref-mac-skill', 'user-1')).rejects.toMatchObject({ code: 'EBUSY' });
      expect(macAttempts).toBe(1);
    });
  });

  describe('autoSyncService.ts', () => {
    it('retries pending cancellation cleanup save and backup restore moveDirectory on Windows, and falls back immediately on EXDEV', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const skillsRoot = path.join(TEST_HOME, '.agents', 'skills');
      const liveDir = path.join(skillsRoot, 'autosync-win');
      const backupDir = path.join(TEST_USER_DATA, 'skillhub', 'backups', 'autosync-win', 'bak-1');
      fs.mkdirSync(liveDir, { recursive: true });
      fs.writeFileSync(path.join(liveDir, 'SKILL.md'), 'new-version');
      fs.mkdirSync(backupDir, { recursive: true });
      fs.writeFileSync(path.join(backupDir, 'SKILL.md'), 'old-version');

      const origRename = fs.promises.rename.bind(fs.promises);
      let restoreAttempts = 0;
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(from) === backupDir && String(to) === liveDir) {
          restoreAttempts += 1;
          if (restoreAttempts <= 2) throw errnoError(restoreAttempts === 1 ? 'EBUSY' : 'EACCES');
        }
        return origRename(from, to);
      });

      let resolveInstall!: (value: {
        success: true;
        name: string;
        version: string;
        absolutePath: string;
        replacedBackupPath: string;
      }) => void;
      const service = new SkillhubAutoSyncService({
        getCurrentUserId: () => 'user-1',
        fetchConfig: async () => [{ name: 'autosync-win', version: '2.0.0', catalogScope: 'market' }],
        listAllInstalls: async () => [{
          skillName: 'autosync-win',
          installPath: liveDir,
          entry: {
            version: '1.0.0',
            authorId: 'author-1',
            folderHash: 'old-hash',
            installedAt: 1,
            updatedAt: 1,
            origin: 'installed',
            autoSynced: true,
            catalogScope: 'market',
            catalogScopeMigrated: true,
          },
        }],
        syncMarket: async () => ({
          success: true,
          results: [{ name: 'autosync-win', exists: true, latestVersion: '2.0.0', catalogScope: 'market' }],
        }),
        detectClaudeSkillConflict: async () => null,
        install: () => new Promise((resolve) => { resolveInstall = resolve; }),
        cancelInstall: () => true,
        listIgnoredSkills: async () => new Set(),
        recordCandidateSkills: async () => undefined,
        pathExists: async (p) => fs.existsSync(p),
      });

      const runPromise = service.runOnceAfterLogin();
      while (!resolveInstall) await yieldToEventLoop();
      service.cancelInFlight();
      resolveInstall({
        success: true,
        name: 'autosync-win',
        version: '2.0.0',
        absolutePath: liveDir,
        replacedBackupPath: backupDir,
      });

      await advanceFakeTimersUntilSettled(runPromise);
      expect(restoreAttempts).toBe(3);
      expect(fs.readFileSync(path.join(liveDir, 'SKILL.md'), 'utf8')).toBe('old-version');
      expect(fs.existsSync(backupDir)).toBe(false);

      const stuckLive = path.join(skillsRoot, 'autosync-stuck');
      const stuckBackup = path.join(TEST_USER_DATA, 'skillhub', 'backups', 'autosync-stuck', 'bak-1');
      fs.mkdirSync(stuckLive, { recursive: true });
      fs.writeFileSync(path.join(stuckLive, 'SKILL.md'), 'new-stuck');
      fs.mkdirSync(stuckBackup, { recursive: true });
      fs.writeFileSync(path.join(stuckBackup, 'SKILL.md'), 'old-stuck');

      let stuckRestoreAttempts = 0;
      let storeAttempts = 0;
      renameSpy.mockImplementation(async (from, to) => {
        if (String(from) === stuckBackup && String(to) === stuckLive) {
          stuckRestoreAttempts += 1;
          throw errnoError('EACCES');
        }
        if (String(to).endsWith('auto-sync-pending-cleanups.json')) {
          storeAttempts += 1;
          if (storeAttempts <= 2) throw errnoError(storeAttempts === 1 ? 'EPERM' : 'EBUSY');
        }
        return origRename(from, to);
      });

      let resolveStuck!: (value: {
        success: true;
        name: string;
        version: string;
        absolutePath: string;
        replacedBackupPath: string;
      }) => void;
      const stuckService = new SkillhubAutoSyncService({
        getCurrentUserId: () => 'user-1',
        fetchConfig: async () => [{ name: 'autosync-stuck', version: '2.0.0', catalogScope: 'market' }],
        listAllInstalls: async () => [{
          skillName: 'autosync-stuck',
          installPath: stuckLive,
          entry: {
            version: '1.0.0',
            authorId: 'author-1',
            folderHash: 'old-hash',
            installedAt: 1,
            updatedAt: 1,
            origin: 'installed',
            autoSynced: true,
            catalogScope: 'market',
            catalogScopeMigrated: true,
          },
        }],
        syncMarket: async () => ({
          success: true,
          results: [{ name: 'autosync-stuck', exists: true, latestVersion: '2.0.0', catalogScope: 'market' }],
        }),
        detectClaudeSkillConflict: async () => null,
        install: () => new Promise((resolve) => { resolveStuck = resolve; }),
        cancelInstall: () => true,
        listIgnoredSkills: async () => new Set(),
        recordCandidateSkills: async () => undefined,
        pathExists: async (p) => fs.existsSync(p),
      });

      const stuckRun = stuckService.runOnceAfterLogin();
      while (!resolveStuck) await yieldToEventLoop();
      stuckService.cancelInFlight();
      resolveStuck({
        success: true,
        name: 'autosync-stuck',
        version: '2.0.0',
        absolutePath: stuckLive,
        replacedBackupPath: stuckBackup,
      });

      await advanceFakeTimersUntilSettled(stuckRun);
      expect(stuckRestoreAttempts).toBe(7);
      expect(storeAttempts).toBe(3);
      expect(fs.existsSync(path.join(TEST_USER_DATA, 'skillhub', 'auto-sync-pending-cleanups.json'))).toBe(true);
      fs.rmSync(path.join(TEST_USER_DATA, 'skillhub', 'auto-sync-pending-cleanups.json'), { force: true });

      const exdevLive = path.join(skillsRoot, 'autosync-exdev');
      const exdevBackup = path.join(TEST_USER_DATA, 'skillhub', 'backups', 'autosync-exdev', 'bak-1');
      fs.mkdirSync(exdevLive, { recursive: true });
      fs.writeFileSync(path.join(exdevLive, 'SKILL.md'), 'new-exdev');
      fs.mkdirSync(exdevBackup, { recursive: true });
      fs.writeFileSync(path.join(exdevBackup, 'SKILL.md'), 'old-exdev');

      let exdevAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(from) === exdevBackup && String(to) === exdevLive) {
          exdevAttempts += 1;
          throw errnoError('EXDEV');
        }
        return origRename(from, to);
      });

      let resolveExdev!: (value: {
        success: true;
        name: string;
        version: string;
        absolutePath: string;
        replacedBackupPath: string;
      }) => void;
      const exdevService = new SkillhubAutoSyncService({
        getCurrentUserId: () => 'user-1',
        fetchConfig: async () => [{ name: 'autosync-exdev', version: '2.0.0', catalogScope: 'market' }],
        listAllInstalls: async () => [{
          skillName: 'autosync-exdev',
          installPath: exdevLive,
          entry: {
            version: '1.0.0',
            authorId: 'author-1',
            folderHash: 'old-hash',
            installedAt: 1,
            updatedAt: 1,
            origin: 'installed',
            autoSynced: true,
            catalogScope: 'market',
            catalogScopeMigrated: true,
          },
        }],
        syncMarket: async () => ({
          success: true,
          results: [{ name: 'autosync-exdev', exists: true, latestVersion: '2.0.0', catalogScope: 'market' }],
        }),
        detectClaudeSkillConflict: async () => null,
        install: () => new Promise((resolve) => { resolveExdev = resolve; }),
        cancelInstall: () => true,
        listIgnoredSkills: async () => new Set(),
        recordCandidateSkills: async () => undefined,
        pathExists: async (p) => fs.existsSync(p),
      });

      const exdevRun = exdevService.runOnceAfterLogin();
      while (!resolveExdev) await yieldToEventLoop();
      exdevService.cancelInFlight();
      resolveExdev({
        success: true,
        name: 'autosync-exdev',
        version: '2.0.0',
        absolutePath: exdevLive,
        replacedBackupPath: exdevBackup,
      });

      await advanceFakeTimersUntilSettled(exdevRun);
      expect(exdevAttempts).toBe(1);
      expect(fs.readFileSync(path.join(exdevLive, 'SKILL.md'), 'utf8')).toBe('old-exdev');
      expect(fs.existsSync(exdevBackup)).toBe(false);
    });
  });

  describe('importLocalSkill.ts', () => {
    it('retries transient Windows locks on swap and backup moveDir, and restores old dir on persistent swap lock', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const zipBuf = await makeZip({ 'SKILL.md': '---\nname: import-win\ndescription: v2\n---\nv2-body\n' });
      const zipPath = path.join(TEST_ROOT, 'import-win.zip');
      fs.writeFileSync(zipPath, zipBuf);

      const finalDir = path.join(TEST_HOME, '.agents', 'skills', 'import-win');
      fs.mkdirSync(finalDir, { recursive: true });
      fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'v1-body');

      const origRenameSync = fs.renameSync.bind(fs);
      const origRenameAsync = fs.promises.rename.bind(fs.promises);
      let outAttempts = 0;
      let inAttempts = 0;
      let backupAttempts = 0;

      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(from) === finalDir && String(to).includes('.xdt-replacing-import-win-')) {
          outAttempts += 1;
          if (outAttempts <= 2) throw errnoError(outAttempts === 1 ? 'EPERM' : 'EBUSY');
        }
        if (String(from).includes('.xdt-importing-import-win-') && String(to) === finalDir) {
          inAttempts += 1;
          if (inAttempts <= 2) throw errnoError(inAttempts === 1 ? 'EBUSY' : 'EACCES');
        }
        return origRenameSync(from, to);
      });
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(from).includes('.xdt-replacing-import-win-') && String(to).includes(path.join('skillhub', 'backups', 'import-win'))) {
          backupAttempts += 1;
          if (backupAttempts <= 2) throw errnoError('EPERM');
        }
        return origRenameAsync(from, to);
      });

      const okResult = await advanceFakeTimersUntilSettled(
        importLocalSkill(createImportPorts(), {
          filePath: zipPath,
          installPath: finalDir,
          force: true,
          owner: { userId: 'user-1', dataOwnerId: 'user-1', assertCurrent: () => undefined },
        }),
      );
      expect(okResult).toMatchObject({ success: true, name: 'import-win' });
      expect(outAttempts).toBe(3);
      expect(inAttempts).toBe(3);
      expect(backupAttempts).toBe(3);
      expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf8')).toContain('v2-body');

      const failDir = path.join(TEST_HOME, '.agents', 'skills', 'import-fail');
      fs.mkdirSync(failDir, { recursive: true });
      fs.writeFileSync(path.join(failDir, 'SKILL.md'), 'v1-preserved');
      const failZipBuf = await makeZip({ 'SKILL.md': '---\nname: import-fail\ndescription: v2\n---\nv2-body\n' });
      const failZipPath = path.join(TEST_ROOT, 'import-fail.zip');
      fs.writeFileSync(failZipPath, failZipBuf);

      let stuckInAttempts = 0;
      let rollbackRestoreAttempts = 0;
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(from).includes('.xdt-importing-import-fail-') && String(to) === failDir) {
          stuckInAttempts += 1;
          throw errnoError('EBUSY');
        }
        if (String(from).includes('.xdt-replacing-import-fail-') && String(to) === failDir) {
          rollbackRestoreAttempts += 1;
          if (rollbackRestoreAttempts <= 2) throw errnoError('EPERM');
        }
        return origRenameSync(from, to);
      });

      const failResult = await importLocalSkill(createImportPorts(), {
        filePath: failZipPath,
        installPath: failDir,
        force: true,
        owner: { userId: 'user-1', dataOwnerId: 'user-1', assertCurrent: () => undefined },
      });
      expect(failResult).toMatchObject({ success: false, errorCode: 'WRITE_FAILED' });
      expect(stuckInAttempts).toBe(4);
      expect(rollbackRestoreAttempts).toBe(3);
      expect(fs.readFileSync(path.join(failDir, 'SKILL.md'), 'utf8')).toBe('v1-preserved');
      const leftovers = fs.readdirSync(path.dirname(failDir)).filter((n) => n.includes('import-fail-'));
      expect(leftovers).toEqual([]);
    });

    it('re-checks owner before every retry and retries rollback renames after registry failure', async () => {
      const zipBuf = await makeZip({ 'SKILL.md': '---\nname: import-reg-fail\ndescription: v2\n---\nv2-body\n' });
      const zipPath = path.join(TEST_ROOT, 'import-reg-fail.zip');
      fs.writeFileSync(zipPath, zipBuf);
      const finalDir = path.join(TEST_HOME, '.agents', 'skills', 'import-reg-fail');
      fs.mkdirSync(finalDir, { recursive: true });
      fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'v1-orig');

      registryMock.addInstall.mockRejectedValueOnce(new Error('registry down'));
      const origRenameSync = fs.renameSync.bind(fs);
      let unstageAttempts = 0;
      let restoreAttempts = 0;
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(from) === finalDir && String(to).includes('.xdt-importing-import-reg-fail-')) {
          unstageAttempts += 1;
          if (unstageAttempts <= 2) throw errnoError('EBUSY');
        }
        if (String(from).includes('.xdt-replacing-import-reg-fail-') && String(to) === finalDir) {
          restoreAttempts += 1;
          if (restoreAttempts <= 2) throw errnoError('EPERM');
        }
        return origRenameSync(from, to);
      });

      const res = await importLocalSkill(createImportPorts(), {
        filePath: zipPath,
        installPath: finalDir,
        force: true,
        owner: { userId: 'user-1', dataOwnerId: 'user-1', assertCurrent: () => undefined },
      });
      expect(res).toMatchObject({ success: false, errorCode: 'WRITE_FAILED' });
      expect(unstageAttempts).toBe(3);
      expect(restoreAttempts).toBe(3);
      expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf8')).toBe('v1-orig');

      const ownerDir = path.join(TEST_HOME, '.agents', 'skills', 'import-owner-abort');
      const ownerZipBuf = await makeZip({ 'SKILL.md': '---\nname: import-owner-abort\ndescription: v1\n---\nv1\n' });
      const ownerZipPath = path.join(TEST_ROOT, 'import-owner-abort.zip');
      fs.writeFileSync(ownerZipPath, ownerZipBuf);

      let ownerChecks = 0;
      let renameCalls = 0;
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(to) === ownerDir) {
          renameCalls += 1;
          throw errnoError('EPERM');
        }
        return origRenameSync(from, to);
      });

      await expect(importLocalSkill(createImportPorts(), {
        filePath: ownerZipPath,
        installPath: ownerDir,
        owner: {
          userId: 'user-1',
          dataOwnerId: 'user-1',
          assertCurrent: () => {
            ownerChecks += 1;
            if (ownerChecks >= 4) throw new Error('OWNER_CHANGED');
          },
        },
      })).rejects.toThrow('OWNER_CHANGED');
      expect(renameCalls).toBe(1);
      expect(fs.existsSync(ownerDir)).toBe(false);
    });
  });

  describe('installService.ts', () => {
    it('retries Windows transient locks on fresh install, overwrite swap, backup move, rollback, and quarantine', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const zipBuf = await makeZip({ 'SKILL.md': '---\nname: mkt-win\ndescription: v1\n---\nv1\n' });
      const finalDir = path.join(TEST_HOME, '.agents', 'skills', 'mkt-win');
      const origRename = fs.promises.rename.bind(fs.promises);

      let freshAttempts = 0;
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(to) === finalDir) {
          freshAttempts += 1;
          if (freshAttempts <= 2) throw errnoError(freshAttempts === 1 ? 'EPERM' : 'EACCES');
        }
        return origRename(from, to);
      });

      const freshRes = await advanceFakeTimersUntilSettled(
        install(createInstallPorts(zipBuf, 'mkt-win', '1.0.0'), { name: 'mkt-win', installPath: finalDir }, () => undefined),
      );
      expect(freshRes).toMatchObject({ success: true, name: 'mkt-win' });
      expect(freshAttempts).toBe(3);

      const zipV2 = await makeZip({ 'SKILL.md': '---\nname: mkt-win\ndescription: v2\n---\nv2\n' });
      let swapOut = 0;
      let swapIn = 0;
      let backupMove = 0;
      renameSpy.mockImplementation(async (from, to) => {
        if (String(from) === finalDir && String(to).includes('.xdt-replacing-mkt-win-')) {
          swapOut += 1;
          if (swapOut <= 2) throw errnoError('EBUSY');
        }
        if (String(from).includes('.xdt-installing-mkt-win-') && String(to) === finalDir) {
          swapIn += 1;
          if (swapIn <= 2) throw errnoError('EPERM');
        }
        if (String(from).includes('.xdt-replacing-mkt-win-') && String(to).includes(path.join('skillhub', 'backups', 'mkt-win'))) {
          backupMove += 1;
          if (backupMove <= 2) throw errnoError('EACCES');
        }
        return origRename(from, to);
      });

      const overwriteRes = await advanceFakeTimersUntilSettled(
        install(createInstallPorts(zipV2, 'mkt-win', '2.0.0'), { name: 'mkt-win', installPath: finalDir, force: true }, () => undefined),
      );
      expect(overwriteRes).toMatchObject({ success: true, name: 'mkt-win', version: '2.0.0' });
      expect(swapOut).toBe(3);
      expect(swapIn).toBe(3);
      expect(backupMove).toBe(3);
      expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf8')).toContain('v2');

      const zipV3 = await makeZip({ 'SKILL.md': '---\nname: mkt-win\ndescription: v3\n---\nv3\n' });
      let stuckIn = 0;
      let rollbackRestore = 0;
      renameSpy.mockImplementation(async (from, to) => {
        if (String(from).includes('.xdt-installing-mkt-win-') && String(to) === finalDir) {
          stuckIn += 1;
          throw errnoError('EPERM');
        }
        if (String(from).includes('.xdt-replacing-mkt-win-') && String(to) === finalDir) {
          rollbackRestore += 1;
          if (rollbackRestore <= 2) throw errnoError('EBUSY');
        }
        return origRename(from, to);
      });

      const failRes = await advanceFakeTimersUntilSettled(
        install(createInstallPorts(zipV3, 'mkt-win', '3.0.0'), { name: 'mkt-win', installPath: finalDir, force: true }, () => undefined),
      );
      expect(failRes).toMatchObject({ success: false, errorCode: 'WRITE_FAILED' });
      expect(stuckIn).toBe(7);
      expect(rollbackRestore).toBe(3);
      expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf8')).toContain('v2');
      const stagingLeftovers = fs.readdirSync(path.dirname(finalDir)).filter((n) => n.includes('mkt-win-'));
      expect(stagingLeftovers).toEqual([]);

      const qPhysical = path.join(TEST_HOME, '.claude', 'skills', 'mkt-q');
      const qLogical = path.join(TEST_HOME, '.agents', 'skills', 'mkt-q');
      fs.mkdirSync(qPhysical, { recursive: true });
      fs.writeFileSync(path.join(qPhysical, 'SKILL.md'), 'q-old');
      fs.mkdirSync(path.dirname(qLogical), { recursive: true });
      fs.symlinkSync(qPhysical, qLogical);

      const zipQ = await makeZip({ 'SKILL.md': '---\nname: mkt-q\ndescription: v2\n---\nq-new\n' });
      registryMock.getInstall.mockImplementation(async (_name: string, installPath: string) => {
        if (path.normalize(installPath) === path.normalize(qPhysical)) {
          return {
            version: '1.0.0',
            authorId: 'author-1',
            folderHash: 'old',
            installedAt: 1,
            updatedAt: 1,
            origin: 'installed',
          };
        }
        return null;
      });
      registryMock.removeInstall.mockRejectedValue(new Error('remove-failed'));

      let quarantineAttempts = 0;
      renameSpy.mockImplementation(async (from, to) => {
        if (String(from) === qPhysical && String(to).includes('.xdt-rollback-registry-failed-mkt-q-')) {
          quarantineAttempts += 1;
          if (quarantineAttempts <= 2) throw errnoError('EPERM');
        }
        return origRename(from, to);
      });

      const qRes = await advanceFakeTimersUntilSettled(
        install(createInstallPorts(zipQ, 'mkt-q', '2.0.0'), { name: 'mkt-q', installPath: qLogical, force: true }, () => undefined),
      );
      expect(qRes).toMatchObject({ success: false, errorCode: 'WRITE_FAILED' });
      expect(quarantineAttempts).toBe(3);

      const abortDir = path.join(TEST_HOME, '.agents', 'skills', 'mkt-abort');
      fs.mkdirSync(abortDir, { recursive: true });
      fs.writeFileSync(path.join(abortDir, 'SKILL.md'), 'abort-old');
      const zipAbort = await makeZip({ 'SKILL.md': '---\nname: mkt-abort\ndescription: v2\n---\nabort-new\n' });
      let guardActive = true;
      let abortRenameAttempts = 0;
      renameSpy.mockImplementation(async (from, to) => {
        if (String(from).includes('.xdt-installing-mkt-abort-') && String(to) === abortDir) {
          abortRenameAttempts += 1;
          guardActive = false;
          throw errnoError('EPERM');
        }
        return origRename(from, to);
      });

      const abortRes = await advanceFakeTimersUntilSettled(
        install(
          createInstallPorts(zipAbort, 'mkt-abort', '2.0.0'),
          { name: 'mkt-abort', installPath: abortDir, force: true },
          () => undefined,
          { current: () => guardActive, beforeCommit: async () => guardActive },
        ),
      );
      expect(abortRes).toMatchObject({ success: false, errorCode: 'CANCELLED' });
      expect(abortRenameAttempts).toBe(1);
      expect(fs.readFileSync(path.join(abortDir, 'SKILL.md'), 'utf8')).toBe('abort-old');
      const abortLeftovers = fs.readdirSync(path.dirname(abortDir)).filter((n) => n.includes('mkt-abort-'));
      expect(abortLeftovers).toEqual([]);
    });

    it('does not retry on macOS and falls back immediately on EXDEV for persistent backup', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const origRename = fs.promises.rename.bind(fs.promises);
      const zipV1 = await makeZip({ 'SKILL.md': '---\nname: mkt-exdev\ndescription: v1\n---\nv1\n' });
      const finalDir = path.join(TEST_HOME, '.agents', 'skills', 'mkt-exdev');
      fs.mkdirSync(finalDir, { recursive: true });
      fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'old');

      let exdevCalls = 0;
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(from).includes('.xdt-replacing-mkt-exdev-') && String(to).includes(path.join('skillhub', 'backups', 'mkt-exdev'))) {
          exdevCalls += 1;
          throw errnoError('EXDEV');
        }
        return origRename(from, to);
      });

      const exdevRes = await advanceFakeTimersUntilSettled(
        install(createInstallPorts(zipV1, 'mkt-exdev', '1.0.0'), { name: 'mkt-exdev', installPath: finalDir, force: true }, () => undefined),
      );
      expect(exdevRes).toMatchObject({ success: true });
      expect(exdevCalls).toBe(1);

      setPlatform('darwin');
      let macCalls = 0;
      const macDir = path.join(TEST_HOME, '.agents', 'skills', 'mkt-mac');
      renameSpy.mockImplementation(async (from, to) => {
        if (String(to) === macDir) {
          macCalls += 1;
          throw errnoError('EBUSY');
        }
        return origRename(from, to);
      });

      const macRes = await install(createInstallPorts(zipV1, 'mkt-mac', '1.0.0'), { name: 'mkt-mac', installPath: macDir }, () => undefined);
      expect(macRes).toMatchObject({ success: false, errorCode: 'WRITE_FAILED' });
      expect(macCalls).toBe(1);
    });

    it('reports WRITE_FAILED with backup path instead of CANCELLED when restore fails after mid-retry cancellation', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const origRename = fs.promises.rename.bind(fs.promises);
      const finalDir = path.join(TEST_HOME, '.agents', 'skills', 'mkt-cancel-restore-fail');
      fs.mkdirSync(finalDir, { recursive: true });
      fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'v1-keep');
      const zipV2 = await makeZip({ 'SKILL.md': '---\nname: mkt-cancel-restore-fail\ndescription: v2\n---\nv2\n' });

      let guardActive = true;
      let backupPath = '';
      let restoreAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(from) === finalDir && String(to).includes('.xdt-replacing-mkt-cancel-restore-fail-')) {
          backupPath = String(to);
        }
        if (String(from).includes('.xdt-installing-mkt-cancel-restore-fail-') && String(to) === finalDir) {
          guardActive = false;
          throw errnoError('EPERM');
        }
        if (backupPath && String(from) === backupPath && String(to) === finalDir) {
          restoreAttempts += 1;
          throw errnoError('EACCES');
        }
        return origRename(from, to);
      });

      const failedEvents: Array<{ errorCode?: string; message?: string }> = [];
      const res = await advanceFakeTimersUntilSettled(
        install(
          createInstallPorts(zipV2, 'mkt-cancel-restore-fail', '2.0.0'),
          { name: 'mkt-cancel-restore-fail', installPath: finalDir, force: true },
          (event) => {
            if (event.phase === 'failed') failedEvents.push(event);
          },
          { current: () => guardActive, beforeCommit: async () => guardActive },
        ),
      );

      expect(res).toMatchObject({ success: false, errorCode: 'WRITE_FAILED' });
      expect(backupPath).not.toBe('');
      if (!res.success) {
        expect(res.message).toContain(backupPath);
      }
      expect(restoreAttempts).toBe(7);
      expect(failedEvents.some((e) => e.errorCode === 'WRITE_FAILED')).toBe(true);
      expect(failedEvents.some((e) => e.errorCode === 'CANCELLED')).toBe(false);
      expect(fs.readFileSync(path.join(backupPath, 'SKILL.md'), 'utf8')).toBe('v1-keep');
      const stagingLeftovers = fs.readdirSync(path.dirname(finalDir)).filter((n) => n.includes('.xdt-installing-mkt-cancel-restore-fail-'));
      expect(stagingLeftovers).toEqual([]);
    });

    it('preserves externally created finalDir and backup when destination becomes occupied during retry wait', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const origRename = fs.promises.rename.bind(fs.promises);
      const finalDir = path.join(TEST_HOME, '.agents', 'skills', 'mkt-ext-occupied');
      fs.mkdirSync(finalDir, { recursive: true });
      fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'v1-orig');
      const zipV2 = await makeZip({ 'SKILL.md': '---\nname: mkt-ext-occupied\ndescription: v2\n---\nv2\n' });

      let backupPath = '';
      let swapInAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(from) === finalDir && String(to).includes('.xdt-replacing-mkt-ext-occupied-')) {
          backupPath = String(to);
        }
        if (String(from).includes('.xdt-installing-mkt-ext-occupied-') && String(to) === finalDir) {
          swapInAttempts += 1;
          if (swapInAttempts === 1) {
            fs.mkdirSync(finalDir, { recursive: true });
            fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'external-skill-keep');
            fs.writeFileSync(path.join(finalDir, 'notes.txt'), 'do-not-delete');
          }
          throw errnoError('EPERM');
        }
        return origRename(from, to);
      });

      const res = await advanceFakeTimersUntilSettled(
        install(
          createInstallPorts(zipV2, 'mkt-ext-occupied', '2.0.0'),
          { name: 'mkt-ext-occupied', installPath: finalDir, force: true },
          () => undefined,
        ),
      );

      expect(res).toMatchObject({ success: false, errorCode: 'WRITE_FAILED' });
      expect(swapInAttempts).toBe(1);
      expect(backupPath).not.toBe('');
      if (!res.success) {
        expect(res.message).toContain(backupPath);
      }
      expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf8')).toBe('external-skill-keep');
      expect(fs.readFileSync(path.join(finalDir, 'notes.txt'), 'utf8')).toBe('do-not-delete');
      expect(fs.readFileSync(path.join(backupPath, 'SKILL.md'), 'utf8')).toBe('v1-orig');
      const stagingLeftovers = fs.readdirSync(path.dirname(finalDir)).filter((n) => n.includes('.xdt-installing-mkt-ext-occupied-'));
      expect(stagingLeftovers).toEqual([]);
    });

    it('reports WRITE_FAILED instead of CANCELLED when parent anchor directory is replaced during retry wait', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const origRename = fs.promises.rename.bind(fs.promises);
      const anchorRoot = path.join(TEST_ROOT, 'anchor-swap');
      const parentDir = path.join(anchorRoot, 'skills');
      const displacedParent = path.join(anchorRoot, 'skills-displaced');
      const finalDir = path.join(parentDir, 'mkt-anchor');
      fs.mkdirSync(parentDir, { recursive: true });
      const zipV1 = await makeZip({ 'SKILL.md': '---\nname: mkt-anchor\ndescription: v1\n---\nv1\n' });

      let swapAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(from).includes('.xdt-installing-mkt-anchor-') && String(to) === finalDir) {
          swapAttempts += 1;
          if (swapAttempts === 1) {
            const stagingName = path.basename(String(from));
            fs.renameSync(parentDir, displacedParent);
            fs.mkdirSync(parentDir, { recursive: true });
            fs.renameSync(path.join(displacedParent, stagingName), String(from));
          }
          throw errnoError('EPERM');
        }
        return origRename(from, to);
      });

      const res = await advanceFakeTimersUntilSettled(
        install(
          createInstallPorts(zipV1, 'mkt-anchor', '1.0.0'),
          { name: 'mkt-anchor', installPath: finalDir },
          () => undefined,
        ),
      );

      expect(res).toMatchObject({ success: false, errorCode: 'WRITE_FAILED' });
      expect(swapAttempts).toBe(1);
      expect(fs.existsSync(finalDir)).toBe(false);
    });

    it('reports WRITE_FAILED with backup path when post-switch owner change fails to restore old dir', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const origRename = fs.promises.rename.bind(fs.promises);
      const finalDir = path.join(TEST_HOME, '.agents', 'skills', 'mkt-post-switch-owner');
      fs.mkdirSync(finalDir, { recursive: true });
      fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'v1-owner-keep');
      const zipV2 = await makeZip({ 'SKILL.md': '---\nname: mkt-post-switch-owner\ndescription: v2\n---\nv2\n' });

      let currentOwner = 'user-1';
      let backupPath = '';
      let restoreAttempts = 0;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (String(from) === finalDir && String(to).includes('.xdt-replacing-mkt-post-switch-owner-')) {
          backupPath = String(to);
        }
        if (backupPath && String(from) === backupPath && String(to) === finalDir) {
          restoreAttempts += 1;
          throw errnoError('EACCES');
        }
        const result = await origRename(from, to);
        if (String(from).includes('.xdt-installing-mkt-post-switch-owner-') && String(to) === finalDir) {
          currentOwner = 'user-2';
        }
        return result;
      });

      const ports: SkillInstallPorts = {
        ...createInstallPorts(zipV2, 'mkt-post-switch-owner', '2.0.0'),
        getCurrentDataOwnerId: () => currentOwner,
      };
      const failedEvents: Array<{ errorCode?: string; message?: string }> = [];
      const res = await advanceFakeTimersUntilSettled(
        install(
          ports,
          { name: 'mkt-post-switch-owner', installPath: finalDir, force: true },
          (event) => {
            if (event.phase === 'failed') failedEvents.push(event);
          },
        ),
      );

      expect(res).toMatchObject({ success: false, errorCode: 'WRITE_FAILED' });
      expect(backupPath).not.toBe('');
      if (!res.success) {
        expect(res.message).toContain(backupPath);
      }
      expect(restoreAttempts).toBe(7);
      expect(failedEvents.some((e) => e.errorCode === 'WRITE_FAILED')).toBe(true);
      expect(failedEvents.some((e) => e.errorCode === 'CANCELLED')).toBe(false);
      expect(fs.readFileSync(path.join(backupPath, 'SKILL.md'), 'utf8')).toBe('v1-owner-keep');
      expect(registryMock.addInstall).not.toHaveBeenCalled();
    });

    it('reports WRITE_FAILED when pre-registry cancel fails to clean up newly created fresh install dir', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const origRm = fs.promises.rm.bind(fs.promises);
      const finalDir = path.join(TEST_HOME, '.agents', 'skills', 'mkt-pre-reg-cancel-rm-fail');
      const zipV1 = await makeZip({ 'SKILL.md': '---\nname: mkt-pre-reg-cancel-rm-fail\ndescription: v1\n---\nv1\n' });

      const basePorts = createInstallPorts(zipV1, 'mkt-pre-reg-cancel-rm-fail', '1.0.0');
      const ports: SkillInstallPorts = {
        ...basePorts,
        fetch: (async (apiPath: string, opts?: unknown) => {
          if (apiPath.includes('/batch-detail')) {
            cancelInstall('mkt-pre-reg-cancel-rm-fail');
          }
          return basePorts.fetch(apiPath, opts as never);
        }) as SkillInstallPorts['fetch'],
      };

      let rmBlocked = false;
      vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, opts) => {
        if (String(target) === finalDir) {
          rmBlocked = true;
          throw errnoError('EPERM');
        }
        return origRm(target, opts);
      });

      const failedEvents: Array<{ errorCode?: string; message?: string }> = [];
      const res = await advanceFakeTimersUntilSettled(
        install(
          ports,
          { name: 'mkt-pre-reg-cancel-rm-fail', installPath: finalDir },
          (event) => {
            if (event.phase === 'failed') failedEvents.push(event);
          },
        ),
      );

      expect(rmBlocked).toBe(true);
      expect(res).toMatchObject({ success: false, errorCode: 'WRITE_FAILED' });
      expect(failedEvents.some((e) => e.errorCode === 'WRITE_FAILED')).toBe(true);
      expect(failedEvents.some((e) => e.errorCode === 'CANCELLED')).toBe(false);
      expect(registryMock.addInstall).not.toHaveBeenCalled();
    });
  });

  describe('installStage.ts', () => {
    it('re-checks check() and source/target identity before every sync retry on Windows and aborts when check fails or target appears', async () => {
      const stageDir = fs.realpathSync.native(fs.mkdtempSync(path.join(TEST_ROOT, 'stage-win-')));
      const from = path.join(stageDir, 'staged.md');
      const to = path.join(stageDir, 'final.md');
      fs.writeFileSync(from, 'content');

      const origRenameSync = fs.renameSync.bind(fs);
      let checkCount = 0;
      let attempts = 0;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
        attempts += 1;
        if (attempts <= 2) throw errnoError(attempts === 1 ? 'EPERM' : 'EBUSY');
        return origRenameSync(src, dst);
      });

      const io = stageIo(() => { checkCount += 1; });
      await io.rename(from, to);
      expect(attempts).toBe(3);
      expect(checkCount).toBe(3);
      expect(fs.existsSync(to)).toBe(true);
      expect(fs.existsSync(from)).toBe(false);

      const fromAbort = path.join(stageDir, 'abort-src.md');
      const toAbort = path.join(stageDir, 'abort-dst.md');
      fs.writeFileSync(fromAbort, 'content');
      let abortCheckCount = 0;
      let abortAttempts = 0;
      renameSpy.mockImplementation(() => {
        abortAttempts += 1;
        throw errnoError('EPERM');
      });
      const abortIo = stageIo(() => {
        abortCheckCount += 1;
        if (abortCheckCount === 2) throw new Error('STAGING_ABORTED');
      });
      expect(() => abortIo.rename(fromAbort, toAbort)).toThrow('STAGING_ABORTED');
      expect(abortAttempts).toBe(1);
      expect(abortCheckCount).toBe(2);
      expect(fs.existsSync(fromAbort)).toBe(true);

      const fromEexist = path.join(stageDir, 'eexist-src.md');
      const toEexist = path.join(stageDir, 'eexist-dst.md');
      fs.writeFileSync(fromEexist, 'content');
      let eexistAttempts = 0;
      renameSpy.mockImplementation(() => {
        eexistAttempts += 1;
        throw errnoError('EEXIST');
      });
      expect(() => stageIo(() => undefined).rename(fromEexist, toEexist)).toThrow();
      expect(eexistAttempts).toBe(1);

      setPlatform('darwin');
      const fromMac = path.join(stageDir, 'mac-src.md');
      const toMac = path.join(stageDir, 'mac-dst.md');
      fs.writeFileSync(fromMac, 'content');
      let macAttempts = 0;
      renameSpy.mockImplementation(() => {
        macAttempts += 1;
        throw errnoError('EBUSY');
      });
      expect(() => stageIo(() => undefined).rename(fromMac, toMac)).toThrow();
      expect(macAttempts).toBe(1);
    });

    it('retries unchecked async stageIo().rename on Windows and fails immediately on real errors', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const stageDir = fs.realpathSync.native(fs.mkdtempSync(path.join(TEST_ROOT, 'stage-async-')));
      const from = path.join(stageDir, 'staged.md');
      const to = path.join(stageDir, 'final.md');
      fs.writeFileSync(from, 'async-content');

      const origRename = fs.promises.rename.bind(fs.promises);
      let attempts = 0;
      const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
        attempts += 1;
        if (attempts <= 2) throw errnoError(attempts === 1 ? 'EPERM' : 'EACCES');
        return origRename(src, dst);
      });

      await advanceFakeTimersUntilSettled(Promise.resolve(stageIo().rename(from, to)));
      expect(attempts).toBe(3);
      expect(fs.readFileSync(to, 'utf8')).toBe('async-content');

      const fromExdev = path.join(stageDir, 'exdev-src.md');
      const toExdev = path.join(stageDir, 'exdev-dst.md');
      fs.writeFileSync(fromExdev, 'exdev');
      let exdevAttempts = 0;
      renameSpy.mockImplementation(async () => {
        exdevAttempts += 1;
        throw errnoError('EXDEV');
      });
      await expect(stageIo().rename(fromExdev, toExdev)).rejects.toMatchObject({ code: 'EXDEV' });
      expect(exdevAttempts).toBe(1);
    });
  });

  describe('nativeTrash.ts', () => {
    it('retries transient Windows locks with pre-retry check/budget re-verification, and settles cleanly on persistent lock or expiry', async () => {
      const skillsRoot = fs.realpathSync.native(path.join(TEST_HOME, '.agents', 'skills'));
      fs.mkdirSync(skillsRoot, { recursive: true });
      const parentIdentity = fileIdentity(skillsRoot)!;

      const makeSkill = (name: string) => {
        const dir = path.join(skillsRoot, name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'SKILL.md'), 'trash-me');
        return { dir, identity: fileIdentity(dir)! };
      };

      const s1 = makeSkill('trash-retry-ok');
      const token1 = crypto.randomUUID();
      const stage1 = nativeTrashStage(s1.dir, token1);
      fs.mkdirSync(stage1, { recursive: true });
      const stage1Id = fileIdentity(stage1)!;

      const origRenameSync = fs.renameSync.bind(fs);
      let renameAttempts = 0;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(from) === s1.dir) {
          renameAttempts += 1;
          if (renameAttempts <= 2) throw errnoError(renameAttempts === 1 ? 'EPERM' : 'EBUSY');
        }
        return origRenameSync(from, to);
      });

      let checkCalls = 0;
      const trashed: string[] = [];
      const phases: string[] = [];
      const res1 = await runNativeSkillUninstall({ absolutePath: s1.dir }, {
        document: 'doc-1',
        check: () => { checkCalls += 1; },
        confirm: async () => true,
        invoke: async (req) => {
          phases.push(req.phase);
          if (req.phase === 'prepare') return { token: token1 };
          if (req.phase === 'claim') return { path: s1.dir, identity: s1.identity, expiresAt: Date.now() + 30_000, parentIdentity };
          if (req.phase === 'begin') return { stageIdentity: stage1Id, expiresAt: Date.now() + 30_000 };
          return { success: true };
        },
        trashItem: async (stagedPath) => {
          trashed.push(stagedPath);
          fs.rmSync(stagedPath, { recursive: true, force: true });
        },
      });
      expect(res1).toEqual({ success: true });
      expect(renameAttempts).toBe(3);
      expect(checkCalls).toBeGreaterThanOrEqual(8);
      expect(trashed).toEqual([path.join(stage1, 'trash-retry-ok')]);
      expect(phases).toEqual(['prepare', 'claim', 'begin', 'settle']);

      const s2 = makeSkill('trash-stuck');
      const token2 = crypto.randomUUID();
      const stage2 = nativeTrashStage(s2.dir, token2);
      fs.mkdirSync(stage2, { recursive: true });
      const stage2Id = fileIdentity(stage2)!;
      let stuckAttempts = 0;
      renameSpy.mockImplementation((from, to) => {
        if (String(from) === s2.dir) {
          stuckAttempts += 1;
          throw errnoError('EACCES');
        }
        return origRenameSync(from, to);
      });
      const trashed2: string[] = [];
      const phases2: string[] = [];
      await runNativeSkillUninstall({ absolutePath: s2.dir }, {
        document: 'doc-2',
        check: () => undefined,
        confirm: async () => true,
        invoke: async (req) => {
          phases2.push(req.phase);
          if (req.phase === 'prepare') return { token: token2 };
          if (req.phase === 'claim') return { path: s2.dir, identity: s2.identity, expiresAt: Date.now() + 30_000, parentIdentity };
          if (req.phase === 'begin') return { stageIdentity: stage2Id, expiresAt: Date.now() + 30_000 };
          return { success: false, errorCode: 'WRITE_FAILED' };
        },
        trashItem: async (stagedPath) => { trashed2.push(stagedPath); },
      });
      expect(stuckAttempts).toBe(4);
      expect(trashed2).toEqual([]);
      expect(phases2).toEqual(['prepare', 'claim', 'begin', 'settle']);
      expect(fs.existsSync(s2.dir)).toBe(true);

      const s3 = makeSkill('trash-expired');
      const token3 = crypto.randomUUID();
      const stage3 = nativeTrashStage(s3.dir, token3);
      fs.mkdirSync(stage3, { recursive: true });
      const stage3Id = fileIdentity(stage3)!;
      let nowMs = 1_000;
      let expiredAttempts = 0;
      renameSpy.mockImplementation((from, to) => {
        if (String(from) === s3.dir) {
          expiredAttempts += 1;
          nowMs += 40_000;
          throw errnoError('EPERM');
        }
        return origRenameSync(from, to);
      });
      await runNativeSkillUninstall({ absolutePath: s3.dir }, {
        document: 'doc-3',
        check: () => undefined,
        confirm: async () => true,
        monotonicNow: () => nowMs,
        wallNow: () => nowMs,
        invoke: async (req) => {
          if (req.phase === 'prepare') return { token: token3 };
          if (req.phase === 'claim') return { path: s3.dir, identity: s3.identity, expiresAt: 31_000, parentIdentity };
          if (req.phase === 'begin') return { stageIdentity: stage3Id, expiresAt: 31_000 };
          return { success: false };
        },
        trashItem: async () => undefined,
      });
      expect(expiredAttempts).toBe(1);
      expect(fs.existsSync(s3.dir)).toBe(true);

      setPlatform('darwin');
      const s4 = makeSkill('trash-mac');
      const token4 = crypto.randomUUID();
      const stage4 = nativeTrashStage(s4.dir, token4);
      fs.mkdirSync(stage4, { recursive: true });
      const stage4Id = fileIdentity(stage4)!;
      let macAttempts = 0;
      renameSpy.mockImplementation((from, to) => {
        if (String(from) === s4.dir) {
          macAttempts += 1;
          throw errnoError('EBUSY');
        }
        return origRenameSync(from, to);
      });
      await runNativeSkillUninstall({ absolutePath: s4.dir }, {
        document: 'doc-4',
        check: () => undefined,
        confirm: async () => true,
        invoke: async (req) => {
          if (req.phase === 'prepare') return { token: token4 };
          if (req.phase === 'claim') return { path: s4.dir, identity: s4.identity, expiresAt: Date.now() + 30_000, parentIdentity };
          if (req.phase === 'begin') return { stageIdentity: stage4Id, expiresAt: Date.now() + 30_000 };
          return { success: false };
        },
        trashItem: async () => undefined,
      });
      expect(macAttempts).toBe(1);
      expect(fs.existsSync(s4.dir)).toBe(true);
    });
  });
});
