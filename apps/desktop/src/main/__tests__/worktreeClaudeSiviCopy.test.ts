import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

import { copyClaudeSiviDirs } from '../worktree/WorktreeManager';

vi.mock('../worktree/gitExec', () => ({
  gitExec: async () => ({ stdout: '', stderr: '' }),
}));

describe('copyClaudeSiviDirs', () => {
  let tmpRoot: string;
  let baseRepo: string;
  let worktreePath: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-wt-claude-copy-'));
    baseRepo = path.join(tmpRoot, 'repo');
    worktreePath = path.join(tmpRoot, 'repo', '.xdt-worktrees', 'auto-test');

    fs.mkdirSync(path.join(baseRepo, '.claude', 'skills', 'demo'), { recursive: true });
    fs.mkdirSync(path.join(baseRepo, '.claude', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(baseRepo, '.claude', 'worktrees', 'old-session'), { recursive: true });
    fs.mkdirSync(path.join(baseRepo, '.sivi', 'souls'), { recursive: true });

    fs.writeFileSync(path.join(baseRepo, '.claude', 'settings.json'), '{}');
    fs.writeFileSync(path.join(baseRepo, '.claude', 'skills', 'demo', 'SKILL.md'), '# demo');
    fs.writeFileSync(path.join(baseRepo, '.claude', 'rules', 'project.md'), '# project');
    fs.writeFileSync(path.join(baseRepo, '.claude', 'worktrees', 'old-session', 'state.json'), '{}');
    fs.writeFileSync(path.join(baseRepo, '.sivi', 'souls', 'main.json'), '{}');
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('copies project config but skips Claude worktree history', async () => {
    await copyClaudeSiviDirs(baseRepo, worktreePath);

    expect(fs.existsSync(path.join(worktreePath, '.claude', 'settings.json'))).toBe(true);
    expect(fs.existsSync(path.join(worktreePath, '.claude', 'skills', 'demo', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(worktreePath, '.claude', 'rules', 'project.md'))).toBe(true);
    expect(fs.existsSync(path.join(worktreePath, '.sivi', 'souls', 'main.json'))).toBe(true);

    expect(fs.existsSync(path.join(worktreePath, '.claude', 'worktrees'))).toBe(false);
  });

  it('keeps external relative links pointed at their original targets after copying twice', async () => {
    const externalDir = path.join(tmpRoot, 'repo-shared');
    fs.mkdirSync(externalDir);
    fs.writeFileSync(path.join(externalDir, 'SKILL.md'), '# shared');

    for (const configDir of ['.claude', '.sivi']) {
      const sourceDir = path.join(baseRepo, configDir);
      fs.symlinkSync(path.relative(sourceDir, externalDir), path.join(sourceDir, 'shared'), 'dir');
    }

    for (const options of [{ overwriteExisting: false }, {}]) {
      await copyClaudeSiviDirs(baseRepo, worktreePath, options);

      for (const configDir of ['.claude', '.sivi']) {
        const copiedLink = path.join(worktreePath, configDir, 'shared');
        expect(fs.lstatSync(copiedLink).isSymbolicLink()).toBe(true);
        expect(fs.readFileSync(path.join(copiedLink, 'SKILL.md'), 'utf8')).toBe('# shared');
      }
    }
  });

  it('relocates a repository-relative link even if its spelling leaves and reenters the repository', async () => {
    const linkedSkill = path.join(worktreePath, '.claude', 'skills', 'shared');
    const sourceTarget = path.join('..', '..', '..', path.basename(baseRepo), '.claude', 'rules');
    fs.symlinkSync(sourceTarget, path.join(baseRepo, '.claude', 'skills', 'shared'), 'dir');

    await copyClaudeSiviDirs(baseRepo, worktreePath);

    expect(fs.realpathSync(linkedSkill)).toBe(
      fs.realpathSync(path.join(worktreePath, '.claude', 'rules')),
    );
  });

  it('restore mode preserves snapshot files while copying missing config', async () => {
    fs.mkdirSync(path.join(worktreePath, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(worktreePath, '.sivi', 'souls'), { recursive: true });
    fs.writeFileSync(path.join(worktreePath, '.claude', 'settings.json'), '{"snapshot":true}');
    fs.writeFileSync(path.join(worktreePath, '.sivi', 'souls', 'main.json'), '{"snapshot":true}');

    await copyClaudeSiviDirs(baseRepo, worktreePath, { overwriteExisting: false });

    expect(fs.readFileSync(path.join(worktreePath, '.claude', 'settings.json'), 'utf8')).toBe(
      '{"snapshot":true}',
    );
    expect(fs.readFileSync(path.join(worktreePath, '.sivi', 'souls', 'main.json'), 'utf8')).toBe(
      '{"snapshot":true}',
    );
    expect(fs.existsSync(path.join(worktreePath, '.claude', 'skills', 'demo', 'SKILL.md'))).toBe(
      true,
    );
  });
});
