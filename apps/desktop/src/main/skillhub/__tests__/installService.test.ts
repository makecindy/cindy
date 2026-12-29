vi.mock('../../downloader/http', async () => {
  const { net } = await import('electron');
  return { requestResponse: (url: string, init: RequestInit) => net.fetch(url, init) };
});
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-install-service-test-'));
async function configureTestPaths(): Promise<void> {
  const { configureAppDataDir, configureUserDataDir } = await import('../../userDataPath');
  configureAppDataDir(path.join(TEST_ROOT, 'userData'));
  configureUserDataDir(path.join(TEST_ROOT, 'userData'));
}

function removeTestRoot(): void {
  fs.rmSync(TEST_ROOT, {
    recursive: true,
    force: true,
    maxRetries: process.platform === 'win32' ? 5 : 0,
    retryDelay: 20,
  });
}

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => path.join(TEST_ROOT, 'userData')),
  },
  shell: {
    trashItem: vi.fn(async (source: string) => {
      const trash = path.join(TEST_ROOT, 'trash', crypto.randomUUID());
      fs.mkdirSync(path.dirname(trash), { recursive: true });
      await fs.promises.rename(source, trash);
    }),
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
  getCurrentDataOwnerId: vi.fn(() => 'user-1'),
  getCurrentUserId: vi.fn(),
}));

vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: vi.fn(() => ({
    canUseCindyAccountServices: true,
    canUseCindyGateway: true,
    canUseDeviceLink: true,
    canUseSkillHubCloud: true,
    canUseCindyOAuthBroker: true,
    canUseCindyHeartbeat: true,
  })),
  requireAppCapability: vi.fn(),
}));

vi.mock('../../clientEndpointsService', () => ({
  getClientEndpoint: vi.fn(() => 'https://skillhub.test.invalid'),
}));

vi.mock('../../serverApiClient.desktop', () => ({
  serverApiFetch: vi.fn(),
}));

