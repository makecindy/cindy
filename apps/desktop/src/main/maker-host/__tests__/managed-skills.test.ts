import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  root: '',
  owner: 'a',
  pending: false,
  enabled: true,
  verified: true,
  organization: false,
  official: false,
  disabled: [] as string[],
  builtInRoot: '',
}));
vi.mock('../../skillhub/activationPreferences.js', () => ({
  readDisabledSkillPathsForListing: () => state.disabled,
  skillActivationKey: (source: string) => source,
}));
vi.mock('electron', () => ({ app: { getPath: () => state.root } }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => state.owner,
  getActiveAppSession: () => ({ dataOwnerId: state.owner }),
  isAppSessionBoundaryPending: () => state.pending,
}));
vi.mock('../../authBoundaryQuarantine.js', () => ({
  withSharedGlobalSkillProjectionMutation: async (_owner: string, work: () => Promise<unknown>) =>
    work(),
}));
vi.mock('../built-in-skills.js', () => ({
  builtInSkillDescriptorsAsync: async () => [
    { name: 'learn', absolutePath: path.join(state.builtInRoot || path.join(state.root, 'shared-system-skills', 'skills'), 'learn') },
  ],
}));
vi.mock('../../cindy-brain/index.js', () => ({
  loadGhostFirstPartyFactsForGhost: () => ({ kind: 'ready', facts: {
    ghostId: state.official ? 'cindy-github' : 'my-plugin', namespace: null, installOrigin: 'manual',
    builtin: false, currentOrganization: null, marketRecord: { installed: true, source: 'market',
      scope: 'public', organizationId: null, sha256: 'a'.repeat(64), approvedPackageSha256: 'a'.repeat(64) },
  } }),
  getGhostManager: () => ({ verifyApprovedSkillSnapshot: async () => state.verified }),
  listAvailableGhostsAsync: async () => [
    {
      enabled: state.enabled,
      namespace: null,
      dir: path.join(state.root, 'cindy-brain', '_ns', '_root', 'my-plugin'),
      approvedSkillRoot: path.join(
        state.root,
        state.owner,
        'ghost-install-state',
        'skill-snapshots',
        'rev',
      ),
      manifest: {
        id: 'my-plugin',
        skill: {
          items: [{ name: 'demo', dir: 'skills/demo', description: 'Approved description' }],
        },
      },
    },
    ...(state.organization ? [{
      enabled: state.enabled,
      namespace: 'acme',
      dir: path.join(state.root, 'cindy-brain', 'my-plugin'),
      approvedSkillRoot: path.join(state.root, state.owner, 'ghost-install-state', 'skill-snapshots', 'organization'),
      manifest: { id: 'my-plugin', skill: { items: [{ name: 'demo', dir: 'skills/demo', description: 'Organization skill' }] } },
    }] : []),
  ],
}));
import {
  cindyManagedSkillRoots,
  listCindyManagedSkills,
  prepareCindyCodexSkills,
  markCindyOfficialSkills,
  runWithManagedSkillsRequestScope,
} from '../managed-skills.js';
import { codexManagedSkillLinkName } from '../codex-global-skills.js';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath.js';

async function writeSkill(root: string, slot: string, name: string) {
  const dir = path.join(root, 'skills', slot);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'SKILL.md'),
    `---\nname: "${name}"\ndescription: Fixture\n---\nBody`,
  );
}

