import { configureAppDataDir, configureUserDataDir } from '../userDataPath';
import os from 'node:os';
import path from 'node:path';
import nodeFs, { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { scanPiCustomizations } from '@cindy/maker-core/customization-scanner';

const lockRoot = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'cindy-projection-locks-'));
configureAppDataDir(lockRoot);
vi.mock('electron', () => ({ app: { getPath: () => lockRoot } }));
vi.mock('../logger', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
import { acquireSharedSkillMutationLease } from '../skillhub/sharedMutationLease';
import * as skillMutationLease from '../skillhub/sharedMutationLease';
import * as projectionBoundary from '../authBoundaryQuarantine';
import * as builtInSkills from '../maker-host/built-in-skills';
import * as globalSkills from '../maker-host/shared-global-skills';
import { createSharedGlobalSkillsPreparation } from '../maker-host/sharedGlobalSkillsPreparationCore';

import {
  createProjectSkillLinksPrepHandoff,
  prepareSharedGlobalSkillLinks,
  prepareSharedProjectSkillLinks,
  projectWorkingDirFromSkillPath,
  shouldProjectToClaudeSkills,
  markClaudeSessionObserved,
  resetClaudeSessionObservedForTest,
  sharedGlobalSkillLinksFingerprint,
  sharedGlobalSkillsPaths,
  sharedProjectSkillsPaths,
} from '../maker-host/shared-global-skills';

let tmpDirs: string[] = [];

async function makeTmpDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shared-global-skills-'));
  tmpDirs.push(dir);
  return dir;
}

