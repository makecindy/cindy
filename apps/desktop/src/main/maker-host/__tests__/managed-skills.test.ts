import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseFrontmatterDocument } from '@cindy/frontmatter';

const state = vi.hoisted(() => ({
  root: '',
  owner: 'a',
  pending: false,
  enabled: true,
  verified: true,
  organization: false,
  official: false,
  disabled: [] as string[],
  warn: vi.fn(),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: state.warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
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
vi.mock('../built-in-skills.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../built-in-skills.js')>(),
  builtInSkillDescriptorsAsync: async () => [
    { name: 'learn', absolutePath: path.join(state.root, 'shared-system-skills', 'skills', 'learn') },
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
  listCindyManagedSkills,
  prepareCindyCodexSkills,
  markCindyOfficialSkills,
  runWithManagedSkillsRequestScope,
} from '../managed-skills.js';
import { createManagedSkills } from '../managedSkillsCore.js';
import { codexManagedSkillLinkName } from '../codex-global-skills.js';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath.js';

const invalidHeaderWarning = ['managed skill degraded', {
  operation: 'list-managed-skills',
  stage: 'parse-frontmatter',
  code: 'SKILL_FRONTMATTER_INVALID',
}];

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
  state.warn.mockClear();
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

  it.each([
    ['an unsupported language', '---js\n{ "description": "From header" }\n---\nBody'],
    ['a malformed header', '---\ndescription: [unclosed-managed-skill\n---\nBody'],
  ])('keeps the catalog available when one skill has %s', async (_label, raw) => {
    const dir = path.join(state.root, 'shared-system-skills', 'skills', 'learn');
    await fs.writeFile(path.join(dir, 'SKILL.md'), raw);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const skills = await listCindyManagedSkills();
      expect(skills.map((skill) => [skill.name, skill.description])).toEqual([
        ['learn', undefined],
        ['demo', 'Approved description'],
      ]);
    }
    expect(state.warn.mock.calls).toEqual([invalidHeaderWarning]);
  });

  it('reports an invalid skill header once per file until it is repaired', async () => {
    const learn = path.join(state.root, 'shared-system-skills', 'skills', 'learn', 'SKILL.md');
    const demo = path.join(state.root, 'a', 'ghost-install-state', 'skill-snapshots', 'rev', 'skills', 'demo', 'SKILL.md');
    const malformed = '---\ndescription: [private-header-text\n---\nPrivate body';
    expect(() => parseFrontmatterDocument(malformed)).toThrow();

    await fs.writeFile(learn, malformed);
    await listCindyManagedSkills();
    await listCindyManagedSkills();
    expect(state.warn.mock.calls).toEqual([invalidHeaderWarning]);

    await fs.writeFile(demo, malformed);
    await listCindyManagedSkills();
    expect(state.warn.mock.calls).toEqual([invalidHeaderWarning, invalidHeaderWarning]);

    await fs.writeFile(learn, '---\ndescription: Repaired\n---\nBody');
    expect((await listCindyManagedSkills())[0]?.description).toBe('Repaired');
    expect(state.warn).toHaveBeenCalledTimes(2);

    await fs.writeFile(learn, malformed);
    await listCindyManagedSkills();
    expect(state.warn).toHaveBeenCalledTimes(3);
  });

  it('stays quiet on repeated scans when invalid headers exceed the report limit', async () => {
    const root = path.join(state.root, 'large-catalog');
    const names = Array.from({ length: 300 }, (_, index) => `broken-${index}`);
    const write = (header: string) => Promise.all(names.map(async (name) => {
      await fs.mkdir(path.join(root, name), { recursive: true });
      await fs.writeFile(path.join(root, name, 'SKILL.md'), `---\n${header}\n---\nBody`);
    }));
    const catalog = createManagedSkills({
      listApprovedPluginSkills: async () => [{
        relId: 'large-catalog', revision: 'rev', root, skillContentSha256: {},
        items: names.map((name) => ({ dir: name, name })),
      }],
      listAvailableGhosts: async () => [],
      getGhostManager: () => ({ verifyApprovedSkillSnapshot: async () => false }),
      loadGhostFirstPartyFactsForGhost: (_ghostId, purpose) => ({
        kind: 'unavailable', reason: 'installed-list-read-failed', purpose, action: 'load-without-privilege',
      }),
    });
    const scan = () => runWithManagedSkillsRequestScope(() => catalog.listCindyManagedSkills(), { passiveListing: true });
    const codes = () => state.warn.mock.calls.map(([, fields]) => fields.code);

    await write('description: [unclosed-large-catalog');
    expect(await scan()).toHaveLength(names.length + 1);
    const firstScan = codes();
    expect(firstScan.length).toBeLessThan(names.length);
    expect(firstScan.filter((code) => code === 'SKILL_FRONTMATTER_REPORT_LIMIT')).toHaveLength(1);
    expect(firstScan.at(-1)).toBe('SKILL_FRONTMATTER_REPORT_LIMIT');

    await scan();
    expect(codes()).toEqual(firstScan);

    await write('description: Repaired');
    await scan();
    state.warn.mockClear();
    await write('description: [unclosed-large-catalog');
    await scan();
    expect(codes()).toEqual(firstScan);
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
