import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-skill-preferences-')));
configureAppDataDir(root);
configureUserDataDir(root);
vi.mock('electron', () => ({ app: { getPath: () => root } }));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
beforeEach(() => { vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'fixture-home')); });
afterEach(() => { vi.restoreAllMocks(); });
beforeAll(async () => {
  const bundledRoot = path.join(root, 'bundled');
  for (const name of ['cindy-skill-creator', 'learn', 'cindy-plugin-creator', 'cindy-theme-creator']) {
    fs.mkdirSync(path.join(bundledRoot, name), { recursive: true });
    fs.writeFileSync(path.join(bundledRoot, name, 'SKILL.md'), `# ${name}\n`);
  }
  fs.mkdirSync(path.join(bundledRoot, '_versions'));
  fs.writeFileSync(path.join(bundledRoot, '_versions', 'fixture.md'), 'fixture bundle\n');
  const { prepareBuiltInSkills } = await import('../../maker-host/built-in-skills');
  const result = await prepareBuiltInSkills({
    userDataDir: root, appDataDir: root, homeDir: path.join(root, 'fixture-home'), bundledRoot,
    withSharedMutation: async (_names, operation) => operation(),
  });
  expect(result.projectionSafe).toBe(true);
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('Skill activation preferences', () => {
  it.each(['codex-only', 'project', 'linked-account'])('suppresses formal runtime sources outside fixed global aliases (%s)', async (source) => {
    const profile = path.join(root, `runtime-source-${source}`);
    const home = path.join(root, `runtime-home-${source}`);
    const project = path.join(root, `runtime-project-${source}`);
    const account = path.join(root, `runtime-account-${source}`);
    fs.mkdirSync(path.join(project, '.git'), { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    const builtIns = await import('../../maker-host/built-in-skills');
    const prefs = await import('../activationPreferences');
    configureUserDataDir(profile);
    const formal = builtIns.builtInSkillDescriptors(profile, root).find(skill => skill.name === 'learn')!;
    const alias = source === 'codex-only' ? path.join(home, '.codex', 'skills', 'learn')
      : source === 'project' ? path.join(project, '.claude', 'skills', 'learn') : path.join(account, 'skills', 'learn');
    fs.mkdirSync(path.dirname(alias), { recursive: true });
    fs.symlinkSync(formal.absolutePath, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await prefs.setCindySkillEnabled(formal.absolutePath, false);
    configureUserDataDir(profile, { isolated: true });
    try {
      const prepared = await builtIns.prepareBuiltInSkills({ userDataDir: profile, appDataDir: root,
        homeDir: home, bundledRoot: path.join(root, 'bundled'), withSharedMutation: async (_names, operation) => operation() });
      const { scanClaudeRuntimeSkills } = await import('../../../../../../packages/maker-core/src/agents/claude-code/customization-scanner');
      const { filterDisabledSkillEntries, claudeDisabledSkillOverrides } = await import('../../../../../../packages/maker-core/src/agents/shared/skill-activation');
      const discovered = source === 'codex-only' ? [path.join(alias, 'SKILL.md')]
        : (await scanClaudeRuntimeSkills(project, source === 'linked-account' ? account : path.join(home, '.claude'))).items.map(item => item.absolutePath);
      expect(discovered.length).toBeGreaterThan(0);
      const disabled = prefs.readDisabledSkillPaths(prepared.descriptors, discovered);
      expect(await filterDisabledSkillEntries(discovered.map(path => ({ path })), disabled)).toEqual([]);
      expect(claudeDisabledSkillOverrides([{ engine: 'claude-code', kind: 'skill', scope: source === 'project' ? 'project' : 'global',
        name: 'learn', absolutePath: alias }], disabled)).toEqual({ learn: 'off' });
      expect(prefs.isCindyLearnSkillEnabled()).toBe(false);
      expect(fs.realpathSync.native(alias)).toBe(fs.realpathSync.native(formal.absolutePath));
    } finally { configureUserDataDir(root); }
  });
  it.each(['directory', 'linked-directory', 'linked-app-data', 'linked-shared-root'])('preserves old isolated built-in disabled intent through private bundle upgrade and explicit reenable (%s)', async (layout) => {
    const profile = path.join(root, `old-isolated-profile-${layout}`);
    if (layout === 'linked-directory') {
      const physical = path.join(root, 'physical-old-isolated-profile');
      fs.mkdirSync(physical);
      fs.symlinkSync(physical, profile, process.platform === 'win32' ? 'junction' : 'dir');
    }
    let appDataDir = root;
    if (layout === 'linked-app-data') {
      const physical = path.join(root, 'physical-app-data');
      fs.mkdirSync(physical);
      appDataDir = path.join(root, 'linked-app-data');
      fs.symlinkSync(physical, appDataDir, process.platform === 'win32' ? 'junction' : 'dir');
    } else if (layout === 'linked-shared-root') {
      appDataDir = path.join(root, 'shared-root-app-data');
    }
    configureAppDataDir(appDataDir);
    configureUserDataDir(profile);
    const builtIns = await import('../../maker-host/built-in-skills');
    const prefs = await import('../activationPreferences');
    const options = {
      userDataDir: profile, appDataDir, homeDir: path.join(root, 'fixture-home'), bundledRoot: path.join(root, 'bundled'),
      withSharedMutation: async <T>(_names: readonly string[], operation: () => Promise<T>) => operation(),
      replaceDirectoryEntryAtomically: async (replacement: string, destination: string) => {
        const previous = fs.readlinkSync(destination);
        fs.unlinkSync(destination);
        try { fs.renameSync(replacement, destination); }
        catch (error) {
          fs.symlinkSync(previous, destination, process.platform === 'win32' ? 'junction' : 'dir');
          throw error;
        }
      },
    };
    try {
      const old = await builtIns.prepareBuiltInSkills(options);
      if (layout === 'linked-shared-root') {
        const shared = path.join(appDataDir, 'Cindy', 'shared-system-skills');
        const physical = path.join(root, 'physical-shared-root');
        fs.renameSync(shared, physical);
        fs.symlinkSync(physical, shared, process.platform === 'win32' ? 'junction' : 'dir');
      }
      for (const descriptor of old.descriptors) await prefs.setCindySkillEnabled(descriptor.absolutePath, false);
      configureUserDataDir(profile, { isolated: true });
      const prepared = await builtIns.prepareBuiltInSkills(options);
      expect(prepared.projectionSafe).toBe(true);
      for (const descriptor of prepared.descriptors) {
        expect(prefs.isCindySkillEnabled(descriptor.absolutePath)).toBe(false);
        expect(prefs.readDisabledSkillPaths(prepared.descriptors)).toContain(descriptor.nativeClaudePath);
      }
      expect(prefs.isCindyLearnSkillEnabled()).toBe(false);
      expect(prefs.isCindyLearnSkillEnabledForListing(prepared.descriptors)).toBe(false);
      expect(prefs.isCindyLearnSkillEnabledForCommandListing()).toBe(false);
      const snapshot = prefs.snapshotSkillActivation(prepared.descriptors[0]!.absolutePath)!;
      expect(snapshot.revision).toBeDefined();
      await prefs.clearSkillActivationSnapshot(snapshot, () => true);
      expect(prefs.isCindySkillEnabled(prepared.descriptors[0]!.absolutePath)).toBe(true);
      for (const descriptor of prepared.descriptors) await prefs.setCindySkillEnabled(descriptor.absolutePath, true);
      expect(prefs.readDisabledSkillPaths(prepared.descriptors)).toEqual([]);
      expect(prefs.isCindyLearnSkillEnabled()).toBe(true);
      expect(prefs.isCindyLearnSkillEnabledForListing(prepared.descriptors)).toBe(true);
      expect(prefs.isCindyLearnSkillEnabledForCommandListing()).toBe(true);
    } finally {
      configureAppDataDir(root);
      configureUserDataDir(root);
    }
  });

  it.each(['shared', 'Cindy', 'CindyGlobal', 'CindyDev', 'CindyDev-legacy', 'Cindy-linked'])('suppresses preserved formal global links without disabling user copies (%s)', async (layout) => {
    const profile = path.join(root, `global-link-isolation-${layout}`);
    const homeDir = path.join(root, `global-link-home-${layout}`);
    const project = path.join(root, `global-link-project-${layout}`);
    fs.mkdirSync(path.join(project, '.git'), { recursive: true });
    const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(homeDir);
    configureUserDataDir(profile);
    const builtIns = await import('../../maker-host/built-in-skills');
    const prefs = await import('../activationPreferences');
    try {
      const shared = builtIns.builtInSkillDescriptors(profile, root).find((skill) => skill.name === 'learn')!;
      const legacyRoot = path.join(root, layout, 'system-skills');
      if (layout === 'Cindy-linked') {
        const physical = path.join(root, 'external-legacy-bundles');
        fs.mkdirSync(physical, { recursive: true });
        fs.mkdirSync(path.dirname(legacyRoot), { recursive: true });
        fs.symlinkSync(physical, legacyRoot, process.platform === 'win32' ? 'junction' : 'dir');
      }
      const formal = layout === 'shared' ? shared : { ...shared, absolutePath: path.join(legacyRoot, 'learn') };
      if (layout !== 'shared') {
        fs.mkdirSync(formal.absolutePath, { recursive: true });
        fs.writeFileSync(path.join(formal.absolutePath, 'SKILL.md'), '---\nname: learn\ndescription: Legacy formal fixture\n---\n');
      }
      const aliases = ['.claude', '.agents'].map((dir) => path.join(homeDir, dir, 'skills', 'learn'));
      for (const alias of aliases) {
        fs.mkdirSync(path.dirname(alias), { recursive: true });
        fs.symlinkSync(formal.absolutePath, alias, process.platform === 'win32' ? 'junction' : 'dir');
      }
      const userCopy = path.join(homeDir, '.claude', 'skills', 'cindy-skill-creator');
      fs.mkdirSync(userCopy);
      fs.writeFileSync(path.join(userCopy, 'SKILL.md'), '---\nname: user-copy\ndescription: Synthetic user copy\n---\n');
      const originalTargets = aliases.map((alias) => fs.readlinkSync(alias));
      await prefs.setCindySkillEnabled(formal.absolutePath, false);
      configureUserDataDir(profile, { isolated: true });
      const prepared = await builtIns.prepareBuiltInSkills({
        userDataDir: profile, appDataDir: root, homeDir, bundledRoot: path.join(root, 'bundled'),
        withSharedMutation: async (_names, operation) => operation(),
      });
      const learn = prepared.descriptors.find((skill) => skill.name === 'learn')!;
      expect(prefs.isCindySkillEnabled(learn.absolutePath)).toBe(false);
      const { scanClaudeRuntimeSkills } = await import('../../../../../../packages/maker-core/src/agents/claude-code/customization-scanner');
      const { claudeDisabledSkillOverrides, filterDisabledSkillEntries } = await import('../../../../../../packages/maker-core/src/agents/shared/skill-activation');
      const listed = await scanClaudeRuntimeSkills(project, path.join(homeDir, '.claude'));
      expect(listed.items.some((item) => item.name === 'learn')).toBe(true);
      const disabled = () => prefs.readDisabledSkillPaths(prepared.descriptors);
      expect(claudeDisabledSkillOverrides(listed.items, disabled())).toHaveProperty('learn', 'off');
      const agentsEntry = path.join(aliases[1]!, 'SKILL.md');
      expect(await filterDisabledSkillEntries([{ path: agentsEntry }], disabled())).toEqual([]);
      await prefs.setCindySkillEnabled(learn.absolutePath, true);
      expect(prefs.isCindySkillEnabled(learn.absolutePath)).toBe(true);
      expect(claudeDisabledSkillOverrides(listed.items, disabled())).toHaveProperty('learn', 'off');
      expect(claudeDisabledSkillOverrides(listed.items, disabled())).not.toHaveProperty('user-copy');
      expect(prefs.readDisabledSkillPathsForListing()).toContain(prefs.skillActivationKey(aliases[0]!));
      expect(aliases.map((alias) => fs.readlinkSync(alias))).toEqual(originalTargets);
      const { buildSkillList } = await import('../skillListProjection');
      const projectionInput = {
        projects: [], listed: { ...listed, items: [...listed.items] }, registryEntries: [],
        managedSkillRoots: [profile], builtInSkills: prepared.descriptors,
        disabledPaths: prefs.readDisabledSkillPathsForListing(), userDataDir: profile, appDataDir: root,
        builtInSkillStorageRoot: builtIns.resolveBuiltInSkillsRoot(profile, root),
      };
      const projected = buildSkillList(projectionInput);
      const formalIdentity = fs.realpathSync.native(formal.absolutePath);
      expect(projected.skills.find((skill) => fs.realpathSync.native(skill.absolutePath) === formalIdentity)).toBeUndefined();
      const projectionModule = pathToFileURL(path.resolve(process.cwd(), 'src/main/skillhub/skillListProjection.ts')).href;
      const fresh = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
        `import { buildSkillList } from ${JSON.stringify(projectionModule)}; let input = ''; for await (const chunk of process.stdin) input += chunk; process.stdout.write(JSON.stringify(buildSkillList(JSON.parse(input))));`], {
        cwd: process.cwd(), input: JSON.stringify(projectionInput), encoding: 'utf8',
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: homeDir, USERPROFILE: homeDir, TEMP: root, TMP: root, TSX_DISABLE_CACHE: '1' },
      }));
      expect(fresh.skills.find((skill: { absolutePath: string }) => fs.realpathSync.native(skill.absolutePath) === formalIdentity)).toBeUndefined();
      const projectCopy = path.join(project, '.claude', 'skills', 'learn');
      fs.mkdirSync(projectCopy, { recursive: true });
      fs.writeFileSync(path.join(projectCopy, 'SKILL.md'), '---\nname: learn\ndescription: Synthetic project copy\n---\n');
      const shadowed = await scanClaudeRuntimeSkills(project, path.join(homeDir, '.claude'));
      expect(claudeDisabledSkillOverrides(shadowed.items, disabled())).not.toHaveProperty('learn');
      configureUserDataDir(profile);
      expect(prefs.readDisabledSkillPaths()).toEqual([]);
    } finally {
      homeSpy.mockRestore();
      configureUserDataDir(root);
    }
  });

  it.each(['separate', 'nested', 'profile-family', 'profile-family-linked'])('keeps isolated Learn activation attached to its private bundle (%s)', async (layout) => {
    const profile = layout === 'nested' ? path.join(root, 'Cindy', 'shared-system-skills', 'isolated-profile')
      : layout.startsWith('profile-family') ? path.join(root, `Cindy-dev2-${layout}`) : path.join(root, 'isolated-profile');
    if (layout === 'profile-family-linked') {
      const storage = path.join(root, 'private-profile-bundles');
      fs.mkdirSync(storage, { recursive: true });
      fs.mkdirSync(profile, { recursive: true });
      fs.symlinkSync(storage, path.join(profile, 'system-skills'), process.platform === 'win32' ? 'junction' : 'dir');
    }
    configureUserDataDir(profile, { isolated: true });
    const builtIns = await import('../../maker-host/built-in-skills');
    const prefs = await import('../activationPreferences');
    try {
      const prepared = await builtIns.prepareBuiltInSkills({
        userDataDir: profile, appDataDir: root, homeDir: path.join(root, 'fixture-home'), bundledRoot: path.join(root, 'bundled'),
        withSharedMutation: async (_names, operation) => operation(),
      });
      expect(prepared.projectionSafe).toBe(true);
      const learn = prepared.descriptors.find(d => d.name === 'learn')!;
      const { buildSkillList } = await import('../skillListProjection');
      const projected = buildSkillList({
        projects: [], listed: { items: [], errors: [] }, registryEntries: [],
        managedSkillRoots: [profile], builtInSkills: prepared.descriptors,
        disabledPaths: [], userDataDir: profile, appDataDir: root,
        builtInSkillStorageRoot: builtIns.resolveBuiltInSkillsRoot(profile, root),
      });
      expect(projected.skills.find(skill => skill.name === 'learn')?.builtIn).toBe(true);
      expect(prefs.skillActivationKey(learn.absolutePath)).toBe(prefs.skillActivationKey(path.join(profile, 'system-skills', 'learn')));
      await prefs.setCindySkillEnabled(learn.absolutePath, false);
      expect(prefs.isCindyLearnSkillEnabled()).toBe(false);
      expect(prefs.isCindyLearnSkillEnabledForListing(prepared.descriptors)).toBe(false);
      expect(prefs.isCindyLearnSkillEnabledForCommandListing()).toBe(false);
      expect(prefs.readDisabledSkillPaths(prepared.descriptors)).toContain(learn.nativeClaudePath);
      await prefs.setCindySkillEnabled(learn.absolutePath, true);
      expect(prefs.isCindyLearnSkillEnabled()).toBe(true);
      expect(prefs.isCindyLearnSkillEnabledForCommandListing()).toBe(true);
    } finally {
      configureUserDataDir(root);
    }
  });

  it('uses a verified listing snapshot while still reading current activation preferences', async () => {
    const prefs = await import('../activationPreferences');
    const descriptors = (await import('../../maker-host/built-in-skills')).builtInSkillDescriptors(root, root);
    const learn = descriptors.find((descriptor) => descriptor.name === 'learn')!;
    await prefs.setCindySkillEnabled(learn.absolutePath, false);
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      expect(prefs.readDisabledSkillPaths(descriptors)).toContain(prefs.skillActivationKey(learn.absolutePath));
      expect(read.mock.calls.filter(([file]) => typeof file === 'string' && path.basename(file) === 'SKILL.md'))
        .toHaveLength(0);
      await prefs.setCindySkillEnabled(learn.absolutePath, true);
      expect(prefs.readDisabledSkillPaths(descriptors)).not.toContain(prefs.skillActivationKey(learn.absolutePath));
    } finally {
      read.mockRestore();
      await prefs.setCindySkillEnabled(learn.absolutePath, true);
    }
  });

  it('verifies built-in Skill descriptors only once in isCindyLearnSkillEnabled when another Skill is disabled', async () => {
    const prefs = await import('../activationPreferences');
    const descriptors = (await import('../../maker-host/built-in-skills')).builtInSkillDescriptors(root, root);
    const other = descriptors.find((descriptor) => descriptor.name === 'cindy-skill-creator')!;
    const learn = descriptors.find((descriptor) => descriptor.name === 'learn')!;
    await prefs.setCindySkillEnabled(other.absolutePath, false);
    const read = vi.spyOn(fs, 'readFileSync');
    const countSkillMdReads = () =>
      read.mock.calls.filter(([file]) => typeof file === 'string' && path.basename(file) === 'SKILL.md').length;
    try {
      expect(prefs.isCindyLearnSkillEnabled()).toBe(true);
      expect(countSkillMdReads()).toBe(descriptors.length);

      read.mockClear();
      await prefs.setCindySkillEnabled(learn.absolutePath, false);
      expect(prefs.isCindyLearnSkillEnabled()).toBe(false);
      expect(countSkillMdReads()).toBe(descriptors.length);
    } finally {
      read.mockRestore();
      await prefs.setCindySkillEnabled(other.absolutePath, true);
      await prefs.setCindySkillEnabled(learn.absolutePath, true);
    }
  });

  it('clears only captured disabled intent, preserving later toggles and unrelated paths', async () => {
    const prefs = await import('../activationPreferences');
    const source = path.join(root, 'intent-source');
    const other = path.join(root, 'intent-other');
    await prefs.setCindySkillEnabled(source, false);
    const snapshot = prefs.snapshotSkillActivation(source)!;
    await prefs.setCindySkillEnabled(source, true);
    await prefs.setCindySkillEnabled(source, false);
    await prefs.setCindySkillEnabled(other, false);
    await prefs.clearSkillActivationSnapshot(snapshot, () => true);
    expect(prefs.isCindySkillEnabled(source)).toBe(false);
    const current = prefs.snapshotSkillActivation(source)!;
    await prefs.clearSkillActivationSnapshot(current, () => true);
    expect(prefs.isCindySkillEnabled(source)).toBe(true);
    expect(prefs.isCindySkillEnabled(other)).toBe(false);
    await prefs.setCindySkillEnabled(other, true);
  });

  it('preserves disabled intent if the skill is restored while cleanup waits for the settings lock', async () => {
    const prefs = await import('../activationPreferences');
    const { withCrossProcessLock } = await import('../../device-link/crossProcessLock');
    const source = path.join(fs.realpathSync(root), 'restored-skill');
    const lockPath = path.join(root, 'skillhub', 'activation-preferences.json.lock');
    await prefs.setCindySkillEnabled(source, false);
    const snapshot = prefs.snapshotSkillActivation(source)!;
    let cleanup: Promise<unknown> | undefined;
    try {
      await withCrossProcessLock(lockPath, { label: 'fixture' }, async (lock) => {
        expect(lock.held).toBe(true);
        cleanup = prefs.clearSkillActivationSnapshot(snapshot, () => !fs.existsSync(source)).catch((error: unknown) => error);
        fs.mkdirSync(source);
      });
      expect(await cleanup).toMatchObject({ message: 'Skill mutation context changed' });
      expect(prefs.isCindySkillEnabled(source)).toBe(false);
    } finally {
      await prefs.setCindySkillEnabled(source, true);
    }
  });

  it('defaults to native behavior, persists only disabled paths, and preserves concurrent changes', async () => {
    const { isCindySkillEnabled, setCindySkillEnabled, readDisabledSkillPaths, skillActivationKey } = await import('../activationPreferences');
    const a = path.join(root, 'project-a', 'skill');
    const b = path.join(root, 'project-b', 'skill');
    expect(isCindySkillEnabled(a)).toBe(true);
    await Promise.all([setCindySkillEnabled(a, false), setCindySkillEnabled(b, false)]);
    expect(new Set(readDisabledSkillPaths())).toEqual(new Set([skillActivationKey(a), skillActivationKey(b)]));
    await setCindySkillEnabled(a, true);
    expect(isCindySkillEnabled(a)).toBe(true);
    expect(isCindySkillEnabled(b)).toBe(false);
    await expect(setCindySkillEnabled(a, false, () => false)).rejects.toThrow('context changed');
    expect(isCindySkillEnabled(a)).toBe(true);
    vi.resetModules();
    const paths = await import('../../userDataPath');
    paths.configureAppDataDir(root);
    paths.configureUserDataDir(root);
    const reloaded = await import('../activationPreferences');
    expect(reloaded.isCindySkillEnabled(b)).toBe(false);
    await reloaded.setCindySkillEnabled(b, true);
    expect(reloaded.readDisabledSkillPaths()).toEqual([]);
  });
  it('reports the built-in Learn Skill activation state from its stable identity', async () => {
    const prefs = await import('../activationPreferences');
    const descriptors = (await import('../../maker-host/built-in-skills')).builtInSkillDescriptors(root, root);
    const learn = descriptors.find((descriptor) => descriptor.name === 'learn')!;
    expect(prefs.isCindyLearnSkillEnabled()).toBe(true);
    expect(prefs.isCindyLearnSkillEnabledForCommandListing()).toBe(true);
    await prefs.setCindySkillEnabled(learn.absolutePath, false);
    expect(prefs.isCindyLearnSkillEnabled()).toBe(false);
    expect(prefs.isCindyLearnSkillEnabledForCommandListing()).toBe(false);
    await prefs.setCindySkillEnabled(learn.absolutePath, true);
    expect(prefs.isCindyLearnSkillEnabled()).toBe(true);
    expect(prefs.isCindyLearnSkillEnabledForCommandListing()).toBe(true);
  });
  it('shows reenabled shared Learn despite a historical profile disable', async () => {
    const prefs = await import('../activationPreferences');
    const descriptors = (await import('../../maker-host/built-in-skills')).builtInSkillDescriptors(root, root);
    const learn = descriptors.find((descriptor) => descriptor.name === 'learn')!;
    const historical = path.join(root, 'system-skills', 'learn');
    try {
      await prefs.setCindySkillEnabled(historical, false);
      await prefs.setCindySkillEnabled(learn.absolutePath, false);
      expect(prefs.isCindyLearnSkillEnabledForCommandListing()).toBe(false);
      await prefs.setCindySkillEnabled(learn.absolutePath, true);
      expect(prefs.isCindyLearnSkillEnabled()).toBe(true);
      expect(prefs.isCindyLearnSkillEnabledForCommandListing()).toBe(true);
      expect(prefs.isCindySkillEnabled(historical)).toBe(false);
    } finally {
      await prefs.setCindySkillEnabled(historical, true);
      await prefs.setCindySkillEnabled(learn.absolutePath, true);
    }
  });
  it('defers built-in Learn validity checks until execution', async () => {
    const prefs = await import('../activationPreferences');
    const descriptors = (await import('../../maker-host/built-in-skills')).builtInSkillDescriptors(root, root);
    const learn = descriptors.find((descriptor) => descriptor.name === 'learn')!;
    const skillFile = path.join(learn.absolutePath, 'SKILL.md');
    const original = fs.readFileSync(skillFile);
    try {
      fs.writeFileSync(skillFile, '# Changed Learn\n');
      expect(prefs.isCindyLearnSkillEnabledForCommandListing()).toBe(true);
      expect(prefs.isCindyLearnSkillEnabled()).toBe(false);
    } finally {
      fs.writeFileSync(skillFile, original);
    }
  });
  it('keeps built-in activation intent across immutable bundle revisions', async () => {
    const prefs = await import('../activationPreferences');
    const versions = path.join(root, 'Cindy', 'shared-system-skills', '.versions');
    const oldSkill = path.join(
      versions,
      'v6-0123456789abcdef-11111111-1111-1111-1111-111111111111',
      'learn',
    );
    const newSkill = path.join(
      versions,
      'v7-fedcba9876543210-22222222-2222-2222-2222-222222222222',
      'learn',
    );
    fs.mkdirSync(oldSkill, { recursive: true });
    fs.mkdirSync(newSkill, { recursive: true });

    expect(prefs.skillActivationKey(oldSkill)).toBe(prefs.skillActivationKey(newSkill));
    await prefs.setCindySkillEnabled(oldSkill, false);
    expect(prefs.isCindySkillEnabled(newSkill)).toBe(false);
    await prefs.setCindySkillEnabled(newSkill, true);
  });
  it('does not canonicalize a user-owned directory that resembles a built-in version', async () => {
    const prefs = await import('../activationPreferences');
    const versions = path.join(root, 'project', '.versions');
    const oldSkill = path.join(
      versions,
      'v6-0123456789abcdef-11111111-1111-1111-1111-111111111111',
      'learn',
    );
    const newSkill = path.join(
      versions,
      'v7-fedcba9876543210-22222222-2222-2222-2222-222222222222',
      'learn',
    );
    fs.mkdirSync(oldSkill, { recursive: true });
    fs.mkdirSync(newSkill, { recursive: true });

    expect(prefs.skillActivationKey(oldSkill)).not.toBe(prefs.skillActivationKey(newSkill));
  });
  it('also disables native runtime projections when the Cindy built-in Skill is disabled', async () => {
    const prefs = await import('../activationPreferences');
    const descriptor = (await import('../../maker-host/built-in-skills')).builtInSkillDescriptors(root, root)[0]!;
    fs.mkdirSync(descriptor.absolutePath, { recursive: true });
    fs.mkdirSync(path.dirname(descriptor.nativeClaudePath), { recursive: true });
    fs.rmSync(descriptor.nativeClaudePath, { recursive: true, force: true });
    fs.symlinkSync(
      descriptor.absolutePath,
      descriptor.nativeClaudePath,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await prefs.setCindySkillEnabled(descriptor.absolutePath, false);
    expect(prefs.readDisabledSkillPaths()).toEqual(expect.arrayContaining([
      prefs.skillActivationKey(descriptor.absolutePath),
      descriptor.nativeClaudePath,
    ]));
    await prefs.setCindySkillEnabled(descriptor.absolutePath, true);
  });
  it('does not disable a user-owned native projection with the built-in toggle', async () => {
    const prefs = await import('../activationPreferences');
    const descriptor = (await import('../../maker-host/built-in-skills')).builtInSkillDescriptors(root, root)[0]!;
    const userSkill = path.join(root, 'user-owned-cindy-skill-creator');
    fs.mkdirSync(descriptor.absolutePath, { recursive: true });
    fs.mkdirSync(userSkill, { recursive: true });
    fs.writeFileSync(path.join(userSkill, 'SKILL.md'), '# User owned\n');
    fs.rmSync(descriptor.nativeClaudePath, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(descriptor.nativeClaudePath), { recursive: true });
    fs.symlinkSync(
      userSkill,
      descriptor.nativeClaudePath,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await prefs.setCindySkillEnabled(descriptor.absolutePath, false);
    expect(prefs.readDisabledSkillPaths()).not.toContain(descriptor.nativeClaudePath);
    await prefs.setCindySkillEnabled(descriptor.absolutePath, true);
  });
  it('persists lexical aliases across restart, bypasses wide Pi scans, and drops retargeted aliases', async () => {
    const prefs = await import('../activationPreferences');
    const source = path.join(root, 'external');
    const other = path.join(root, 'other');
    const discovery = path.join(root, '.agents', 'skills');
    const alias = path.join(discovery, 'z-alias');
    fs.mkdirSync(source);
    fs.mkdirSync(other);
    fs.mkdirSync(discovery, { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), 'fixture');
    fs.symlinkSync(source, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await prefs.setCindySkillEnabled(source, false, () => true, [alias]);
    vi.resetModules();
    const paths = await import('../../userDataPath');
    paths.configureAppDataDir(root);
    paths.configureUserDataDir(root);
    const reloaded = await import('../activationPreferences');
    const { piDisabledDiscoveryPaths, applyPiDisabledSkillSettings } = await import(
      '../../../../../../packages/maker-core/src/agents/pi/skill-activation');
    const close = vi.fn();
    const scan = vi.spyOn(fs, 'opendirSync').mockReturnValue({
      readSync: () => ({ name: '.irrelevant' }), closeSync: close,
    } as unknown as fs.Dir);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const disabled = piDisabledDiscoveryPaths(reloaded.readDisabledSkillPaths(), [discovery]);
      const settings = applyPiDisabledSkillSettings({}, disabled);
      expect(settings.skills).toContain(`-${alias}`);
      expect(close).toHaveBeenCalled();
    } finally { scan.mockRestore(); clock.mockRestore(); }
    fs.unlinkSync(alias);
    fs.symlinkSync(other, alias, process.platform === 'win32' ? 'junction' : 'dir');
    expect(reloaded.readDisabledSkillPaths()).not.toContain(alias);
    expect(reloaded.isCindySkillEnabled(other)).toBe(true);
    fs.unlinkSync(alias);
    fs.symlinkSync(source, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await reloaded.setCindySkillEnabled(source, true);
    expect(reloaded.readDisabledSkillPaths()).not.toContain(alias);
    expect(reloaded.isCindySkillEnabled(source)).toBe(true);
  });

  it.each(['success', 'enabled-source', 'backup-cleanup-failure', 'content-failure', 'preference-failure', 'owner-changed', 'shared-busy'])('migrates disabled state with a local rename (%s)', async (scenario) => {
    const { renameLocalSkill } = await import('../scanner');
    const { setCindySkillEnabled, readDisabledSkillPaths, skillActivationKey } = await import('../activationPreferences');
    const source = path.join(root, scenario, '.agents', 'skills', 'old-name');
    const destination = path.join(path.dirname(source), 'new-name');
    const content = '---\nname: old-name\n---\nOriginal content\n';
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), content);
    await setCindySkillEnabled(scenario === 'enabled-source' ? destination : source, false);
    const before = [...readDisabledSkillPaths()];
    const oldKey = skillActivationKey(source);
    const { acquireSharedSkillMutationLease } = await import('../sharedMutationLease');
    const externalLease = scenario === 'shared-busy' ? await acquireSharedSkillMutationLease(['old-name']) : null;
    const realRename = fs.renameSync;
    const realUnlink = fs.unlinkSync;
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (scenario === 'backup-cleanup-failure' && String(file).startsWith(path.join(destination, 'SKILL.md.xdt-rename-'))) {
        throw Object.assign(new Error('simulated locked backup'), { code: 'EPERM' });
      }
      return realUnlink(file);
    });
    let injected = false;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (!injected && ((scenario === 'content-failure' && String(to) === path.join(destination, 'SKILL.md'))
        || (scenario === 'preference-failure' && String(to).endsWith('activation-preferences.json')))) {
        injected = true;
        throw new Error('simulated write failure');
      }
      return realRename(from, to);
    });
    try {
      const result = await renameLocalSkill({ absolutePath: source, newName: 'new-name' }, () => scenario !== 'owner-changed');
      if (scenario === 'success' || scenario === 'enabled-source' || scenario === 'backup-cleanup-failure') {
        expect(result).toEqual({ success: true, newAbsolutePath: destination });
        expect(readDisabledSkillPaths()).not.toContain(oldKey);
        if (scenario !== 'enabled-source') expect(readDisabledSkillPaths()).toContain(skillActivationKey(destination));
        else expect(readDisabledSkillPaths()).not.toContain(skillActivationKey(destination));
        expect(fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8')).toContain('name: new-name');
        if (scenario === 'backup-cleanup-failure') {
          const backup = fs.readdirSync(destination).find((name) => name.startsWith('SKILL.md.xdt-rename-'))!;
          expect(backup).toBeTruthy();
          expect(fs.readFileSync(path.join(destination, backup), 'utf8')).toBe(content);
          const { listSkillFolderChildren, readSkillRawFile } = await import('../scanner');
          const { computeFolderHashDetailed } = await import('../folderHash');
          const { pack } = await import('../zipPacker');
          const { writeSnapshot, getSnapshotPath } = await import('../snapshot');
          const { default: JSZip } = await import('jszip');
          const visible = await listSkillFolderChildren({ dirPath: destination });
          expect(visible).toEqual({ success: true, entries: [{ name: 'SKILL.md', kind: 'file' }] });
          expect((await readSkillRawFile({ filePath: path.join(destination, backup) })).success).toBe(false);
          const hash = await computeFolderHashDetailed(destination);
          expect(hash.manifest.map((file) => file.path)).toEqual(['SKILL.md']);
          const packed = await pack(destination);
          expect(packed.manifest.files.map((file) => file.relPath)).toEqual(['SKILL.md']);
          const zip = await JSZip.loadAsync(packed.buffer);
          expect(Object.keys(zip.files)).toEqual(['SKILL.md']);
          expect(await zip.file('SKILL.md')!.async('string')).toContain('name: new-name');
          await writeSnapshot(destination, 'cleanup-failure');
          expect(fs.readdirSync(getSnapshotPath('cleanup-failure'))).toEqual(['SKILL.md']);
          realUnlink(path.join(destination, backup));
          expect((await computeFolderHashDetailed(destination)).hash).toBe(hash.hash);
          expect((await pack(destination)).sha256).toBe(packed.sha256);
        }
      } else {
        expect(injected).toBe(scenario !== 'owner-changed' && scenario !== 'shared-busy');
        expect(result.success).toBe(false);
        expect(fs.existsSync(destination)).toBe(false);
        expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe(content);
        expect(readDisabledSkillPaths()).toEqual(before);
      }
    } finally { spy.mockRestore(); unlinkSpy.mockRestore(); await externalLease?.(); }
  });

});