async function writeSkill(skillsDir: string, name: string): Promise<string> {
  const skillDir = path.join(skillsDir, name);
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: test skill\n---\n\nbody\n`,
    'utf8',
  );
  return skillDir;
}

async function sameRealPath(a: string, b: string): Promise<boolean> {
  const [ra, rb] = await Promise.all([fs.realpath(a), fs.realpath(b)]);
  const normalize = (value: string) =>
    process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalize(ra) === normalize(rb);
}

afterEach(async () => {
  vi.restoreAllMocks();
  resetClaudeSessionObservedForTest();
  const dirs = tmpDirs;
  tmpDirs = [];
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});
afterAll(() => nodeFs.rmSync(lockRoot, { recursive: true, force: true }));

describe('shared Skill projection mutations', () => {
  it.each(['held', 'unavailable-directory', 'source-read'] as const)('retries preparation after %s recovers', async (blocked) => {
    const root = await makeTmpDir();
    const paths = sharedGlobalSkillsPaths(root);
    const name = randomUUID();
    const source = await writeSkill(blocked === 'source-read' ? paths.codexSkillsDir : paths.claudeSkillsDir, name);
    const fingerprint = globalSkills.sharedGlobalSkillLinksFingerprint;
    const project = globalSkills.prepareSharedGlobalSkillLinks;
    vi.spyOn(globalSkills, 'sharedGlobalSkillLinksFingerprint').mockImplementation(() =>
      fingerprint({ homeDir: root, isCrossAgentSyncEnabled: () => true }));
    vi.spyOn(globalSkills, 'prepareSharedGlobalSkillLinks').mockImplementation(opts =>
      project({ ...opts, homeDir: root, isCrossAgentSyncEnabled: () => true }));
    vi.spyOn(projectionBoundary, 'withSharedGlobalSkillProjectionMutation').mockImplementation((_owner, run) => run());
    vi.spyOn(projectionBoundary, 'assertGhostSkillProjectionBoundaryStableForOwner').mockImplementation(() => {});
    vi.spyOn(builtInSkills, 'prepareBuiltInSkills').mockResolvedValue({
      descriptors: [], projectionSafe: false, changed: false, warnings: [], persistentWarnings: [],
    });
    const preparation = createSharedGlobalSkillsPreparation({
      preparationScope: () => ({ key: 'fixture-generation', ownerId: 'fixture-owner', current: () => true }),
      bundledSystemSkillsRoot: () => path.join(root, 'unused-bundle'),
      userDataDir: () => path.join(root, 'user-data'),
      appDataDir: () => lockRoot,
    });
    const unavailableRoot = path.join(root, 'lease-app-data');
    const lockDirectory = path.join(unavailableRoot, 'Cindy', 'shared-skill-mutation-locks');
    const lease = blocked === 'held' ? (await acquireSharedSkillMutationLease([name]))! : null;
    let restoreRead = () => {};
    try {
      if (blocked === 'unavailable-directory') {
        await fs.mkdir(path.dirname(lockDirectory), { recursive: true });
        await fs.writeFile(lockDirectory, 'temporary non-directory');
        configureAppDataDir(unavailableRoot);
      }
      if (blocked === 'source-read') {
        const readdir = fs.readdir;
        const reader = vi.spyOn(fs, 'readdir').mockImplementation(async (...args: Parameters<typeof readdir>) => {
          if (String(args[0]) === paths.codexSkillsDir) throw Object.assign(new Error('temporary read failure'), { code: 'EACCES' });
          return readdir(...args);
        });
        restoreRead = () => reader.mockRestore();
      }
      await preparation.ensureSharedGlobalSkills();
      await expect(fs.lstat(path.join(paths.sharedSkillsDir, name))).rejects.toMatchObject({ code: 'ENOENT' });
      if (lease) await lease();
      else if (blocked === 'unavailable-directory') await fs.unlink(lockDirectory);
      restoreRead();
      await preparation.ensureSharedGlobalSkills();
      expect(await sameRealPath(path.join(paths.sharedSkillsDir, name), source)).toBe(true);
    } finally {
      await lease?.();
      restoreRead();
      configureAppDataDir(lockRoot);
    }
  });

  it('keeps an isolated development profile on private built-in Skills through the startup preparation (#20156)', async () => {
    const root = await makeTmpDir();
    const appDataDir = path.join(root, 'app-data');
    const productionUserDataDir = path.join(appDataDir, 'Cindy');
    const isolatedUserDataDir = path.join(appDataDir, 'Cindy-dev2-issue-20156');
    const sharedManifest = path.join(appDataDir, 'Cindy', 'shared-system-skills', '.cindy-system-skills.json');
    const privateManifest = path.join(isolatedUserDataDir, 'system-skills', '.cindy-system-skills.json');
    const bundle = async (name: string, records: number) => {
      const bundledRoot = path.join(root, name);
      for (const skill of ['cindy-skill-creator', 'learn', 'cindy-plugin-creator', 'cindy-theme-creator']) {
        await writeSkill(bundledRoot, skill);
      }
      const versions = path.join(bundledRoot, '_versions');
      await fs.mkdir(versions, { recursive: true });
      for (let index = 0; index < records; index += 1) {
        await fs.writeFile(path.join(versions, `${name}-${index}.md`), 'fixture bundle\n');
      }
      return bundledRoot;
    };
    const productionBundle = await bundle('production', 1);
    const developmentBundle = await bundle('development', 2);
    const fingerprint = globalSkills.sharedGlobalSkillLinksFingerprint;
    const project = globalSkills.prepareSharedGlobalSkillLinks;
    vi.spyOn(projectionBoundary, 'withSharedGlobalSkillProjectionMutation').mockImplementation((_owner, run) => run());
    vi.spyOn(projectionBoundary, 'assertGhostSkillProjectionBoundaryStableForOwner').mockImplementation(() => {});
    vi.spyOn(globalSkills, 'sharedGlobalSkillLinksFingerprint').mockImplementation(() =>
      fingerprint({ homeDir: root, isCrossAgentSyncEnabled: () => true }));
    vi.spyOn(globalSkills, 'prepareSharedGlobalSkillLinks').mockImplementation(opts =>
      project({ ...opts, homeDir: root, isCrossAgentSyncEnabled: () => true }));
    const bundleVersionOf = async (file: string) =>
      (JSON.parse(await fs.readFile(file, 'utf8')) as { bundleVersion: number }).bundleVersion;
    const prepare = async (userDataDir: string, isolated: boolean, bundledRoot: string) => {
      configureUserDataDir(userDataDir, { isolated });
      await createSharedGlobalSkillsPreparation({
        preparationScope: () => ({ key: 'issue-20156', ownerId: 'fixture-owner', current: () => true }),
        bundledSystemSkillsRoot: () => bundledRoot,
        userDataDir: () => userDataDir,
        appDataDir: () => appDataDir,
      }).ensureSharedGlobalSkills();
    };

    await prepare(productionUserDataDir, false, productionBundle);
    const productionVersion = await bundleVersionOf(sharedManifest);
    await prepare(isolatedUserDataDir, true, developmentBundle);

    expect(await bundleVersionOf(sharedManifest)).toBe(productionVersion);
    expect(await bundleVersionOf(privateManifest)).toBe(productionVersion + 1);
    expect(await fs.readFile(path.join(isolatedUserDataDir, 'system-skills', '.active', 'learn', 'SKILL.md'), 'utf8'))
      .toContain('name: learn');

    configureUserDataDir(productionUserDataDir);
  });

  it('caches repeated preparation past an unchanged same-version built-in Skill conflict', async () => {
    const root = await makeTmpDir();
    const appDataDir = path.join(root, 'app-data');
    const userDataDir = path.join(root, 'user-data');
    const homeDir = path.join(root, 'home');
    const bundledRoot = path.join(root, 'bundled');
    await fs.mkdir(homeDir, { recursive: true });
    for (const [name, title] of [
      ['cindy-skill-creator', '# Creator'],
      ['learn', '# Learn'],
      ['cindy-plugin-creator', '# Plugin Creator'],
      ['cindy-theme-creator', '# Theme Creator'],
    ] as const) {
      await fs.mkdir(path.join(bundledRoot, name), { recursive: true });
      await fs.writeFile(
        path.join(bundledRoot, name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: fixture\n---\n\n${title}\n`,
        'utf8',
      );
    }
    const records = path.join(bundledRoot, builtInSkills.BUILT_IN_SKILLS_VERSION_RECORDS_DIRECTORY);
    await fs.mkdir(records, { recursive: true });
    await fs.writeFile(path.join(records, 'fixture.md'), 'fixture bundle\n', 'utf8');
    await builtInSkills.prepareBuiltInSkills({ bundledRoot, userDataDir, appDataDir, homeDir });
    await fs.appendFile(
      path.join(bundledRoot, 'cindy-skill-creator', 'SKILL.md'),
      '\nchanged bytes under the same bundle version\n',
    );
    const fingerprint = globalSkills.sharedGlobalSkillLinksFingerprint;
    vi.spyOn(globalSkills, 'sharedGlobalSkillLinksFingerprint').mockImplementation(() =>
      fingerprint({ homeDir: root, isCrossAgentSyncEnabled: () => true }));
    const project = globalSkills.prepareSharedGlobalSkillLinks;
    vi.spyOn(globalSkills, 'prepareSharedGlobalSkillLinks').mockImplementation(opts =>
      project({ ...opts, homeDir: root, isCrossAgentSyncEnabled: () => true }));
    vi.spyOn(builtInSkills, 'migrateBuiltInGlobalSkillLinks').mockResolvedValue([]);
    vi.spyOn(projectionBoundary, 'withSharedGlobalSkillProjectionMutation').mockImplementation((_owner, run) => run());
    vi.spyOn(projectionBoundary, 'assertGhostSkillProjectionBoundaryStableForOwner').mockImplementation(() => {});
    const realPrepare = builtInSkills.prepareBuiltInSkills;
    const prepare = vi.spyOn(builtInSkills, 'prepareBuiltInSkills').mockImplementation(realPrepare);
    const preparation = createSharedGlobalSkillsPreparation({
      preparationScope: () => ({ key: 'conflict-generation', ownerId: 'fixture-owner', current: () => true }),
      bundledSystemSkillsRoot: () => bundledRoot,
      userDataDir: () => userDataDir,
      appDataDir: () => appDataDir,
    });

    await preparation.ensureSharedGlobalSkills();
    await preparation.ensureSharedGlobalSkills();

    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it.each(['lease', 'unlink-error'] as const)('reports blocked %s cleanup as transient and repairs after recovery', async (blocked) => {
    const root = await makeTmpDir();
    const paths = sharedGlobalSkillsPaths(root);
    const name = randomUUID();
    const source = await writeSkill(paths.claudeSkillsDir, name);
    const target = path.join(paths.sharedSkillsDir, name);
    await fs.mkdir(paths.sharedSkillsDir, { recursive: true });
    await fs.symlink(path.join(paths.codexSkillsDir, name), target, process.platform === 'win32' ? 'junction' : 'dir');
    const lease = blocked === 'lease' ? (await acquireSharedSkillMutationLease([name]))! : null;
    const unlink = nodeFs.unlinkSync;
    const writer = blocked === 'unlink-error' ? vi.spyOn(nodeFs, 'unlinkSync').mockImplementation(file => {
      if (String(file) === target) throw Object.assign(new Error('temporary unlink failure'), { code: 'EACCES' });
      return unlink(file);
    }) : null;
    try {
      const pending = await prepareSharedGlobalSkillLinks({ homeDir: root, isCrossAgentSyncEnabled: () => true });
      expect(pending.warnings.filter(warning => !pending.persistentWarnings.includes(warning)))
        .toContain(blocked === 'lease'
          ? 'could not clean Skill projection because its mutation lease is unavailable'
          : 'could not verify or remove Skill projection during cleanup');
      expect((await fs.lstat(target)).isSymbolicLink()).toBe(true);
    } finally { await lease?.(); writer?.mockRestore(); }
    const repaired = await prepareSharedGlobalSkillLinks({ homeDir: root, isCrossAgentSyncEnabled: () => true });
    expect(repaired.warnings).toEqual([]);
    expect(await sameRealPath(target, source)).toBe(true);
  });

  it('reports a source replaced before projection as transient and retries the new identity', async () => {
    const root = await makeTmpDir();
    const paths = sharedGlobalSkillsPaths(root);
    const name = randomUUID();
    const source = await writeSkill(paths.claudeSkillsDir, name);
    const mutate = skillMutationLease.withSkillMutation;
    let replaced = false;
    vi.spyOn(skillMutationLease, 'withSkillMutation').mockImplementation((names, operation, opts) =>
      mutate(names, async () => {
        if (!replaced && names.includes(name)) {
          replaced = true;
          await fs.rename(source, `${source}-old`);
          await writeSkill(paths.claudeSkillsDir, name);
        }
        return operation();
      }, opts));
    const first = await prepareSharedGlobalSkillLinks({ homeDir: root, isCrossAgentSyncEnabled: () => true });
    expect(first.warnings.some(warning => warning.includes('Skill source changed before projection'))).toBe(true);
    expect(first.persistentWarnings).toEqual([]);
    await expect(fs.lstat(path.join(paths.sharedSkillsDir, name))).rejects.toMatchObject({ code: 'ENOENT' });
    await prepareSharedGlobalSkillLinks({ homeDir: root, isCrossAgentSyncEnabled: () => true });
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, name), source)).toBe(true);
  });

  it('distinguishes absent Skill candidates from repeated source access failures', async () => {
    const root = await makeTmpDir();
    const paths = sharedGlobalSkillsPaths(root);
    await fs.mkdir(path.join(paths.codexSkillsDir, 'namespace'), { recursive: true });
    await fs.writeFile(path.join(paths.codexSkillsDir, 'notes.txt'), 'ordinary file');
    await fs.writeFile(path.join(paths.codexSkillsDir, 'namespace', 'notes.txt'), 'ordinary nested file');
    const project = () => prepareSharedGlobalSkillLinks({ homeDir: root, isCrossAgentSyncEnabled: () => true });
    expect((await project()).warnings).toEqual([]);
    const names = [randomUUID(), randomUUID()];
    const sources = await Promise.all(names.map(name => writeSkill(paths.codexSkillsDir, name)));
    const denied = new Set(sources.map(source => path.join(source, 'SKILL.md')));
    const stat = fs.stat;
    const reader = vi.spyOn(fs, 'stat').mockImplementation(async (...args: Parameters<typeof stat>) => {
      if (denied.has(String(args[0]))) throw Object.assign(new Error('temporary stat failure'), { code: 'EACCES' });
      return stat(...args);
    });
    try {
      const incomplete = await project();
      expect(incomplete.warnings).toEqual(['could not inspect Skill source file']);
      expect(incomplete.persistentWarnings).toEqual([]);
    } finally { reader.mockRestore(); }
    expect((await project()).warnings).toEqual([]);
    for (let index = 0; index < names.length; index++) {
      expect(await sameRealPath(path.join(paths.sharedSkillsDir, names[index]!), sources[index]!)).toBe(true);
    }
  });

  it.each(['global', 'project'] as const)('blocks %s projection for a pending uninstall, then permits its installing caller', async (scope) => {
    const root = await makeTmpDir();
    const name = randomUUID();
    const paths = sharedGlobalSkillsPaths(root);
    await fs.mkdir(path.join(root, '.claude'), { recursive: true });
    const source = await writeSkill(paths.sharedSkillsDir, name);
    const project = async () => scope === 'global'
      ? prepareSharedGlobalSkillLinks({ homeDir: root, isCrossAgentSyncEnabled: () => false })
      : prepareSharedProjectSkillLinks({ workingDir: root });
    const token = randomUUID();
    const initial = (await acquireSharedSkillMutationLease([name]))!;
    initial.retainUntilComplete(token);
    await initial();
    expect((await project()).changed).toBe(false);
    await expect(fs.lstat(path.join(paths.claudeSkillsDir, name))).rejects.toMatchObject({ code: 'ENOENT' });
    const owner = (await acquireSharedSkillMutationLease([name], token))!;
    try {
      owner.complete(token);
      expect((await project()).changed).toBe(false);
      expect((await owner.run(project)).changed).toBe(true);
      expect(await sameRealPath(source, path.join(paths.claudeSkillsDir, name))).toBe(true);
    } finally { await owner(); }
  });

  it('locks the physical basename when projecting a differently named external alias', async () => {
    const root = await makeTmpDir();
    const paths = sharedGlobalSkillsPaths(root);
    const name = randomUUID();
    const alias = randomUUID();
    const source = await writeSkill(path.join(root, 'external'), name);
    await fs.mkdir(path.join(root, '.claude'), { recursive: true });
    await fs.mkdir(paths.sharedSkillsDir, { recursive: true });
    await fs.symlink(source, path.join(paths.sharedSkillsDir, alias), process.platform === 'win32' ? 'junction' : 'dir');
    const lease = (await acquireSharedSkillMutationLease([name]))!;
    try {
      const result = await prepareSharedGlobalSkillLinks({ homeDir: root, isCrossAgentSyncEnabled: () => false });
      expect(result.changed).toBe(false);
      await expect(fs.lstat(path.join(paths.claudeSkillsDir, alias))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await lease(); }
    const after = await prepareSharedGlobalSkillLinks({ homeDir: root, isCrossAgentSyncEnabled: () => false });
    expect(after.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, alias), source)).toBe(true);
  });

  it('revalidates the source after the final awaited mkdir before linking', async () => {
    const root = await makeTmpDir();
    const paths = sharedGlobalSkillsPaths(root);
    const name = randomUUID();
    const source = await writeSkill(paths.sharedSkillsDir, name);
    const mkdir = fs.mkdir;
    vi.spyOn(fs, 'mkdir').mockImplementation(async (...args: Parameters<typeof mkdir>) => {
      const result = await mkdir(...args);
      if (String(args[0]) === paths.claudeSkillsDir) {
        await fs.rename(source, `${source}-old`);
        await mkdir(source);
      }
      return result;
    });
    await expect(prepareSharedProjectSkillLinks({ workingDir: root })).rejects.toThrow('Skill source changed');
    await expect(fs.lstat(path.join(paths.claudeSkillsDir, name))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves a broken link replaced while the cleanup reads its previous target', async () => {
    const root = await makeTmpDir();
    const paths = sharedGlobalSkillsPaths(root);
    const name = randomUUID();
    const link = path.join(paths.claudeSkillsDir, name);
    const nextTarget = path.join(paths.sharedSkillsDir, `${name}-new`);
    await fs.mkdir(paths.claudeSkillsDir, { recursive: true });
    await fs.symlink(path.join(paths.sharedSkillsDir, name), link, process.platform === 'win32' ? 'junction' : 'dir');
    const readlink = fs.readlink;
    let replaced = false;
    vi.spyOn(fs, 'readlink').mockImplementation(async (...args: Parameters<typeof readlink>) => {
      const result = await readlink(...args);
      if (!replaced && String(args[0]) === link) {
        replaced = true;
        await fs.unlink(link);
        await fs.symlink(nextTarget, link, process.platform === 'win32' ? 'junction' : 'dir');
      }
      return result;
    });
    const result = await prepareSharedProjectSkillLinks({ workingDir: root });
    expect(result.warningsToReport).toContain('Skill projection changed during cleanup');
    expect(replaced).toBe(true);
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readlink(link)).toContain(`${name}-new`);
  });
});

