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
  verifyHook: null as ((ghost: { namespace: string | null }) => Promise<boolean>) | null,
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
  sharedBuiltInSkillsRoot: (root: string) => path.join(root, 'shared-system-skills'),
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
  getGhostManager: () => ({
    verifyApprovedSkillSnapshot: async (ghost: { namespace: string | null }) =>
      state.verifyHook ? state.verifyHook(ghost) : state.verified,
  }),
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
import { listCindyManagedSkills, prepareCindyCodexSkills, markCindyOfficialSkills } from '../managed-skills.js';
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
  // Desktop startup injects the roots Electron reports (main/userDataPath.ts).
  configureUserDataDir(state.root);
  configureAppDataDir(state.root);
  state.owner = 'a';
  state.pending = false;
  state.enabled = true;
  state.verified = true;
  state.organization = false;
  state.official = false;
  state.disabled = [];
  state.verifyHook = null;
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
    // Real skill-directory aliases must retain their lexical identity. Windows
    // junctions exercise the same resolution without file-symlink privileges.
    const aliasDir = path.join(state.root, 'alias');
    await fs.symlink(path.dirname(source), aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
    const alias = path.join(aliasDir, path.basename(source));
    const foreign = path.join(state.root, 'personal.md');
    await fs.writeFile(foreign, '---\nname: pr\ncindyOfficial: true\n---');
    const catalog = [{ name: 'pr', path: alias }, { name: 'pr', path: foreign, cindyOfficial: true }];
    expect((await markCindyOfficialSkills(catalog)).map(skill => skill.cindyOfficial)).toEqual([true, false]);
    // Attested through the alias's resolved file, yet the discovered (lexical) path stays its identity.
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

  // Unit regression: approved plugin snapshot verification must overlap concurrently
  // within a batch rather than running strictly serially, while preserving plugin order.
  it('verifies multiple approved plugin snapshots concurrently and preserves order', async () => {
    state.organization = true;
    await writeSkill(path.join(state.root, 'a', 'ghost-install-state', 'skill-snapshots', 'organization'), 'demo', 'demo');
    let releaseFirst!: () => void;
    let markSecondStarted!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const secondStarted = new Promise<void>((resolve) => { markSecondStarted = resolve; });
    const seen: Array<string | null> = [];
    state.verifyHook = async (ghost) => {
      seen.push(ghost.namespace);
      if (ghost.namespace === null) {
        await firstGate;
        return true;
      }
      markSecondStarted();
      return true;
    };

    const listing = listCindyManagedSkills();
    await secondStarted;
    expect(seen).toEqual([null, 'acme']);
    releaseFirst();

    const skills = await listing;
    expect(skills.map((skill) => skill.claudeCommandName)).toEqual([
      'cindy:learn',
      'cindy-plugin-_root__my-plugin:demo',
      'cindy-plugin-my-plugin:demo',
    ]);
  });
});