vi.mock('../registry', () => ({
  registryService: {
    addInstall: vi.fn(),
    getInstall: vi.fn(),
    readManifest: vi.fn(),
    listAllInstalls: vi.fn(),
    removeInstall: vi.fn(),
  },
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

function mockDownload(zipBuf: Uint8Array) {
  return new Response(Buffer.from(zipBuf), {
    headers: { 'content-length': String(zipBuf.byteLength) },
  });
}

function makeDirectoryLink(linkPath: string, targetPath: string) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  const linkTarget =
    process.platform === 'win32' ? targetPath : path.relative(path.dirname(linkPath), targetPath);
  fs.symlinkSync(linkTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

async function setupInstallDownload(skillName: string, zipBuf: Uint8Array) {
  const { net } = await import('electron');
  const { getCurrentUserId } = await import('../../authManager');
  const { serverApiFetch } = await import('../../serverApiClient.desktop');

  vi.mocked(getCurrentUserId).mockReturnValue('user-1');
  vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
    if (apiPath.includes('/download')) {
      return {
        url: `https://oss.example.com/${skillName}.zip`,
        expiresAt: '2030-01-01T00:00:00.000Z',
        fileHash: 'file-hash',
        fileSize: zipBuf.byteLength,
        zipSha256: sha256(zipBuf),
      };
    }
    if (apiPath.includes('/batch-detail')) {
      return { items: [{ slug: skillName, owner: { slug: 'owner' }, isMine: false }] };
    }
    throw new Error(`unexpected api path ${apiPath}`);
  });
  vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
}

describe('skillhub/installService', () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    await configureTestPaths();
    removeTestRoot();
    fs.mkdirSync(TEST_ROOT, { recursive: true });
    const { projectWorkingDirFromSkillPath } =
      await import('../../maker-host/shared-global-skills.js');
    vi.mocked(projectWorkingDirFromSkillPath).mockReturnValue(null);
    const { getAppCapabilities } = await import('../../appCapabilities.js');
    vi.mocked(getAppCapabilities).mockReturnValue({
      canUseCindyAccountServices: true,
      canUseCindyGateway: true,
      canUseDeviceLink: true,
      canUseSkillHubCloud: true,
      canUseCindyOAuthBroker: true,
      canUseCindyHeartbeat: true,
    });
  });

  afterAll(() => {
    removeTestRoot();
  });

  async function localFixture(name: string) {
    const source = path.join(TEST_ROOT, '.agents', 'skills', name);
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), 'fixture content');
    const { inspectLocalSkillTarget } = await import('../localSkillTarget');
    const { registryService } = await import('../registry');
    vi.mocked(registryService.getInstall).mockResolvedValue(null);
    vi.mocked(registryService.readManifest).mockResolvedValue(null);
    vi.mocked(registryService.listAllInstalls).mockResolvedValue([]);
    return { source, target: inspectLocalSkillTarget(source, [source])! };
  }

  it('trashes an unregistered scanned skill and clears its Cindy override', async () => {
    const { source, target } = await localFixture('unregistered');
    const { setCindySkillEnabled, isCindySkillEnabled } = await import('../activationPreferences');
    const { uninstall } = await import('../installService.desktop');
    await setCindySkillEnabled(source, false);
    expect(await uninstall(source, target)).toEqual({ success: true });
    expect(fs.existsSync(source)).toBe(false);
    expect(isCindySkillEnabled(source)).toBe(true);
  });

  it('keeps files intact when a remote approval expires after the uninstall leases are acquired', async () => {
    const { source, target } = await localFixture('remote-remove');
    const { uninstall } = await import('../installService.desktop');
    const { shell } = await import('electron');
    const beforeCommit = vi.fn(() => false);
    expect((await uninstall(source, target, () => true, beforeCommit)).success).toBe(false);
    expect(beforeCommit).toHaveBeenCalledOnce();
    expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe('fixture content');
    expect(shell.trashItem).not.toHaveBeenCalled();
  });

  it('keeps a discovered alias that failed verification in the uninstall receipt', async () => {
    const source = path.join(TEST_ROOT, '.agents', 'skills', 'busy-alias');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), 'fixture content');
    const alias = path.join(TEST_ROOT, '.claude', 'skills', 'nickname');
    makeDirectoryLink(alias, source);
    const { inspectLocalSkillTarget } = await import('../localSkillTarget');
    const native = fs.realpathSync.native;
    let injected = 0;
    const realpath = vi.spyOn(fs.realpathSync, 'native').mockImplementation(((...args: Parameters<typeof native>) => {
      if (args[0] === alias && !injected) {
        injected++;
        throw Object.assign(new Error('fixture read contention'), { code: 'EBUSY' });
      }
      return Reflect.apply(native, fs.realpathSync, args);
    }) as typeof native);
    let target;
    try { target = inspectLocalSkillTarget(source, [source, alias])!; } finally { realpath.mockRestore(); }
    expect(target.pendingAliases).toEqual([alias]);
    const { registryService } = await import('../registry');
    vi.mocked(registryService.getInstall).mockResolvedValue({
      origin: 'installed', version: '1', authorId: '', folderHash: 'hash', installedAt: 1, updatedAt: 1,
    });
    vi.mocked(registryService.readManifest).mockResolvedValue(null);
    vi.mocked(registryService.listAllInstalls).mockResolvedValue([]);
    vi.mocked(registryService.removeInstall).mockRejectedValueOnce(new Error('disk unavailable'));
    const { uninstall, retryUninstallCleanup } = await import('../installService.desktop');
    const result = await uninstall(source, target);
    expect(result.success).toBe(true);
    if (!result.success || !result.cleanupToken) throw new Error('expected cleanup receipt');
    const { readUninstallCleanup } = await import('../uninstallJournal');
    expect(readUninstallCleanup(result.cleanupToken, false)?.links.map((link) => link.path)).toContain(alias);
    expect(fs.lstatSync(alias, { throwIfNoEntry: false })).toBeUndefined();
    expect(await retryUninstallCleanup(result.cleanupToken, () => true)).toBe(true);
  });

  it('refuses to finish uninstall while a discovered alias is still unreadable', async () => {
    const source = path.join(TEST_ROOT, '.agents', 'skills', 'busy-alias-still');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), 'fixture content');
    const alias = path.join(TEST_ROOT, '.claude', 'skills', 'nickname-still');
    makeDirectoryLink(alias, source);
    const { inspectLocalSkillTarget } = await import('../localSkillTarget');
    const target = inspectLocalSkillTarget(source, [source, alias])!;
    const native = fs.realpathSync.native;
    const realpath = vi.spyOn(fs.realpathSync, 'native').mockImplementation(((...args: Parameters<typeof native>) => {
      if (args[0] === alias) throw Object.assign(new Error('fixture read contention'), { code: 'EBUSY' });
      return Reflect.apply(native, fs.realpathSync, args);
    }) as typeof native);
    try {
      const { registryService } = await import('../registry');
      vi.mocked(registryService.getInstall).mockResolvedValue(null);
      vi.mocked(registryService.readManifest).mockResolvedValue(null);
      vi.mocked(registryService.listAllInstalls).mockResolvedValue([]);
      const { uninstall } = await import('../installService.desktop');
      const { shell } = await import('electron');
      const result = await uninstall(source, target);
      expect(result.success).toBe(false);
      if (result.success) throw new Error('expected a retryable failure');
      expect(result.errorCode).toBe('WRITE_FAILED');
      expect(result.message).toContain('fixture read contention');
      expect(shell.trashItem).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe('fixture content');
      expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
    } finally { realpath.mockRestore(); }
  });

  it('checks the remote instance after extraction and preserves the old version when confirmation is stale', async () => {
    const { source } = await localFixture('remote-update');
    await setupInstallDownload('remote-update', await makeZip({ 'SKILL.md': 'new content' }));
    const { getCurrentDataOwnerId } = await import('../../authManager');
    vi.mocked(getCurrentDataOwnerId).mockReturnValue('owner');
    const { install } = await import('../installService.desktop');
    const { registryService } = await import('../registry');
    const beforeCommit = vi.fn(async () => false);
    const result = await install({ name: 'remote-update', installPath: source, version: '2.0.0', force: true }, () => {}, { current: () => true, beforeCommit });
    expect(result).toMatchObject({ success: false, errorCode: 'CANCELLED' });
    expect(beforeCommit).toHaveBeenCalledOnce();
    expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe('fixture content');
    expect(registryService.addInstall).not.toHaveBeenCalled();
  });

  it('serializes an in-flight scanner repair before uninstall snapshots and removes its completed link', async () => {
    const { source, target } = await localFixture('scanner-race');
    const { registryService } = await import('../registry');
    const { reconcileScannedInstall } = await import('../registryReconciliation');
    const { uninstall } = await import('../installService.desktop');
    const { shell } = await import('electron');
    const entry = {
      version: '1.0.0',
      catalogScope: 'market',
    } as import('../registry').StoredInstall;
    let entered!: () => void;
    const checking = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => {
      resume = resolve;
    });
    vi.mocked(registryService.getInstall).mockImplementationOnce(async () => {
      entered();
      await waiting;
      return entry;
    });
    const repair = reconcileScannedInstall(
      { skillName: 'scanner-race', installPath: source, entry },
      false,
    );
    await checking;
    try {
      expect((await uninstall(source, target)).success).toBe(false);
      expect(shell.trashItem).not.toHaveBeenCalled();
    } finally {
      resume();
      await repair;
    }
    const link = path.join(TEST_ROOT, '.claude', 'skills', 'scanner-race');
    expect(fs.existsSync(link)).toBe(true);
    expect(await uninstall(source, target)).toEqual({ success: true });
    expect(fs.existsSync(source)).toBe(false);
    expect(() => fs.lstatSync(link)).toThrow();
    expect(shell.trashItem).toHaveBeenCalledTimes(1);
  });

  it('preserves files, registry and disabled state when system trash fails', async () => {
    const { source, target } = await localFixture('trash-failure');
    const { shell } = await import('electron');
    const { registryService } = await import('../registry');
    const { setCindySkillEnabled, isCindySkillEnabled } = await import('../activationPreferences');
    const { uninstall } = await import('../installService.desktop');
    await setCindySkillEnabled(source, false);
    vi.mocked(shell.trashItem).mockRejectedValueOnce(new Error('trash unavailable'));
    expect((await uninstall(source, target)).success).toBe(false);
    expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe('fixture content');
    expect(registryService.removeInstall).not.toHaveBeenCalled();
    expect(isCindySkillEnabled(source)).toBe(false);
  });

  it.each(['ordinary', 'skill-shaped'])(
    'removes only an external import link and leaves its source untouched (%s)',
    async (layout) => {
      const source =
        layout === 'ordinary'
          ? path.join(TEST_ROOT, 'external', 'shared')
          : path.join(TEST_ROOT, 'checkout', '.agents', 'skills', 'shared');
      const alias = path.join(TEST_ROOT, '.agents', 'skills', 'shared');
      fs.mkdirSync(source, { recursive: true });
      fs.writeFileSync(path.join(source, 'SKILL.md'), 'external content');
      makeDirectoryLink(alias, source);
      const { inspectLocalSkillTarget } = await import('../localSkillTarget');
      const { registryService } = await import('../registry');
      vi.mocked(registryService.getInstall).mockResolvedValue(null);
      vi.mocked(registryService.readManifest).mockResolvedValue(null);
      vi.mocked(registryService.listAllInstalls).mockResolvedValue([]);
      const { uninstall } = await import('../installService.desktop');
      const { shell } = await import('electron');
      const target = inspectLocalSkillTarget(source, [alias])!;
      expect(target.linkOnly).toBe(true);
      expect(await uninstall(source, target)).toEqual({ success: true });
      expect(shell.trashItem).toHaveBeenCalledWith(alias);
      expect(fs.existsSync(alias)).toBe(false);
      expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe('external content');
    },
  );

  it.each(['complete', 'retry'])(
    'preserves shared disabled state after removing one external scope (%s)',
    async (outcome) => {
      const source = path.join(TEST_ROOT, 'external', 'shared');
      const alias = path.join(TEST_ROOT, '.agents', 'skills', 'global-import');
      const otherAlias = path.join(TEST_ROOT, 'project', '.agents', 'skills', 'project-import');
      fs.mkdirSync(source, { recursive: true });
      fs.writeFileSync(path.join(source, 'SKILL.md'), 'external content');
      for (const entry of [alias, otherAlias]) makeDirectoryLink(entry, source);
      const { inspectLocalSkillTarget } = await import('../localSkillTarget');
      const target = inspectLocalSkillTarget(source, [alias])!;
      const { registryService } = await import('../registry');
      vi.mocked(registryService.getInstall).mockResolvedValue(null);
      vi.mocked(registryService.readManifest).mockResolvedValue(null);
      vi.mocked(registryService.listAllInstalls).mockResolvedValue([]);
      const { setCindySkillEnabled, isCindySkillEnabled } =
        await import('../activationPreferences');
      await setCindySkillEnabled(source, false);
      const { shell } = await import('electron');
      let cleanupBlocked = false;
      vi.mocked(shell.trashItem).mockImplementationOnce(async (entry) => {
        await fs.promises.rename(entry, path.join(TEST_ROOT, 'removed-import'));
        cleanupBlocked = outcome === 'retry';
      });
      const { uninstall, retryUninstallCleanup } = await import('../installService.desktop');
      const result = await uninstall(source, target, () => !cleanupBlocked);
      expect(result).toMatchObject({ success: true });
      if (outcome === 'retry') {
        expect(result).toHaveProperty('cleanupToken');
        if (result.success && result.cleanupToken) {
          expect(await retryUninstallCleanup(result.cleanupToken, () => true)).toBe(true);
        }
      }
      expect(fs.lstatSync(alias, { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.readFileSync(path.join(otherAlias, 'SKILL.md'), 'utf8')).toBe('external content');
      expect(isCindySkillEnabled(otherAlias)).toBe(false);
    },
  );

  it('cleans cross-scope aliases after physical removal and preserves a retargeted link', async () => {
    const { source } = await localFixture('foo');
    const globalAlias = path.join(TEST_ROOT, 'home', '.agents', 'skills', 'global-alias');
    const projectAlias = path.join(TEST_ROOT, 'project', '.agents', 'skills', 'project-alias');
    const replacedAlias = path.join(TEST_ROOT, 'other', '.agents', 'skills', 'replaced-alias');
    for (const alias of [globalAlias, projectAlias, replacedAlias])
      makeDirectoryLink(alias, source);
    const { inspectLocalSkillTarget } = await import('../localSkillTarget');
    const target = inspectLocalSkillTarget(source, [
      source,
      globalAlias,
      projectAlias,
      replacedAlias,
    ])!;
    const otherSource = path.join(TEST_ROOT, 'unrelated');
    fs.mkdirSync(otherSource);
    fs.unlinkSync(replacedAlias);
    makeDirectoryLink(replacedAlias, otherSource);
    const { uninstall } = await import('../installService.desktop');
    expect(await uninstall(source, target)).toEqual({ success: true });
    for (const alias of [globalAlias, projectAlias]) {
      expect(fs.lstatSync(alias, { throwIfNoEntry: false })).toBeUndefined();
      fs.mkdirSync(alias);
    }
    expect(fs.realpathSync.native(replacedAlias)).toBe(fs.realpathSync.native(otherSource));
  });

  it('rejects a source replaced while registry inspection is pending', async () => {
    const { source, target } = await localFixture('replaced');
    const { registryService } = await import('../registry');
    vi.mocked(registryService.getInstall).mockImplementationOnce(async () => {
      fs.renameSync(source, source + '-old');
      fs.mkdirSync(source);
      fs.writeFileSync(path.join(source, 'SKILL.md'), 'replacement');
      return null;
    });
    const { uninstall } = await import('../installService.desktop');
    const { shell } = await import('electron');
    expect((await uninstall(source, target)).success).toBe(false);
    expect(shell.trashItem).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe('replacement');
  });

  it('retries metadata cleanup without trashing a second time', async () => {
    const { source, target } = await localFixture('cleanup-retry');
    const { registryService } = await import('../registry');
    vi.mocked(registryService.getInstall).mockResolvedValue({
      origin: 'imported',
      version: '1',
      authorId: '',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
    });
    vi.mocked(registryService.removeInstall)
      .mockRejectedValueOnce(new Error('disk unavailable'))
      .mockResolvedValue(undefined);
    const { uninstall, retryUninstallCleanup } = await import('../installService.desktop');
    const { shell } = await import('electron');
    const result = await uninstall(source, target);
    expect(result.success).toBe(true);
    if (!result.success) throw new Error('uninstall failed');
    expect(result.cleanupToken).toBeTruthy();
    expect(await retryUninstallCleanup(result.cleanupToken!, () => true)).toBe(true);
    expect(shell.trashItem).toHaveBeenCalledTimes(1);
    expect(registryService.removeInstall).toHaveBeenCalledTimes(2);
  });

  it('leaves a restored installation untouched when retrying cleanup', async () => {
    const { source, target } = await localFixture('cleanup-restored');
    const { registryService } = await import('../registry');
    vi.mocked(registryService.getInstall).mockResolvedValue({
      origin: 'imported',
      version: '1',
      authorId: '',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
    });
    vi.mocked(registryService.removeInstall).mockRejectedValueOnce(new Error('disk unavailable'));
    const { uninstall, retryUninstallCleanup } = await import('../installService.desktop');
    const result = await uninstall(source, target);
    if (!result.success || !result.cleanupToken) throw new Error('expected retry receipt');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'SKILL.md'), 'restored');
    expect(await retryUninstallCleanup(result.cleanupToken, () => true)).toBe(true);
    expect(registryService.removeInstall).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe('restored');
  });

  it('recovers a receipt after restart while retaining every alias barrier', async () => {
    const { source, target } = await localFixture('cleanup-restarted');
    const { registryService } = await import('../registry');
    vi.mocked(registryService.getInstall).mockResolvedValue({
      origin: 'imported',
      version: '1',
      authorId: '',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
    });
    vi.mocked(registryService.removeInstall).mockRejectedValueOnce(new Error('disk unavailable'));
    const { uninstall } = await import('../installService.desktop');
    const { shell } = await import('electron');
    const result = await uninstall(source, target);
    if (!result.success || !result.cleanupToken) throw new Error('expected receipt');
    vi.resetModules();
    await configureTestPaths();
    const { retryUninstallCleanup, listPendingUninstallCleanups } =
      await import('../installService.desktop');
    const { acquireSharedSkillMutationLease } = await import('../sharedMutationLease');
    expect(listPendingUninstallCleanups()).toEqual([
      { token: result.cleanupToken, name: 'cleanup-restarted' },
    ]);
    expect(await acquireSharedSkillMutationLease(['cleanup-restarted'])).toBeNull();
    expect(await retryUninstallCleanup(result.cleanupToken, () => true)).toBe(true);
    expect(listPendingUninstallCleanups()).toEqual([]);
    const next = await acquireSharedSkillMutationLease(['cleanup-restarted']);
    expect(next).not.toBeNull();
    await next!();
    expect(shell.trashItem).toHaveBeenCalledOnce();
  });

  it.each(['retry-then-install', 'external-replacement'] as const)(
    'finishes old imported aliases without losing the source (%s)',
    async (scenario) => {
      const source = path.join(TEST_ROOT, 'external', 'old-source');
      const alias = path.join(TEST_ROOT, '.agents', 'skills', 'reinstalled-alias');
      const compatibilityAlias = path.join(TEST_ROOT, '.claude', 'skills', 'different-alias');
      fs.mkdirSync(source, { recursive: true });
      fs.writeFileSync(path.join(source, 'SKILL.md'), 'old external skill');
      for (const entry of [alias, compatibilityAlias]) makeDirectoryLink(entry, source);
      const { inspectLocalSkillTarget } = await import('../localSkillTarget');
      const { registryService } = await import('../registry');
      vi.mocked(registryService.listAllInstalls).mockResolvedValue([]);
      const target = inspectLocalSkillTarget(source, [alias, compatibilityAlias])!;
      expect(target.linkOnly).toBe(true);
      const originalUnlink = fs.unlinkSync;
      const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation((entry) => {
        if (entry === compatibilityAlias)
          throw Object.assign(new Error('fixture link is busy'), { code: 'EPERM' });
        return originalUnlink(entry);
      });
      const { uninstall, install } = await import('../installService.desktop');
      const { shell } = await import('electron');
      let result: Awaited<ReturnType<typeof uninstall>>;
      try {
        result = await uninstall(source, target);
      } finally {
        unlink.mockRestore();
      }
      if (!result.success || !result.cleanupToken) throw new Error('expected unfinished cleanup');
      vi.resetModules();
      await configureTestPaths();
      const { acquireSharedSkillMutationLease } = await import('../sharedMutationLease');
      for (const name of ['old-source', 'reinstalled-alias', 'different-alias']) {
        expect(await acquireSharedSkillMutationLease([name])).toBeNull();
      }
      const unrelated = await acquireSharedSkillMutationLease(['unrelated-skill']);
      expect(unrelated).not.toBeNull();
      await unrelated!();
      const zip = await makeZip({ 'SKILL.md': 'new installed skill' });
      await setupInstallDownload('reinstalled-alias', zip);
      const params = { name: 'reinstalled-alias', installPath: alias, version: '1.0.0' };
      expect((await install(params, () => {})).success).toBe(false);
      if (scenario === 'external-replacement') {
        fs.mkdirSync(alias);
        fs.writeFileSync(path.join(alias, 'SKILL.md'), 'new installed skill');
      }
      const { retryUninstallCleanup } = await import('../installService.desktop');
      expect(await retryUninstallCleanup(result.cleanupToken, () => true)).toBe(true);
      expect(fs.lstatSync(compatibilityAlias, { throwIfNoEntry: false })).toBeUndefined();
      if (scenario === 'retry-then-install')
        expect((await install(params, () => {})).success).toBe(true);
      expect(fs.readFileSync(path.join(alias, 'SKILL.md'), 'utf8')).toBe('new installed skill');
      expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe('old external skill');
      expect(shell.trashItem).toHaveBeenCalledOnce();
    },
  );

  it('preserves restored source links and newer disabled intent during delayed cleanup', async () => {
    const { source } = await localFixture('restored-source');
    const alias = path.join(TEST_ROOT, '.claude', 'skills', 'restored-alias');
    makeDirectoryLink(alias, source);
    const { inspectLocalSkillTarget } = await import('../localSkillTarget');
    const target = inspectLocalSkillTarget(source, [source, alias])!;
    const prefs = await import('../activationPreferences');
    await prefs.setCindySkillEnabled(source, false);
    const originalUnlink = fs.unlinkSync;
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation((entry) => {
      if (entry === alias) throw Object.assign(new Error('busy'), { code: 'EPERM' });
      return originalUnlink(entry);
    });
    const { uninstall, retryUninstallCleanup } = await import('../installService.desktop');
    let result: Awaited<ReturnType<typeof uninstall>>;
    try {
      result = await uninstall(source, target);
    } finally {
      unlink.mockRestore();
    }
    if (!result.success || !result.cleanupToken) throw new Error('expected receipt');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'SKILL.md'), 'restored source');
    await prefs.setCindySkillEnabled(source, true);
    await prefs.setCindySkillEnabled(source, false);
    expect(await retryUninstallCleanup(result.cleanupToken, () => true)).toBe(true);
    expect(fs.readFileSync(path.join(alias, 'SKILL.md'), 'utf8')).toBe('restored source');
    expect(prefs.isCindySkillEnabled(source)).toBe(false);
  });

  it.each(['before-trash', 'after-trash', 'barrier-release'] as const)(
    'recovers interrupted persistence without replaying trash (%s)',
    async (failure) => {
      const { source, target } = await localFixture('persistence-failure');
      const { shell } = await import('electron');
      const journal = await import('../uninstallJournal');
      const realWrite = journal.writeUninstallCleanup;
      const write = vi.spyOn(journal, 'writeUninstallCleanup').mockImplementation((record) => {
        if (
          failure === 'before-trash' ||
          (failure === 'after-trash' && record.phase !== 'prepared')
        )
          throw new Error('disk full');
        realWrite(record);
      });
      const originalUnlink = fs.unlinkSync;
      const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation((entry) => {
        if (
          failure === 'barrier-release' &&
          String(entry).includes('shared-skill-mutation-locks') &&
          String(entry).endsWith('.json')
        ) {
          throw Object.assign(new Error('busy'), { code: 'EPERM' });
        }
        return originalUnlink(entry);
      });
      const { uninstall } = await import('../installService.desktop');
      let result: Awaited<ReturnType<typeof uninstall>>;
      try {
        result = await uninstall(source, target);
      } finally {
        write.mockRestore();
        unlink.mockRestore();
      }
      if (failure === 'before-trash') {
        expect(result.success).toBe(false);
        expect(shell.trashItem).not.toHaveBeenCalled();
        expect(fs.existsSync(source)).toBe(true);
        return;
      }
      if (!result.success || !result.cleanupToken) throw new Error('expected durable receipt');
      vi.resetModules();
      await configureTestPaths();
      const { retryUninstallCleanup } = await import('../installService.desktop');
      const { acquireSharedSkillMutationLease } = await import('../sharedMutationLease');
      expect(await acquireSharedSkillMutationLease(['persistence-failure'])).toBeNull();
      expect(await retryUninstallCleanup(result.cleanupToken, () => true)).toBe(true);
      expect(shell.trashItem).toHaveBeenCalledOnce();
      expect(fs.existsSync(source)).toBe(false);
    },
  );

  it('retries only finalization after completed journal deletion fails', async () => {
    const { source, target } = await localFixture('completed-receipt');
    const { registryService } = await import('../registry');
    vi.mocked(registryService.getInstall).mockResolvedValue({
      origin: 'imported',
      version: '1',
      authorId: '',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
    });
    const originalUnlink = fs.unlinkSync;
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation((entry) => {
      if (String(entry).includes('uninstall-cleanups') && String(entry).endsWith('.json')) {
        throw Object.assign(new Error('busy journal'), { code: 'EPERM' });
      }
      return originalUnlink(entry);
    });
    const { uninstall, retryUninstallCleanup } = await import('../installService.desktop');
    let result: Awaited<ReturnType<typeof uninstall>>;
    try {
      result = await uninstall(source, target);
    } finally {
      unlink.mockRestore();
    }
    if (!result.success || !result.cleanupToken) throw new Error('expected receipt');
    const { readUninstallCleanup } = await import('../uninstallJournal');
    expect(readUninstallCleanup(result.cleanupToken)?.phase).toBe('completed');
    expect(registryService.removeInstall).toHaveBeenCalledOnce();
    const { acquireSharedSkillMutationLease } = await import('../sharedMutationLease');
    const next = await acquireSharedSkillMutationLease(['completed-receipt']);
    expect(next).not.toBeNull();
    await next!();
    expect(await retryUninstallCleanup(result.cleanupToken, () => true)).toBe(true);
    expect(registryService.removeInstall).toHaveBeenCalledOnce();
  });

  it('keeps the receipt and barrier when a retry cannot inspect the source', async () => {
    const { source, target } = await localFixture('unreadable-source');
    const { registryService } = await import('../registry');
    vi.mocked(registryService.getInstall).mockResolvedValue({
      origin: 'imported',
      version: '1',
      authorId: '',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
    });
    vi.mocked(registryService.removeInstall).mockRejectedValueOnce(new Error('busy registry'));
    const { uninstall, retryUninstallCleanup, listPendingUninstallCleanups } =
      await import('../installService.desktop');
    const result = await uninstall(source, target);
    if (!result.success || !result.cleanupToken) throw new Error('expected receipt');
    const originalStat = fs.lstatSync;
    const stat = vi.spyOn(fs, 'lstatSync').mockImplementation((...args) => {
      if (String(args[0]) === target.sourcePath)
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return originalStat(...args);
    });
    try {
      expect(await retryUninstallCleanup(result.cleanupToken, () => true)).toBe(false);
    } finally {
      stat.mockRestore();
    }
    expect(listPendingUninstallCleanups()).toHaveLength(1);
    const { acquireSharedSkillMutationLease } = await import('../sharedMutationLease');
    expect(await acquireSharedSkillMutationLease(['unreadable-source'])).toBeNull();
    expect(await retryUninstallCleanup(result.cleanupToken, () => true)).toBe(true);
  });

  it('retains cleanup across owner changes and refuses to run it as another owner', async () => {
    const { source, target } = await localFixture('owner-cleanup');
    const { shell } = await import('electron');
    const { getCurrentDataOwnerId } = await import('../../authManager');
    vi.mocked(shell.trashItem).mockImplementationOnce(async (entry) => {
      await fs.promises.rename(entry, source + '-trash');
      vi.mocked(getCurrentDataOwnerId).mockReturnValue('other-owner');
    });
    const { uninstall, retryUninstallCleanup, listPendingUninstallCleanups } =
      await import('../installService.desktop');
    const result = await uninstall(source, target);
    if (!result.success || !result.cleanupToken) throw new Error('expected durable receipt');
    expect(listPendingUninstallCleanups()).toEqual([]);
    expect(await retryUninstallCleanup(result.cleanupToken, () => true)).toBe(false);
    vi.mocked(getCurrentDataOwnerId).mockReturnValue('user-1');
    expect(listPendingUninstallCleanups()).toHaveLength(1);
    expect(await retryUninstallCleanup(result.cleanupToken, () => true)).toBe(true);
    expect(shell.trashItem).toHaveBeenCalledOnce();
  });

  it('recovers provable legacy and precise receipts but retains ambiguous identities after restart', async () => {
    const journal = await import('../uninstallJournal');
    const prefs = await import('../autoSyncPreferences');
    const { acquireSharedSkillMutationLease } = await import('../sharedMutationLease');
    const statSync = fs.statSync;
    const lstatSync = fs.lstatSync;
    const physicalRoot = path.join(TEST_ROOT, 'recovery-physical');
    const recoveryRoot = path.join(TEST_ROOT, 'recovery-alias');
    fs.mkdirSync(physicalRoot);
    makeDirectoryLink(recoveryRoot, physicalRoot);
    const canonicalRoot = fs.realpathSync.native(physicalRoot);
    const ids = new Map<string, bigint>();
    const devices = new Map<string, bigint>();
    const times = new Map<string, { ns: bigint; ms: number }>();
    let beforeFollow: ((file: string) => void) | undefined;
    const entryKey = (file: string) =>
      path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
    const wrap = (read: typeof fs.statSync, follow: boolean) =>
      ((file, options) => {
        const value = read(file, options as { bigint: true });
        const input = String(file);
        if (follow) beforeFollow?.(input);
        if (
          !input.startsWith(recoveryRoot + path.sep) &&
          !input.startsWith(canonicalRoot + path.sep)
        ) return value;
        const key = follow ? fs.realpathSync.native(file) : entryKey(String(file));
        const id = ids.get(key);
        if (id === undefined) return value;
        const dev = devices.get(key) ?? 17n;
        const time = times.get(key);
        return Object.assign(Object.create(Object.getPrototypeOf(value)), value, {
          dev: typeof value.ino === 'bigint' ? dev : Number(dev),
          ino: typeof value.ino === 'bigint' ? id : Number(id),
          ...(time && (typeof value.ino === 'bigint'
            ? { birthtimeNs: time.ns, birthtimeMs: time.ns / 1_000_000n }
            : { birthtimeMs: time.ms })),
        });
      }) as typeof fs.statSync;
    const stat = vi.spyOn(fs, 'statSync').mockImplementation(wrap(statSync, true));
    const lstat = vi.spyOn(fs, 'lstatSync').mockImplementation(wrap(lstatSync, false));
    const cases: Array<{
      token: string;
      name: string;
      source: string;
      operation: string;
      link: string;
      phase: string;
      pending: boolean;
      replacement?: string;
    }> = [];
    try {
      for (const [precision, phase] of [
        ['legacy-safe', 'prepared-live'],
        ['legacy-negative', 'prepared-removed'],
        ['legacy-safe', 'removed'],
        ['legacy-safe', 'completed'],
        ['legacy-safe', 'removed-replaced-link'],
        ['legacy-safe', 'removed-replaced-source'],
        ['source', 'prepared-live'],
        ['source-negative', 'removed'],
        ['operation', 'prepared-live'],
        ['operation-negative', 'prepared-removed'],
        ['link', 'removed'],
        ['link-negative', 'prepared-removed'],
        ['link', 'completed'],
        ['source-birthtime', 'removed-replaced-source'],
        ['source-inode', 'removed-replaced-source'],
        ['operation-dev', 'prepared-replaced-operation'],
        ['link-type', 'removed-replaced-link'],
        ['link-target', 'removed-retargeted-link'],
        ['link-target-negative', 'removed-retargeted-link'],
        ['operation-target', 'prepared-retargeted-operation'],
        ['operation-target-negative', 'prepared-retargeted-operation'],
        ['precise', 'prepared-live'],
        ['precise-negative', 'prepared-removed'],
        ['precise', 'removed'],
        ['precise-negative', 'completed'],
        ['precise', 'removed-replaced-link'],
        ['precise-negative', 'removed-replaced-link'],
        ['precise', 'removed-replaced-source'],
        ['precise-negative', 'removed-replaced-source'],
        ['deferred', 'prepared-live'],
        ['deferred', 'prepared-removed'],
        ['deferred', 'prepared-replaced-operation'],
        ['deferred', 'removed'],
        ['deferred', 'removed-replaced-source'],
        ['deferred', 'completed'],
      ] as const) {
        const name = `${precision}-${phase}`;
        const source = path.join(recoveryRoot, 'external', name);
        const operation = path.join(recoveryRoot, '.agents', 'skills', name);
        const link = path.join(recoveryRoot, '.claude', 'skills', name);
        fs.mkdirSync(source, { recursive: true });
        fs.writeFileSync(path.join(source, 'SKILL.md'), name);
        makeDirectoryLink(operation, source);
        makeDirectoryLink(link, source);
        const deferred = precision === 'deferred';
        const precise = precision.startsWith('precise') || deferred;
        const sign = precision.endsWith('negative') ? -1n : 1n;
        const evidence = precision.split('-')[1];
        const disproved = ['birthtime', 'inode', 'dev', 'type', 'target'].includes(evidence);
        for (const [role, file] of [
          ['source', source],
          ['operation', operation],
          ['link', link],
        ]) {
          ids.set(
            entryKey(file),
            sign * (precise || precision.split('-')[0] === role ? 2n ** 63n + 1n : 123n),
          );
        }
        const identity = (file: string, follow = false) => {
          if (precise) return journal.fileIdentity(file, follow)!;
          const s = follow ? fs.statSync(file) : fs.lstatSync(file);
          return JSON.stringify([s.dev, s.ino, s.birthtimeMs, s.isSymbolicLink()]);
        };
        const token = crypto.randomUUID();
        const originalTimes = new Map([source, operation, link].map((file) => [
          entryKey(file),
          { ns: fs.lstatSync(file, { bigint: true }).birthtimeNs, ms: fs.lstatSync(file).birthtimeMs },
        ]));
        journal.writeUninstallCleanup({
          version: precise ? 2 : 1,
          token,
          ownerId: 'user-1',
          phase: phase.startsWith('prepared')
            ? 'prepared'
            : phase.startsWith('removed')
              ? 'removed'
              : 'completed',
          lockNames: [name],
          skillName: name,
          resolved: source,
          sourceIdentity: identity(source, true),
          operationPath: operation,
          operationIdentity: identity(operation),
          linkOnly: true,
          registryMatch: null,
          links: [
            ...(precision.startsWith('operation-target')
              ? [{ path: operation, value: fs.readlinkSync(operation), identity: identity(operation) }]
              : []),
            { path: link, value: fs.readlinkSync(link), identity: identity(link) },
          ],
          activation: null,
          undoIgnore: true,
          ...(deferred ? { deferIgnore: true as const } : {}),
          cloudUserId: 'user-1',
        });
        if (!deferred || phase === 'completed') await prefs.ignoreAutoSyncSkill(name, 'user-1');
        const lease = (await acquireSharedSkillMutationLease([name]))!;
        lease.retainUntilComplete(token);
        await lease();
        if (phase !== 'prepared-live') fs.renameSync(operation, operation + '-trash');
        if (phase === 'prepared-replaced-operation') {
          makeDirectoryLink(operation, source);
          devices.set(entryKey(operation), 18n);
          times.set(entryKey(operation), originalTimes.get(entryKey(operation))!);
        }
        if (phase === 'removed-replaced-link') {
          fs.unlinkSync(link);
          if (evidence === 'type') {
            fs.mkdirSync(link);
            fs.writeFileSync(path.join(link, 'replacement.txt'), name);
          } else makeDirectoryLink(link, source);
          ids.set(entryKey(link), ids.get(entryKey(link))! + sign);
          if (evidence === 'type') times.set(entryKey(link), originalTimes.get(entryKey(link))!);
        }
        if (phase === 'removed-replaced-source') {
          fs.renameSync(source, source + '-old');
          fs.mkdirSync(source);
          fs.writeFileSync(path.join(source, 'SKILL.md'), name);
          ids.set(entryKey(source), ids.get(entryKey(source))! + sign * (evidence === 'inode' ? 8192n : 1n));
          if (disproved) {
            const time = originalTimes.get(entryKey(source))!;
            const offset = evidence === 'birthtime' ? 1 : 0;
            times.set(entryKey(source), { ns: time.ns + BigInt(offset) * 1_000_000n, ms: time.ms + offset });
          }
        }
        let replacement: string | undefined;
        if (evidence === 'target') {
          replacement = source + '-replacement';
          fs.mkdirSync(replacement);
          fs.writeFileSync(path.join(replacement, 'SKILL.md'), name);
          const entry = phase === 'removed-retargeted-link' ? link : operation;
          if (entry === link) fs.renameSync(link, link + '-old');
          makeDirectoryLink(entry, replacement);
          ids.set(entryKey(entry), ids.get(entryKey(entry))! + sign);
          times.set(entryKey(entry), originalTimes.get(entryKey(entry))!);
        }
        const ambiguous = ['source', 'operation', 'link'].includes(precision.split('-')[0]);
        const pending =
          phase !== 'completed' &&
          ambiguous &&
          !disproved &&
          (precision.split('-')[0] !== 'operation' || phase === 'prepared-live');
        cases.push({ token, name, source, operation, link, phase, pending, replacement });
      }
      // reset-modules: verify receipt/lease recovery from disk, not warm module state.
      vi.resetModules();
      await configureTestPaths();
      const restarted = await import('../installService.desktop');
      const disk = await import('../uninstallJournal');
      const locks = await import('../sharedMutationLease');
      const ignored = await import('../autoSyncPreferences');
      const { shell } = await import('electron');
      for (const row of cases) {
        expect(disk.readUninstallCleanup(row.token), row.name).not.toBeNull();
        if (row.replacement) {
          const entry = row.phase === 'removed-retargeted-link' ? row.link : row.operation;
          const readlink = fs.readlinkSync;
          const denied = vi.spyOn(fs, 'readlinkSync').mockImplementation((...args) => {
            if (String(args[0]) === entry)
              throw Object.assign(new Error('link target unavailable'), { code: 'EACCES' });
            return readlink(...args);
          });
          try {
            expect(await restarted.retryUninstallCleanup(row.token, () => true)).toBe(false);
            expect(disk.readUninstallCleanup(row.token)).not.toBeNull();
            expect(await locks.acquireSharedSkillMutationLease([row.name])).toBeNull();
          } finally {
            denied.mockRestore();
          }
        }
        if (row.name === 'operation-target-prepared-retargeted-operation') {
          beforeFollow = (file) => {
            if (file !== row.link) return;
            beforeFollow = undefined;
            fs.unlinkSync(row.operation);
            makeDirectoryLink(row.operation, row.source);
          };
          try {
            expect(await restarted.retryUninstallCleanup(row.token, () => true)).toBe(false);
            expect(disk.readUninstallCleanup(row.token)).not.toBeNull();
            expect(fs.existsSync(row.link)).toBe(true);
            expect(await locks.acquireSharedSkillMutationLease([row.name])).toBeNull();
          } finally {
            beforeFollow = undefined;
            fs.unlinkSync(row.operation);
            makeDirectoryLink(row.operation, row.replacement!);
          }
        }
        if (row.name === 'deferred-removed') {
          const failIgnore = vi.spyOn(ignored, 'ignoreAutoSyncSkill').mockRejectedValueOnce(new Error('preference write unavailable'));
          expect(await restarted.retryUninstallCleanup(row.token, () => true)).toBe(false);
          expect(disk.readUninstallCleanup(row.token)?.phase).toBe('removed');
          expect(await locks.acquireSharedSkillMutationLease([row.name])).toBeNull();
          expect(await ignored.listIgnoredAutoSyncSkills('user-1')).not.toContain(row.name);
          failIgnore.mockRestore();
        }
        expect(await restarted.retryUninstallCleanup(row.token, () => true), row.name).toBe(
          !row.pending,
        );
        expect(disk.readUninstallCleanup(row.token) !== null, row.name).toBe(row.pending);
        expect(fs.readFileSync(path.join(row.source, 'SKILL.md'), 'utf8')).toBe(row.name);
        if (row.replacement) {
          const entry = row.phase === 'removed-retargeted-link' ? row.link : row.operation;
          expect(fs.realpathSync.native(entry)).toBe(fs.realpathSync.native(row.replacement));
          expect(fs.readFileSync(path.join(row.replacement, 'SKILL.md'), 'utf8')).toBe(row.name);
        }
        if (row.name.startsWith('link-type'))
          expect(fs.readFileSync(path.join(row.link, 'replacement.txt'), 'utf8')).toBe(row.name);
        if (row.phase === 'prepared-replaced-operation')
          expect(fs.readlinkSync(row.operation)).toBe(fs.readlinkSync(row.operation + '-trash'));
        expect(fs.existsSync(row.link), row.name).toBe(
          row.pending ||
            row.phase === 'prepared-live' ||
            row.phase === 'completed' ||
            row.name === 'deferred-prepared-replaced-operation' ||
            row.phase === 'removed-retargeted-link' ||
            row.phase.startsWith('removed-replaced'),
        );
        expect((await ignored.listIgnoredAutoSyncSkills('user-1')).has(row.name), row.name).toBe(
          row.name.startsWith('deferred-')
            ? row.phase !== 'prepared-live' && row.phase !== 'prepared-replaced-operation'
            : row.pending || row.phase !== 'prepared-live',
        );
        const next = await locks.acquireSharedSkillMutationLease([row.name]);
        expect(next === null, row.name).toBe(row.pending);
        await next?.();
      }
      expect(shell.trashItem).not.toHaveBeenCalled();
    } finally {
      stat.mockRestore();
      lstat.mockRestore();
    }
  });

  it.each([
    { userId: 'user-1', rollbackFails: false, wasIgnored: false, journalWritesFail: false },
    { userId: null, rollbackFails: true, wasIgnored: false, journalWritesFail: false },
    { userId: 'user-1', rollbackFails: false, wasIgnored: true, journalWritesFail: false },
    { userId: 'user-1', rollbackFails: false, wasIgnored: false, journalWritesFail: true },
    { userId: null, rollbackFails: true, wasIgnored: false, journalWritesFail: true },
  ])('rejects a changed durable identity without leaking an opt-out ($userId/$rollbackFails/$wasIgnored/$journalWritesFail)', async ({ userId, rollbackFails, wasIgnored, journalWritesFail }) => {
    const { source } = await localFixture('prepared-replacement');
    const { registryService } = await import('../registry');
    const { getCurrentUserId } = await import('../../authManager');
    vi.mocked(getCurrentUserId).mockReturnValue(userId);
    vi.mocked(registryService.getInstall).mockResolvedValue({
      origin: 'installed',
      autoSynced: true,
    } as import('../registry').StoredInstall);
    const journal = await import('../uninstallJournal');
    const prefs = await import('../autoSyncPreferences');
    if (wasIgnored) await prefs.ignoreAutoSyncSkill('prepared-replacement', userId ?? undefined);
    const rollback = vi.spyOn(prefs, 'clearIgnoredAutoSyncSkill');
    if (rollbackFails) rollback.mockRejectedValueOnce(new Error('preference write unavailable'));
    const write = journal.writeUninstallCleanup;
    let preparedWritten = false;
    const change = vi.spyOn(journal, 'writeUninstallCleanup').mockImplementation((receipt) => {
      if (journalWritesFail && preparedWritten) throw new Error('journal storage unavailable');
      write(receipt);
      if (!preparedWritten && receipt.phase === 'prepared') {
        preparedWritten = true;
        const stored = journal.readUninstallCleanup(receipt.token)!;
        const exact = fs.lstatSync(source, { bigint: true });
        expect(stored.version).toBe(2);
        expect(JSON.parse(stored.operationIdentity)).toEqual([
          'bigint-v1',
          String(exact.dev),
          String(exact.ino),
          String(exact.birthtimeNs),
          false,
        ]);
        fs.renameSync(source, source + '-old');
        fs.mkdirSync(source);
        fs.writeFileSync(path.join(source, 'SKILL.md'), 'replacement');
      }
    });
    const { uninstall } = await import('../installService.desktop');
    const { shell } = await import('electron');
    try {
      const result = await uninstall(source);
      expect(result.success).toBe(false);
      expect(shell.trashItem).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe('replacement');
      expect(registryService.removeInstall).not.toHaveBeenCalled();
      if (result.cleanupToken) {
        expect(journal.readUninstallCleanup(result.cleanupToken)).not.toBeNull();
        rollback.mockRestore();
        change.mockRestore();
        // reset-modules: recover the disk receipt/lease after both storage failures, without an in-memory cancel flag.
        vi.resetModules();
        await configureTestPaths();
        const restarted = await import('../installService.desktop');
        const disk = await import('../uninstallJournal');
        const locks = await import('../sharedMutationLease');
        const ignored = await import('../autoSyncPreferences');
        expect(await locks.acquireSharedSkillMutationLease(['prepared-replacement'])).toBeNull();
        expect(await restarted.retryUninstallCleanup(result.cleanupToken!, () => true)).toBe(true);
        expect(disk.readUninstallCleanup(result.cleanupToken!)).toBeNull();
        expect(await ignored.listIgnoredAutoSyncSkills('user-1')).not.toContain('prepared-replacement');
        const next = await locks.acquireSharedSkillMutationLease(['prepared-replacement']);
        expect(next).not.toBeNull();
        await next?.();
        expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe('replacement');
      } else {
        expect((await prefs.listIgnoredAutoSyncSkills('user-1')).has('prepared-replacement')).toBe(wasIgnored);
        if (wasIgnored) expect(rollback).not.toHaveBeenCalled();
      }
    } finally {
      change.mockRestore();
      rollback.mockRestore();
    }
  });

  it.each([
    { scope: undefined, origin: 'published', expectedOrigin: 'published' },
    { scope: 'market', origin: 'published', expectedOrigin: 'installed' },
    { scope: undefined, origin: 'installed', expectedOrigin: 'installed' },
  ] as const)(
    'preserves publication provenance only when updating the same catalog ($scope/$origin)',
    async ({ scope, origin, expectedOrigin }) => {
      const name = 'google-play-console';
      const finalDir = path.join(TEST_ROOT, 'skills', name);
      fs.mkdirSync(finalDir, { recursive: true });
      fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'old content');
      const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
      await setupInstallDownload(name, zipBuf);
      const { registryService } = await import('../registry');
      const { serverApiFetch } = await import('../../serverApiClient.desktop');
      const fetch = vi.mocked(serverApiFetch).getMockImplementation()!;
      vi.mocked(serverApiFetch).mockImplementation(async (url, options) =>
        url.includes('/batch-detail')
          ? { items: [{ slug: name, owner: { slug: 'org-owner' }, isMine: true }] }
          : fetch(url, options),
      );
      vi.mocked(registryService.getInstall).mockResolvedValue({
        version: '1.0.0',
        origin,
        authorId: 'org-owner',
        folderHash: 'old-hash',
        installedAt: 1,
        updatedAt: 1,
      });
      const { install } = await import('../installService.desktop');
      expect(
        await install(
          {
            name,
            installPath: finalDir,
            version: '1.0.1',
            catalogScope: scope,
            force: true,
            skipBackup: false,
          },
          () => {},
        ),
      ).toMatchObject({ success: true, version: '1.0.1' });
      expect(registryService.addInstall).toHaveBeenCalledWith(
        name,
        finalDir,
        expect.objectContaining({
          version: '1.0.1',
          origin: expectedOrigin,
          authorId: 'org-owner',
          ...(scope ? { catalogScope: scope } : {}),
        }),
      );
      expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf8')).toBe('new content');
    },
  );

  it('keeps the previous install intact when extraction fails during forced update', async () => {
    const finalDir = path.join(TEST_ROOT, 'skills', 'broken-skill');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'old content');

    const zipBuf = await makeZip({
      dir: 'file blocks child directory',
      'dir/child.txt': 'cannot be written',
    });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { install } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/broken-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
    const result = await install(
      {
        name: 'broken-skill',
        installPath: finalDir,
        version: '1.0.1',
        force: true,
        skipBackup: true,
      },
      () => {},
    );

    expect(result.success).toBe(false);
    if (!result.success) expect(result.errorCode).toBe('EXTRACT_FAILED');
    expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf-8')).toBe('old content');
  });

  it('trashes a market install without requiring cloud capabilities', async () => {
    const finalDir = path.join(TEST_ROOT, '.agents', 'skills', 'market-only');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'content', 'utf-8');
    const { getAppCapabilities } = await import('../../appCapabilities.js');
    const { registryService } = await import('../registry');
    const { uninstall } = await import('../installService.desktop');

    vi.mocked(registryService.getInstall).mockResolvedValueOnce({
      version: '1.0.0',
      authorId: 'owner',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed',
    });
    vi.mocked(getAppCapabilities).mockReturnValue({
      canUseCindyAccountServices: false,
      canUseCindyGateway: false,
      canUseDeviceLink: false,
      canUseSkillHubCloud: false,
      canUseCindyOAuthBroker: false,
      canUseCindyHeartbeat: false,
    });

    await expect(uninstall(finalDir)).resolves.toEqual({ success: true });
    expect(fs.existsSync(finalDir)).toBe(false);
  });

  it('allows uninstalling an imported skill without cloud login', async () => {
    const finalDir = path.join(TEST_ROOT, '.agents', 'skills', 'imported-offline');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'content', 'utf-8');

    const { getCurrentUserId } = await import('../../authManager');
    const { getAppCapabilities } = await import('../../appCapabilities.js');
    const { registryService } = await import('../registry');
    const { uninstall } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValueOnce(null);
    vi.mocked(registryService.getInstall).mockResolvedValue({
      version: '0.1.0',
      authorId: '',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'imported',
    });
    vi.mocked(registryService.removeInstall).mockResolvedValue(undefined);
    vi.mocked(getAppCapabilities).mockReturnValue({
      canUseCindyAccountServices: false,
      canUseCindyGateway: false,
      canUseDeviceLink: false,
      canUseSkillHubCloud: false,
      canUseCindyOAuthBroker: false,
      canUseCindyHeartbeat: false,
    });

    try {
      const result = await uninstall(finalDir);

      expect(result).toEqual({ success: true });
      expect(fs.existsSync(finalDir)).toBe(false);
      expect(registryService.removeInstall).toHaveBeenCalledWith(
        'imported-offline',
        expect.stringMatching(/[/\\]imported-offline$/),
        expect.objectContaining({
          expected: expect.any(Object),
          canMutate: expect.any(Function),
          shouldRemove: expect.any(Function),
        }),
      );
    } finally {
      vi.mocked(getAppCapabilities).mockImplementation(() => ({
        canUseCindyAccountServices: true,
        canUseCindyGateway: true,
        canUseDeviceLink: true,
        canUseSkillHubCloud: true,
        canUseCindyOAuthBroker: true,
        canUseCindyHeartbeat: true,
      }));
    }
  });

  it('rejects archives that exceed the entry count limit before replacing the target', async () => {
    const finalDir = path.join(TEST_ROOT, 'skills', 'huge-skill');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'old content');

    vi.doMock('jszip', () => ({
      default: {
        loadAsync: vi.fn(async () => ({
          files: Object.fromEntries(
            Array.from({ length: 10_001 }, (_, i) => [
              `file-${i}.txt`,
              { name: `file-${i}.txt`, dir: false },
            ]),
          ),
        })),
      },
    }));
    const zipBuf = new Uint8Array([1, 2, 3]);
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { install } = await import('../installService.desktop');

    try {
      vi.mocked(getCurrentUserId).mockReturnValue('user-1');
      vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
        if (apiPath.includes('/download')) {
          return {
            url: 'https://oss.example.com/huge-skill.zip',
            expiresAt: '2030-01-01T00:00:00.000Z',
            fileHash: 'file-hash',
            fileSize: zipBuf.byteLength,
            zipSha256: sha256(zipBuf),
          };
        }
        throw new Error(`unexpected api path ${apiPath}`);
      });
      vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));

      const result = await install(
        {
          name: 'huge-skill',
          installPath: finalDir,
          version: '1.0.1',
          force: true,
        },
        () => {},
      );

      expect(result.success).toBe(false);
      if (!result.success) expect(result.errorCode).toBe('EXTRACT_FAILED');
      expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf-8')).toBe('old content');
    } finally {
      vi.doUnmock('jszip');
    }
  });

  it.each([
    'success',
    'registry-failure',
    'owner-before-registry',
    'owner-during-registry',
    'preference-failure',
  ])('preserves a missing installation’s disabled override until commit (%s)', async (outcome) => {
    const skillName = 'stale-disabled';
    const finalDir = path.join(fs.realpathSync.native(TEST_ROOT), 'skills', skillName);
    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    await setupInstallDownload(skillName, zipBuf);
    const activation = await import('../activationPreferences');
    await activation.setCindySkillEnabled(finalDir, false);
    const { getCurrentDataOwnerId } = await import('../../authManager');
    vi.mocked(getCurrentDataOwnerId).mockReturnValue('owner-1');
    const { registryService } = await import('../registry');
    vi.mocked(registryService.addInstall).mockImplementation(async () => {
      if (outcome === 'registry-failure') throw new Error('registry unavailable');
      if (outcome === 'owner-during-registry')
        vi.mocked(getCurrentDataOwnerId).mockReturnValue('owner-2');
    });
    const reset =
      outcome === 'preference-failure'
        ? vi
            .spyOn(activation, 'setCindySkillEnabled')
            .mockRejectedValueOnce(new Error('settings unavailable'))
        : undefined;
    try {
      const { install } = await import('../installService.desktop');
      const result = await install(
        { name: skillName, installPath: finalDir, version: '1.0.0' },
        (progress) => {
          if (outcome === 'owner-before-registry' && progress.phase === 'registering') {
            vi.mocked(getCurrentDataOwnerId).mockReturnValue('owner-2');
          }
        },
      );
      expect(result.success).toBe(outcome === 'success');
      expect(fs.existsSync(finalDir)).toBe(outcome === 'success');
      expect(activation.isCindySkillEnabled(finalDir)).toBe(outcome === 'success');
      if (outcome === 'owner-during-registry' || outcome === 'preference-failure') {
        expect(registryService.removeInstall).toHaveBeenCalledWith(skillName, finalDir);
      }
    } finally {
      reset?.mockRestore();
    }
  });

  it('removes a fresh install directory when registry registration fails', async () => {
    const finalDir = path.join(TEST_ROOT, 'skills', 'registry-fail-skill');
    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/registry-fail-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return {
          items: [{ slug: 'registry-fail-skill', owner: { slug: 'owner' }, isMine: false }],
        };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
    vi.mocked(registryService.addInstall).mockRejectedValue(new Error('registry down'));

    const result = await install(
      {
        name: 'registry-fail-skill',
        installPath: finalDir,
        version: '1.0.0',
      },
      () => {},
    );

    expect(result.success).toBe(false);
    if (!result.success) expect(result.errorCode).toBe('WRITE_FAILED');
    expect(fs.existsSync(finalDir)).toBe(false);
  });

  it('restores the previous install when registry registration fails during skip-backup update', async () => {
    const finalDir = path.join(TEST_ROOT, 'skills', 'restore-skill');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'old content');

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/restore-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return { items: [{ slug: 'restore-skill', owner: { slug: 'owner' }, isMine: false }] };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
    vi.mocked(registryService.addInstall).mockRejectedValue(new Error('registry down'));

    const result = await install(
      {
        name: 'restore-skill',
        installPath: finalDir,
        version: '1.0.1',
        force: true,
        skipBackup: true,
      },
      () => {},
    );

    expect(result.success).toBe(false);
    if (!result.success) expect(result.errorCode).toBe('WRITE_FAILED');
    expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf-8')).toBe('old content');
    expect(
      fs.readdirSync(path.dirname(finalDir)).filter((name) => name.includes('.replacing.')),
    ).toEqual([]);
  });

  it('restores the previous install when registry registration fails during backed-up update', async () => {
    const finalDir = path.join(TEST_ROOT, 'skills', 'backup-restore-skill');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'old content');

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/backup-restore-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return {
          items: [{ slug: 'backup-restore-skill', owner: { slug: 'owner' }, isMine: false }],
        };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
    vi.mocked(registryService.addInstall).mockRejectedValue(new Error('registry down'));

    const result = await install(
      {
        name: 'backup-restore-skill',
        installPath: finalDir,
        version: '1.0.1',
        force: true,
      },
      () => {},
    );

    expect(result.success).toBe(false);
    if (!result.success) expect(result.errorCode).toBe('WRITE_FAILED');
    expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf-8')).toBe('old content');
    expect(fs.readdirSync(path.dirname(finalDir)).filter((name) => name.includes('.bak.'))).toEqual(
      [],
    );
  });

  it('moves persistent backups outside agent skill roots after a backed-up update succeeds', async () => {
    const finalDir = path.join(TEST_ROOT, 'skills', 'backup-success-skill');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'old content');

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/backup-success-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return {
          items: [{ slug: 'backup-success-skill', owner: { slug: 'owner' }, isMine: false }],
        };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);

    const result = await install(
      {
        name: 'backup-success-skill',
        installPath: finalDir,
        version: '1.0.1',
        force: true,
      },
      () => {},
    );

    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf-8')).toBe('new content');
    const skillRootEntries = fs.readdirSync(path.dirname(finalDir));
    expect(skillRootEntries.filter((name) => name.includes('.bak.'))).toEqual([]);
    expect(skillRootEntries.filter((name) => name.includes('.xdt-replacing-'))).toEqual([]);

    const backupRoot = path.join(
      TEST_ROOT,
      'userData',
      'skillhub',
      'backups',
      'backup-success-skill',
    );
    const backups = fs.readdirSync(backupRoot);
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(backupRoot, backups[0], 'SKILL.md'), 'utf-8')).toBe(
      'old content',
    );
  });

  it('prepares the Claude compatibility link after installing a project skill', async () => {
    const projectRoot = path.join(TEST_ROOT, 'project');
    const finalDir = path.join(projectRoot, '.agents', 'skills', 'project-skill');
    const zipBuf = await makeZip({ 'SKILL.md': 'project content' });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { registryService } = await import('../registry');
    const sharedSkills = await import('../../maker-host/shared-global-skills.js');
    const { install } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/project-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return { items: [{ slug: 'project-skill', owner: { slug: 'owner' }, isMine: false }] };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);
    vi.mocked(sharedSkills.projectWorkingDirFromSkillPath).mockReturnValue(projectRoot);

    const result = await install(
      {
        name: 'project-skill',
        installPath: finalDir,
        version: '1.0.0',
      },
      () => {},
    );

    expect(result).toMatchObject({
      success: true,
      projectWorkingDir: projectRoot,
    });
    expect(sharedSkills.prepareSharedProjectSkillLinks).toHaveBeenCalledWith({
      workingDir: projectRoot,
    });
  });

  it('retries a busy download server and reports the retry as download progress', async () => {
    const zipBuf = await makeZip({ 'SKILL.md': 'retried content' });
    await setupInstallDownload('retry-skill', zipBuf);
    const { net } = await import('electron');
    vi.mocked(net.fetch)
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(mockDownload(zipBuf));
    const { registryService } = await import('../registry');
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);
    const { install } = await import('../installService.desktop');
    const events: Array<{
      phase: string;
      download?: { phase: string; attempt?: number; retryReason?: string };
    }> = [];

    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = install(
        {
          name: 'retry-skill',
          installPath: path.join(TEST_ROOT, 'global', 'retry-skill'),
          version: '1.0.0',
        },
        (event) => events.push(event),
      );
      let done = false;
      void pending.then(
        () => (done = true),
        () => (done = true),
      );
      for (let step = 0; step < 40 && !done; step++) {
        await vi.advanceTimersByTimeAsync(250);
        await new Promise((resolve) => realSetTimeout(resolve, 1));
      }
      expect(await pending).toMatchObject({ success: true });
    } finally {
      vi.useRealTimers();
    }
    expect(net.fetch).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual(
      expect.objectContaining({
        phase: 'downloading',
        download: expect.objectContaining({ phase: 'retrying', attempt: 2, retryReason: 'server' }),
      }),
    );
  });

  it('creates the Claude discovery link for a global install only when projection is allowed (#9282)', async () => {
    const fakeHome = path.join(TEST_ROOT, 'claude-gate-home');
    const sharedSkills = await import('../../maker-host/shared-global-skills.js');
    const { install } = await import('../installService.desktop');
    const home = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    try {
      const { registryService } = await import('../registry');
      vi.mocked(registryService.addInstall).mockResolvedValue(undefined);
      const zipBuf = await makeZip({ 'SKILL.md': 'global content' });
      await setupInstallDownload('claude-gate-on', zipBuf);
      vi.mocked(sharedSkills.shouldProjectToClaudeSkills).mockResolvedValue(true);
      const on = await install({ name: 'claude-gate-on', version: '1.0.0' }, () => {});
      expect(on).toMatchObject({ success: true });
      expect(fs.existsSync(path.join(fakeHome, '.claude', 'skills', 'claude-gate-on'))).toBe(true);

      const zipBuf2 = await makeZip({ 'SKILL.md': 'global content' });
      await setupInstallDownload('claude-gate-off', zipBuf2);
      vi.mocked(sharedSkills.shouldProjectToClaudeSkills).mockResolvedValue(false);
      const off = await install({ name: 'claude-gate-off', version: '1.0.0' }, () => {});
      expect(off).toMatchObject({ success: true });
      expect(fs.existsSync(path.join(fakeHome, '.claude', 'skills', 'claude-gate-off'))).toBe(false);
      expect(fs.existsSync(path.join(fakeHome, '.agents', 'skills', 'claude-gate-off'))).toBe(true);
    } finally {
      home.mockRestore();
      vi.mocked(sharedSkills.shouldProjectToClaudeSkills).mockResolvedValue(true);
    }
  });

  it('force-updates the physical skill while preserving a project compatibility link', async () => {
    const skillName = 'linked-project-skill';
    const projectRoot = path.join(TEST_ROOT, 'linked-project');
    const logicalDir = path.join(projectRoot, '.agents', 'skills', skillName);
    const physicalDir = path.join(projectRoot, '.claude', 'skills', skillName);
    fs.mkdirSync(physicalDir, { recursive: true });
    fs.writeFileSync(path.join(physicalDir, 'SKILL.md'), 'old content');
    makeDirectoryLink(logicalDir, physicalDir);

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    await setupInstallDownload(skillName, zipBuf);
    const { registryService } = await import('../registry');
    const { computeFolderHash } = await import('../folderHash');
    const { install } = await import('../installService.desktop');
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);

    const result = await install(
      {
        name: skillName,
        installPath: logicalDir,
        version: '2.0.0',
        force: true,
        skipBackup: true,
      },
      () => {},
    );

    expect(result).toMatchObject({ success: true, absolutePath: logicalDir });
    expect(fs.lstatSync(logicalDir).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(logicalDir, 'SKILL.md'), 'utf-8')).toBe('new content');
    expect(fs.readFileSync(path.join(physicalDir, 'SKILL.md'), 'utf-8')).toBe('new content');
    const [hashedDir] = vi.mocked(computeFolderHash).mock.calls[0] ?? [];
    expect(fs.realpathSync(hashedDir)).toBe(fs.realpathSync(physicalDir));
    expect(registryService.getInstall).toHaveBeenCalledWith(skillName, logicalDir);
    expect(registryService.addInstall).toHaveBeenCalledWith(
      skillName,
      logicalDir,
      expect.objectContaining({ version: '2.0.0' }),
    );
  });

  it('restores the physical skill and preserves its compatibility link when registry registration fails', async () => {
    const skillName = 'linked-rollback-skill';
    const projectRoot = path.join(TEST_ROOT, 'linked-rollback-project');
    const logicalDir = path.join(projectRoot, '.agents', 'skills', skillName);
    const physicalDir = path.join(projectRoot, '.claude', 'skills', skillName);
    fs.mkdirSync(physicalDir, { recursive: true });
    fs.writeFileSync(path.join(physicalDir, 'SKILL.md'), 'old content');
    makeDirectoryLink(logicalDir, physicalDir);

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    await setupInstallDownload(skillName, zipBuf);
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');
    vi.mocked(registryService.addInstall).mockRejectedValue(new Error('registry down'));

    const result = await install(
      {
        name: skillName,
        installPath: logicalDir,
        version: '2.0.0',
        force: true,
        skipBackup: true,
      },
      () => {},
    );

    expect(result.success).toBe(false);
    if (!result.success) expect(result.errorCode).toBe('WRITE_FAILED');
    expect(fs.lstatSync(logicalDir).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(logicalDir, 'SKILL.md'), 'utf-8')).toBe('old content');
    expect(fs.readFileSync(path.join(physicalDir, 'SKILL.md'), 'utf-8')).toBe('old content');
    expect(registryService.getInstall).toHaveBeenCalledWith(skillName, logicalDir);
    expect(registryService.addInstall).toHaveBeenCalledWith(
      skillName,
      logicalDir,
      expect.objectContaining({ version: '2.0.0' }),
    );
  });

  it('does not follow a non-compatibility skill symlink during a forced update', async () => {
    const skillName = 'external-linked-skill';
    const projectRoot = path.join(TEST_ROOT, 'external-linked-project');
    const logicalDir = path.join(projectRoot, '.agents', 'skills', skillName);
    const externalDir = path.join(TEST_ROOT, 'external-skills', skillName);
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(path.join(externalDir, 'SKILL.md'), 'external content');
    makeDirectoryLink(logicalDir, externalDir);

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    await setupInstallDownload(skillName, zipBuf);
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);

    const result = await install(
      {
        name: skillName,
        installPath: logicalDir,
        version: '2.0.0',
        force: true,
        skipBackup: true,
      },
      () => {},
    );

    expect(result).toMatchObject({ success: true, absolutePath: logicalDir });
    expect(fs.lstatSync(logicalDir).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(logicalDir, 'SKILL.md'), 'utf-8')).toBe('new content');
    expect(fs.readFileSync(path.join(externalDir, 'SKILL.md'), 'utf-8')).toBe('external content');
  });

  it('follows only one compatibility-link hop and leaves an external target untouched', async () => {
    const skillName = 'chained-linked-skill';
    const projectRoot = path.join(TEST_ROOT, 'chained-linked-project');
    const logicalDir = path.join(projectRoot, '.agents', 'skills', skillName);
    const physicalDir = path.join(projectRoot, '.claude', 'skills', skillName);
    const externalDir = path.join(TEST_ROOT, 'chained-external-skills', skillName);
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(path.join(externalDir, 'SKILL.md'), 'external content');
    makeDirectoryLink(physicalDir, externalDir);
    makeDirectoryLink(logicalDir, physicalDir);

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    await setupInstallDownload(skillName, zipBuf);
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);

    const result = await install(
      {
        name: skillName,
        installPath: logicalDir,
        version: '2.0.0',
        force: true,
        skipBackup: true,
      },
      () => {},
    );

    expect(result).toMatchObject({ success: true, absolutePath: logicalDir });
    expect(fs.lstatSync(logicalDir).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(physicalDir).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(logicalDir, 'SKILL.md'), 'utf-8')).toBe('new content');
    expect(fs.readFileSync(path.join(externalDir, 'SKILL.md'), 'utf-8')).toBe('external content');
  });

  it('migrates the pre-switch external realpath registry entry behind a compatibility link', async () => {
    const skillName = 'chained-registry-migration-skill';
    const projectRoot = path.join(TEST_ROOT, 'chained-registry-migration-project');
    const logicalDir = path.join(projectRoot, '.agents', 'skills', skillName);
    const physicalDir = path.join(projectRoot, '.claude', 'skills', skillName);
    const externalDir = path.join(TEST_ROOT, 'chained-registry-external-skills', skillName);
    const externalEntry = {
      version: '1.0.0',
      authorId: 'owner',
      folderHash: 'old-hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed' as const,
      autoSynced: true,
    };
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(path.join(externalDir, 'SKILL.md'), 'external content');
    makeDirectoryLink(physicalDir, externalDir);
    makeDirectoryLink(logicalDir, physicalDir);
    const externalRegistryPath = await fs.promises.realpath(physicalDir);

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    await setupInstallDownload(skillName, zipBuf);
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');
    vi.mocked(registryService.getInstall).mockImplementation(async (_name, installPath) =>
      path.normalize(installPath) === path.normalize(externalRegistryPath) ? externalEntry : null,
    );
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);
    vi.mocked(registryService.removeInstall).mockResolvedValue(undefined);

    const result = await install(
      {
        name: skillName,
        installPath: logicalDir,
        version: '2.0.0',
        force: true,
        skipBackup: true,
      },
      () => {},
    );

    expect(result).toMatchObject({ success: true, absolutePath: logicalDir });
    expect(fs.lstatSync(logicalDir).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(physicalDir).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(physicalDir, 'SKILL.md'), 'utf-8')).toBe('new content');
    expect(fs.readFileSync(path.join(externalDir, 'SKILL.md'), 'utf-8')).toBe('external content');
    expect(registryService.addInstall).toHaveBeenCalledWith(
      skillName,
      logicalDir,
      expect.objectContaining({ version: '2.0.0', autoSynced: true }),
    );
    expect(registryService.removeInstall).toHaveBeenCalledWith(skillName, externalRegistryPath);
  });

  it('does not follow a compatibility link through a symlinked discovery root', async () => {
    const skillName = 'root-linked-skill';
    const projectRoot = path.join(TEST_ROOT, 'root-linked-project');
    const logicalDir = path.join(projectRoot, '.agents', 'skills', skillName);
    const physicalSkillsRoot = path.join(projectRoot, '.claude', 'skills');
    const physicalDir = path.join(physicalSkillsRoot, skillName);
    const externalSkillsRoot = path.join(TEST_ROOT, 'root-linked-external-skills');
    const externalDir = path.join(externalSkillsRoot, skillName);
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(path.join(externalDir, 'SKILL.md'), 'external content');
    makeDirectoryLink(physicalSkillsRoot, externalSkillsRoot);
    makeDirectoryLink(logicalDir, physicalDir);

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    await setupInstallDownload(skillName, zipBuf);
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);

    const result = await install(
      {
        name: skillName,
        installPath: logicalDir,
        version: '2.0.0',
        force: true,
        skipBackup: true,
      },
      () => {},
    );

    expect(result).toMatchObject({ success: true, absolutePath: logicalDir });
    expect(fs.lstatSync(logicalDir).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(logicalDir, 'SKILL.md'), 'utf-8')).toBe('new content');
    expect(fs.readFileSync(path.join(externalDir, 'SKILL.md'), 'utf-8')).toBe('external content');
  });

  it('migrates a physical realpath registry entry to the logical compatibility-link path', async () => {
    const skillName = 'linked-registry-migration-skill';
    const realProjectRoot = path.join(TEST_ROOT, 'linked-registry-migration-real-project');
    const projectRoot = path.join(TEST_ROOT, 'linked-registry-migration-project-link');
    fs.mkdirSync(realProjectRoot, { recursive: true });
    makeDirectoryLink(projectRoot, realProjectRoot);
    const logicalDir = path.join(projectRoot, '.agents', 'skills', skillName);
    const physicalDir = path.join(projectRoot, '.claude', 'skills', skillName);
    const physicalEntry = {
      version: '1.0.0',
      authorId: 'owner',
      folderHash: 'old-hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed' as const,
      autoSynced: true,
    };
    fs.mkdirSync(physicalDir, { recursive: true });
    fs.writeFileSync(path.join(physicalDir, 'SKILL.md'), 'old content');
    makeDirectoryLink(logicalDir, physicalDir);
    const physicalRegistryPath = await fs.promises.realpath(physicalDir);

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    await setupInstallDownload(skillName, zipBuf);
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');
    vi.mocked(registryService.getInstall).mockImplementation(async (_name, installPath) =>
      path.normalize(installPath) === path.normalize(physicalRegistryPath) ? physicalEntry : null,
    );
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);
    vi.mocked(registryService.removeInstall).mockResolvedValue(undefined);

    const result = await install(
      {
        name: skillName,
        installPath: logicalDir,
        version: '2.0.0',
        force: true,
        skipBackup: true,
      },
      () => {},
    );

    expect(result).toMatchObject({ success: true, absolutePath: logicalDir });
    expect(registryService.addInstall).toHaveBeenCalledWith(
      skillName,
      logicalDir,
      expect.objectContaining({ version: '2.0.0', autoSynced: true }),
    );
    expect(registryService.removeInstall).toHaveBeenCalledWith(skillName, physicalRegistryPath);
  });

  it('restores physical registry state when migration removal fails', async () => {
    const skillName = 'linked-registry-rollback-skill';
    const projectRoot = path.join(TEST_ROOT, 'linked-registry-rollback-project');
    const logicalDir = path.join(projectRoot, '.agents', 'skills', skillName);
    const physicalDir = path.join(projectRoot, '.claude', 'skills', skillName);
    const physicalEntry = {
      version: '1.0.0',
      authorId: 'owner',
      folderHash: 'old-hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed' as const,
    };
    fs.mkdirSync(physicalDir, { recursive: true });
    fs.writeFileSync(path.join(physicalDir, 'SKILL.md'), 'old content');
    makeDirectoryLink(logicalDir, physicalDir);

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    await setupInstallDownload(skillName, zipBuf);
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');
    const physicalRegistryPath = fs.realpathSync(physicalDir);
    vi.mocked(registryService.getInstall).mockImplementation(async (_name, installPath) =>
      path.normalize(installPath) === path.normalize(physicalRegistryPath) ? physicalEntry : null,
    );
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);
    vi.mocked(registryService.removeInstall)
      .mockRejectedValueOnce(new Error('registry remove failed'))
      .mockResolvedValue(undefined);

    const result = await install(
      {
        name: skillName,
        installPath: logicalDir,
        version: '2.0.0',
        force: true,
        skipBackup: true,
      },
      () => {},
    );

    expect(result.success).toBe(false);
    if (!result.success) expect(result.errorCode).toBe('WRITE_FAILED');
    expect(fs.lstatSync(logicalDir).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(physicalDir, 'SKILL.md'), 'utf-8')).toBe('old content');
    expect(registryService.addInstall).toHaveBeenLastCalledWith(
      skillName,
      physicalRegistryPath,
      physicalEntry,
    );
  });

  it('only removes selected project import links and metadata while retaining global imports', async () => {
    const source = path.join(TEST_ROOT, 'scoped-external', 'foo');
    const projectAlias = path.join(TEST_ROOT, 'selected-project', '.agents', 'skills', 'foo');
    const fakeHome = path.join(TEST_ROOT, 'scoped-home');
    const globalAlias = path.join(fakeHome, '.claude', 'skills', 'foo');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), 'fixture');
    makeDirectoryLink(projectAlias, source);
    makeDirectoryLink(globalAlias, source);
    const { inspectLocalSkillTarget } = await import('../localSkillTarget');
    const { registryService } = await import('../registry');
    const { uninstall } = await import('../installService.desktop');
    const entry = {
      version: '1.0.0',
      authorId: 'owner',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed' as const,
    };
    vi.mocked(registryService.getInstall).mockResolvedValue(entry);
    vi.mocked(registryService.listAllInstalls).mockResolvedValue([
      { skillName: 'foo', installPath: globalAlias, entry },
      { skillName: 'foo', installPath: projectAlias, entry },
    ]);
    const home = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    try {
      const result = await uninstall(source, inspectLocalSkillTarget(source, [projectAlias])!);
      expect(result).toEqual({ success: true });
      expect(fs.existsSync(projectAlias)).toBe(false);
      expect(fs.existsSync(globalAlias)).toBe(true);
      expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe('fixture');
      expect(registryService.removeInstall).toHaveBeenCalledExactlyOnceWith(
        'foo',
        projectAlias,
        expect.objectContaining({
          expected: expect.any(Object),
          canMutate: expect.any(Function),
          shouldRemove: expect.any(Function),
        }),
      );
    } finally {
      home.mockRestore();
    }
  });

  it('refreshes the importing project when removing an external skill alias', async () => {
    const projectRoot = path.join(TEST_ROOT, 'importing-project');
    const alias = path.join(projectRoot, '.agents', 'skills', 'alias');
    const source = path.join(TEST_ROOT, 'external', 'source');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), 'external content');
    makeDirectoryLink(alias, source);
    const { inspectLocalSkillTarget } = await import('../localSkillTarget');
    const target = inspectLocalSkillTarget(source, [alias])!;
    const sharedSkills = await import('../../maker-host/shared-global-skills.js');
    const { registryService } = await import('../registry');
    vi.mocked(registryService.getInstall).mockResolvedValue(null);
    vi.mocked(registryService.readManifest).mockResolvedValue(null);
    vi.mocked(registryService.listAllInstalls).mockResolvedValue([]);
    vi.mocked(sharedSkills.projectWorkingDirFromSkillPath).mockImplementation((entry) =>
      entry === alias ? projectRoot : null,
    );
    const { uninstall } = await import('../installService.desktop');
    const result = await uninstall(target.sourcePath, target);
    expect(result).toEqual({ success: true, projectWorkingDir: projectRoot });
    expect(sharedSkills.prepareSharedProjectSkillLinks).not.toHaveBeenCalled();
    expect(fs.existsSync(alias)).toBe(false);
    expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe('external content');
  });

  it('returns the project cwd after uninstalling a project skill', async () => {
    const projectRoot = path.join(TEST_ROOT, 'project-uninstall');
    const finalDir = path.join(projectRoot, '.agents', 'skills', 'project-skill');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'content', 'utf-8');

    const { getCurrentUserId } = await import('../../authManager');
    const { registryService } = await import('../registry');
    const sharedSkills = await import('../../maker-host/shared-global-skills.js');
    const { uninstall } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(registryService.getInstall).mockResolvedValueOnce({
      version: '1.0.0',
      authorId: 'owner',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed',
    });
    vi.mocked(registryService.removeInstall).mockResolvedValue(undefined);
    vi.mocked(sharedSkills.projectWorkingDirFromSkillPath).mockReturnValueOnce(projectRoot);

    const result = await uninstall(finalDir);

    expect(result).toEqual({ success: true, projectWorkingDir: projectRoot });
    expect(sharedSkills.prepareSharedProjectSkillLinks).not.toHaveBeenCalled();
  });

  it('trashes a market install in local mode while cloud is unavailable', async () => {
    const finalDir = path.join(TEST_ROOT, 'local-project', '.agents', 'skills', 'local-skill');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'content', 'utf-8');

    const { getCurrentDataOwnerId, getCurrentUserId } = await import('../../authManager');
    const { getAppCapabilities } = await import('../../appCapabilities.js');
    const { registryService } = await import('../registry');
    const { uninstall } = await import('../installService.desktop');
    vi.mocked(getCurrentUserId).mockReturnValueOnce(null);
    vi.mocked(getCurrentDataOwnerId).mockReturnValue('local-v1');
    vi.mocked(registryService.getInstall).mockResolvedValueOnce({
      version: '1.0.0',
      authorId: 'owner',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed',
    });
    vi.mocked(getAppCapabilities).mockReturnValue({
      canUseCindyAccountServices: false,
      canUseCindyGateway: false,
      canUseDeviceLink: false,
      canUseSkillHubCloud: false,
      canUseCindyOAuthBroker: false,
      canUseCindyHeartbeat: false,
    });

    const result = await uninstall(finalDir);

    expect(result).toEqual({ success: true });
    expect(fs.existsSync(finalDir)).toBe(false);
    vi.mocked(getCurrentDataOwnerId).mockReturnValue('user-1');
  });

  it('uses the original registry name after a case-only source directory rename', async () => {
    const physicalDir = path.join(TEST_ROOT, 'case-registry', '.agents', 'skills', 'Foo');
    const logicalDir = path.join(TEST_ROOT, 'case-registry-alias', '.agents', 'skills', 'foo');
    fs.mkdirSync(physicalDir, { recursive: true });
    fs.writeFileSync(path.join(physicalDir, 'SKILL.md'), 'fixture');
    makeDirectoryLink(logicalDir, physicalDir);
    const entry = {
      version: '1.0.0',
      authorId: 'owner',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed' as const,
    };
    const { registryService } = await import('../registry');
    const { uninstall } = await import('../installService.desktop');
    vi.mocked(registryService.getInstall).mockImplementation(async (name) => {
      if (name === 'Foo') throw new Error('REGISTRY_CORRUPTED');
      return name === 'foo' ? entry : null;
    });
    vi.mocked(registryService.readManifest).mockRejectedValue(new Error('REGISTRY_CORRUPTED'));
    vi.mocked(registryService.listAllInstalls).mockResolvedValue([
      { skillName: 'foo', installPath: path.join(TEST_ROOT, 'unrelated'), entry },
      { skillName: 'foo', installPath: logicalDir, entry },
    ]);
    const result = await uninstall(physicalDir);
    expect(result).toEqual({ success: true });
    expect(fs.existsSync(physicalDir)).toBe(false);
    expect(registryService.removeInstall).toHaveBeenCalledWith(
      'foo',
      logicalDir,
      expect.objectContaining({
        expected: expect.any(Object),
        canMutate: expect.any(Function),
        shouldRemove: expect.any(Function),
      }),
    );
  });

  it('uninstalls a linked install when the scanner passes its physical path', async () => {
    const skillName = 'linked-uninstall-skill';
    const projectRoot = path.join(TEST_ROOT, 'linked-uninstall-project');
    const logicalDir = path.join(projectRoot, '.agents', 'skills', skillName);
    const physicalDir = path.join(projectRoot, '.claude', 'skills', skillName);
    const registryEntry = {
      version: '2.0.0',
      authorId: 'owner',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 2,
      origin: 'installed' as const,
    };
    fs.mkdirSync(physicalDir, { recursive: true });
    fs.writeFileSync(path.join(physicalDir, 'SKILL.md'), 'content');
    makeDirectoryLink(logicalDir, physicalDir);

    const { getCurrentUserId } = await import('../../authManager');
    const { registryService } = await import('../registry');
    const { uninstall } = await import('../installService.desktop');
    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(registryService.getInstall).mockImplementation(async (_name, installPath) =>
      installPath === logicalDir ? registryEntry : null,
    );
    vi.mocked(registryService.readManifest).mockResolvedValue({
      schemaVersion: 1,
      skillName,
      installs: { [logicalDir]: registryEntry },
    });
    vi.mocked(registryService.removeInstall).mockResolvedValue(undefined);

    const result = await uninstall(physicalDir);

    expect(result.success).toBe(true);
    expect(fs.existsSync(physicalDir)).toBe(false);
    expect(registryService.removeInstall).toHaveBeenCalledWith(
      skillName,
      logicalDir,
      expect.objectContaining({
        expected: expect.any(Object),
        canMutate: expect.any(Function),
        shouldRemove: expect.any(Function),
      }),
    );
  });

  it('clears a previous auto-sync ignore marker after a successful manual install', async () => {
    const finalDir = path.join(TEST_ROOT, 'skills', 'ignored-skill');
    const prefPath = path.join(TEST_ROOT, 'userData', 'skillhub', 'auto-sync-preferences.json');
    fs.mkdirSync(path.dirname(prefPath), { recursive: true });
    fs.writeFileSync(
      prefPath,
      JSON.stringify({
        schemaVersion: 1,
        ignoredSkills: [
          { name: 'ignored-skill', userId: 'user-1', ignoredAt: 1 },
          { name: 'other-skill', userId: 'user-1', ignoredAt: 2 },
          { name: 'ignored-skill', userId: 'user-2', ignoredAt: 3 },
        ],
      }),
      'utf-8',
    );

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/ignored-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return { items: [{ slug: 'ignored-skill', owner: { slug: 'owner' }, isMine: false }] };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);

    const result = await install(
      {
        name: 'ignored-skill',
        installPath: finalDir,
        version: '1.0.0',
      },
      () => {},
    );

    expect(result.success).toBe(true);
    const stored = JSON.parse(fs.readFileSync(prefPath, 'utf-8')) as {
      ignoredSkills: Array<{ name: string; userId: string }>;
    };
    expect(stored.ignoredSkills).toMatchObject([
      { name: 'other-skill', userId: 'user-1' },
      { name: 'ignored-skill', userId: 'user-2' },
    ]);
    const entry = vi.mocked(registryService.addInstall).mock.calls[0]?.[2];
    expect(entry?.autoSynced).toBe(false);
  });

  it('repairs a corrupt auto-sync preference file after a successful manual install', async () => {
    const finalDir = path.join(TEST_ROOT, 'skills', 'ignored-skill');
    const prefPath = path.join(TEST_ROOT, 'userData', 'skillhub', 'auto-sync-preferences.json');
    fs.mkdirSync(path.dirname(prefPath), { recursive: true });
    fs.writeFileSync(prefPath, '{ broken json', 'utf-8');

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/ignored-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return { items: [{ slug: 'ignored-skill', owner: { slug: 'owner' }, isMine: false }] };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);

    const result = await install(
      {
        name: 'ignored-skill',
        installPath: finalDir,
        version: '1.0.0',
      },
      () => {},
    );

    expect(result.success).toBe(true);
    expect(JSON.parse(fs.readFileSync(prefPath, 'utf-8'))).toEqual({
      schemaVersion: 1,
      ignoredSkills: [],
      autoSyncCandidates: [],
      pendingOfflineUninstalls: [],
    });
  });

  it('marks registry entries created by auto-sync installs', async () => {
    const finalDir = path.join(TEST_ROOT, 'skills', 'auto-installed-skill');
    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/auto-installed-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return {
          items: [{ slug: 'auto-installed-skill', owner: { slug: 'owner' }, isMine: false }],
        };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);

    const result = await install(
      {
        name: 'auto-installed-skill',
        installPath: finalDir,
        version: '1.0.0',
        autoSync: true,
      },
      () => {},
    );

    expect(result.success).toBe(true);
    expect(registryService.addInstall).toHaveBeenCalledWith(
      'auto-installed-skill',
      finalDir,
      expect.objectContaining({ autoSynced: true }),
    );
  });

  it('does not clear user ignore marker after an internal auto-sync install', async () => {
    const finalDir = path.join(TEST_ROOT, 'skills', 'auto-installed-skill');
    const prefPath = path.join(TEST_ROOT, 'userData', 'skillhub', 'auto-sync-preferences.json');
    fs.mkdirSync(path.dirname(prefPath), { recursive: true });
    fs.writeFileSync(
      prefPath,
      JSON.stringify({
        schemaVersion: 1,
        ignoredSkills: [{ name: 'auto-installed-skill', userId: 'user-1', ignoredAt: 1 }],
      }),
      'utf-8',
    );

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/auto-installed-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return {
          items: [{ slug: 'auto-installed-skill', owner: { slug: 'owner' }, isMine: false }],
        };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);

    const result = await install(
      {
        name: 'auto-installed-skill',
        installPath: finalDir,
        version: '1.0.0',
        autoSync: true,
      },
      () => {},
    );

    expect(result.success).toBe(true);
    const stored = JSON.parse(fs.readFileSync(prefPath, 'utf-8')) as {
      ignoredSkills: Array<{ name: string; userId: string }>;
    };
    expect(stored.ignoredSkills).toMatchObject([
      { name: 'auto-installed-skill', userId: 'user-1' },
    ]);
  });

  it('preserves auto-sync ownership when manually updating an auto-synced skill', async () => {
    const finalDir = path.join(TEST_ROOT, 'skills', 'auto-updated-skill');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'old content', 'utf-8');

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/auto-updated-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return { items: [{ slug: 'auto-updated-skill', owner: { slug: 'owner' }, isMine: false }] };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
    vi.mocked(registryService.getInstall).mockResolvedValue({
      version: '1.0.0',
      authorId: 'owner',
      folderHash: 'old-hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed',
      autoSynced: true,
    });
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);

    const result = await install(
      {
        name: 'auto-updated-skill',
        installPath: finalDir,
        version: '1.0.1',
        force: true,
      },
      () => {},
    );

    expect(result.success).toBe(true);
    expect(registryService.addInstall).toHaveBeenCalledWith(
      'auto-updated-skill',
      finalDir,
      expect.objectContaining({ autoSynced: true }),
    );
  });

  it.each([true, undefined])(
    'persists offline auto-sync opt-out across restart (autoSynced=%s)',
    async (autoSynced) => {
      const { source, target } = await localFixture('offline-auto');
      const { getCurrentUserId } = await import('../../authManager');
      const { registryService } = await import('../registry');
      const { recordAutoSyncCandidateSkills } = await import('../autoSyncPreferences');
      await recordAutoSyncCandidateSkills('original-user', ['offline-auto']);
      vi.mocked(getCurrentUserId).mockReturnValue(null);
      vi.mocked(registryService.getInstall).mockResolvedValue({
        origin: 'installed',
        autoSynced,
        version: '1',
        authorId: '',
        folderHash: 'hash',
        installedAt: 1,
        updatedAt: 1,
      });
      const { uninstall } = await import('../installService.desktop');
      expect(await uninstall(source, target)).toEqual({ success: true });
      vi.resetModules();
      await configureTestPaths();
      const { listIgnoredAutoSyncSkills, clearIgnoredAutoSyncSkill } =
        await import('../autoSyncPreferences');
      expect(await listIgnoredAutoSyncSkills('original-user')).toContain('offline-auto');
      expect(await listIgnoredAutoSyncSkills('another-user')).toContain('offline-auto');
      await clearIgnoredAutoSyncSkill('offline-auto', 'original-user');
      expect(await listIgnoredAutoSyncSkills('original-user')).not.toContain('offline-auto');
    },
  );

  it('rolls back an offline opt-out when trash fails', async () => {
    const { source, target } = await localFixture('offline-trash-failure');
    const { getCurrentUserId } = await import('../../authManager');
    const { registryService } = await import('../registry');
    const { shell } = await import('electron');
    vi.mocked(getCurrentUserId).mockReturnValue(null);
    vi.mocked(registryService.getInstall).mockResolvedValue({
      origin: 'installed',
      autoSynced: true,
      version: '1',
      authorId: '',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
    });
    vi.mocked(shell.trashItem).mockRejectedValueOnce(new Error('trash unavailable'));
    const { uninstall } = await import('../installService.desktop');
    const { listIgnoredAutoSyncSkills } = await import('../autoSyncPreferences');
    expect((await uninstall(source, target)).success).toBe(false);
    expect(await listIgnoredAutoSyncSkills('original-user')).not.toContain('offline-trash-failure');
    expect(fs.existsSync(source)).toBe(true);
  });

  it('records an auto-sync ignore marker when uninstalling an auto-synced skill', async () => {
    const finalDir = path.join(TEST_ROOT, '.agents', 'skills', 'auto-skill');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'content', 'utf-8');

    const { getCurrentUserId } = await import('../../authManager');
    const { registryService } = await import('../registry');
    const { uninstall } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(registryService.getInstall).mockResolvedValue({
      version: '1.0.0',
      authorId: 'owner',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed',
      autoSynced: true,
    });
    vi.mocked(registryService.removeInstall).mockResolvedValue(undefined);

    const result = await uninstall(finalDir);

    expect(result.success).toBe(true);
    const prefPath = path.join(TEST_ROOT, 'userData', 'skillhub', 'auto-sync-preferences.json');
    const stored = JSON.parse(fs.readFileSync(prefPath, 'utf-8')) as {
      ignoredSkills: Array<{ name: string; userId: string }>;
    };
    expect(stored.ignoredSkills).toMatchObject([{ name: 'auto-skill', userId: 'user-1' }]);
  });

  it('records an auto-sync ignore marker when uninstalling a remote-config legacy auto-synced skill', async () => {
    const finalDir = path.join(TEST_ROOT, '.agents', 'skills', 'remote-auto-skill');
    const prefPath = path.join(TEST_ROOT, 'userData', 'skillhub', 'auto-sync-preferences.json');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.mkdirSync(path.dirname(prefPath), { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'content', 'utf-8');
    fs.writeFileSync(
      prefPath,
      JSON.stringify({
        schemaVersion: 1,
        ignoredSkills: [],
        autoSyncCandidates: [{ name: 'remote-auto-skill', userId: 'user-1', updatedAt: 1 }],
      }),
      'utf-8',
    );

    const { getCurrentUserId } = await import('../../authManager');
    const { registryService } = await import('../registry');
    const { uninstall } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(registryService.getInstall).mockResolvedValue({
      version: '1.0.0',
      authorId: 'owner',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed',
    });
    vi.mocked(registryService.removeInstall).mockResolvedValue(undefined);

    const result = await uninstall(finalDir);

    expect(result.success).toBe(true);
    const stored = JSON.parse(fs.readFileSync(prefPath, 'utf-8')) as {
      ignoredSkills: Array<{ name: string; userId: string }>;
    };
    expect(stored.ignoredSkills).toMatchObject([{ name: 'remote-auto-skill', userId: 'user-1' }]);
  });

  it('preserves remote-config candidates when recording fallback auto-sync candidates', async () => {
    const prefPath = path.join(TEST_ROOT, 'userData', 'skillhub', 'auto-sync-preferences.json');
    fs.mkdirSync(path.dirname(prefPath), { recursive: true });
    fs.writeFileSync(
      prefPath,
      JSON.stringify({
        schemaVersion: 1,
        ignoredSkills: [],
        autoSyncCandidates: [
          { name: 'remote-auto-skill', userId: 'user-1', updatedAt: 1 },
          { name: 'other-user-skill', userId: 'user-2', updatedAt: 2 },
        ],
      }),
      'utf-8',
    );

    const { recordAutoSyncCandidateSkills } = await import('../autoSyncPreferences');

    await recordAutoSyncCandidateSkills('user-1', ['demo-oa-skill'], { replace: false });

    const stored = JSON.parse(fs.readFileSync(prefPath, 'utf-8')) as {
      autoSyncCandidates: Array<{ name: string; userId: string }>;
    };
    expect(stored.autoSyncCandidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'remote-auto-skill', userId: 'user-1' }),
        expect.objectContaining({ name: 'demo-oa-skill', userId: 'user-1' }),
        expect.objectContaining({ name: 'other-user-skill', userId: 'user-2' }),
      ]),
    );
  });

  function seedAutoSyncPreferences() {
    const file = path.join(TEST_ROOT, 'userData', 'skillhub', 'auto-sync-preferences.json');
    const data = {
      schemaVersion: 1,
      ignoredSkills: [
        { name: 'keep-a', userId: 'user-1', ignoredAt: 1 },
        { name: 'keep-b', userId: 'user-2', ignoredAt: 2 },
      ],
      autoSyncCandidates: [
        { name: 'candidate-a', userId: 'user-1', updatedAt: 1 },
        { name: 'candidate-b', userId: 'user-2', updatedAt: 2 },
      ],
      pendingOfflineUninstalls: ['offline-auto'],
    };
    const original = JSON.stringify(data, null, 2);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, original);
    return { file, data, original };
  }

  it.each(['EACCES', 'EBUSY', 'EIO', 'EMFILE'])('preserves auto-sync preferences on %s', async code => {
    const { file, original } = seedAutoSyncPreferences();
    const prefs = await import('../autoSyncPreferences');
    const error = Object.assign(new Error(code), { code });
    const readFile = fs.promises.readFile.bind(fs.promises);
    const read = vi.spyOn(fs.promises, 'readFile').mockImplementation(((target, options) =>
      String(target) === file ? Promise.reject(error) : readFile(target, options)
    ) as typeof fs.promises.readFile);
    const write = vi.spyOn(fs.promises, 'writeFile');
    const rename = vi.spyOn(fs.promises, 'rename');
    const writeSync = vi.spyOn(fs, 'writeFileSync');
    try {
      for (const action of [
        () => prefs.listIgnoredAutoSyncSkills('user-1', false),
        () => prefs.listIgnoredAutoSyncSkills('user-1', true),
        () => prefs.ignoreAutoSyncSkill('s', 'user-1'),
        () => prefs.ignoreAutoSyncSkill('s', undefined),
        () => prefs.clearIgnoredAutoSyncSkill('offline-auto', 'user-1'),
        () => prefs.recordAutoSyncCandidateSkills('user-1', ['c']),
      ]) await expect.soft(action()).rejects.toBe(error);
      expect(write).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
      expect(writeSync).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
    } finally {
      read.mockRestore();
      write.mockRestore();
      rename.mockRestore();
      writeSync.mockRestore();
    }
    expect(await prefs.listIgnoredAutoSyncSkills('user-1')).toEqual(new Set(['keep-a', 'offline-auto']));
    expect(await prefs.listIgnoredAutoSyncSkills('user-2')).toEqual(new Set(['keep-b', 'offline-auto']));
    expect(await prefs.isKnownAutoSyncCandidateSkill('candidate-a', 'user-1')).toBe(true);
    expect(await prefs.isKnownAutoSyncCandidateSkill('candidate-b', 'user-2')).toBe(true);
  });

  it('continues queued changes after a preferences read fails', async () => {
    const { file, data } = seedAutoSyncPreferences();
    const prefs = await import('../autoSyncPreferences');
    const error = Object.assign(new Error('busy'), { code: 'EBUSY' });
    const readFile = fs.promises.readFile.bind(fs.promises);
    let failed = false;
    const read = vi.spyOn(fs.promises, 'readFile').mockImplementation(((target, options) => {
      if (String(target) === file && !failed) {
        failed = true;
        return Promise.reject(error);
      }
      return readFile(target, options);
    }) as typeof fs.promises.readFile);
    try {
      const results = await Promise.allSettled([
        prefs.ignoreAutoSyncSkill('s1', 'user-1'),
        prefs.ignoreAutoSyncSkill('s2', 'user-1'),
        prefs.recordAutoSyncCandidateSkills('user-2', ['c2']),
      ]);
      expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
      expect(results[0]).toEqual({ status: 'rejected', reason: error });
    } finally {
      read.mockRestore();
    }
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved).toMatchObject({
      ignoredSkills: [...data.ignoredSkills, { name: 's2', userId: 'user-1' }],
      autoSyncCandidates: [...data.autoSyncCandidates, { name: 'c2', userId: 'user-2' }],
      pendingOfflineUninstalls: ['offline-auto'],
    });
  });

  it('leaves corrupt preferences untouched when listing ignored skills', async () => {
    const { file } = seedAutoSyncPreferences();
    fs.writeFileSync(file, '{broken', 'utf8');
    const prefs = await import('../autoSyncPreferences');
    await expect(prefs.listIgnoredAutoSyncSkills('user-1')).resolves.toEqual(new Set());
    expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
    await prefs.ignoreAutoSyncSkill('s1', 'user-1');
    expect(await prefs.listIgnoredAutoSyncSkills('user-1')).toEqual(new Set(['s1']));
  });

  it('honors a stale mutation guard for corrupt preferences', async () => {
    const { file } = seedAutoSyncPreferences();
    fs.writeFileSync(file, '{broken', 'utf8');
    const prefs = await import('../autoSyncPreferences');
    await expect(prefs.ignoreAutoSyncSkill('s', 'user-1', () => false)).rejects.toThrow('Skill mutation context changed');
    await expect(prefs.clearIgnoredAutoSyncSkill('s', 'user-1', () => false)).rejects.toThrow('Skill mutation context changed');
    expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
  });

  it('creates a missing preferences file only when writing', async () => {
    const { file } = seedAutoSyncPreferences();
    fs.unlinkSync(file);
    const prefs = await import('../autoSyncPreferences');
    expect(await prefs.listIgnoredAutoSyncSkills('user-1')).toEqual(new Set());
    expect(fs.existsSync(file)).toBe(false);
    await prefs.ignoreAutoSyncSkill('s', 'user-1');
    expect(await prefs.listIgnoredAutoSyncSkills('user-1')).toEqual(new Set(['s']));
  });

  it('merges auto-sync candidates by default when replace is omitted', async () => {
    const prefPath = path.join(TEST_ROOT, 'userData', 'skillhub', 'auto-sync-preferences.json');
    fs.mkdirSync(path.dirname(prefPath), { recursive: true });
    fs.writeFileSync(
      prefPath,
      JSON.stringify({
        schemaVersion: 1,
        ignoredSkills: [],
        autoSyncCandidates: [{ name: 'remote-auto-skill', userId: 'user-1', updatedAt: 1 }],
      }),
      'utf-8',
    );

    const { recordAutoSyncCandidateSkills } = await import('../autoSyncPreferences');

    await recordAutoSyncCandidateSkills('user-1', ['demo-oa-skill']);

    const stored = JSON.parse(fs.readFileSync(prefPath, 'utf-8')) as {
      autoSyncCandidates: Array<{ name: string; userId: string }>;
    };
    expect(stored.autoSyncCandidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'remote-auto-skill', userId: 'user-1' }),
        expect.objectContaining({ name: 'demo-oa-skill', userId: 'user-1' }),
      ]),
    );
  });

  it('does not record an auto-sync ignore marker when uninstalling a regular installed skill', async () => {
    const finalDir = path.join(TEST_ROOT, '.agents', 'skills', 'regular-skill');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'content', 'utf-8');

    const { getCurrentUserId } = await import('../../authManager');
    const { registryService } = await import('../registry');
    const { uninstall } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(registryService.getInstall).mockResolvedValue({
      version: '1.0.0',
      authorId: 'owner',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed',
    });
    vi.mocked(registryService.removeInstall).mockResolvedValue(undefined);

    const result = await uninstall(finalDir);

    expect(result.success).toBe(true);
    const prefPath = path.join(TEST_ROOT, 'userData', 'skillhub', 'auto-sync-preferences.json');
    expect(fs.existsSync(prefPath)).toBe(false);
  });

  it('does not record an auto-sync ignore marker when uninstalling a published skill', async () => {
    const finalDir = path.join(TEST_ROOT, '.agents', 'skills', 'published-skill');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'content', 'utf-8');

    const { getCurrentUserId } = await import('../../authManager');
    const { registryService } = await import('../registry');
    const { uninstall } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(registryService.getInstall).mockResolvedValue({
      version: '1.0.0',
      authorId: 'owner',
      folderHash: 'hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'published',
    });
    vi.mocked(registryService.removeInstall).mockResolvedValue(undefined);

    const result = await uninstall(finalDir);

    expect(result.success).toBe(true);
    const prefPath = path.join(TEST_ROOT, 'userData', 'skillhub', 'auto-sync-preferences.json');
    expect(fs.existsSync(prefPath)).toBe(false);
  });

  it('rolls back a successful update when moving the backup fails', async () => {
    const finalDir = path.join(TEST_ROOT, 'skills', 'backup-fail-skill');
    const prefPath = path.join(TEST_ROOT, 'userData', 'skillhub', 'auto-sync-preferences.json');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.mkdirSync(path.dirname(prefPath), { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'old content');
    fs.writeFileSync(
      prefPath,
      JSON.stringify({
        schemaVersion: 1,
        ignoredSkills: [{ name: 'backup-fail-skill', userId: 'user-1', ignoredAt: 1 }],
      }),
      'utf-8',
    );

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');
    const previousEntry = {
      version: '1.0.0',
      authorId: 'old-owner',
      folderHash: 'old-hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed' as const,
    };

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/backup-fail-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return { items: [{ slug: 'backup-fail-skill', owner: { slug: 'owner' }, isMine: false }] };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
    vi.mocked(registryService.getInstall).mockResolvedValue(previousEntry);
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);
    const originalMkdir = fs.promises.mkdir.bind(fs.promises);
    const mkdirSpy = vi
      .spyOn(fs.promises, 'mkdir')
      .mockImplementation(async (...args: Parameters<typeof fs.promises.mkdir>) => {
        const [target] = args;
        if (String(target).includes(`${path.sep}skillhub${path.sep}backups${path.sep}`)) {
          throw new Error('backup disk full');
        }
        return originalMkdir(...args);
      });

    try {
      const result = await install(
        {
          name: 'backup-fail-skill',
          installPath: finalDir,
          version: '2.0.0',
          force: true,
        },
        () => {},
      );

      expect(result.success).toBe(false);
      if (!result.success) expect(result.errorCode).toBe('WRITE_FAILED');
      expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf-8')).toBe('old content');
      expect(registryService.addInstall).toHaveBeenLastCalledWith(
        'backup-fail-skill',
        finalDir,
        previousEntry,
      );
      expect(
        fs.readdirSync(path.dirname(finalDir)).filter((name) => name.includes('.xdt-replacing-')),
      ).toEqual([]);
      const stored = JSON.parse(fs.readFileSync(prefPath, 'utf-8')) as {
        ignoredSkills: Array<{ name: string; userId: string }>;
      };
      expect(stored.ignoredSkills).toMatchObject([{ name: 'backup-fail-skill', userId: 'user-1' }]);
    } finally {
      mkdirSpy.mockRestore();
    }
  });

  it('removes the new registry entry when backup failure cannot restore the old registry entry', async () => {
    const finalDir = path.join(TEST_ROOT, 'skills', 'backup-registry-restore-fail-skill');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'old content');

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');
    const previousEntry = {
      version: '1.0.0',
      authorId: 'old-owner',
      folderHash: 'old-hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed' as const,
    };

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/backup-registry-restore-fail-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return {
          items: [
            { slug: 'backup-registry-restore-fail-skill', owner: { slug: 'owner' }, isMine: false },
          ],
        };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
    vi.mocked(registryService.getInstall).mockResolvedValue(previousEntry);
    vi.mocked(registryService.removeInstall).mockResolvedValue(undefined);
    vi.mocked(registryService.addInstall)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('registry locked'));
    const originalMkdir = fs.promises.mkdir.bind(fs.promises);
    const mkdirSpy = vi
      .spyOn(fs.promises, 'mkdir')
      .mockImplementation(async (...args: Parameters<typeof fs.promises.mkdir>) => {
        const [target] = args;
        if (String(target).includes(`${path.sep}skillhub${path.sep}backups${path.sep}`)) {
          throw new Error('backup disk full');
        }
        return originalMkdir(...args);
      });

    try {
      const result = await install(
        {
          name: 'backup-registry-restore-fail-skill',
          installPath: finalDir,
          version: '2.0.0',
          force: true,
        },
        () => {},
      );

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorCode).toBe('WRITE_FAILED');
        expect(result.message).toContain('registry 回滚失败');
      }
      expect(fs.existsSync(finalDir)).toBe(false);
      const quarantines = fs
        .readdirSync(path.dirname(finalDir))
        .filter((name) =>
          name.includes('.xdt-rollback-registry-failed-backup-registry-restore-fail-skill-'),
        );
      expect(quarantines).toHaveLength(1);
      expect(
        fs.readFileSync(path.join(path.dirname(finalDir), quarantines[0], 'SKILL.md'), 'utf-8'),
      ).toBe('old content');
      const removeInstallMock = vi.mocked(registryService.removeInstall);
      const addInstallMock = vi.mocked(registryService.addInstall);
      expect(removeInstallMock).toHaveBeenCalledWith(
        'backup-registry-restore-fail-skill',
        finalDir,
      );
      expect(removeInstallMock.mock.invocationCallOrder[0]).toBeLessThan(
        addInstallMock.mock.invocationCallOrder[1],
      );
      expect(registryService.addInstall).toHaveBeenNthCalledWith(
        2,
        'backup-registry-restore-fail-skill',
        finalDir,
        previousEntry,
      );
    } finally {
      mkdirSpy.mockRestore();
    }
  });

  it('quarantines the rolled back directory when removing the new registry entry fails', async () => {
    const finalDir = path.join(TEST_ROOT, 'skills', 'backup-registry-remove-fail-skill');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'old content');

    const zipBuf = await makeZip({ 'SKILL.md': 'new content' });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');
    const previousEntry = {
      version: '1.0.0',
      authorId: 'old-owner',
      folderHash: 'old-hash',
      installedAt: 1,
      updatedAt: 1,
      origin: 'installed' as const,
    };

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/backup-registry-remove-fail-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return {
          items: [
            { slug: 'backup-registry-remove-fail-skill', owner: { slug: 'owner' }, isMine: false },
          ],
        };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
    vi.mocked(registryService.getInstall).mockResolvedValue(previousEntry);
    vi.mocked(registryService.addInstall).mockResolvedValue(undefined);
    vi.mocked(registryService.removeInstall).mockRejectedValue(new Error('registry remove locked'));
    const originalMkdir = fs.promises.mkdir.bind(fs.promises);
    const mkdirSpy = vi
      .spyOn(fs.promises, 'mkdir')
      .mockImplementation(async (...args: Parameters<typeof fs.promises.mkdir>) => {
        const [target] = args;
        if (String(target).includes(`${path.sep}skillhub${path.sep}backups${path.sep}`)) {
          throw new Error('backup disk full');
        }
        return originalMkdir(...args);
      });

    try {
      const result = await install(
        {
          name: 'backup-registry-remove-fail-skill',
          installPath: finalDir,
          version: '2.0.0',
          force: true,
        },
        () => {},
      );

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorCode).toBe('WRITE_FAILED');
        expect(result.message).toContain('registry 回滚失败');
      }
      expect(fs.existsSync(finalDir)).toBe(false);
      const quarantines = fs
        .readdirSync(path.dirname(finalDir))
        .filter((name) =>
          name.includes('.xdt-rollback-registry-failed-backup-registry-remove-fail-skill-'),
        );
      expect(quarantines).toHaveLength(1);
      expect(
        fs.readFileSync(path.join(path.dirname(finalDir), quarantines[0], 'SKILL.md'), 'utf-8'),
      ).toBe('old content');
      expect(registryService.removeInstall).toHaveBeenCalledWith(
        'backup-registry-remove-fail-skill',
        finalDir,
      );
    } finally {
      mkdirSpy.mockRestore();
    }
  });

  it('refuses installation and uninstall while another client holds the filesystem lease', async () => {
    const { acquireSharedSkillMutationLease } = await import('../sharedMutationLease');
    const { install, uninstall } = await import('../installService.desktop');
    const { inspectLocalSkillTarget } = await import('../localSkillTarget');
    const { shell } = await import('electron');
    const finalDir = path.join(TEST_ROOT, '.agents', 'skills', 'external-client');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), 'original');
    const target = inspectLocalSkillTarget(finalDir, [finalDir])!;
    const release = await acquireSharedSkillMutationLease(['external-client']);
    expect(release).not.toBeNull();
    try {
      expect((await uninstall(finalDir, target)).success).toBe(false);
      expect(
        (
          await install(
            { name: 'external-client', installPath: finalDir, version: '1.0.0' },
            () => {},
          )
        ).success,
      ).toBe(false);
      expect(shell.trashItem).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(finalDir, 'SKILL.md'), 'utf8')).toBe('original');
    } finally {
      await release!();
    }
  });

  it('rejects install while a learn apply holds the shared lock; other names unaffected', async () => {
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { tryAcquireSkillInstallLock } = await import('../installLock');
    const { install } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    const releaseLearn = tryAcquireSkillInstallLock('locked-skill', 'learn-apply')!;
    const lstatSpy = vi.spyOn(fs.promises, 'lstat');
    try {
      const result = await install(
        {
          name: 'locked-skill',
          installPath: path.join(TEST_ROOT, 'skills', 'locked-skill'),
          version: '1.0.0',
        },
        () => {},
      );
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorCode).toBe('INTERNAL');
        expect(result.message).toContain('learn');
      }
      expect(vi.mocked(serverApiFetch)).not.toHaveBeenCalled();
      expect(vi.mocked(net.fetch)).not.toHaveBeenCalled();
      expect(lstatSpy).not.toHaveBeenCalled();
      lstatSpy.mockRestore();

      const zipBuf = await makeZip({ 'SKILL.md': 'content' });
      vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
        if (apiPath.includes('/download')) {
          return {
            url: 'https://oss.example.com/other-skill.zip',
            expiresAt: '2030-01-01T00:00:00.000Z',
            fileHash: 'file-hash',
            fileSize: zipBuf.byteLength,
            zipSha256: sha256(zipBuf),
          };
        }
        if (apiPath.includes('/batch-detail')) {
          return { items: [{ slug: 'other-skill', owner: { slug: 'owner' }, isMine: false }] };
        }
        throw new Error(`unexpected api path ${apiPath}`);
      });
      vi.mocked(net.fetch).mockResolvedValue(mockDownload(zipBuf));
      const ok = await install(
        {
          name: 'other-skill',
          installPath: path.join(TEST_ROOT, 'skills', 'other-skill'),
          version: '1.0.0',
        },
        () => {},
      );
      expect(ok.success).toBe(true);
    } finally {
      lstatSpy.mockRestore();
      releaseLearn();
    }
  });

  it('holds the shared lock for the whole install; learn-side acquire fails until done', async () => {
    const zipBuf = await makeZip({ 'SKILL.md': 'content' });
    const { net } = await import('electron');
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { getSkillInstallLockOwner, tryAcquireSkillInstallLock } = await import('../installLock');
    const { install } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/race-skill.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      if (apiPath.includes('/batch-detail')) {
        return { items: [{ slug: 'race-skill', owner: { slug: 'owner' }, isMine: false }] };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    let releaseDownload: (() => void) | undefined;
    vi.mocked(net.fetch).mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        releaseDownload = resolve;
      });
      return mockDownload(zipBuf);
    });

    const installing = install(
      {
        name: 'race-skill',
        installPath: path.join(TEST_ROOT, 'skills', 'race-skill'),
        version: '1.0.0',
      },
      () => {},
    );
    await vi.waitFor(() => {
      expect(releaseDownload).toBeDefined();
    });

    expect(getSkillInstallLockOwner('race-skill')).toBe('market-install');
    expect(tryAcquireSkillInstallLock('race-skill', 'learn-apply')).toBeNull();
    const other = tryAcquireSkillInstallLock('race-unrelated', 'learn-apply');
    expect(other).not.toBeNull();
    other!();

    releaseDownload!();
    const result = await installing;
    expect(result.success).toBe(true);
    expect(getSkillInstallLockOwner('race-skill')).toBeNull();
  });

  it('aborts the market lookup and skips the download request after cancellation', async () => {
    const { getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { install, cancelInstall } = await import('../installService.desktop');
    vi.mocked(getCurrentUserId).mockReturnValue('user-1');

    const entered = Promise.withResolvers<AbortSignal | undefined>();
    const reply = Promise.withResolvers<{ version: string }>();
    vi.mocked(serverApiFetch).mockImplementationOnce((_route, options) => {
      entered.resolve(options?.signal);
      return reply.promise;
    });
    const finalDir = path.join(TEST_ROOT, 'skills', 'cancel-lookup');
    const installing = install({ name: 'cancel-lookup', installPath: finalDir }, () => {});
    const signal = await entered.promise;
    const cancelled = cancelInstall('cancel-lookup');
    reply.resolve({ version: '1.0.0' });

    expect(await installing).toMatchObject({ success: false, errorCode: 'CANCELLED' });
    expect(cancelled).toBe(true);
    expect(signal?.aborted).toBe(true);
    expect(serverApiFetch).toHaveBeenCalledOnce();
    expect(fs.existsSync(finalDir)).toBe(false);
  });

  it('cancels an in-flight install when the data owner changes', async () => {
    const zipBuf = await makeZip({ 'SKILL.md': 'content' });
    const { net } = await import('electron');
    const { getCurrentDataOwnerId, getCurrentUserId } = await import('../../authManager');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { registryService } = await import('../registry');
    const { install } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(getCurrentDataOwnerId).mockReturnValue('owner-1');
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath.includes('/download')) {
        return {
          url: 'https://oss.example.com/owner-race.zip',
          expiresAt: '2030-01-01T00:00:00.000Z',
          fileHash: 'file-hash',
          fileSize: zipBuf.byteLength,
          zipSha256: sha256(zipBuf),
        };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });
    let releaseDownload: (() => void) | undefined;
    vi.mocked(net.fetch).mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        releaseDownload = resolve;
      });
      return mockDownload(zipBuf);
    });

    const finalDir = path.join(TEST_ROOT, 'skills', 'owner-race');
    const installing = install(
      { name: 'owner-race', installPath: finalDir, version: '1.0.0' },
      () => {},
    );
    await vi.waitFor(() => expect(releaseDownload).toBeDefined());

    vi.mocked(getCurrentDataOwnerId).mockReturnValue('owner-2');
    releaseDownload!();

    const result = await installing;
    expect(result).toEqual({ success: false, errorCode: 'CANCELLED', message: '已取消' });
    expect(fs.existsSync(finalDir)).toBe(false);
    expect(vi.mocked(registryService.addInstall)).not.toHaveBeenCalled();
  });

  it.each([
    ['install-first', 'source', 'alias'],
    ['uninstall-first', 'source', 'alias'],
    ['install-first', 'Foo', 'foo'],
    ['uninstall-first', 'Foo', 'foo'],
  ])('locks import entries against install (%s, %s, %s)', async (order, sourceName, aliasName) => {
    const source = path.join(TEST_ROOT, 'checkout', sourceName);
    const alias = path.join(TEST_ROOT, '.agents', 'skills', aliasName);
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), 'external content');
    makeDirectoryLink(alias, source);
    const { inspectLocalSkillTarget } = await import('../localSkillTarget');
    const { tryAcquireSkillInstallLock, getSkillInstallLockOwner } = await import('../installLock');
    const { uninstall, install } = await import('../installService.desktop');
    const { getCurrentUserId } = await import('../../authManager');
    const { shell } = await import('electron');
    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    const { registryService } = await import('../registry');
    vi.mocked(registryService.getInstall).mockResolvedValue(null);
    vi.mocked(registryService.readManifest).mockResolvedValue(null);
    vi.mocked(registryService.listAllInstalls).mockResolvedValue([]);
    const target = inspectLocalSkillTarget(source, [alias])!;
    if (order === 'install-first') {
      const releaseInstall = tryAcquireSkillInstallLock(aliasName, 'market-install')!;
      try {
        expect((await uninstall(source, target)).success).toBe(false);
        expect(shell.trashItem).not.toHaveBeenCalled();
        expect(getSkillInstallLockOwner(sourceName)).toBe(
          sourceName.toLowerCase() === aliasName.toLowerCase() ? 'market-install' : null,
        );
      } finally {
        releaseInstall();
      }
    } else {
      let finishTrash: (() => void) | undefined;
      vi.mocked(shell.trashItem).mockImplementationOnce(async (entry) => {
        const { acquireSharedSkillMutationLease } = await import('../sharedMutationLease');
        expect(await acquireSharedSkillMutationLease([aliasName])).toBeNull();
        expect(await acquireSharedSkillMutationLease([sourceName])).toBeNull();
        await new Promise<void>((resolve) => {
          finishTrash = resolve;
        });
        await fs.promises.rename(entry, path.join(TEST_ROOT, 'trashed-alias'));
      });
      const removing = uninstall(source, target);
      await vi.waitFor(() => expect(finishTrash).toBeDefined());
      try {
        expect(
          (await install({ name: aliasName, installPath: alias, version: '1' }, () => {})).success,
        ).toBe(false);
        expect(getSkillInstallLockOwner(aliasName)).toBe('market-uninstall');
      } finally {
        finishTrash!();
      }
      expect(await removing).toEqual({ success: true });
    }
    expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe('external content');
    expect(getSkillInstallLockOwner(aliasName)).toBeNull();
    expect(getSkillInstallLockOwner(sourceName)).toBeNull();
  });

  it('rejects physical uninstall while a differently cased market name holds the lock', async () => {
    const { source, target } = await localFixture('Foo');
    const { tryAcquireSkillInstallLock } = await import('../installLock');
    const { uninstall } = await import('../installService.desktop');
    const { shell } = await import('electron');
    const release = tryAcquireSkillInstallLock('foo', 'market-install')!;
    try {
      expect((await uninstall(source, target)).success).toBe(false);
      expect(shell.trashItem).not.toHaveBeenCalled();
      expect(fs.existsSync(source)).toBe(true);
    } finally {
      release();
    }
  });

  it('rejects uninstall while a learn apply holds the shared lock', async () => {
    const dir = path.join(TEST_ROOT, '.agents', 'skills', 'locked-skill');
    fs.mkdirSync(dir, { recursive: true });
    const { getCurrentUserId } = await import('../../authManager');
    const { registryService } = await import('../registry');
    const { tryAcquireSkillInstallLock } = await import('../installLock');
    const { uninstall } = await import('../installService.desktop');

    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    const releaseLearn = tryAcquireSkillInstallLock('locked-skill', 'learn-apply')!;
    try {
      const result = await uninstall(dir);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorCode).toBe('INTERNAL');
        expect(result.message).toContain('learn');
      }
      expect(fs.existsSync(dir)).toBe(true);
      expect(vi.mocked(registryService.removeInstall)).not.toHaveBeenCalled();
    } finally {
      releaseLearn();
    }
  });
});