describe('shouldProjectToClaudeSkills (#9282)', () => {
  it('opens only for opt-in, a pre-existing ~/.claude, or an observed Claude session', async () => {
    const root = await makeTmpDir();
    expect(await shouldProjectToClaudeSkills({ homeDir: root, isCrossAgentSyncEnabled: () => false })).toBe(false);
    expect(await shouldProjectToClaudeSkills({ homeDir: root, isCrossAgentSyncEnabled: () => true })).toBe(true);
    await fs.mkdir(path.join(root, '.claude'));
    expect(await shouldProjectToClaudeSkills({ homeDir: root, isCrossAgentSyncEnabled: () => false })).toBe(true);
    resetClaudeSessionObservedForTest();
    const clean = await makeTmpDir();
    expect(await shouldProjectToClaudeSkills({ homeDir: clean, isCrossAgentSyncEnabled: () => false })).toBe(false);
    markClaudeSessionObserved();
    expect(await shouldProjectToClaudeSkills({ homeDir: clean, isCrossAgentSyncEnabled: () => false })).toBe(true);
  });

  it('projects on the first Claude launch even before ~/.claude exists', async () => {
    const root = await makeTmpDir();
    const paths = sharedGlobalSkillsPaths(root);
    const sharedSkill = await writeSkill(paths.sharedSkillsDir, 'first-launch');

    markClaudeSessionObserved();
    const result = await prepareSharedGlobalSkillLinks({ homeDir: root, isCrossAgentSyncEnabled: () => false });

    expect(result.changed).toBe(true);
    expect(nodeFs.existsSync(path.join(root, '.claude'))).toBe(true);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, 'first-launch'), sharedSkill)).toBe(true);
  });

  it('bumps the preparation fingerprint when Claude projection first becomes allowed', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const before = await sharedGlobalSkillLinksFingerprint({
      homeDir,
      isCrossAgentSyncEnabled: () => false,
    });
    markClaudeSessionObserved();
    const after = await sharedGlobalSkillLinksFingerprint({
      homeDir,
      isCrossAgentSyncEnabled: () => false,
    });
    expect(after).not.toBe(before);
  });
});

describe('home directory as a project working dir (#9282)', () => {
  it('never creates ~/.claude for a user who does not use Claude', async () => {
    const root = await makeTmpDir();
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    const paths = sharedGlobalSkillsPaths(root);
    await writeSkill(paths.sharedSkillsDir, 'home-skill');

    const result = await prepareSharedProjectSkillLinks({ workingDir: root });

    expect(result.changed).toBe(false);
    expect(nodeFs.existsSync(path.join(root, '.claude'))).toBe(false);
    expect(nodeFs.existsSync(path.join(root, '.claude', 'skills'))).toBe(false);
  });

  it('projects into ~/.claude once a Claude session has been observed', async () => {
    const root = await makeTmpDir();
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    const paths = sharedGlobalSkillsPaths(root);
    const source = await writeSkill(paths.sharedSkillsDir, 'home-skill');

    markClaudeSessionObserved();
    const result = await prepareSharedProjectSkillLinks({ workingDir: root });

    expect(result.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, 'home-skill'), source)).toBe(true);
  });
});

