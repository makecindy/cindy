import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scanAtResourceCatalog, withManagedWorktreeAtResourceRoots } from '../atResourcesCore.js';

describe('embedded @ catalog worktree fallback', () => {
  let profile: string;
  let project: string;
  let worktree: string;
  const ownerId = 'fixture-account';
  const sessionId = 'fixture-task';
  const check = () => {};

  beforeEach(async () => {
    profile = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-embedded-at-')));
    project = path.join(profile, 'project');
    worktree = path.join(project, '.cindy-worktrees', 'fixture');
    for (const directory of ['.claude/agents', '.claude/skills', '.agents/skills']) {
      await mkdir(path.join(worktree, directory), { recursive: true });
    }
    await writeFile(path.join(project, 'README-main.md'), '');
    await writeFile(path.join(worktree, 'README-worktree.md'), '');
    await writeFile(path.join(worktree, '.claude', 'agents', 'fixture-reviewer.md'),
      '---\ndescription: Reviews the local fixture\n---\n');
    await writeRegistration(ownerId);
  });

  afterEach(async () => {
    await rm(profile, { recursive: true, force: true });
  });

  function writeRegistration(dataOwnerId: string) {
    return writeFile(path.join(profile, 'worktrees.json'), JSON.stringify({
      worktrees: {
        [sessionId]: { sessionId, name: 'fixture', path: worktree, baseRepo: project, branch: 'cindy/fixture',
          sourceBranch: 'main', createdAt: '2026-01-01T00:00:00Z', ownerStamp: { dataOwnerId } },
      },
    }));
  }

  async function fixture() {
    const root = await captureProjectRoot(project, false);
    const projects = async (requested: string) => requested === project ? [root] : [];
    const readSession = vi.fn<(id: string) => Promise<{ id: string; status: string } | null>>()
      .mockResolvedValue({ id: sessionId, status: 'active' });
    const prepareSkillLinks = vi.fn(async () => {});
    const roots = withManagedWorktreeAtResourceRoots(projects, { profileDir: profile, ownerId, check, readSession });
    const scan = (workingDir: string, query = '') =>
      scanAtResourceCatalog('claude-code', { workingDir, query }, roots, check, prepareSkillLinks);
    return { scan, readSession, prepareSkillLinks, projects };
  }

  it('lists the worktree-only README and project agent without preparing skill links', async () => {
    const { scan, readSession, prepareSkillLinks } = await fixture();
    const files = await scan(worktree, 'README');
    expect(files.success).toBe(true);
    expect(files.items.map(item => item.name)).toEqual(['README-worktree.md']);
    const agents = await scan(worktree, 'fixture-reviewer');
    expect(agents.items).toContainEqual(expect.objectContaining({ type: 'agent', name: 'fixture-reviewer' }));
    expect(readSession).toHaveBeenCalledTimes(4);
    expect(prepareSkillLinks).not.toHaveBeenCalled();
  });

  it('keeps main and project-only callers on registered roots', async () => {
    const { scan, readSession, projects } = await fixture();
    const main = await scan(project, 'README');
    expect(main.items.map(item => item.name)).toEqual(['README-main.md']);
    expect(readSession).not.toHaveBeenCalled();
    const projectOnly = await scanAtResourceCatalog('claude-code', { workingDir: worktree }, projects, check);
    expect(projectOnly).toMatchObject({ success: false, items: [] });
  });

  it('rejects a managed directory without a current owner registration and active task', async () => {
    const { scan, readSession } = await fixture();
    await writeRegistration('other-account');
    expect(await scan(worktree)).toMatchObject({ success: false, items: [] });
    expect(readSession).not.toHaveBeenCalled();
    await writeRegistration(ownerId);
    readSession.mockResolvedValue({ id: sessionId, status: 'archived' });
    expect(await scan(worktree)).toMatchObject({ success: false, items: [] });
  });

  it('discards results when the worktree registration changes before delivery', async () => {
    const { scan, readSession } = await fixture();
    readSession.mockResolvedValueOnce({ id: sessionId, status: 'active' }).mockImplementationOnce(async () => {
      await writeRegistration('other-account');
      return { id: sessionId, status: 'active' };
    });
    await expect(scan(worktree)).rejects.toThrow('Worktree registration changed');
  });
});
