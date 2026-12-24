import fs, { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  __clearClaudeRuntimeSkillsCacheForTests,
  scanClaudeCustomizations,
  scanClaudeRuntimeSkills,
} from './customization-scanner.js';

const roots: string[] = [];

function writeSkill(root: string, name: string): string {
  const skillDir = path.join(root, 'skills', name);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name}\n---\n`,
  );
  return skillDir;
}

function writeCommand(root: string, name: string): string {
  const command = path.join(root, 'commands', `${name}.md`);
  fs.mkdirSync(path.dirname(command), { recursive: true });
  fs.writeFileSync(command, `---\ndescription: ${name}\n---\n`);
  return command;
}

afterEach(() => {
  vi.restoreAllMocks();
  __clearClaudeRuntimeSkillsCacheForTests();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('scanClaudeRuntimeSkills', () => {
  it('uses the child runtime config directory for global Skills', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-runtime-skills-'));
    roots.push(root);
    const home = path.join(root, 'home');
    const isolatedConfig = path.join(root, 'user-data', 'claude-home');
    const workingDir = path.join(root, 'project');
    fs.mkdirSync(path.join(workingDir, '.git'), { recursive: true });
    writeSkill(path.join(home, '.claude'), 'default-home');
    const isolatedSkill = writeSkill(isolatedConfig, 'isolated-home');
    const projectSkill = writeSkill(path.join(workingDir, '.claude'), 'project-skill');
    vi.spyOn(os, 'homedir').mockReturnValue(home);

    const result = await scanClaudeRuntimeSkills(workingDir, isolatedConfig);

    expect(result.items.map((item) => item.name)).toEqual([
      'isolated-home',
      'project-skill',
    ]);
    expect(result.items.map((item) => item.absolutePath)).toEqual([
      isolatedSkill,
      fs.realpathSync(projectSkill),
    ]);
  });

  it('includes ancestor project Skills through the nearest Git boundary', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-runtime-ancestors-'));
    roots.push(root);
    const isolatedConfig = path.join(root, 'claude-home');
    const repository = path.join(root, 'repository');
    const workingDir = path.join(repository, 'packages', 'app');
    fs.mkdirSync(path.join(repository, '.git'), { recursive: true });
    fs.mkdirSync(workingDir, { recursive: true });
    const globalLearn = writeSkill(isolatedConfig, 'learn');
    const repositoryLearn = writeSkill(path.join(repository, '.claude'), 'learn');
    const outsideLearn = writeSkill(path.join(root, '.claude'), 'outside');

    const result = await scanClaudeRuntimeSkills(workingDir, isolatedConfig);

    expect(result.items.filter((item) => item.name === 'learn').map((item) => item.absolutePath)).toEqual([
      globalLearn,
      fs.realpathSync(repositoryLearn),
    ]);
    expect(result.items.map((item) => item.absolutePath)).not.toContain(fs.realpathSync(outsideLearn));
  });

  it('includes legacy commands that compete in the runtime slash-command namespace', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-runtime-commands-'));
    roots.push(root);
    const isolatedConfig = path.join(root, 'claude-home');
    const repository = path.join(root, 'repository');
    const workingDir = path.join(repository, 'packages', 'app');
    fs.mkdirSync(path.join(repository, '.git'), { recursive: true });
    fs.mkdirSync(workingDir, { recursive: true });
    const globalLearnSkill = writeSkill(isolatedConfig, 'learn');
    const globalLearnCommand = writeCommand(isolatedConfig, 'learn');
    const repositoryLearnCommand = writeCommand(path.join(repository, '.claude'), 'learn');
    const outsideLearnCommand = writeCommand(path.join(root, '.claude'), 'outside');

    const result = await scanClaudeRuntimeSkills(workingDir, isolatedConfig);

    expect(result.items.filter((item) => item.name === 'learn').map((item) => ({
      kind: item.kind,
      path: item.absolutePath,
    }))).toEqual([
      { kind: 'skill', path: globalLearnSkill },
      { kind: 'command', path: globalLearnCommand },
      { kind: 'command', path: fs.realpathSync(repositoryLearnCommand) },
    ]);
    expect(result.items.map((item) => item.absolutePath)).not.toContain(outsideLearnCommand);
  });

  it('coalesces concurrent runtime skill scans for the same repo and configDir into one disk pass', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-runtime-coalesce-'));
    roots.push(root);
    const isolatedConfig = path.join(root, 'claude-home');
    const repository = path.join(root, 'repository');
    const workingDir = path.join(repository, 'packages', 'app');
    fs.mkdirSync(path.join(repository, '.git'), { recursive: true });
    fs.mkdirSync(workingDir, { recursive: true });
    writeSkill(isolatedConfig, 'global-one');
    writeSkill(path.join(repository, '.claude'), 'repo-one');
    writeCommand(path.join(repository, '.claude'), 'quick-cmd');

    const repoSkillsDir = path.join(fs.realpathSync(repository), '.claude', 'skills');
    const readdirSpy = vi.spyOn(fsp, 'readdir');

    const results = await Promise.all([
      scanClaudeRuntimeSkills(workingDir, isolatedConfig),
      scanClaudeRuntimeSkills(`${workingDir}${path.sep}`, isolatedConfig),
      scanClaudeRuntimeSkills(workingDir, isolatedConfig),
      scanClaudeRuntimeSkills(workingDir, isolatedConfig),
      scanClaudeRuntimeSkills(workingDir, isolatedConfig),
    ]);

    for (const res of results) {
      expect(res.items.map((item) => item.name)).toEqual(['global-one', 'repo-one', 'quick-cmd']);
    }
    const repoSkillReads = readdirSpy.mock.calls.filter(([dir]) => dir === repoSkillsDir);
    expect(repoSkillReads).toHaveLength(1);
  });

  it('serves within TTL without re-reading disk and refreshes after TTL expires', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-runtime-ttl-'));
    roots.push(root);
    const isolatedConfig = path.join(root, 'claude-home');
    const repository = path.join(root, 'repository');
    fs.mkdirSync(path.join(repository, '.git'), { recursive: true });
    writeSkill(path.join(repository, '.claude'), 'alpha');

    let clock = 2_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const readdirSpy = vi.spyOn(fsp, 'readdir');

    const first = await scanClaudeRuntimeSkills(repository, isolatedConfig);
    expect(first.items.map((item) => item.name)).toEqual(['alpha']);
    const readsAfterFirst = readdirSpy.mock.calls.length;

    writeSkill(path.join(repository, '.claude'), 'beta');
    clock += 2_000;
    const withinTtl = await scanClaudeRuntimeSkills(repository, isolatedConfig);
    expect(withinTtl.items.map((item) => item.name)).toEqual(['alpha']);
    expect(readdirSpy.mock.calls.length).toBe(readsAfterFirst);

    clock += 2_500;
    const afterTtl = await scanClaudeRuntimeSkills(repository, isolatedConfig);
    expect(afterTtl.items.map((item) => item.name)).toEqual(['alpha', 'beta']);
    expect(readdirSpy.mock.calls.length).toBeGreaterThan(readsAfterFirst);
  });

  it('invalidates cached runtime skills immediately when a git boundary is removed or created', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-runtime-git-boundary-'));
    roots.push(root);
    const isolatedConfig = path.join(root, 'claude-home');
    const repository = path.join(root, 'repository');
    const workingDir = path.join(repository, 'src');
    fs.mkdirSync(path.join(repository, '.git'), { recursive: true });
    fs.mkdirSync(workingDir, { recursive: true });
    writeSkill(path.join(root, '.claude'), 'outside');
    writeSkill(path.join(repository, '.claude'), 'inside');

    const withGit = await scanClaudeRuntimeSkills(workingDir, isolatedConfig);
    expect(withGit.items.map((item) => item.name)).toEqual(['inside']);

    fs.rmSync(path.join(repository, '.git'), { recursive: true, force: true });
    const withoutGit = await scanClaudeRuntimeSkills(workingDir, isolatedConfig);
    expect(withoutGit.items.map((item) => item.name)).toEqual(['inside', 'outside']);

    fs.mkdirSync(path.join(repository, '.git'), { recursive: true });
    const reinitializedGit = await scanClaudeRuntimeSkills(workingDir, isolatedConfig);
    expect(reinitializedGit.items.map((item) => item.name)).toEqual(['inside']);
  });

  it('invalidates cached runtime skills immediately when a nearer inner .git is added while outer .git remains', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-runtime-inner-git-'));
    roots.push(root);
    const isolatedConfig = path.join(root, 'claude-home');
    const outerRepo = path.join(root, 'outer');
    const innerRepo = path.join(outerRepo, 'packages', 'subrepo');
    const workingDir = path.join(innerRepo, 'src');
    fs.mkdirSync(path.join(outerRepo, '.git'), { recursive: true });
    fs.mkdirSync(workingDir, { recursive: true });
    writeSkill(path.join(outerRepo, '.claude'), 'outer-skill');
    writeCommand(path.join(outerRepo, '.claude'), 'outer-cmd');
    writeSkill(path.join(innerRepo, '.claude'), 'inner-skill');

    const beforeInnerGit = await scanClaudeRuntimeSkills(workingDir, isolatedConfig);
    expect(beforeInnerGit.items.map((item) => item.name)).toEqual([
      'inner-skill',
      'outer-skill',
      'outer-cmd',
    ]);

    fs.mkdirSync(path.join(innerRepo, '.git'), { recursive: true });
    const afterInnerGit = await scanClaudeRuntimeSkills(workingDir, isolatedConfig);
    expect(afterInnerGit.items.map((item) => item.name)).toEqual(['inner-skill']);
    expect(fs.existsSync(path.join(outerRepo, '.git'))).toBe(true);
  });

  it('supports bypassCache so live runtime command lookups immediately observe newly written skills', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-runtime-bypass-'));
    roots.push(root);
    const isolatedConfig = path.join(root, 'claude-home');
    const repository = path.join(root, 'repository');
    fs.mkdirSync(path.join(repository, '.git'), { recursive: true });
    writeSkill(isolatedConfig, 'initial');

    const cached = await scanClaudeRuntimeSkills(repository, isolatedConfig);
    expect(cached.items.map((item) => item.name)).toEqual(['initial']);

    writeSkill(isolatedConfig, 'learn');
    const live = await scanClaudeRuntimeSkills(repository, isolatedConfig, { bypassCache: true });
    expect(live.items.map((item) => item.name)).toEqual(['initial', 'learn']);
  });

  it('isolates cache across configDir profiles, recovers immediately from ENOENT, and clones cached results', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-runtime-isolation-'));
    roots.push(root);
    const configA = path.join(root, 'home-a');
    const configB = path.join(root, 'home-b');
    const missingDir = path.join(root, 'created-later');
    writeSkill(configA, 'skill-a');
    writeSkill(configB, 'skill-b');

    await expect(scanClaudeRuntimeSkills(missingDir, configA)).rejects.toThrow();

    fs.mkdirSync(path.join(missingDir, '.git'), { recursive: true });
    const fromA = await scanClaudeRuntimeSkills(missingDir, configA);
    const fromB = await scanClaudeRuntimeSkills(missingDir, configB);
    expect(fromA.items.map((item) => item.name)).toEqual(['skill-a']);
    expect(fromB.items.map((item) => item.name)).toEqual(['skill-b']);

    fromA.items.push({
      engine: 'claude-code',
      kind: 'skill',
      scope: 'project',
      name: 'mutated',
      absolutePath: '/fake',
    });
    fromA.errors.push({ message: 'mutated' });
    const fromAAgain = await scanClaudeRuntimeSkills(missingDir, configA);
    expect(fromAAgain.items.map((item) => item.name)).toEqual(['skill-a']);
    expect(fromAAgain.errors).toEqual([]);
  });

  it('keeps scanClaudeCustomizations live and uncached for Settings edits', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-customizations-live-'));
    roots.push(root);
    const home = path.join(root, 'home');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    writeSkill(path.join(repo, '.claude'), 'first');

    const before = await scanClaudeCustomizations({ workingDirs: [repo], kinds: ['skill'] });
    expect(before.items.map((item) => item.name)).toEqual(['first']);

    writeSkill(path.join(repo, '.claude'), 'second');
    const after = await scanClaudeCustomizations({ workingDirs: [repo], kinds: ['skill'] });
    expect(after.items.map((item) => item.name)).toEqual(['first', 'second']);
  });
});