describe('prepareSharedGlobalSkillLinks', () => {
  it('projects a nested namespace Skill into the Claude discovery root', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    await fs.mkdir(path.dirname(paths.claudeSkillsDir), { recursive: true });
    const nested = path.join(paths.sharedSkillsDir, '@scope', 'nested');
    await fs.mkdir(nested, { recursive: true });
    await fs.writeFile(
      path.join(nested, 'SKILL.md'),
      '---\nname: nested\ndescription: Nested skill\n---\nBody\n',
      'utf8',
    );

    const result = await prepareSharedGlobalSkillLinks({ homeDir });

    expect(result.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, 'nested'), nested)).toBe(true);
  });

  it('prefers a direct Skill over a same-named nested namespace Skill', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    await fs.mkdir(path.dirname(paths.claudeSkillsDir), { recursive: true });
    const direct = await writeSkill(paths.sharedSkillsDir, 'same-name');
    const nested = await writeSkill(paths.sharedSkillsDir, path.join('@scope', 'same-name'));

    const result = await prepareSharedGlobalSkillLinks({ homeDir });

    expect(result.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, 'same-name'), direct)).toBe(true);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, 'same-name'), nested)).toBe(false);
  });

  it('resolves a project root for a nested project Skill path', () => {
    const projectRoot = path.join(os.tmpdir(), 'cindy-nested-project-root', 'repo');
    const skillPath = path.join(projectRoot, '.agents', 'skills', '@scope', 'nested');
    expect(projectWorkingDirFromSkillPath(skillPath)).toBe(projectRoot);
  });

  it('does not walk generated dependency trees during projection', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    await fs.mkdir(path.dirname(paths.claudeSkillsDir), { recursive: true });
    const direct = await writeSkill(paths.sharedSkillsDir, 'direct');
    const generatedDirs = [
      'node_modules',
      'dist',
      'build',
      'out',
      'coverage',
      'target',
      '__macosx',
      '__pycache__',
      'Node_Modules',
      'DIST',
    ];
    for (const generatedDir of generatedDirs) {
      await writeSkill(paths.sharedSkillsDir, path.join(generatedDir, 'ignored'));
    }

    const result = await prepareSharedGlobalSkillLinks({ homeDir });

    expect(result.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, 'direct'), direct)).toBe(true);
    for (const generatedDir of generatedDirs) {
      await expect(fs.lstat(path.join(paths.claudeSkillsDir, generatedDir, 'ignored'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
  });

  it('keeps a direct Skill whose folder name matches a pruned directory', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    await fs.mkdir(path.dirname(paths.claudeSkillsDir), { recursive: true });
    const distSkill = await writeSkill(paths.sharedSkillsDir, 'dist');
    await writeSkill(paths.sharedSkillsDir, path.join('node_modules', 'ignored'));

    const result = await prepareSharedGlobalSkillLinks({ homeDir });

    expect(result.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, 'dist'), distSkill)).toBe(true);
  });

  it('does not pull other-agent skills into the shared index by default (opt-in gate, #2930)', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    await writeSkill(paths.claudeSkillsDir, 'claude-only');

    const result = await prepareSharedGlobalSkillLinks({ homeDir });

    expect(result.changed).toBe(false);
    expect(result.actions).toEqual([]);
    expect(result.warnings).toEqual([
      'cross-agent global skill sync is disabled; set crossAgentSyncEnabled to opt in',
    ]);
    expect(result.persistentWarnings).toEqual(result.warnings);
    await expect(fs.lstat(path.join(paths.sharedSkillsDir, 'claude-only'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('does not create ~/.claude when sync is disabled and Claude home is absent (#9282)', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    await writeSkill(paths.sharedSkillsDir, 'shared-only');

    const result = await prepareSharedGlobalSkillLinks({ homeDir });

    expect(result.changed).toBe(false);
    expect(result.actions).toEqual([]);
    expect(nodeFs.existsSync(path.join(homeDir, '.claude'))).toBe(false);
    await expect(fs.lstat(path.join(paths.claudeSkillsDir, 'shared-only'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(result.warnings).toEqual([]);
  });

  it('projects shared skills into a pre-existing ~/.claude without opt-in (#9282)', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    const sharedSkill = await writeSkill(paths.sharedSkillsDir, 'existing-home');
    await fs.mkdir(path.dirname(paths.claudeSkillsDir), { recursive: true });

    const result = await prepareSharedGlobalSkillLinks({ homeDir });

    expect(result.changed).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, 'existing-home'), sharedSkill)).toBe(true);
  });

  it('links existing Claude skills into the shared skills root for Codex visibility', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    const claudeSkill = await writeSkill(paths.claudeSkillsDir, 'claude-only');

    const result = await prepareSharedGlobalSkillLinks({ homeDir, isCrossAgentSyncEnabled: () => true });

    expect(result.changed).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'claude-only'), claudeSkill)).toBe(true);
  });

  it('stops before the next shared-root write when the owner changes mid-fanout', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    await writeSkill(paths.claudeSkillsDir, 'a-first');
    await writeSkill(paths.claudeSkillsDir, 'b-second');

    let ownerStable = true;
    const realSymlink = fs.symlink;
    const symlinkSpy = vi.spyOn(fs, 'symlink').mockImplementation(async (...args) => {
      await realSymlink(...args);
      ownerStable = false;
    });
    try {
      await expect(
        prepareSharedGlobalSkillLinks({
          homeDir,
          isCrossAgentSyncEnabled: () => true,
          assertOwnerStable: () => {
            if (!ownerStable) throw new Error('owner changed');
          },
        }),
      ).rejects.toThrow('owner changed');
    } finally {
      symlinkSpy.mockRestore();
    }

    expect(await sameRealPath(
      path.join(paths.sharedSkillsDir, 'a-first'),
      path.join(paths.claudeSkillsDir, 'a-first'),
    )).toBe(true);
    await expect(fs.lstat(path.join(paths.sharedSkillsDir, 'b-second'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('links shared skills into Claude skills so Claude Code can load them', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    const sharedSkill = await writeSkill(paths.sharedSkillsDir, 'shared-only');

    const result = await prepareSharedGlobalSkillLinks({ homeDir, isCrossAgentSyncEnabled: () => true });

    expect(result.changed).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, 'shared-only'), sharedSkill)).toBe(true);
  });

  it('links existing Codex skills into Claude and the shared skills root', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    const codexSkill = await writeSkill(paths.codexSkillsDir, 'codex-only');

    await prepareSharedGlobalSkillLinks({ homeDir, isCrossAgentSyncEnabled: () => true });
    const secondResult = await prepareSharedGlobalSkillLinks({ homeDir, isCrossAgentSyncEnabled: () => true });

    expect(secondResult.changed).toBe(false);
    expect(secondResult.warnings).toEqual([]);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, 'codex-only'), codexSkill)).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'codex-only'), codexSkill)).toBe(true);
  });

  it('stops before the Codex-to-shared write when the owner changes after Claude fanout', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    await writeSkill(paths.codexSkillsDir, 'codex-owner-change');

    let ownerStable = true;
    const realSymlink = fs.symlink;
    const symlinkSpy = vi.spyOn(fs, 'symlink').mockImplementation(async (...args) => {
      await realSymlink(...args);
      ownerStable = false;
    });
    try {
      await expect(
        prepareSharedGlobalSkillLinks({
          homeDir,
          isCrossAgentSyncEnabled: () => true,
          assertOwnerStable: () => {
            if (!ownerStable) throw new Error('owner changed');
          },
        }),
      ).rejects.toThrow('owner changed');
    } finally {
      symlinkSpy.mockRestore();
    }

    expect(await sameRealPath(
      path.join(paths.claudeSkillsDir, 'codex-owner-change'),
      path.join(paths.codexSkillsDir, 'codex-owner-change'),
    )).toBe(true);
    await expect(
      fs.lstat(path.join(paths.sharedSkillsDir, 'codex-owner-change')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not overwrite a conflicting shared skill directory with a Codex skill', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    const sharedSkill = await writeSkill(paths.sharedSkillsDir, 'duplicate');
    const codexSkill = await writeSkill(paths.codexSkillsDir, 'duplicate');

    const result = await prepareSharedGlobalSkillLinks({ homeDir, isCrossAgentSyncEnabled: () => true });

    expect(result.warnings.some((warning) => warning.includes('duplicate'))).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'duplicate'), sharedSkill)).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'duplicate'), codexSkill)).toBe(false);
  });

  it('does not overwrite a user-owned shared symlink with a Codex skill', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    const codexSkill = await writeSkill(paths.codexSkillsDir, 'user-link');
    const externalSkill = await writeSkill(path.join(root, 'external-skills'), 'user-link');
    const sharedLink = path.join(paths.sharedSkillsDir, 'user-link');
    await fs.mkdir(paths.sharedSkillsDir, { recursive: true });
    await fs.symlink(externalSkill, sharedLink, process.platform === 'win32' ? 'junction' : 'dir');

    const result = await prepareSharedGlobalSkillLinks({ homeDir, isCrossAgentSyncEnabled: () => true });

    expect(result.warnings.some((warning) => warning.includes('user-link'))).toBe(true);
    expect(await sameRealPath(sharedLink, externalSkill)).toBe(true);
    expect(await sameRealPath(sharedLink, codexSkill)).toBe(false);
  });

  it('cleans up shared and Claude links after a Codex source skill is removed', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    const codexSkill = await writeSkill(paths.codexSkillsDir, 'removed-codex-skill');

    await prepareSharedGlobalSkillLinks({ homeDir, isCrossAgentSyncEnabled: () => true });
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'removed-codex-skill'), codexSkill)).toBe(true);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, 'removed-codex-skill'), codexSkill)).toBe(true);

    await fs.rm(codexSkill, { recursive: true, force: true });
    const result = await prepareSharedGlobalSkillLinks({ homeDir, isCrossAgentSyncEnabled: () => true });

    expect(result.changed).toBe(true);
    await expect(fs.lstat(path.join(paths.sharedSkillsDir, 'removed-codex-skill'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.lstat(path.join(paths.claudeSkillsDir, 'removed-codex-skill'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('filters Codex links that already point into the shared root', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    const sharedSkill = await writeSkill(paths.sharedSkillsDir, 'shared-backlink');
    const codexLink = path.join(paths.codexSkillsDir, 'shared-backlink');
    await fs.mkdir(paths.codexSkillsDir, { recursive: true });
    await fs.symlink(sharedSkill, codexLink, process.platform === 'win32' ? 'junction' : 'dir');

    await prepareSharedGlobalSkillLinks({ homeDir, isCrossAgentSyncEnabled: () => true });
    const secondResult = await prepareSharedGlobalSkillLinks({ homeDir, isCrossAgentSyncEnabled: () => true });

    expect(secondResult.changed).toBe(false);
    expect(secondResult.warnings).toEqual([]);
    expect(await sameRealPath(codexLink, sharedSkill)).toBe(true);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, 'shared-backlink'), sharedSkill)).toBe(true);
  });

  it('does not overwrite conflicting real skill directories', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    const sharedSkill = await writeSkill(paths.sharedSkillsDir, 'duplicate');
    const claudeSkill = await writeSkill(paths.claudeSkillsDir, 'duplicate');

    const result = await prepareSharedGlobalSkillLinks({ homeDir, isCrossAgentSyncEnabled: () => true });

    expect(result.warnings.some((warning) => warning.includes('duplicate'))).toBe(true);
    expect(result.persistentWarnings).toEqual(result.warnings);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'duplicate'), sharedSkill)).toBe(true);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, 'duplicate'), claudeSkill)).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'duplicate'), path.join(paths.claudeSkillsDir, 'duplicate'))).toBe(false);
  });

  it('does not overwrite user-owned symlinks that point elsewhere', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    const sharedSkill = await writeSkill(paths.sharedSkillsDir, 'user-link');
    const externalSkill = await writeSkill(path.join(root, 'external-skills'), 'user-link');
    const claudeLink = path.join(paths.claudeSkillsDir, 'user-link');
    await fs.mkdir(paths.claudeSkillsDir, { recursive: true });
    await fs.symlink(externalSkill, claudeLink, process.platform === 'win32' ? 'junction' : 'dir');

    const result = await prepareSharedGlobalSkillLinks({ homeDir, isCrossAgentSyncEnabled: () => true });

    expect(result.warnings.some((warning) => warning.includes('user-link'))).toBe(true);
    expect(await sameRealPath(claudeLink, externalSkill)).toBe(true);
    expect(await sameRealPath(claudeLink, sharedSkill)).toBe(false);
  });

  it('changes the preparation fingerprint on a sync toggle or a root listing change only', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    await writeSkill(paths.claudeSkillsDir, 'existing');
    const fingerprint = (enabled: boolean) =>
      sharedGlobalSkillLinksFingerprint({ homeDir, isCrossAgentSyncEnabled: () => enabled });

    const before = await fingerprint(false);
    expect(await fingerprint(false)).toBe(before);
    expect(await fingerprint(true)).not.toBe(before);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeSkill(paths.claudeSkillsDir, 'added');
    expect(await fingerprint(false)).not.toBe(before);
  });

  it('cleans up broken managed links after the source skill is removed', async () => {
    const root = await makeTmpDir();
    const homeDir = path.join(root, 'home');
    const paths = sharedGlobalSkillsPaths(homeDir);
    const claudeSkill = await writeSkill(paths.claudeSkillsDir, 'removed-later');

    await prepareSharedGlobalSkillLinks({ homeDir, isCrossAgentSyncEnabled: () => true });
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'removed-later'), claudeSkill)).toBe(true);

    await fs.rm(claudeSkill, { recursive: true, force: true });
    const result = await prepareSharedGlobalSkillLinks({ homeDir, isCrossAgentSyncEnabled: () => true });

    expect(result.changed).toBe(true);
    await expect(fs.lstat(path.join(paths.sharedSkillsDir, 'removed-later'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});

describe('prepareSharedProjectSkillLinks', () => {
  it.each(['directory', 'junction'] as const)('reports a %s conflict once without retrying mutations, then projects after removal', async (kind) => {
    const workingDir = await makeTmpDir();
    const paths = sharedProjectSkillsPaths(workingDir);
    const name = randomUUID();
    const source = await writeSkill(paths.sharedSkillsDir, name);
    const target = path.join(paths.claudeSkillsDir, name);
    const userSkill = await writeSkill(kind === 'directory' ? paths.claudeSkillsDir : path.join(workingDir, 'external'), name);
    if (kind === 'junction') {
      await fs.mkdir(paths.claudeSkillsDir, { recursive: true });
      await fs.symlink(userSkill, target, process.platform === 'win32' ? 'junction' : 'dir');
    }
    await fs.writeFile(path.join(userSkill, 'SKILL.md'), 'user-owned content');
    const mutate = vi.spyOn(skillMutationLease, 'withSkillMutation');
    const first = await prepareSharedProjectSkillLinks({ workingDir });
    expect(mutate).not.toHaveBeenCalled();
    expect(first.warnings.length).toBeGreaterThan(0);
    expect(first.warningsToReport).toEqual(first.warnings);
    const second = await prepareSharedProjectSkillLinks({ workingDir });
    expect(second.warnings).toEqual(first.warnings);
    expect(second.warningsToReport).toEqual([]);
    expect(mutate).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(target, 'SKILL.md'), 'utf8')).toBe('user-owned content');
    expect(await sameRealPath(target, source)).toBe(false);

    const saved = path.join(workingDir, 'saved-user-skill');
    await fs.rename(target, saved);
    const repaired = await prepareSharedProjectSkillLinks({ workingDir });
    expect(repaired.changed).toBe(true);
    expect(repaired.warningsToReport).toEqual([]);
    expect(await sameRealPath(target, source)).toBe(true);
    expect(await fs.readFile(path.join(saved, 'SKILL.md'), 'utf8')).toBe('user-owned content');
    expect(mutate).toHaveBeenCalledTimes(1);
    await prepareSharedProjectSkillLinks({ workingDir });
    expect(mutate).toHaveBeenCalledTimes(1);

    await fs.unlink(target);
    await fs.rename(saved, target);
    expect((await prepareSharedProjectSkillLinks({ workingDir })).warningsToReport).toEqual(first.warnings);
  });

  it('exposes a legacy Claude project skill to Codex without copying it', async () => {
    const workingDir = await makeTmpDir();
    const paths = sharedProjectSkillsPaths(workingDir);
    const claudeSkill = await writeSkill(paths.claudeSkillsDir, 'legacy');

    const result = await prepareSharedProjectSkillLinks({ workingDir });
    const sharedLink = path.join(paths.sharedSkillsDir, 'legacy');

    expect(result.changed).toBe(true);
    expect(result.warnings).toEqual([]);
    expect((await fs.lstat(sharedLink)).isSymbolicLink()).toBe(true);
    expect(await sameRealPath(sharedLink, claudeSkill)).toBe(true);
    if (process.platform !== 'win32') {
      expect(path.isAbsolute(await fs.readlink(sharedLink))).toBe(false);
    }
  });

  it('exposes a canonical shared project skill to Claude without copying it', async () => {
    const workingDir = await makeTmpDir();
    const paths = sharedProjectSkillsPaths(workingDir);
    const sharedSkill = await writeSkill(paths.sharedSkillsDir, 'shared');

    const result = await prepareSharedProjectSkillLinks({ workingDir });
    const claudeLink = path.join(paths.claudeSkillsDir, 'shared');

    expect(result.changed).toBe(true);
    expect(result.warnings).toEqual([]);
    expect((await fs.lstat(claudeLink)).isSymbolicLink()).toBe(true);
    expect(await sameRealPath(claudeLink, sharedSkill)).toBe(true);
  });

  it('does not create empty discovery roots when the project has no skills', async () => {
    const workingDir = await makeTmpDir();
    const paths = sharedProjectSkillsPaths(workingDir);

    const result = await prepareSharedProjectSkillLinks({ workingDir });

    expect(result).toMatchObject({ changed: false, actions: [], warnings: [] });
    await expect(fs.lstat(paths.sharedSkillsDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(paths.claudeSkillsDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps conflicting real project skills on both sides', async () => {
    const workingDir = await makeTmpDir();
    const paths = sharedProjectSkillsPaths(workingDir);
    const sharedSkill = await writeSkill(paths.sharedSkillsDir, 'duplicate');
    const claudeSkill = await writeSkill(paths.claudeSkillsDir, 'duplicate');

    const result = await prepareSharedProjectSkillLinks({ workingDir });

    expect(result.warnings.some((warning) => warning.includes('duplicate'))).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'duplicate'), sharedSkill)).toBe(true);
    expect(await sameRealPath(path.join(paths.claudeSkillsDir, 'duplicate'), claudeSkill)).toBe(true);
    expect(await sameRealPath(sharedSkill, claudeSkill)).toBe(false);
  });

  it('repairs a broken absolute project link after the checkout moves', async () => {
    const root = await makeTmpDir();
    const oldWorkingDir = path.join(root, 'old-checkout');
    const workingDir = path.join(root, 'moved-checkout');
    const oldPaths = sharedProjectSkillsPaths(oldWorkingDir);
    const paths = sharedProjectSkillsPaths(workingDir);
    const claudeSkill = await writeSkill(paths.claudeSkillsDir, 'moved-skill');
    const staleSharedLink = path.join(paths.sharedSkillsDir, 'moved-skill');
    await fs.mkdir(paths.sharedSkillsDir, { recursive: true });
    await fs.symlink(
      path.join(oldPaths.claudeSkillsDir, 'moved-skill'),
      staleSharedLink,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const result = await prepareSharedProjectSkillLinks({ workingDir });

    expect(result.changed).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await sameRealPath(staleSharedLink, claudeSkill)).toBe(true);
  });

  it('repairs a broken absolute nested project link after the checkout moves', async () => {
    const root = await makeTmpDir();
    const oldWorkingDir = path.join(root, 'old-checkout');
    const workingDir = path.join(root, 'moved-checkout');
    const oldPaths = sharedProjectSkillsPaths(oldWorkingDir);
    const paths = sharedProjectSkillsPaths(workingDir);
    const claudeSkill = await writeSkill(paths.claudeSkillsDir, path.join('@scope', 'nested'));
    const staleSharedLink = path.join(paths.sharedSkillsDir, 'nested');
    await fs.mkdir(paths.sharedSkillsDir, { recursive: true });
    await fs.symlink(
      path.join(oldPaths.claudeSkillsDir, '@scope', 'nested'),
      staleSharedLink,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const result = await prepareSharedProjectSkillLinks({ workingDir });

    expect(result.changed).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(await sameRealPath(staleSharedLink, claudeSkill)).toBe(true);
  });

  it('does not replace an unrelated broken project skill symlink', async () => {
    const root = await makeTmpDir();
    const workingDir = path.join(root, 'checkout');
    const paths = sharedProjectSkillsPaths(workingDir);
    await writeSkill(paths.claudeSkillsDir, 'user-link');
    const userLink = path.join(paths.sharedSkillsDir, 'user-link');
    const externalTarget = path.join(root, 'removed-external-skills', 'user-link');
    await fs.mkdir(paths.sharedSkillsDir, { recursive: true });
    await fs.symlink(
      externalTarget,
      userLink,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const result = await prepareSharedProjectSkillLinks({ workingDir });

    expect(result.changed).toBe(false);
    expect(result.warnings.some((warning) => warning.includes('user-link'))).toBe(true);
    expect(await fs.readlink(userLink)).toBe(externalTarget);
  });

  it('does not treat a deeper broken link as a moved project Skill link', async () => {
    const root = await makeTmpDir();
    const workingDir = path.join(root, 'checkout');
    const paths = sharedProjectSkillsPaths(workingDir);
    await writeSkill(paths.claudeSkillsDir, 'deep-link');
    const userLink = path.join(paths.sharedSkillsDir, 'deep-link');
    const externalTarget = path.join(
      root,
      'archive',
      '.claude',
      'skills',
      'group',
      'sub',
      'deep-link',
    );
    await fs.mkdir(paths.sharedSkillsDir, { recursive: true });
    await fs.symlink(
      externalTarget,
      userLink,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const result = await prepareSharedProjectSkillLinks({ workingDir });

    expect(result.changed).toBe(false);
    expect(result.warnings.some((warning) => warning.includes('deep-link'))).toBe(true);
    expect(await fs.readlink(userLink)).toBe(externalTarget);
  });

  it('reuses unchanged project link fingerprints and invalidates immediately on skill add/edit-dir/delete', async () => {
    const workingDir = await makeTmpDir();
    const paths = sharedProjectSkillsPaths(workingDir);
    await writeSkill(paths.claudeSkillsDir, 'alpha');
    const pendingDir = path.join(paths.claudeSkillsDir, 'pending-skill');
    await fs.mkdir(pendingDir, { recursive: true });

    const first = await prepareSharedProjectSkillLinks({ workingDir });
    expect(first.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'alpha'), path.join(paths.claudeSkillsDir, 'alpha'))).toBe(true);

    const settled = await prepareSharedProjectSkillLinks({ workingDir });
    expect(settled.changed).toBe(false);

    const realpathSpy = vi.spyOn(fs, 'realpath');
    try {
      const warm = await prepareSharedProjectSkillLinks({ workingDir });
      expect(warm.changed).toBe(false);
      expect(realpathSpy).not.toHaveBeenCalled();
    } finally {
      realpathSpy.mockRestore();
    }

    await writeSkill(paths.claudeSkillsDir, 'beta');
    const afterAdd = await prepareSharedProjectSkillLinks({ workingDir });
    expect(afterAdd.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'beta'), path.join(paths.claudeSkillsDir, 'beta'))).toBe(true);

    await fs.writeFile(path.join(pendingDir, 'SKILL.md'), '---\nname: pending-skill\n---\nbody\n', 'utf8');
    const afterPending = await prepareSharedProjectSkillLinks({ workingDir });
    expect(afterPending.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'pending-skill'), pendingDir)).toBe(true);

    await fs.rm(path.join(paths.claudeSkillsDir, 'beta'), { recursive: true, force: true });
    const lease = (await acquireSharedSkillMutationLease(['beta']))!;
    try {
      const whileLocked = await prepareSharedProjectSkillLinks({ workingDir });
      expect(whileLocked.changed).toBe(false);
      expect((await fs.lstat(path.join(paths.sharedSkillsDir, 'beta'))).isSymbolicLink()).toBe(true);
    } finally {
      await lease();
    }
    const afterDelete = await prepareSharedProjectSkillLinks({ workingDir });
    expect(afterDelete.changed).toBe(true);
    await expect(fs.lstat(path.join(paths.sharedSkillsDir, 'beta'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('invalidates cached project links when SKILL.md is created inside an existing nested candidate dir', async () => {
    const workingDir = await makeTmpDir();
    const paths = sharedProjectSkillsPaths(workingDir);
    const nestedDemoDir = path.join(paths.claudeSkillsDir, 'team', 'demo');
    await fs.mkdir(nestedDemoDir, { recursive: true });

    const settled = await prepareSharedProjectSkillLinks({ workingDir });
    expect(settled.changed).toBe(false);

    const warmSpy = vi.spyOn(fs, 'realpath');
    try {
      const warm = await prepareSharedProjectSkillLinks({ workingDir });
      expect(warm.changed).toBe(false);
      expect(warmSpy).not.toHaveBeenCalled();
    } finally {
      warmSpy.mockRestore();
    }

    await fs.writeFile(path.join(nestedDemoDir, 'SKILL.md'), '---\nname: demo\n---\nbody\n', 'utf8');
    const afterNestedSkill = await prepareSharedProjectSkillLinks({ workingDir });
    expect(afterNestedSkill.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'demo'), nestedDemoDir)).toBe(true);
  });

  it('does not cache project link scans when a namespace readdir fails transiently', async () => {
    const workingDir = await makeTmpDir();
    const paths = sharedProjectSkillsPaths(workingDir);
    const namespaceDir = path.join(paths.claudeSkillsDir, 'team');
    const nestedSkillDir = await writeSkill(namespaceDir, 'recovered');

    const origReaddir = fs.readdir.bind(fs);
    let failOnce = true;
    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation((async (
      target: Parameters<typeof fs.readdir>[0],
      options?: Parameters<typeof fs.readdir>[1],
    ) => {
      if (failOnce && path.resolve(String(target)) === path.resolve(namespaceDir)) {
        failOnce = false;
        const err = new Error('transient access denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return origReaddir(target, options as never);
    }) as typeof fs.readdir);

    try {
      const failedRun = await prepareSharedProjectSkillLinks({ workingDir });
      expect(failedRun.changed).toBe(false);
      await expect(fs.lstat(path.join(paths.sharedSkillsDir, 'recovered'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      readdirSpy.mockRestore();
    }

    const recoveredRun = await prepareSharedProjectSkillLinks({ workingDir });
    expect(recoveredRun.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'recovered'), nestedSkillDir)).toBe(true);
  });

  it('preserves 64-bit bigint inode precision when verifying source identity before linking', async () => {
    const workingDir = await makeTmpDir();
    const paths = sharedProjectSkillsPaths(workingDir);
    const skillDir = await writeSkill(paths.claudeSkillsDir, 'bigino');

    const origStat = fs.stat.bind(fs);
    const origStatSync = nodeFs.statSync.bind(nodeFs);
    const bigInoBefore = 9007199254740992n;
    const bigInoAfter = 9007199254740993n;

    const statSpy = vi.spyOn(fs, 'stat').mockImplementation((async (
      target: Parameters<typeof fs.stat>[0],
      options?: Parameters<typeof fs.stat>[1],
    ) => {
      const result = await origStat(target, options as never);
      if (
        options
        && typeof options === 'object'
        && 'bigint' in options
        && options.bigint
        && path.resolve(String(target)) === path.resolve(skillDir)
      ) {
        return Object.assign(Object.create(Object.getPrototypeOf(result)), result, { ino: bigInoBefore });
      }
      return result;
    }) as typeof fs.stat);

    const statSyncSpy = vi.spyOn(nodeFs, 'statSync').mockImplementation(((
      target: Parameters<typeof nodeFs.statSync>[0],
      options?: Parameters<typeof nodeFs.statSync>[1],
    ) => {
      const result = origStatSync(target, options as never);
      if (
        result
        && options
        && typeof options === 'object'
        && 'bigint' in options
        && options.bigint
        && path.resolve(String(target)) === path.resolve(skillDir)
      ) {
        return Object.assign(Object.create(Object.getPrototypeOf(result)), result, { ino: bigInoAfter });
      }
      return result;
    }) as typeof nodeFs.statSync);

    try {
      const result = await prepareSharedProjectSkillLinks({ workingDir });
      expect(result.changed).toBe(false);
      expect(result.actions).toContainEqual(
        expect.objectContaining({
          name: 'bigino',
          status: 'error',
          reason: 'Skill source changed before projection',
        }),
      );
      await expect(fs.lstat(path.join(paths.sharedSkillsDir, 'bigino'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      statSpy.mockRestore();
      statSyncSpy.mockRestore();
    }
  });

  it('invalidates the global preparation cache and surfaces nested Skills under an existing namespace to Pi immediately', async () => {
    const homeDir = await makeTmpDir();
    const paths = sharedGlobalSkillsPaths(homeDir);
    const namespaceDir = path.join(paths.claudeSkillsDir, 'team');
    await writeSkill(namespaceDir, 'initial');
    const emptyNestedDir = path.join(namespaceDir, 'empty-demo');
    await fs.mkdir(emptyNestedDir, { recursive: true });

    const origFingerprint = globalSkills.sharedGlobalSkillLinksFingerprint;
    const origProject = globalSkills.prepareSharedGlobalSkillLinks;
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(homeDir);
    const fpSpy = vi.spyOn(globalSkills, 'sharedGlobalSkillLinksFingerprint').mockImplementation(() =>
      origFingerprint({ homeDir, isCrossAgentSyncEnabled: () => true }));
    const projectSpy = vi.spyOn(globalSkills, 'prepareSharedGlobalSkillLinks').mockImplementation((opts) =>
      origProject({ ...opts, homeDir, isCrossAgentSyncEnabled: () => true }));
    const boundarySpy = vi.spyOn(projectionBoundary, 'withSharedGlobalSkillProjectionMutation')
      .mockImplementation((_owner, run) => run());
    const stableSpy = vi.spyOn(projectionBoundary, 'assertGhostSkillProjectionBoundaryStableForOwner')
      .mockImplementation(() => {});
    const builtInSpy = vi.spyOn(builtInSkills, 'prepareBuiltInSkills').mockResolvedValue({
      descriptors: [], projectionSafe: false, changed: false, warnings: [], persistentWarnings: [],
    });

    try {
      const preparation = createSharedGlobalSkillsPreparation({
        preparationScope: () => ({ key: 'nested-global-ns-test', ownerId: 'owner-1', current: () => true }),
        bundledSystemSkillsRoot: () => path.join(homeDir, 'unused-bundle'),
        userDataDir: () => path.join(homeDir, 'user-data'),
        appDataDir: () => lockRoot,
      });

      await preparation.ensureSharedGlobalSkills();
      const callsAfterWarm = projectSpy.mock.calls.length;
      await preparation.ensureSharedGlobalSkills();
      expect(projectSpy).toHaveBeenCalledTimes(callsAfterWarm);

      const initialPi = await scanPiCustomizations({ workingDirs: [] }, { includeFiles: false });
      expect(initialPi.items.map((item) => item.name)).toContain('initial');

      await writeSkill(namespaceDir, 'new');
      await preparation.ensureSharedGlobalSkills();
      const afterNewPi = await scanPiCustomizations({ workingDirs: [] }, { includeFiles: false });
      expect(afterNewPi.items.map((item) => item.name)).toContain('new');

      await fs.writeFile(path.join(emptyNestedDir, 'SKILL.md'), '---\nname: empty-demo\n---\nbody\n', 'utf8');
      await preparation.ensureSharedGlobalSkills();
      const afterEmptyDirPi = await scanPiCustomizations({ workingDirs: [] }, { includeFiles: false });
      expect(afterEmptyDirPi.items.map((item) => item.name)).toContain('empty-demo');
    } finally {
      homedirSpy.mockRestore();
      fpSpy.mockRestore();
      projectSpy.mockRestore();
      boundarySpy.mockRestore();
      stableSpy.mockRestore();
      builtInSpy.mockRestore();
    }
  });
});

describe('projectWorkingDirFromSkillPath', () => {
  it('accepts only direct project skill discovery children', () => {
    const projectRoot = path.resolve(path.sep, 'projects', 'demo');
    expect(
      projectWorkingDirFromSkillPath(
        path.join(projectRoot, '.agents', 'skills', 'my-skill'),
      ),
    ).toBe(projectRoot);
    expect(
      projectWorkingDirFromSkillPath(
        path.join(projectRoot, '.claude', 'skills', 'my-skill'),
      ),
    ).toBe(projectRoot);
    expect(projectWorkingDirFromSkillPath(path.join(projectRoot, 'skills', 'my-skill')))
      .toBeNull();
  });
});

describe('createProjectSkillLinksPrepHandoff', () => {
  it('hands off and cancels prepared-scan tokens per (agentKind, workingDir)', () => {
    const handoff = createProjectSkillLinksPrepHandoff();
    const projectDir = path.resolve(path.sep, 'projects', 'demo');

    const abortedToken = handoff.offerPreparedScan('codex', projectDir);
    const liveToken = handoff.offerPreparedScan('codex', projectDir);

    expect(handoff.consumePreparedScan('claude-code', projectDir)).toBe(false);
    expect(handoff.consumePreparedScan('codex', path.resolve(path.sep, 'projects', 'other'))).toBe(false);

    handoff.cancelPreparedScan(abortedToken);
    handoff.cancelPreparedScan(abortedToken);

    expect(handoff.consumePreparedScan('codex', path.join(projectDir, '.'))).toBe(true);
    handoff.cancelPreparedScan(liveToken);
    expect(handoff.consumePreparedScan('codex', projectDir)).toBe(false);
  });

  it('shares an in-flight Codex reload across concurrent same-workingDir startups and retries after failure or re-dirty', async () => {
    const handoff = createProjectSkillLinksPrepHandoff();
    const projectDir = path.resolve(path.sep, 'projects', 'demo');

    handoff.markCodexReloadNeeded(projectDir);
    let releaseReload1!: () => void;
    const reload1Gate = new Promise<void>((resolve) => { releaseReload1 = resolve; });
    const reload = vi.fn(async () => { await reload1Gate; });

    let bFinished = false;
    const bReload = handoff.ensureCodexSkillsReloaded(projectDir, reload).then(() => { bFinished = true; });
    let aFinished = false;
    const aReload = handoff.ensureCodexSkillsReloaded(path.join(projectDir, '.'), reload).then(() => { aFinished = true; });

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(bFinished).toBe(false);
    expect(aFinished).toBe(false);

    let releaseReload2!: () => void;
    const reload2Gate = new Promise<void>((resolve) => { releaseReload2 = resolve; });
    reload.mockImplementationOnce(async () => { await reload2Gate; });
    handoff.markCodexReloadNeeded(projectDir);

    releaseReload1();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reload).toHaveBeenCalledTimes(2);
    expect(bFinished).toBe(false);
    expect(aFinished).toBe(false);

    releaseReload2();
    await Promise.all([bReload, aReload]);
    expect(bFinished).toBe(true);
    expect(aFinished).toBe(true);

    await handoff.ensureCodexSkillsReloaded(projectDir, reload);
    expect(reload).toHaveBeenCalledTimes(2);

    handoff.markCodexReloadNeeded(projectDir);
    const flakyReload = vi.fn()
      .mockRejectedValueOnce(new Error('transient skills/list failure'))
      .mockResolvedValueOnce(undefined);
    await expect(handoff.ensureCodexSkillsReloaded(projectDir, flakyReload)).rejects.toThrow(
      'transient skills/list failure',
    );
    await handoff.ensureCodexSkillsReloaded(projectDir, flakyReload);
    expect(flakyReload).toHaveBeenCalledTimes(2);
  });

  it('acknowledges a Bot hydration forceReload without duplicating it in onBeforeStart', async () => {
    const handoff = createProjectSkillLinksPrepHandoff();
    const projectDir = path.resolve(path.sep, 'projects', 'bot-demo');

    handoff.markCodexReloadNeeded(projectDir);
    expect(handoff.needsCodexReload(projectDir)).toBe(true);

    let releaseHydration!: () => void;
    const hydrationGate = new Promise<void>((resolve) => { releaseHydration = resolve; });
    const hydrationPromise = handoff.trackCodexSkillsReload(projectDir, async () => {
      await hydrationGate;
      return ['skill-a'];
    });

    const secondFetch = vi.fn(async (_force: boolean) => ['skill-a']);
    const secondBot = handoff.trackCodexSkillsReload(projectDir, secondFetch);

    const onBeforeStartReload = vi.fn(async () => undefined);
    let siblingFinished = false;
    const siblingBarrier = handoff.ensureCodexSkillsReloaded(projectDir, onBeforeStartReload)
      .then(() => { siblingFinished = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(siblingFinished).toBe(false);
    expect(onBeforeStartReload).not.toHaveBeenCalled();

    expect(secondFetch).not.toHaveBeenCalled();
    releaseHydration();
    await expect(hydrationPromise).resolves.toEqual(['skill-a']);
    await expect(secondBot).resolves.toEqual(['skill-a']);
    expect(secondFetch.mock.calls).toEqual([[false]]);
    await siblingBarrier;
    expect(siblingFinished).toBe(true);
    expect(handoff.needsCodexReload(projectDir)).toBe(false);

    await handoff.ensureCodexSkillsReloaded(projectDir, onBeforeStartReload);
    expect(onBeforeStartReload).not.toHaveBeenCalled();

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      handoff.markCodexReloadNeeded(projectDir);
      await expect(
        handoff.trackCodexSkillsReload(projectDir, async () => {
          throw new Error('hydration reload failed');
        }),
      ).rejects.toThrow('hydration reload failed');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(handoff.needsCodexReload(projectDir)).toBe(true);
      await handoff.ensureCodexSkillsReloaded(projectDir, onBeforeStartReload);
      expect(onBeforeStartReload).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('bounds retained Codex reload entries while preserving in-flight reloads', async () => {
    const handoff = createProjectSkillLinksPrepHandoff({ maxTrackedReloadDirs: 2 });
    const dirA = path.resolve(path.sep, 'projects', 'dir-a');
    const dirB = path.resolve(path.sep, 'projects', 'dir-b');
    const dirC = path.resolve(path.sep, 'projects', 'dir-c');
    const dirD = path.resolve(path.sep, 'projects', 'dir-d');

    handoff.markCodexReloadNeeded(dirA);
    handoff.markCodexReloadNeeded(dirB);
    handoff.markCodexReloadNeeded(dirA);
    handoff.markCodexReloadNeeded(dirC);

    expect(handoff.needsCodexReload(dirB)).toBe(true);
    expect(handoff.needsCodexReload(dirA)).toBe(true);
    expect(handoff.needsCodexReload(dirC)).toBe(true);

    let releaseReload!: () => void;
    const reloadGate = new Promise<void>((resolve) => { releaseReload = resolve; });
    const inFlight = handoff.ensureCodexSkillsReloaded(dirA, async () => { await reloadGate; });
    handoff.markCodexReloadNeeded(dirD);

    expect(handoff.needsCodexReload(dirA)).toBe(true);
    expect(handoff.needsCodexReload(dirC)).toBe(true);
    expect(handoff.needsCodexReload(dirD)).toBe(true);

    releaseReload();
    await inFlight;
    expect(handoff.needsCodexReload(dirA)).toBe(false);
    const reload = vi.fn(async () => {});
    await handoff.ensureCodexSkillsReloaded(dirB, reload);
    await handoff.ensureCodexSkillsReloaded(dirB, reload);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reuses a sibling-completed Codex refresh with forceReload=false and forces again only on newer link changes', async () => {
    const handoff = createProjectSkillLinksPrepHandoff();
    const projectDir = path.resolve(path.sep, 'projects', 'sibling-fresh');

    handoff.markCodexReloadNeeded(projectDir);
    const siblingReload = vi.fn(async () => {});
    await handoff.ensureCodexSkillsReloaded(projectDir, siblingReload);
    expect(siblingReload).toHaveBeenCalledTimes(1);
    expect(handoff.needsCodexReload(projectDir)).toBe(false);

    const botFetch = vi.fn(async (force: boolean) => (force ? ['reloaded'] : ['cached']));
    await expect(handoff.trackCodexSkillsReload(projectDir, botFetch)).resolves.toEqual(['cached']);
    expect(botFetch.mock.calls).toEqual([[false]]);

    const bounded = createProjectSkillLinksPrepHandoff({ maxTrackedReloadDirs: 1 });
    const dirA = path.resolve(path.sep, 'projects', 'evict-a');
    const dirB = path.resolve(path.sep, 'projects', 'evict-b');
    bounded.markCodexReloadNeeded(dirA);
    bounded.markCodexReloadNeeded(dirB);
    await bounded.ensureCodexSkillsReloaded(dirB, siblingReload);
    expect(bounded.needsCodexReload(dirB)).toBe(false);

    const postEvictFetch = vi.fn(async (force: boolean) => (force ? ['reloaded'] : ['cached']));
    await expect(bounded.trackCodexSkillsReload(dirB, postEvictFetch)).resolves.toEqual(['cached']);
    expect(postEvictFetch.mock.calls).toEqual([[false]]);

    bounded.markCodexReloadNeeded(dirB);
    await expect(bounded.trackCodexSkillsReload(dirB, postEvictFetch)).resolves.toEqual(['reloaded']);
    expect(postEvictFetch.mock.calls).toEqual([[false], [true]]);

    handoff.markCodexReloadNeeded(projectDir);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstReload = handoff.trackCodexSkillsReload(projectDir, async (force) => {
      expect(force).toBe(true);
      await firstGate;
      return ['v1'];
    });

    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const waiterCalls: Array<{ bot: string; force: boolean }> = [];
    const bot1 = handoff.trackCodexSkillsReload(projectDir, async (force) => {
      waiterCalls.push({ bot: 'bot1', force });
      if (force) await secondGate;
      return ['v2'];
    });
    const bot2 = handoff.trackCodexSkillsReload(projectDir, async (force) => {
      waiterCalls.push({ bot: 'bot2', force });
      if (force) await secondGate;
      return ['v2'];
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    handoff.markCodexReloadNeeded(projectDir);
    releaseFirst();
    await expect(firstReload).resolves.toEqual(['v1']);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(waiterCalls).toEqual([{ bot: 'bot1', force: true }]);

    releaseSecond();
    await expect(Promise.all([bot1, bot2])).resolves.toEqual([['v2'], ['v2']]);
    expect(waiterCalls).toEqual([
      { bot: 'bot1', force: true },
      { bot: 'bot2', force: false },
    ]);
  });
});

describe('unavailable home Skill directories', () => {
  it.each(['regular-file', 'unwritable'] as const)('keeps a home-directory task startable when .agents is %s', async (blocked) => {
    const home = await makeTmpDir();
    const paths = sharedGlobalSkillsPaths(home);
    const agents = path.join(home, '.agents');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    if (blocked === 'regular-file') await fs.writeFile(agents, 'user content');
    else await fs.mkdir(agents);
    const mkdir = fs.mkdir;
    const denied = blocked === 'unwritable'
      ? vi.spyOn(fs, 'mkdir').mockImplementation(async (...args: Parameters<typeof mkdir>) => {
        if (String(args[0]) === paths.sharedSkillsDir) {
          throw Object.assign(new Error(`permission denied, mkdir '${paths.sharedSkillsDir}'`), { code: 'EACCES' });
        }
        return mkdir(...args);
      })
      : null;

    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await prepareSharedProjectSkillLinks({ workingDir: home });
      expect(result).toMatchObject({ changed: false, actions: [], persistentWarnings: [] });
      expect(result.warnings).toEqual([expect.stringMatching(/^could not create ~\/\.agents\/skills \([A-Z]+\)$/)]);
      expect(result.warningsToReport).toEqual(result.warnings);
    }
    if (blocked === 'regular-file') {
      expect(await fs.readFile(agents, 'utf8')).toBe('user content');
      await fs.rm(agents);
    }
    denied?.mockRestore();

    const recovered = await prepareSharedProjectSkillLinks({ workingDir: home });
    expect(recovered.warnings).toEqual([]);
    expect((await fs.stat(paths.sharedSkillsDir)).isDirectory()).toBe(true);
  });

  it('keeps shared Skill preparation when the Claude Skill directory cannot be created', async () => {
    const home = await makeTmpDir();
    const paths = sharedGlobalSkillsPaths(home);
    const claude = path.join(home, '.claude');
    const source = await writeSkill(paths.codexSkillsDir, 'from-codex');
    await fs.writeFile(claude, 'user content');

    const result = await prepareSharedGlobalSkillLinks({ homeDir: home, isCrossAgentSyncEnabled: () => true });

    expect(result.warnings).toEqual([expect.stringMatching(/^could not create ~\/\.claude\/skills \([A-Z]+\)$/)]);
    expect(result.persistentWarnings).toEqual([]);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'from-codex'), source)).toBe(true);
    expect(await fs.readFile(claude, 'utf8')).toBe('user content');
  });
});
