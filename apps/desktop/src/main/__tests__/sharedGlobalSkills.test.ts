import { configureAppDataDir } from '../userDataPath';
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
  // Unit regression for PR #14842: incomplete projection could be cached while
  // the directory fingerprint stayed stable. Earlier tests released the lease
  // and called the projector directly, bypassing its preparation cache.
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
    // Only owner plumbing and unrelated built-in publication are fixture ports;
    // directory discovery, per-Skill leases, projection and cache are production.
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
    // 本地已有 ~/.claude：Claude 投影门打开（#9282），本用例只考察租约。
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
      expect((await project()).changed).toBe(false); // An independent window still cannot write.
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
    // 打开 Claude 投影门，否则整个链接循环被 #9282 跳过，租约断言变成空跑。
    await fs.mkdir(path.join(root, '.claude'), { recursive: true });
    await fs.mkdir(paths.sharedSkillsDir, { recursive: true });
    await fs.symlink(source, path.join(paths.sharedSkillsDir, alias), process.platform === 'win32' ? 'junction' : 'dir');
    const lease = (await acquireSharedSkillMutationLease([name]))!;
    try {
      const result = await prepareSharedGlobalSkillLinks({ homeDir: root, isCrossAgentSyncEnabled: () => false });
      expect(result.changed).toBe(false);
      await expect(fs.lstat(path.join(paths.claudeSkillsDir, alias))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await lease(); }
    // 租约释放后，按物理 basename 的锁不再挡投影。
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
    // Stable opt-out state: callers cache past it instead of retrying every launch.
    expect(result.persistentWarnings).toEqual(result.warnings);
    // 未 opt-in 时，不把 Claude 的用户技能拉进 ~/.agents/skills。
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

    // 未 opt-in 且本地从未有 ~/.claude：不建目录、不建链接（存量也绝不删）。
    expect(result.changed).toBe(false);
    expect(result.actions).toEqual([]);
    expect(nodeFs.existsSync(path.join(homeDir, '.claude'))).toBe(false);
    await expect(fs.lstat(path.join(paths.claudeSkillsDir, 'shared-only'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    // 纯对账无其它 Agent 用户技能可同步时，不打扰。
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
    // A user-owned path we never overwrite is persistent, not a retryable failure.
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

  // Cache-key contract for the 30s completion cache in auth-adapters: without it a cached
  // run would hide a crossAgentSyncEnabled toggle or a newly added global skill.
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
  // Production projection, unit tier: repeated startup must preserve user content,
  // avoid mutation leases for stable conflicts/links, and discover removal immediately.
  // Existing tests only covered one preparation, missing repeated warnings/lock I/O.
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

  // Unit regression (maker:list-agent-skills project-links perf): warm repeated project
  // reads must reuse the fingerprint-verified completion without re-resolving every skill
  // entry, while immediately invalidating on added skills, SKILL.md appearing in an
  // existing subdirectory, or deleted skills.
  it('reuses unchanged project link fingerprints and invalidates immediately on skill add/edit-dir/delete', async () => {
    const workingDir = await makeTmpDir();
    const paths = sharedProjectSkillsPaths(workingDir);
    await writeSkill(paths.claudeSkillsDir, 'alpha');
    const pendingDir = path.join(paths.claudeSkillsDir, 'pending-skill');
    await fs.mkdir(pendingDir, { recursive: true });

    const first = await prepareSharedProjectSkillLinks({ workingDir });
    expect(first.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'alpha'), path.join(paths.claudeSkillsDir, 'alpha'))).toBe(true);

    // Settled read populates the fingerprint cache; mutating runs never cache.
    const settled = await prepareSharedProjectSkillLinks({ workingDir });
    expect(settled.changed).toBe(false);

    // Warm repeat: unchanged fingerprint avoids per-skill realpath resolution.
    const realpathSpy = vi.spyOn(fs, 'realpath');
    try {
      const warm = await prepareSharedProjectSkillLinks({ workingDir });
      expect(warm.changed).toBe(false);
      expect(realpathSpy).not.toHaveBeenCalled();
    } finally {
      realpathSpy.mockRestore();
    }

    // 1) Adding a brand new skill invalidates immediately.
    await writeSkill(paths.claudeSkillsDir, 'beta');
    const afterAdd = await prepareSharedProjectSkillLinks({ workingDir });
    expect(afterAdd.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'beta'), path.join(paths.claudeSkillsDir, 'beta'))).toBe(true);

    // 2) Creating SKILL.md inside a previously empty watched subdir invalidates immediately.
    await fs.writeFile(path.join(pendingDir, 'SKILL.md'), '---\nname: pending-skill\n---\nbody\n', 'utf8');
    const afterPending = await prepareSharedProjectSkillLinks({ workingDir });
    expect(afterPending.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'pending-skill'), pendingDir)).toBe(true);

    // 3) Deleting a skill while a mutation lease is held must not cache the skipped cleanup;
    //    once the lease is released, the next call immediately removes the broken link.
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

  // Unit regression (PR #14866 review): creating SKILL.md inside an already-existing empty
  // nested candidate directory (`<root>/<namespace>/<demo>/`) only bumps `<demo>`'s mtime,
  // not `<namespace>` or `<root>`. The project cache must watch nested candidate subdirs so
  // the new skill is projected on the very next call.
  it('invalidates cached project links when SKILL.md is created inside an existing nested candidate dir', async () => {
    const workingDir = await makeTmpDir();
    const paths = sharedProjectSkillsPaths(workingDir);
    const nestedDemoDir = path.join(paths.claudeSkillsDir, 'team', 'demo');
    await fs.mkdir(nestedDemoDir, { recursive: true });

    // Populate cache while `.claude/skills/team/demo/` exists without SKILL.md.
    const settled = await prepareSharedProjectSkillLinks({ workingDir });
    expect(settled.changed).toBe(false);

    // Confirm cache is warm before creating SKILL.md.
    const warmSpy = vi.spyOn(fs, 'realpath');
    try {
      const warm = await prepareSharedProjectSkillLinks({ workingDir });
      expect(warm.changed).toBe(false);
      expect(warmSpy).not.toHaveBeenCalled();
    } finally {
      warmSpy.mockRestore();
    }

    // Add SKILL.md inside the pre-existing nested candidate dir; next call must project `.agents/skills/demo`.
    await fs.writeFile(path.join(nestedDemoDir, 'SKILL.md'), '---\nname: demo\n---\nbody\n', 'utf8');
    const afterNestedSkill = await prepareSharedProjectSkillLinks({ workingDir });
    expect(afterNestedSkill.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'demo'), nestedDemoDir)).toBe(true);
  });

  // Unit regression (PR #14866 review): a transient namespace readdir failure during project
  // scanning must not be cached as an empty/clean result; once the failure clears, the next
  // call must immediately discover and project the missed skill without waiting for TTL expiry.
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

    // Root fingerprint did not change, yet the next call must rescan and project the skill.
    const recoveredRun = await prepareSharedProjectSkillLinks({ workingDir });
    expect(recoveredRun.changed).toBe(true);
    expect(await sameRealPath(path.join(paths.sharedSkillsDir, 'recovered'), nestedSkillDir)).toBe(true);
  });

  // Unit regression (PR #14866 review, engineering-conventions §3.4): 64-bit file inodes
  // above Number.MAX_SAFE_INTEGER must stay exact via `{ bigint: true }` so replacing a
  // source directory with an adjacent 64-bit inode is still detected before linking.
  it('preserves 64-bit bigint inode precision when verifying source identity before linking', async () => {
    const workingDir = await makeTmpDir();
    const paths = sharedProjectSkillsPaths(workingDir);
    const skillDir = await writeSkill(paths.claudeSkillsDir, 'bigino');

    const origStat = fs.stat.bind(fs);
    const origStatSync = nodeFs.statSync.bind(nodeFs);
    const bigInoBefore = 9007199254740992n; // 2^53 (Number.MAX_SAFE_INTEGER + 1)
    const bigInoAfter = 9007199254740993n;  // collapses to same Number as bigInoBefore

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

  // Unit regression (PR #14866 review, MagicLizi P1): warming the 60s global completion
  // cache must still immediately project nested Skills added inside an already-existing
  // global namespace (`~/.claude/skills/team/new/SKILL.md`) or inside an already-existing
  // empty nested candidate dir (`~/.claude/skills/team/empty-demo/SKILL.md`), so Pi's
  // `scanPiCustomizations` discovers them immediately without waiting for TTL expiry.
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

      // Warm global completion cache.
      await preparation.ensureSharedGlobalSkills();
      const callsAfterWarm = projectSpy.mock.calls.length;
      await preparation.ensureSharedGlobalSkills();
      expect(projectSpy).toHaveBeenCalledTimes(callsAfterWarm);

      const initialPi = await scanPiCustomizations({ workingDirs: [] }, { includeFiles: false });
      expect(initialPi.items.map((item) => item.name)).toContain('initial');

      // 1) Add `team/new/SKILL.md` under existing `~/.claude/skills/team/` (root mtime unchanged).
      await writeSkill(namespaceDir, 'new');
      await preparation.ensureSharedGlobalSkills();
      const afterNewPi = await scanPiCustomizations({ workingDirs: [] }, { includeFiles: false });
      expect(afterNewPi.items.map((item) => item.name)).toContain('new');

      // 2) Add `SKILL.md` inside pre-existing empty `~/.claude/skills/team/empty-demo/`
      //    (neither root nor `team/` mtime changes).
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
  // Startup perf regression: hands off a prepared-scan skip token once per (agentKind, workingDir)
  // while isolating distinct agents/directories and removing only a cancelled token. Unit tier.
  it('hands off and cancels prepared-scan tokens per (agentKind, workingDir)', () => {
    const handoff = createProjectSkillLinksPrepHandoff();
    const projectDir = path.resolve(path.sep, 'projects', 'demo');

    const abortedToken = handoff.offerPreparedScan('codex', projectDir);
    const liveToken = handoff.offerPreparedScan('codex', projectDir);

    // Different agent or different directory must not consume Codex's token.
    expect(handoff.consumePreparedScan('claude-code', projectDir)).toBe(false);
    expect(handoff.consumePreparedScan('codex', path.resolve(path.sep, 'projects', 'other'))).toBe(false);

    handoff.cancelPreparedScan(abortedToken);
    // Repeated cancel is a no-op.
    handoff.cancelPreparedScan(abortedToken);

    expect(handoff.consumePreparedScan('codex', path.join(projectDir, '.'))).toBe(true);
    // Cancelling an already consumed token is a no-op and queue is now empty.
    handoff.cancelPreparedScan(liveToken);
    expect(handoff.consumePreparedScan('codex', projectDir)).toBe(false);
  });

  // PR #15457 Greptile P1: when startup A creates project skill links (changed=true) and
  // concurrent startup B on the same workingDir enters onBeforeStart first (changed=false),
  // both startups must share and await the in-flight Codex forceReload before proceeding,
  // and neither may skip ahead while reload is pending or after another link change arrives.
  // Unit tier (in-memory Promise gates, no I/O or timers).
  it('shares an in-flight Codex reload across concurrent same-workingDir startups and retries after failure or re-dirty', async () => {
    const handoff = createProjectSkillLinksPrepHandoff();
    const projectDir = path.resolve(path.sep, 'projects', 'demo');

    // Startup A observes changed=true; startup B observes changed=false and enters onBeforeStart first.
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

    // Another link mutation arrives while reload #1 is in flight -> triggers a second reload before returning.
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

    // Clean state: subsequent call is a no-op.
    await handoff.ensureCodexSkillsReloaded(projectDir, reload);
    expect(reload).toHaveBeenCalledTimes(2);

    // Failed reload keeps the workingDir dirty so the next startup retries.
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

  // PR #15457 Codex P2 (1): Bot hydration's forceReload=true must satisfy the onBeforeStart
  // barrier (and share its in-flight wait with concurrent startups) without issuing a second
  // skills/list(forceReload: true), while still retrying on failure or concurrent re-dirty.
  // Unit tier (in-memory Promise gates).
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

    // A second Bot needs its own catalog but can read the cache after the first scan.
    const secondFetch = vi.fn(async (_force: boolean) => ['skill-a']);
    const secondBot = handoff.trackCodexSkillsReload(projectDir, secondFetch);

    // A concurrent Codex startup entering onBeforeStart shares the in-flight hydration reload.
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

    // Subsequent onBeforeStart for the same startup skips duplicate forceReload.
    await handoff.ensureCodexSkillsReloaded(projectDir, onBeforeStartReload);
    expect(onBeforeStartReload).not.toHaveBeenCalled();

    // A failed hydration reload leaves the directory dirty and does not leak unhandledRejection.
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

  // PR #15457 Codex P2 (2): dirty reload markers from non-Codex projects must be bounded
  // with LRU eviction while never evicting an entry with an in-flight reload. Unit tier.
  it('bounds retained Codex reload entries while preserving in-flight reloads', async () => {
    const handoff = createProjectSkillLinksPrepHandoff({ maxTrackedReloadDirs: 2 });
    const dirA = path.resolve(path.sep, 'projects', 'dir-a');
    const dirB = path.resolve(path.sep, 'projects', 'dir-b');
    const dirC = path.resolve(path.sep, 'projects', 'dir-c');
    const dirD = path.resolve(path.sep, 'projects', 'dir-d');

    handoff.markCodexReloadNeeded(dirA);
    handoff.markCodexReloadNeeded(dirB);
    // Refresh dirA recency so dirB becomes the oldest idle entry.
    handoff.markCodexReloadNeeded(dirA);
    handoff.markCodexReloadNeeded(dirC);

    expect(handoff.needsCodexReload(dirB)).toBe(true);
    expect(handoff.needsCodexReload(dirA)).toBe(true);
    expect(handoff.needsCodexReload(dirC)).toBe(true);

    // Start an in-flight reload on the oldest entry (dirA); adding dirD must evict idle dirC instead.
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

  // PR #15457 Codex P2 (sibling-refresh-completes-before-listSkills):
  // - Production entry: createProjectSkillLinksPrepHandoff().trackCodexSkillsReload + ensureCodexSkillsReloaded.
  // - Existing gap: prior test only joined an in-flight reload, not a sibling refresh that already
  //   completed and pruned the dirty state before Bot hydration called trackCodexSkillsReload.
  // - Minimal failing input: markCodexReloadNeeded(dir) -> sibling completes ensureCodexSkillsReloaded
  //   -> Bot calls trackCodexSkillsReload(dir, fetchSkills) (previously passed forceReload=true).
  // - Tier: unit (in-memory Promise gates, no I/O or timers).
  it('reuses a sibling-completed Codex refresh with forceReload=false and forces again only on newer link changes', async () => {
    const handoff = createProjectSkillLinksPrepHandoff();
    const projectDir = path.resolve(path.sep, 'projects', 'sibling-fresh');

    handoff.markCodexReloadNeeded(projectDir);
    const siblingReload = vi.fn(async () => {});
    await handoff.ensureCodexSkillsReloaded(projectDir, siblingReload);
    expect(siblingReload).toHaveBeenCalledTimes(1);
    expect(handoff.needsCodexReload(projectDir)).toBe(false);

    // Bot hydration reaches listSkills after sibling already refreshed: must read cache (forceReload=false).
    const botFetch = vi.fn(async (force: boolean) => (force ? ['reloaded'] : ['cached']));
    await expect(handoff.trackCodexSkillsReload(projectDir, botFetch)).resolves.toEqual(['cached']);
    expect(botFetch.mock.calls).toEqual([[false]]);

    // Post-eviction path: sibling refresh records dir in knownFresh so Bot still reuses it,
    // while a subsequent markCodexReloadNeeded forces a fresh reload.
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

    // When two Bots await an in-flight reload and a newer link mutation arrives before it finishes,
    // only one waking Bot runs forceReload=true and the second joins it then reads forceReload=false.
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
