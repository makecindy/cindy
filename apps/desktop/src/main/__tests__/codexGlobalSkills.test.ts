import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CODEX_LEGACY_CODEX_SKILLS_LINK_NAME,
  CODEX_SHARED_AGENTS_SKILLS_LINK_NAME,
  codexGlobalSkillsPaths,
  codexManagedSkillLinkName,
  prepareCodexGlobalSkillsLinks,
} from '../maker-host/codex-global-skills';
import { removeManagedLink } from '../maker-host/managed-dir-links';

let tmpDirs: string[] = [];

async function makeTmpDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-global-skills-'));
  tmpDirs.push(dir);
  return dir;
}

async function writeSkill(skillsDir: string, name: string): Promise<void> {
  const skillDir = path.join(skillsDir, name);
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: test skill\n---\n\nbody\n`,
    'utf8',
  );
}

async function sameRealPath(a: string, b: string): Promise<boolean> {
  const [ra, rb] = await Promise.all([fs.realpath(a), fs.realpath(b)]);
  const normalize = (value: string) =>
    process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalize(ra) === normalize(rb);
}

afterEach(async () => {
  vi.restoreAllMocks();
  const dirs = tmpDirs;
  tmpDirs = [];
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('prepareCodexGlobalSkillsLinks', () => {
  it('loads only verified individual sources, retires old aggregates and preserves foreign occupants', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const codexHome = path.join(root, 'codex');
    const ownerA = path.join(
      root,
      'owner-a',
      'ghost-install-state',
      'skill-snapshots',
      'example',
      'rev',
    );
    const ownerB = path.join(
      root,
      'owner-b',
      'ghost-install-state',
      'skill-snapshots',
      'example',
      'rev',
    );
    await writeSkill(path.join(ownerA, 'skills'), 'learn');
    await writeSkill(path.join(ownerB, 'skills'), 'learn');
    const projection = path.join(root, 'owner-a', 'ghost-install-state', 'agent-skills', 'skills');
    await writeSkill(projection, 'unapproved--extra');
    await fs.mkdir(path.join(codexHome, 'skills'), { recursive: true });
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(projection, path.join(codexHome, 'skills', 'cindy-1'), linkType);
    const foreign = path.join(root, 'foreign');
    await fs.mkdir(foreign);
    await fs.symlink(foreign, path.join(codexHome, 'skills', 'cindy-foreign'), linkType);
    await fs.mkdir(path.join(codexHome, 'skills', 'cindy-user-directory'));
    const command = 'cindy-plugin-example:learn';
    const link = path.join(codexHome, 'skills', codexManagedSkillLinkName(command));
    const options = (owner: string) => ({
      homeDir,
      managedRoots: [root],
      managedSkills: [
        {
          path: path.join(owner, 'skills', 'learn', 'SKILL.md'),
          claudeCommandName: command,
        },
      ],
    });
    await prepareCodexGlobalSkillsLinks(codexHome, options(ownerA));
    expect(await sameRealPath(link, path.join(ownerA, 'skills', 'learn'))).toBe(true);
    await expect(fs.lstat(path.join(codexHome, 'skills', 'cindy-1'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await fs.readdir(projection)).toEqual(['unapproved--extra']);
    await prepareCodexGlobalSkillsLinks(codexHome, options(ownerB));
    expect(await sameRealPath(link, path.join(ownerB, 'skills', 'learn'))).toBe(true);
    await prepareCodexGlobalSkillsLinks(codexHome, {
      homeDir,
      managedRoots: [root],
      managedSkills: [],
    });
    await expect(fs.lstat(link)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await sameRealPath(path.join(codexHome, 'skills', 'cindy-foreign'), foreign)).toBe(true);
    expect(
      (await fs.stat(path.join(codexHome, 'skills', 'cindy-user-directory'))).isDirectory(),
    ).toBe(true);
    await fs.symlink(foreign, link, linkType);
    await expect(prepareCodexGlobalSkillsLinks(codexHome, options(ownerA))).rejects.toThrow(
      'foreign skill link is preserved',
    );
    expect(await sameRealPath(link, foreign)).toBe(true);
    await expect(fs.stat(path.join(homeDir, '.agents'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(path.join(homeDir, '.claude'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('explains how to recover from EISDIR during Skill link creation and accepts a later retry', async () => {
    const homeDir = await makeTmpDir();
    const codexHome = path.join(homeDir, 'history');
    const root = path.join(homeDir, 'shared-system-skills');
    await writeSkill(root, 'example');
    const options = {
      homeDir,
      managedRoots: [root],
      managedSkills: [{ path: path.join(root, 'example', 'SKILL.md'), claudeCommandName: 'example' }],
    };
    const link = vi.spyOn(fs, 'symlink').mockRejectedValueOnce(
      Object.assign(new Error('private source path'), { code: 'EISDIR', syscall: 'symlink' }),
    );
    const attempt = prepareCodexGlobalSkillsLinks(codexHome, options);
    await expect(attempt).rejects.toThrow(/cindy-example.*EISDIR.*CODEX_HOME.*skills.*NTFS.*retry/i);
    await expect(attempt).rejects.not.toThrow('private source path');
    expect(link).toHaveBeenCalledTimes(1);
    const retry = await prepareCodexGlobalSkillsLinks(codexHome, options);
    expect(retry.sources.find(source => source.name === 'cindy-example')?.status).toBe('linked');
    const next = await prepareCodexGlobalSkillsLinks(codexHome, options);
    expect(next.sources.find(source => source.name === 'cindy-example')?.status).toBe('kept');
    expect(link).toHaveBeenCalledTimes(2);
  });

  it.each(['directory-conflict', 'create-error', 'replace-error', 'missing', 'cycle'] as const)(
    'rejects an incomplete managed projection (%s) instead of reporting a successful refresh',
    async (failure) => {
      const root = await makeTmpDir();
      const codexHome = path.join(root, 'codex');
      const snapshots = path.join(root, 'ghost-install-state', 'skill-snapshots');
      const command = 'cindy-plugin-example:learn';
      const link = path.join(codexHome, 'skills', codexManagedSkillLinkName(command));
      await fs.mkdir(path.dirname(link), { recursive: true });
      await writeSkill(snapshots, 'old');
      await writeSkill(snapshots, 'current');
      let source = path.join(snapshots, 'current');
      if (failure === 'directory-conflict') {
        await fs.mkdir(link);
        await fs.writeFile(path.join(link, 'keep.txt'), 'user-owned');
      } else if (failure === 'replace-error') {
        await fs.symlink(
          path.join(snapshots, 'old'),
          link,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
        const unlink = fs.unlink;
        vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
          if (target === link) throw Object.assign(new Error('locked entry'), { code: 'EACCES' });
          return unlink(target);
        });
      } else if (failure === 'create-error') {
        vi.spyOn(fs, 'symlink').mockRejectedValue(
          Object.assign(new Error('link denied'), { code: 'EACCES' }),
        );
      } else if (failure === 'missing') {
        source = path.join(snapshots, 'missing');
      } else {
        source = path.join(codexHome, 'skills', 'cycle');
        await writeSkill(path.dirname(source), 'cycle');
      }
      await expect(
        prepareCodexGlobalSkillsLinks(codexHome, {
          homeDir: path.join(root, 'home'),
          managedRoots: [root],
          managedSkills: [{ path: path.join(source, 'SKILL.md'), claudeCommandName: command }],
        }),
      ).rejects.toThrow('Cannot prepare Codex managed Skill');
      if (failure === 'directory-conflict')
        expect(await fs.readFile(path.join(link, 'keep.txt'), 'utf8')).toBe('user-owned');
      if (failure === 'replace-error')
        expect(await sameRealPath(link, path.join(snapshots, 'old'))).toBe(true);
      expect(await fs.readFile(path.join(snapshots, 'current', 'SKILL.md'), 'utf8')).toContain(
        'body',
      );
    },
  );

  it('links legacy Codex and shared agent skills directly under the custom CODEX_HOME skills root', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const codexHome = path.join(root, 'xdt-codex-home');
    const legacySkills = path.join(homeDir, '.codex', 'skills');
    const agentsSkills = path.join(homeDir, '.agents', 'skills');
    await writeSkill(legacySkills, 'legacy-skill');
    await writeSkill(agentsSkills, 'shared-skill');

    const result = await prepareCodexGlobalSkillsLinks(codexHome, { homeDir });
    const paths = codexGlobalSkillsPaths(codexHome, homeDir);

    expect(result.changed).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(path.basename(paths.legacyCodexSkillsLink)).toBe(CODEX_LEGACY_CODEX_SKILLS_LINK_NAME);
    expect(path.basename(paths.sharedAgentsSkillsLink)).toBe(CODEX_SHARED_AGENTS_SKILLS_LINK_NAME);
    expect(await sameRealPath(paths.legacyCodexSkillsLink, legacySkills)).toBe(true);
    expect(await sameRealPath(paths.sharedAgentsSkillsLink, agentsSkills)).toBe(true);
  });

  it('removes a managed junction without deleting its real skill directory', async () => {
    const root = await makeTmpDir();
    const source = path.join(root, 'home', '.agents', 'skills');
    const link = path.join(root, 'codex', 'skills', 'xdt-agents');
    await writeSkill(source, 'keep');
    await fs.writeFile(path.join(source, '.git'), 'gitdir: separate-worktree');
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(source, link, process.platform === 'win32' ? 'junction' : 'dir');
    const rm = fs.rm;
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (target === link && options?.recursive) {
        throw Object.assign(new Error('unsafe recursive junction removal'), { code: 'EPERM' });
      }
      return rm(target, options);
    });
    if (process.platform === 'win32') {
      const unlink = fs.unlink;
      vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
        if (target === link) throw Object.assign(new Error('junction unlink denied'), { code: 'EPERM' });
        return unlink(target);
      });
    }

    expect(await removeManagedLink(link)).toBe(true);
    await expect(fs.lstat(link)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(source, 'keep', 'SKILL.md'), 'utf8')).toContain('body');
    expect(await fs.readFile(path.join(source, '.git'), 'utf8')).toBe('gitdir: separate-worktree');
  });

  it('retires legacy aggregate junctions without deleting their skill sources', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const codexHome = path.join(root, 'codex');
    const source = path.join(homeDir, '.agents', 'skills');
    const legacyAggregate = path.join(codexHome, 'global_skills');
    await writeSkill(source, 'keep');
    await fs.writeFile(path.join(source, '.git'), 'gitdir: separate-worktree');
    await fs.mkdir(legacyAggregate, { recursive: true });
    const legacyLink = path.join(legacyAggregate, 'agents');
    await fs.symlink(source, legacyLink, process.platform === 'win32' ? 'junction' : 'dir');
    const rm = fs.rm;
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (target === legacyLink && options?.recursive) {
        throw Object.assign(new Error('unsafe recursive junction removal'), { code: 'EPERM' });
      }
      return rm(target, options);
    });

    await prepareCodexGlobalSkillsLinks(codexHome, { homeDir });

    await expect(fs.lstat(legacyAggregate)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(source, 'keep', 'SKILL.md'), 'utf8')).toContain('body');
    expect(await fs.readFile(path.join(source, '.git'), 'utf8')).toBe('gitdir: separate-worktree');
  });

  it('skips missing source roots without failing the scan-entry setup', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const codexHome = path.join(root, 'xdt-codex-home');
    const legacySkills = path.join(homeDir, '.codex', 'skills');
    await writeSkill(legacySkills, 'legacy-skill');

    const result = await prepareCodexGlobalSkillsLinks(codexHome, { homeDir });
    const paths = codexGlobalSkillsPaths(codexHome, homeDir);

    expect(await sameRealPath(paths.legacyCodexSkillsLink, legacySkills)).toBe(true);
    expect(result.sources.find((source) => source.name === 'codex')?.status).toMatch(/linked|kept/);
    expect(result.sources.find((source) => source.name === 'agents')?.status).toBe('missing');
  });

  it('re-prepares the private built-in Skill links of an isolated profile outside appData (#20156)', async () => {
    const root = await makeTmpDir();
    const appDataDir = path.join(root, 'app-data');
    const codexHome = path.join(root, 'codex-home');
    const privateRoot = path.join(root, 'custom-sandbox', 'system-skills');
    const bundle = (version: number) =>
      `v${version}-0123456789abcdef-1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d`;
    const oldBundle = path.join(privateRoot, '.versions', bundle(402), 'learn');
    const newBundle = path.join(privateRoot, '.versions', bundle(406), 'learn');
    await writeSkill(path.dirname(oldBundle), 'learn');
    await writeSkill(path.dirname(newBundle), 'learn');
    const command = 'cindy:cindy:learn';
    const link = path.join(codexHome, 'skills', codexManagedSkillLinkName(command));
    const managedSkill = (bundleDir: string) => [{ path: path.join(bundleDir, 'SKILL.md'), claudeCommandName: command }];

    await prepareCodexGlobalSkillsLinks(codexHome, { appDataDir, managedRoots: [privateRoot], managedSkills: managedSkill(oldBundle) });
    expect(await sameRealPath(link, oldBundle)).toBe(true);

    const upgraded = await prepareCodexGlobalSkillsLinks(codexHome, {
      appDataDir, managedRoots: [privateRoot], managedSkills: managedSkill(newBundle),
    });

    expect(upgraded.warnings).toEqual([]);
    expect(await sameRealPath(link, newBundle)).toBe(true);
  });

  it('keeps a link under a private root when it is not a published built-in bundle', async () => {
    const root = await makeTmpDir();
    const appDataDir = path.join(root, 'app-data');
    const codexHome = path.join(root, 'codex-home');
    const privateRoot = path.join(root, 'custom-sandbox', 'system-skills');
    const foreign = path.join(privateRoot, 'notes', 'learn');
    await writeSkill(path.dirname(foreign), 'learn');
    const link = path.join(codexHome, 'skills', codexManagedSkillLinkName('cindy:cindy:learn'));
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(foreign, link, process.platform === 'win32' ? 'junction' : 'dir');

    await prepareCodexGlobalSkillsLinks(codexHome, { appDataDir, managedRoots: [privateRoot] });

    expect(await sameRealPath(link, foreign)).toBe(true);
  });

  it('removes a stale managed link when its source root disappears', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const codexHome = path.join(root, 'xdt-codex-home');
    const legacySkills = path.join(homeDir, '.codex', 'skills');
    await writeSkill(legacySkills, 'legacy-skill');

    const paths = codexGlobalSkillsPaths(codexHome, homeDir);
    await prepareCodexGlobalSkillsLinks(codexHome, { homeDir });
    expect(await sameRealPath(paths.legacyCodexSkillsLink, legacySkills)).toBe(true);

    await fs.rm(legacySkills, { recursive: true, force: true });
    const result = await prepareCodexGlobalSkillsLinks(codexHome, { homeDir });

    expect(result.sources.find((source) => source.name === 'codex')?.status).toBe('missing');
    await expect(fs.lstat(paths.legacyCodexSkillsLink)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not replace a non-managed directory at a source link path', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const codexHome = path.join(root, 'xdt-codex-home');
    const legacySkills = path.join(homeDir, '.codex', 'skills');
    await writeSkill(legacySkills, 'legacy-skill');

    const paths = codexGlobalSkillsPaths(codexHome, homeDir);
    const conflictingDir = paths.legacyCodexSkillsLink;
    await fs.mkdir(conflictingDir, { recursive: true });
    await fs.writeFile(path.join(conflictingDir, 'keep.txt'), 'do not remove', 'utf8');

    const result = await prepareCodexGlobalSkillsLinks(codexHome, { homeDir });

    expect(result.sources.find((source) => source.name === 'codex')?.status).toBe('conflict');
    await expect(fs.readFile(path.join(conflictingDir, 'keep.txt'), 'utf8')).resolves.toBe(
      'do not remove',
    );
    expect(
      result.warnings.some((warning) => warning.includes('cannot link Codex codex skills')),
    ).toBe(true);
  });

  it('removes the old aggregate scan link without deleting non-managed files', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const codexHome = path.join(root, 'xdt-codex-home');
    const legacySkills = path.join(homeDir, '.codex', 'skills');
    await writeSkill(legacySkills, 'legacy-skill');

    const oldAggregateDir = path.join(codexHome, 'global_skills');
    const oldScanEntry = path.join(codexHome, 'skills', 'xdt-global');
    await fs.mkdir(path.join(codexHome, 'skills'), { recursive: true });
    await fs.mkdir(oldAggregateDir, { recursive: true });
    await fs.symlink(
      oldAggregateDir,
      oldScanEntry,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await fs.writeFile(path.join(oldAggregateDir, 'keep.txt'), 'do not remove', 'utf8');

    await prepareCodexGlobalSkillsLinks(codexHome, { homeDir });
    const paths = codexGlobalSkillsPaths(codexHome, homeDir);

    await expect(fs.lstat(oldScanEntry)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readFile(path.join(oldAggregateDir, 'keep.txt'), 'utf8')).resolves.toBe(
      'do not remove',
    );
    expect(await sameRealPath(paths.legacyCodexSkillsLink, legacySkills)).toBe(true);
  });

  it.each([
    ['CindyGlobal', 'CindyGlobal-dev2-personal'],
    ['Cindy', 'CindyGlobal'],
    ['CindyDev', 'Cindy-dev2'],
  ] as const)(
    'replaces active and retires obsolete managed links created by sibling profile %s when switching to %s',
    async (siblingProfile, currentProfile) => {
      const root = await makeTmpDir();
      const homeDir = path.join(root, 'home');
      const appDataDir = path.join(root, 'app-data');
      const codexHome = path.join(homeDir, '.codex');
      const sharedBuiltInRoot = path.join(appDataDir, 'Cindy', 'shared-system-skills');
      const siblingDir = path.join(appDataDir, siblingProfile);
      const currentDir = path.join(appDataDir, currentProfile);
      const siblingPrSnapshot = path.join(
        siblingDir,
        'owners',
        'abae59844621cadf5062',
        'ghost-install-state',
        'skill-snapshots',
        '_ns',
        '_root',
        'cindy-github',
        'rev-a',
      );
      const siblingOnlySnapshot = path.join(
        siblingDir,
        'owners',
        'abae59844621cadf5062',
        'ghost-install-state',
        'skill-snapshots',
        '_ns',
        '_root',
        'sibling-only',
        'rev-a',
      );
      const currentPrSnapshot = path.join(
        currentDir,
        'owners',
        'abae59844621cadf5062',
        'ghost-install-state',
        'skill-snapshots',
        '_ns',
        '_root',
        'cindy-github',
        'rev-b',
      );
      await writeSkill(path.join(siblingPrSnapshot, 'skills'), 'pr');
      await writeSkill(path.join(siblingOnlySnapshot, 'skills'), 'extra');
      await writeSkill(path.join(currentPrSnapshot, 'skills'), 'pr');

      const prCommand = 'cindy-plugin-_root__cindy-github:pr';
      const extraCommand = 'cindy-plugin-_root__sibling-only:extra';
      const prLink = path.join(codexHome, 'skills', codexManagedSkillLinkName(prCommand));
      const extraLink = path.join(codexHome, 'skills', codexManagedSkillLinkName(extraCommand));

      await prepareCodexGlobalSkillsLinks(codexHome, {
        homeDir,
        appDataDir,
        managedRoots: [siblingDir, sharedBuiltInRoot],
        managedSkills: [
          { path: path.join(siblingPrSnapshot, 'skills', 'pr', 'SKILL.md'), claudeCommandName: prCommand },
          { path: path.join(siblingOnlySnapshot, 'skills', 'extra', 'SKILL.md'), claudeCommandName: extraCommand },
        ],
      });
      expect(await sameRealPath(prLink, path.join(siblingPrSnapshot, 'skills', 'pr'))).toBe(true);
      expect(await sameRealPath(extraLink, path.join(siblingOnlySnapshot, 'skills', 'extra'))).toBe(true);

      await prepareCodexGlobalSkillsLinks(codexHome, {
        homeDir,
        appDataDir,
        managedRoots: [currentDir, sharedBuiltInRoot],
        managedSkills: [
          { path: path.join(currentPrSnapshot, 'skills', 'pr', 'SKILL.md'), claudeCommandName: prCommand },
        ],
      });
      expect(await sameRealPath(prLink, path.join(currentPrSnapshot, 'skills', 'pr'))).toBe(true);
      await expect(fs.lstat(extraLink)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(path.join(siblingPrSnapshot, 'skills', 'pr', 'SKILL.md'), 'utf8')).toContain('name: pr');
      expect(await fs.readFile(path.join(siblingOnlySnapshot, 'skills', 'extra', 'SKILL.md'), 'utf8')).toContain('name: extra');

      await removeManagedLink(prLink);
      await fs.symlink(
        path.join(siblingPrSnapshot, 'skills', 'pr'),
        prLink,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      await fs.rm(siblingDir, { recursive: true, force: true });

      await prepareCodexGlobalSkillsLinks(codexHome, {
        homeDir,
        appDataDir,
        managedRoots: [currentDir, sharedBuiltInRoot],
        managedSkills: [
          { path: path.join(currentPrSnapshot, 'skills', 'pr', 'SKILL.md'), claudeCommandName: prCommand },
        ],
      });
      expect(await sameRealPath(prLink, path.join(currentPrSnapshot, 'skills', 'pr'))).toBe(true);
    },
  );

  it.each([
    {
      label: 'non-Cindy app directory under appDataDir',
      targetParts: ['OtherApp', 'owners', 'owner-a', 'ghost-install-state', 'skill-snapshots', 'p', 'rev', 'skills', 'pr'],
      relativeAppDataDir: false,
    },
    {
      label: 'dialogue workspace inside sibling Cindy profile',
      targetParts: ['CindyGlobal', 'dialogues', 'chat-1', 'ghost-install-state', 'skill-snapshots', 'p', 'rev', 'skills', 'pr'],
      relativeAppDataDir: false,
    },
    {
      label: 'non-skill directory under sibling Cindy profile owner',
      targetParts: ['CindyGlobal', 'owners', 'owner-a', 'dialogues', 'pr'],
      relativeAppDataDir: false,
    },
    {
      label: 'non-absolute appDataDir option',
      targetParts: ['CindyGlobal', 'owners', 'owner-a', 'ghost-install-state', 'skill-snapshots', 'p', 'rev', 'skills', 'pr'],
      relativeAppDataDir: true,
    },
  ])(
    'preserves foreign symlink and rejects replacement for $label',
    async ({ targetParts, relativeAppDataDir }) => {
      const root = await makeTmpDir();
      const homeDir = path.join(root, 'home');
      const appDataDir = path.join(root, 'app-data');
      const codexHome = path.join(homeDir, '.codex');
      const currentDir = path.join(appDataDir, 'CindyGlobal-dev2-personal');
      const currentSnapshot = path.join(
        currentDir,
        'owners',
        'owner-a',
        'ghost-install-state',
        'skill-snapshots',
        'p',
        'rev',
      );
      const foreignTarget = path.join(appDataDir, ...targetParts);
      await writeSkill(path.join(currentSnapshot, 'skills'), 'pr');
      await fs.mkdir(foreignTarget, { recursive: true });
      await fs.mkdir(path.join(codexHome, 'skills'), { recursive: true });

      const command = 'cindy-plugin-_root__cindy-github:pr';
      const link = path.join(codexHome, 'skills', codexManagedSkillLinkName(command));
      await fs.symlink(foreignTarget, link, process.platform === 'win32' ? 'junction' : 'dir');

      await expect(
        prepareCodexGlobalSkillsLinks(codexHome, {
          homeDir,
          appDataDir: relativeAppDataDir ? 'relative-app-data' : appDataDir,
          managedRoots: [currentDir],
          managedSkills: [
            { path: path.join(currentSnapshot, 'skills', 'pr', 'SKILL.md'), claudeCommandName: command },
          ],
        }),
      ).rejects.toThrow('foreign skill link is preserved');
      expect(await sameRealPath(link, foreignTarget)).toBe(true);
    },
  );
});