beforeEach(async () => {
  state.root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-managed-skill-catalog-'));
  configureUserDataDir(state.root);
  configureAppDataDir(state.root);
  state.owner = 'a';
  state.pending = false;
  state.enabled = true;
  state.verified = true;
  state.organization = false;
  state.official = false;
  state.disabled = [];
  state.builtInRoot = '';
  await writeSkill(path.join(state.root, 'shared-system-skills'), 'learn', 'learn');
  await writeSkill(
    path.join(state.root, 'a', 'ghost-install-state', 'skill-snapshots', 'rev'),
    'demo',
    ' demo ',
  );
  vi.spyOn(os, 'homedir').mockReturnValue(path.join(state.root, 'user-home'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(state.root, { recursive: true, force: true });
});

describe('Cindy managed skill catalog', () => {
  it('replaces and retires legacy Codex links through a relocated shared root without cataloguing it', async () => {
    state.enabled = false;
    const profile = path.join(state.root, 'custom-profile');
    const appData = path.join(state.root, 'app-data');
    const legacy = path.join(state.root, 'external', 'shared-system-skills');
    await writeSkill(legacy, 'learn', 'learn');
    await fs.mkdir(path.join(appData, 'Cindy'), { recursive: true });
    await fs.symlink(legacy, path.join(appData, 'Cindy', 'shared-system-skills'), process.platform === 'win32' ? 'junction' : 'dir');
    state.builtInRoot = path.join(profile, 'system-skills', '.versions', 'private', 'skills');
    await writeSkill(path.dirname(state.builtInRoot), 'learn', 'learn');
    configureAppDataDir(appData);
    configureUserDataDir(profile, { isolated: true });
    const home = path.join(profile, 'codex-home');
    const link = path.join(home, 'skills', codexManagedSkillLinkName('cindy:learn'));
    const obsolete = path.join(home, 'skills', 'cindy-obsolete');
    await fs.mkdir(path.dirname(link), { recursive: true });
    const oldTarget = await fs.realpath(path.join(legacy, 'skills', 'learn'));
    for (const entry of [link, obsolete]) await fs.symlink(oldTarget, entry, process.platform === 'win32' ? 'junction' : 'dir');
    await prepareCindyCodexSkills(home);
    expect(await fs.realpath(link)).toBe(await fs.realpath(path.join(state.builtInRoot, 'learn')));
    await expect(fs.lstat(obsolete)).rejects.toMatchObject({ code: 'ENOENT' });
    await prepareCindyCodexSkills(home);
    expect(await cindyManagedSkillRoots()).toEqual([profile, path.join(profile, 'system-skills')]);
    expect((await listCindyManagedSkills()).find((skill) => skill.claudeCommandName === 'cindy:learn')?.path)
      .toBe(await fs.realpath(path.join(state.builtInRoot, 'learn', 'SKILL.md')));
    expect(await fs.readFile(path.join(oldTarget, 'SKILL.md'), 'utf8')).toContain('Body');
  });

  it('uses the private root for isolated managed projections without trusting the formal root', async () => {
    configureUserDataDir(state.root, { isolated: true });
    await expect(cindyManagedSkillRoots()).resolves.toEqual([state.root, path.join(state.root, 'system-skills')]);
    configureUserDataDir(state.root);
    await expect(cindyManagedSkillRoots()).resolves.toEqual([state.root, path.join(state.root, 'Cindy', 'shared-system-skills')]);
  });

  it('attests official sources by resolved path, never a skill name or supplied flag', async () => {
    let skills = await listCindyManagedSkills();
    expect(skills.map(skill => skill.cindyOfficial)).toEqual([true, false]);
    state.official = true;
    skills = await listCindyManagedSkills();
    expect(skills.map(skill => skill.cindyOfficial)).toEqual([true, true]);
    const source = skills[1]!.path!;
    const aliasDir = path.join(state.root, 'alias');
    await fs.symlink(path.dirname(source), aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
    const alias = path.join(aliasDir, path.basename(source));
    const foreign = path.join(state.root, 'personal.md');
    await fs.writeFile(foreign, '---\nname: pr\ncindyOfficial: true\n---');
    const catalog = [{ name: 'pr', path: alias }, { name: 'pr', path: foreign, cindyOfficial: true }];
    expect((await markCindyOfficialSkills(catalog)).map(skill => skill.cindyOfficial)).toEqual([true, false]);
    expect((await markCindyOfficialSkills(catalog))[0]?.path).toBe(alias);
    expect((await markCindyOfficialSkills(catalog, 'ssh-host')).map(skill => skill.cindyOfficial)).toEqual([false, false]);
    state.disabled = [alias];
    expect((await markCindyOfficialSkills(catalog))[0]).toMatchObject({ cindyOfficial: true, enabled: false });
    state.enabled = false;
    expect((await markCindyOfficialSkills(catalog)).map(skill => skill.cindyOfficial)).toEqual([false, false]);
  });

  it('keeps same-name root and in-place organization skills distinct through Codex projection', async () => {
    state.organization = true;
    await writeSkill(path.join(state.root, 'a', 'ghost-install-state', 'skill-snapshots', 'organization'), 'demo', 'demo');
    const skills = await listCindyManagedSkills();
    expect(skills.map(skill => skill.claudeCommandName)).toEqual([
      'cindy:learn', 'cindy-plugin-_root__my-plugin:demo', 'cindy-plugin-my-plugin:demo',
    ]);
    const home = path.join(state.root, 'codex-home');
    await prepareCindyCodexSkills(home);
    for (const skill of skills) {
      expect(await fs.realpath(path.join(home, 'skills', codexManagedSkillLinkName(skill.claudeCommandName), 'SKILL.md'))).toBe(skill.path);
    }
  });

  it('uses verified sources and manifest names despite real-directory and foreign-link projection conflicts', async () => {
    await writeSkill(path.join(state.root, 'managed-agent-skills', 'cindy'), 'learn', 'impostor');
    const ghostRoot = path.join(state.root, 'a', 'ghost-install-state', 'agent-skills');
    await writeSkill(ghostRoot, 'my-plugin--demo', 'unapproved');
    await fs.symlink(
      path.join(ghostRoot, 'skills', 'my-plugin--demo'),
      path.join(ghostRoot, 'skills', 'foreign--demo'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const skills = await listCindyManagedSkills();
    expect(skills.map((skill) => skill.claudeCommandName)).toEqual([
      'cindy:learn',
      'cindy-plugin-_root__my-plugin:demo',
    ]);
    expect(skills.map((skill) => skill.path)).toEqual(
      await Promise.all([
        fs.realpath(path.join(state.root, 'shared-system-skills', 'skills', 'learn', 'SKILL.md')),
        fs.realpath(
          path.join(
            state.root,
            'a',
            'ghost-install-state',
            'skill-snapshots',
            'rev',
            'skills',
            'demo',
            'SKILL.md',
          ),
        ),
      ]),
    );
    expect(skills[1]?.description).toBe('Approved description');
    state.owner = 'b';
    expect((await listCindyManagedSkills()).map((skill) => skill.claudeCommandName)).toEqual([
      'cindy:learn',
    ]);
  });

  it.each(['disabled', 'unverified'])(
    'does not discover a %s plugin from an occupied slot',
    async (mode) => {
      await writeSkill(
        path.join(state.root, 'a', 'ghost-install-state', 'agent-skills'),
        'my-plugin--demo',
        'demo',
      );
      if (mode === 'disabled') state.enabled = false;
      else state.verified = false;
      expect((await listCindyManagedSkills()).map((skill) => skill.claudeCommandName)).toEqual([
        'cindy:learn',
      ]);
    },
  );

  it('refuses discovery during an account boundary', async () => {
    state.pending = true;
    await expect(listCindyManagedSkills()).rejects.toThrow('Skill owner is changing');
  });

  it('revokes disabled plugin projections from default and independent Codex homes without deleting sources', async () => {
    const homes = ['default', 'account-a', 'account-b'].map((name) => path.join(state.root, name));
    const linkName = codexManagedSkillLinkName('cindy-plugin-_root__my-plugin:demo');
    const source = path.join(
      state.root,
      'a',
      'ghost-install-state',
      'skill-snapshots',
      'rev',
      'skills',
      'demo',
      'SKILL.md',
    );
    for (const home of homes) {
      await prepareCindyCodexSkills(home);
      expect(await fs.realpath(path.join(home, 'skills', linkName, 'SKILL.md'))).toBe(
        await fs.realpath(source),
      );
      await fs.mkdir(path.join(home, 'skills', 'cindy-user-owned'));
    }
    state.enabled = false;
    for (const home of homes) {
      await prepareCindyCodexSkills(home);
      await expect(fs.lstat(path.join(home, 'skills', linkName))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect((await fs.stat(path.join(home, 'skills', 'cindy-user-owned'))).isDirectory()).toBe(
        true,
      );
    }
    expect(await fs.readFile(source, 'utf8')).toContain('Fixture');
  });

  it('deduplicates managed skill discovery within one request scope without caching across requests', async () => {
    const first = await runWithManagedSkillsRequestScope(async () => {
      const a = await listCindyManagedSkills();
      state.enabled = false;
      const b = await listCindyManagedSkills();
      const attested = await markCindyOfficialSkills([{ name: 'learn', path: a[0]!.path }]);
      return { a, b, attested };
    });
    expect(first.a).toHaveLength(2);
    expect(first.b).toBe(first.a);
    expect(first.attested[0]?.cindyOfficial).toBe(true);

    const second = await runWithManagedSkillsRequestScope(() => listCindyManagedSkills());
    expect(second).toHaveLength(1);

    await expect(runWithManagedSkillsRequestScope(async () => {
      await listCindyManagedSkills();
      state.pending = true;
      return listCindyManagedSkills();
    })).rejects.toThrow('Skill owner is changing');
  });

  it('reconciles shared Codex home links left by a sibling Cindy profile via prepareCindyCodexSkills', async () => {
    const appDataDir = path.join(state.root, 'app-data');
    const siblingSnapshot = path.join(
      appDataDir,
      'CindyGlobal',
      'owners',
      'abae59844621cadf5062',
      'ghost-install-state',
      'skill-snapshots',
      '_ns',
      '_root',
      'my-plugin',
      'rev-sibling',
    );
    const siblingExtraSnapshot = path.join(
      appDataDir,
      'CindyGlobal',
      'owners',
      'abae59844621cadf5062',
      'ghost-install-state',
      'skill-snapshots',
      '_ns',
      '_root',
      'other-plugin',
      'rev-sibling',
    );
    await writeSkill(siblingSnapshot, 'demo', 'demo');
    await writeSkill(siblingExtraSnapshot, 'extra', 'extra');
    configureAppDataDir(appDataDir);

    const sharedCodexHome = path.join(state.root, 'user-home', '.codex');
    const skillsDir = path.join(sharedCodexHome, 'skills');
    await fs.mkdir(skillsDir, { recursive: true });
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const demoLink = path.join(skillsDir, codexManagedSkillLinkName('cindy-plugin-_root__my-plugin:demo'));
    const extraLink = path.join(skillsDir, codexManagedSkillLinkName('cindy-plugin-_root__other-plugin:extra'));
    await fs.symlink(path.join(siblingSnapshot, 'skills', 'demo'), demoLink, linkType);
    await fs.symlink(path.join(siblingExtraSnapshot, 'skills', 'extra'), extraLink, linkType);

    await prepareCindyCodexSkills(sharedCodexHome);

    const currentSource = path.join(
      state.root,
      'a',
      'ghost-install-state',
      'skill-snapshots',
      'rev',
      'skills',
      'demo',
      'SKILL.md',
    );
    expect(await fs.realpath(path.join(demoLink, 'SKILL.md'))).toBe(await fs.realpath(currentSource));
    await expect(fs.lstat(extraLink)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(siblingSnapshot, 'skills', 'demo', 'SKILL.md'), 'utf8')).toContain('Fixture');
  });
});
