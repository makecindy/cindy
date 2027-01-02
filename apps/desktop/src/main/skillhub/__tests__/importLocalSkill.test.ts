import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-import-local-skill-test-'));
configureAppDataDir(path.join(TEST_ROOT, 'userData'));
configureUserDataDir(path.join(TEST_ROOT, 'userData'));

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

vi.mock('../registry', () => ({
  registryService: {
    addInstall: vi.fn(),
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

vi.mock('../../authBoundaryQuarantine.js', () => ({
  withSharedGlobalSkillProjectionMutation: vi.fn(async (_ownerId: string | null, mutation: () => Promise<unknown>) => mutation()),
  assertGhostSkillProjectionBoundaryStableForOwner: vi.fn(),
}));

vi.mock('../installService', () => ({
  ensureSymlinkToShared: vi.fn(async () => undefined),
}));

afterAll(() => {
  removeTestRoot();
});

async function writeZip(files: Record<string, string | Buffer>): Promise<string> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) {
    zip.file(name, content);
  }
  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  const filePath = path.join(TEST_ROOT, `pkg-${Date.now()}-${Math.random().toString(16).slice(2)}.zip`);
  await fs.promises.writeFile(filePath, buf);
  return filePath;
}

describe('importLocalSkill zip / installPath guards', () => {
  it('does not import over a directory leased by another client', async () => {
    const { acquireSharedSkillMutationLease } = await import('../sharedMutationLease');
    const { importLocalSkill } = await import('../importLocalSkill.desktop');
    const zipPath = await writeZip({ 'SKILL.md': '---\nname: leased-import\ndescription: fixture\n---\n' });
    const target = path.join(TEST_ROOT, '.agents', 'skills', 'leased-import');
    const release = await acquireSharedSkillMutationLease(['leased-import']);
    try {
      expect(await importLocalSkill({ filePath: zipPath, installPath: target })).toMatchObject({ success: false, errorCode: 'BUSY' });
      expect(fs.existsSync(target)).toBe(false);
    } finally { await release!(); }
  });

  it.each(['md', 'zip'])('imports a GBK SKILL.md from a %s file without changing its bytes', async (kind) => {
    const { importLocalSkill } = await import('../importLocalSkill.desktop');
    const name = `gbk-from-${kind}`;
    const original = Buffer.concat([
      Buffer.from(`---\nname: ${name}\ndescription: fixture\n---\n`), Buffer.from('bcbcc4dccbb5c3f7', 'hex'),
    ]);
    let filePath = path.join(TEST_ROOT, 'SKILL.md');
    if (kind === 'md') await fs.promises.writeFile(filePath, original);
    else filePath = await writeZip({ 'SKILL.md': original });
    const target = path.join(TEST_ROOT, '.agents', 'skills', name);

    expect(await importLocalSkill({ filePath, installPath: target })).toMatchObject({ success: true });
    expect((await fs.promises.readFile(path.join(target, 'SKILL.md'))).toString('hex')).toBe(original.toString('hex'));
  });

  it('inspect rejects an oversized SKILL.md before full-budget inflate', async () => {
    const { inspectLocalSkill } = await import('../importLocalSkill.desktop');
    const huge = `---
name: huge-skill
description: too large
---

${'x'.repeat(2 * 1024 * 1024 + 100)}
`;
    const zipPath = await writeZip({ 'SKILL.md': huge });
    const result = await inspectLocalSkill({ filePath: zipPath });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorCode).toBe('EXTRACT_FAILED');
      expect(result.message).toMatch(/SKILL\.md|上限/);
    }
  });

  it('import rejects relative installPath and non-skill roots', async () => {
    const { importLocalSkill } = await import('../importLocalSkill.desktop');
    const zipPath = await writeZip({
      'SKILL.md': `---
name: demo-skill
description: A demo skill
---
`,
    });

    const relative = await importLocalSkill({
      filePath: zipPath,
      installPath: 'relative/demo-skill',
    });
    expect(relative.success).toBe(false);
    if (!relative.success) {
      expect(relative.message).toMatch(/绝对路径/);
    }

    const outside = await importLocalSkill({
      filePath: zipPath,
      installPath: path.join(TEST_ROOT, 'demo-skill'),
    });
    expect(outside.success).toBe(false);
    if (!outside.success) {
      expect(outside.message).toMatch(/\.agents\/skills|\.claude\/skills/);
    }
  });

  it('creates the Claude discovery link for a global import only when projection is allowed (#9282)', async () => {
    const shared = await import('../../maker-host/shared-global-skills.js');
    const { ensureSymlinkToShared } = await import('../installService');
    const { importLocalSkill } = await import('../importLocalSkill.desktop');
    const fakeHome = path.join(TEST_ROOT, 'claude-gate-home');
    const home = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    try {
      vi.mocked(ensureSymlinkToShared).mockClear();
      vi.mocked(shared.shouldProjectToClaudeSkills).mockResolvedValue(true);
      const onZip = await writeZip({
        'SKILL.md': '---\nname: gate-on-skill\ndescription: d.\n---\nBody\n',
      });
      const on = await importLocalSkill({ filePath: onZip });
      expect(on).toMatchObject({ success: true });
      expect(ensureSymlinkToShared).toHaveBeenCalledWith(
        path.join(fakeHome, '.claude', 'skills', 'gate-on-skill'),
        path.join(fakeHome, '.agents', 'skills', 'gate-on-skill'),
      );

      vi.mocked(ensureSymlinkToShared).mockClear();
      vi.mocked(shared.shouldProjectToClaudeSkills).mockResolvedValue(false);
      const offZip = await writeZip({
        'SKILL.md': '---\nname: gate-off-skill\ndescription: d.\n---\nBody\n',
      });
      const off = await importLocalSkill({ filePath: offZip });
      expect(off).toMatchObject({ success: true });
      expect(ensureSymlinkToShared).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(fakeHome, '.claude'))).toBe(false);
      expect(fs.existsSync(path.join(fakeHome, '.agents', 'skills', 'gate-off-skill'))).toBe(true);
    } finally {
      home.mockRestore();
      vi.mocked(shared.shouldProjectToClaudeSkills).mockResolvedValue(true);
    }
  });

  describe('bound import owner', () => {
    const accountChanged = () => Object.assign(new Error('account changed'), { code: 'SETUP_PLAN_EXPIRED' });

    async function setupBoundImport(skillName: string) {
      const auth = await import('../../authManager');
      const { registryService } = await import('../registry');
      const shared = await import('../../maker-host/shared-global-skills.js');
      const boundary = await import('../../authBoundaryQuarantine.js');
      const { importLocalSkill } = await import('../importLocalSkill.desktop');
      const fakeHome = path.join(TEST_ROOT, `bound-owner-home-${skillName}`);
      const home = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
      const skillsDir = path.join(fakeHome, '.agents', 'skills');
      const switchAccount = () => {
        vi.mocked(auth.getCurrentUserId).mockReturnValue('user-2');
        vi.mocked(auth.getCurrentDataOwnerId).mockReturnValue('user-2');
      };
      const owner = {
        userId: 'user-1',
        dataOwnerId: 'user-1',
        assertCurrent: () => {
          if (auth.getCurrentUserId() !== 'user-1' || auth.getCurrentDataOwnerId() !== 'user-1') throw accountChanged();
        },
      };
      vi.mocked(registryService.addInstall).mockReset();
      vi.mocked(shared.prepareSharedGlobalSkillLinks).mockClear();
      const filePath = await writeZip({ [`${skillName}/SKILL.md`]: `---\nname: ${skillName}\ndescription: d.\n---\nBody\n` });
      const restore = () => {
        home.mockRestore();
        vi.mocked(auth.getCurrentUserId).mockReturnValue('user-1');
        vi.mocked(auth.getCurrentDataOwnerId).mockReturnValue('user-1');
      };
      return { importLocalSkill, registryService, shared, boundary, fakeHome, skillsDir, switchAccount, owner, filePath, restore };
    }

    for (const boundary of ['directory', 'registry']) {
      it('stops migration on revoked authority before publishing the ' + boundary, async () => {
        const name = 'revoked-' + boundary;
        const t = await setupBoundImport(name);
        const states: boolean[] = [];
        const owner = { ...t.owner, async beforePublish() {
          states.push(fs.existsSync(path.join(t.skillsDir, name)));
          if (boundary === 'directory' || states.length === 2) throw accountChanged();
        } };
        try {
          await expect(t.importLocalSkill({ filePath: t.filePath, force: false, owner }))
            .rejects.toMatchObject({ code: 'SETUP_PLAN_EXPIRED' });
          expect(states).toEqual(boundary === 'directory' ? [false] : [false, true]);
          expect(fs.readdirSync(t.skillsDir)).toEqual([]);
          expect(t.registryService.addInstall).not.toHaveBeenCalled();
          expect(t.shared.prepareSharedGlobalSkillLinks).not.toHaveBeenCalled();
        } finally {
          t.restore();
        }
      });
    }

    it('publishes nothing and registers nothing when the account switches while unpacking', async () => {
      const t = await setupBoundImport('switch-unpack-skill');
      const writeFile = fs.promises.writeFile;
      const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, ...rest) => {
        if (String(file).includes('.xdt-importing-switch-unpack-skill')) t.switchAccount();
        return writeFile.call(fs.promises, file, ...rest);
      });
      try {
        await expect(t.importLocalSkill({ filePath: t.filePath, force: false, owner: t.owner }))
          .rejects.toMatchObject({ code: 'SETUP_PLAN_EXPIRED' });
        expect(spy.mock.calls.some(([file]) => String(file).includes('.xdt-importing-switch-unpack-skill'))).toBe(true);
        expect(fs.existsSync(path.join(t.skillsDir, 'switch-unpack-skill'))).toBe(false);
        expect(fs.readdirSync(t.skillsDir)).toEqual([]);
        expect(t.registryService.addInstall).not.toHaveBeenCalled();
        expect(t.shared.prepareSharedGlobalSkillLinks).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        t.restore();
      }
    });

    it('rolls back the published files when the account switches before the registry write lands', async () => {
      const t = await setupBoundImport('switch-registry-skill');
      vi.mocked(t.registryService.addInstall).mockImplementationOnce(async (_name, _path, _entry, options) => {
        t.switchAccount();
        options?.check?.();
      });
      try {
        await expect(t.importLocalSkill({ filePath: t.filePath, force: false, owner: t.owner }))
          .rejects.toMatchObject({ code: 'SETUP_PLAN_EXPIRED' });
        expect(t.registryService.addInstall).toHaveBeenCalledTimes(1);
        expect(fs.readdirSync(t.skillsDir)).toEqual([]);
        expect(t.shared.prepareSharedGlobalSkillLinks).not.toHaveBeenCalled();
      } finally {
        t.restore();
      }
    });

    it('preserves a destination that appears after the initial conflict check', async () => {
      const test = await setupBoundImport('late-destination-skill');
      const destination = path.join(test.skillsDir, 'late-destination-skill');
      const writeFile = fs.promises.writeFile;
      const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, ...args) => {
        await writeFile.call(fs.promises, file, ...args);
        if (String(file).includes('.xdt-importing-late-destination-skill')) fs.mkdirSync(destination, { recursive: true });
      });
      try {
        await expect(test.importLocalSkill({ filePath: test.filePath, force: false, owner: test.owner }))
          .resolves.toMatchObject({ success: false, errorCode: 'CONFLICT_USER_OWNED' });
        expect(fs.readdirSync(destination)).toEqual([]);
        expect(test.registryService.addInstall).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        test.restore();
      }
    });

    it('does not remove a different directory when rolling back after publication', async () => {
      const test = await setupBoundImport('rollback-destination-skill');
      const destination = path.join(test.skillsDir, 'rollback-destination-skill');
      const moved = path.join(test.fakeHome, 'displaced-skill');
      vi.mocked(test.registryService.addInstall).mockImplementationOnce(async (_name, _path, _entry, options) => {
        fs.renameSync(destination, moved);
        fs.mkdirSync(destination);
        fs.writeFileSync(path.join(destination, 'keep.txt'), 'keep');
        test.switchAccount();
        options?.check?.();
      });
      try {
        await expect(test.importLocalSkill({ filePath: test.filePath, owner: test.owner }))
          .rejects.toMatchObject({ code: 'SETUP_PLAN_EXPIRED' });
        expect(fs.readFileSync(path.join(destination, 'keep.txt'), 'utf8')).toBe('keep');
        expect(fs.existsSync(path.join(moved, 'SKILL.md'))).toBe(true);
      } finally {
        test.restore();
      }
    });

    it('does not replace a Claude link after the account switches while checking projection preferences', async () => {
      const test = await setupBoundImport('switch-claude-skill');
      const { ensureSymlinkToShared } = await import('../installService');
      const actual = await vi.importActual<typeof import('../installService')>('../installService');
      const link = path.join(test.fakeHome, '.claude', 'skills', 'switch-claude-skill');
      const existing = path.join(test.fakeHome, 'existing');
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.mkdirSync(existing);
      fs.symlinkSync(existing, link, process.platform === 'win32' ? 'junction' : 'dir');
      vi.mocked(ensureSymlinkToShared).mockImplementationOnce(actual.ensureSymlinkToShared);
      vi.mocked(test.shared.shouldProjectToClaudeSkills).mockImplementationOnce(async () => {
        test.switchAccount();
        return true;
      });
      try {
        await expect(test.importLocalSkill({ filePath: test.filePath, owner: test.owner }))
          .rejects.toMatchObject({ code: 'SETUP_PLAN_EXPIRED' });
        expect(fs.realpathSync(link)).toBe(fs.realpathSync(existing));
        expect(test.shared.prepareSharedGlobalSkillLinks).not.toHaveBeenCalled();
      } finally {
        test.restore();
      }
    });

    it('rejects when the real global projection boundary changes while the import is waiting', async () => {
      const test = await setupBoundImport('switch-global-skill');
      const actual = await vi.importActual<typeof import('../../authBoundaryQuarantine.js')>('../../authBoundaryQuarantine.js');
      const reachedProjection = Promise.withResolvers<void>();
      const releaseOwnerCommit = Promise.withResolvers<void>();
      await actual.withGhostSkillProjectionOwnerCommit({
        previousOwnerId: null, nextOwnerId: 'user-1', prepareTransition: async () => {}, commit: () => {},
      });
      const holdingBoundary = Promise.withResolvers<void>();
      const ownerCommit = actual.withGhostSkillProjectionOwnerCommit({
        previousOwnerId: 'user-1', nextOwnerId: 'user-2',
        prepareTransition: async () => {
          holdingBoundary.resolve();
          await releaseOwnerCommit.promise;
        },
        commit: test.switchAccount,
      });
      vi.mocked(test.boundary.withSharedGlobalSkillProjectionMutation).mockImplementationOnce((ownerId, mutation) => {
        const result = actual.withSharedGlobalSkillProjectionMutation(ownerId, mutation);
        reachedProjection.resolve();
        return result;
      });
      try {
        await Promise.race([holdingBoundary.promise, ownerCommit]);
        const importing = test.importLocalSkill({ filePath: test.filePath, owner: test.owner });
        await Promise.race([reachedProjection.promise, importing]);
        releaseOwnerCommit.resolve();
        await expect(importing).rejects.toMatchObject({ code: 'SETUP_PLAN_EXPIRED' });
        expect(test.shared.prepareSharedGlobalSkillLinks).not.toHaveBeenCalled();
      } finally {
        releaseOwnerCommit.resolve();
        await ownerCommit;
        test.restore();
      }
    });

    it('registers and projects under the bound owner when the account stays the same', async () => {
      const t = await setupBoundImport('steady-owner-skill');
      try {
        const result = await t.importLocalSkill({ filePath: t.filePath, force: false, owner: t.owner });
        expect(result).toMatchObject({ success: true, absolutePath: path.join(t.skillsDir, 'steady-owner-skill') });
        expect(fs.existsSync(path.join(t.skillsDir, 'steady-owner-skill', 'SKILL.md'))).toBe(true);
        expect(t.registryService.addInstall).toHaveBeenCalledWith(
          'steady-owner-skill',
          expect.any(String),
          expect.objectContaining({ authorId: 'user-1', origin: 'imported' }),
          { check: expect.any(Function) },
        );
        expect(t.shared.prepareSharedGlobalSkillLinks).toHaveBeenCalledTimes(1);
        expect(t.boundary.withSharedGlobalSkillProjectionMutation).toHaveBeenLastCalledWith('user-1', expect.any(Function));
      } finally {
        t.restore();
      }
    });
  });
});
