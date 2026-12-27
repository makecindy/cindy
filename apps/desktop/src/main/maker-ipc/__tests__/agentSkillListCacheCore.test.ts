import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createAgentSkillListCache,
  type AgentSkillListCacheEntryResult,
  type AgentSkillListCachePorts,
  type AgentSkillListCacheRequest,
  type AgentSkillListSessionMeta,
} from '../agentSkillListCacheCore';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

function createHarness(opts: {
  homeDir: string;
  userDataDir: string;
  activeSessions?: Set<string>;
  sessionMeta?: Map<string, AgentSkillListSessionMeta>;
  now?: () => number;
  ownerScopeKey?: () => string;
  boundaryPending?: () => boolean;
  ttlMs?: number;
  maxEntries?: number;
}) {
  const activeSessions = opts.activeSessions ?? new Set<string>();
  const sessionMeta = opts.sessionMeta ?? new Map<string, AgentSkillListSessionMeta>();
  const currentOwnerScopeKey = opts.ownerScopeKey ?? (() => '["owner-a",1]');
  const isBoundaryPending = opts.boundaryPending ?? (() => false);
  const cache = createAgentSkillListCache<AgentSkillListCacheEntryResult>();
  const ports: AgentSkillListCachePorts = {
    currentOwnerScopeKey,
    isBoundaryPending,
    isActiveSession: (id) => activeSessions.has(id),
    readSessionMeta: async (id) => sessionMeta.get(id) ?? null,
    userDataDir: () => opts.userDataDir,
    homeDir: () => opts.homeDir,
    now: opts.now,
    ttlMs: opts.ttlMs,
    maxEntries: opts.maxEntries,
  };
  const request = (
    overrides: Partial<AgentSkillListCacheRequest> = {},
  ): AgentSkillListCacheRequest => ({
    ownerScopeKey: currentOwnerScopeKey(),
    kind: 'claude-code',
    isDeviceLinkInvoke: false,
    isBoundaryPending: isBoundaryPending(),
    palettePreview: true,
    ...overrides,
  });
  return { cache, ports, request, activeSessions, sessionMeta };
}

describe('agentSkillListCacheCore', () => {
  it('shares cached results across cold sessions in the same directory and engine, and isolates other dirs, worktrees, and engines', async () => {
    const root = await makeTempDir('cindy-skill-cache-');
    const homeDir = path.join(root, 'home');
    const userDataDir = path.join(root, 'userData');
    const projectA = path.join(root, 'project-a');
    const projectB = path.join(root, 'project-b');
    const worktreeA = path.join(root, 'project-a-wt');
    await Promise.all([homeDir, userDataDir, projectA, projectB, worktreeA].map((dir) => fsp.mkdir(dir, { recursive: true })));

    const h = createHarness({ homeDir, userDataDir });
    const load = vi.fn(async (label: string) => ({ success: true as const, skills: [{ name: label }] }));

    const first = await h.cache.getOrLoad(
      h.request({ workingDir: projectA, sessionId: 'cold-1' }),
      h.ports,
      () => load('project-a-claude'),
    );
    const second = await h.cache.getOrLoad(
      h.request({ workingDir: `${projectA}${path.sep}`, sessionId: 'cold-2' }),
      h.ports,
      () => load('should-not-run'),
    );
    expect(second).toBe(first);
    expect(load).toHaveBeenCalledTimes(1);

    const otherDir = await h.cache.getOrLoad(
      h.request({ workingDir: projectB, sessionId: 'cold-3' }),
      h.ports,
      () => load('project-b-claude'),
    );
    const otherWorktree = await h.cache.getOrLoad(
      h.request({ workingDir: worktreeA, sessionId: 'cold-4' }),
      h.ports,
      () => load('worktree-a-claude'),
    );
    const noDir = await h.cache.getOrLoad(
      h.request({ workingDir: undefined, sessionId: 'cold-5' }),
      h.ports,
      () => load('global-only'),
    );
    const otherEngine = await h.cache.getOrLoad(
      h.request({ kind: 'codex', workingDir: projectA, sessionId: 'cold-6' }),
      h.ports,
      () => load('project-a-codex'),
    );
    expect(otherDir.skills).toEqual([{ name: 'project-b-claude' }]);
    expect(otherWorktree.skills).toEqual([{ name: 'worktree-a-claude' }]);
    expect(noDir.skills).toEqual([{ name: 'global-only' }]);
    expect(otherEngine.skills).toEqual([{ name: 'project-a-codex' }]);
    expect(load).toHaveBeenCalledTimes(5);
  });

  it('coalesces concurrent cold session loads for the same directory and engine', async () => {
    const root = await makeTempDir('cindy-skill-coalesce-');
    const homeDir = path.join(root, 'home');
    const userDataDir = path.join(root, 'userData');
    const project = path.join(root, 'project');
    await Promise.all([homeDir, userDataDir, project].map((dir) => fsp.mkdir(dir, { recursive: true })));

    const h = createHarness({ homeDir, userDataDir });
    let release!: (value: AgentSkillListCacheEntryResult) => void;
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
    const load = vi.fn(() => {
      notifyStarted();
      return new Promise<AgentSkillListCacheEntryResult>((resolve) => {
        release = resolve;
      });
    });

    const p1 = h.cache.getOrLoad(h.request({ workingDir: project, sessionId: 'cold-1' }), h.ports, load);
    const p2 = h.cache.getOrLoad(h.request({ workingDir: project, sessionId: 'cold-2' }), h.ports, load);
    await started;
    expect(load).toHaveBeenCalledTimes(1);

    const payload = { success: true as const, skills: [{ name: 'shared' }] };
    release(payload);
    expect(await Promise.all([p1, p2])).toEqual([payload, payload]);
  });

  it('starts a fresh load after invalidation even while the old load is in flight', async () => {
    const root = await makeTempDir('cindy-skill-invalidate-flight-');
    const homeDir = path.join(root, 'home');
    const userDataDir = path.join(root, 'userData');
    const project = path.join(root, 'project');
    await Promise.all([homeDir, userDataDir, project].map((dir) => fsp.mkdir(dir, { recursive: true })));

    const h = createHarness({ homeDir, userDataDir });
    let releaseOld!: (value: AgentSkillListCacheEntryResult) => void;
    let notifyOldStarted!: () => void;
    let notifyFreshStarted!: () => void;
    const oldStarted = new Promise<void>((resolve) => { notifyOldStarted = resolve; });
    const freshStarted = new Promise<void>((resolve) => { notifyFreshStarted = resolve; });
    const load = vi.fn()
      .mockImplementationOnce(() => {
        notifyOldStarted();
        return new Promise<AgentSkillListCacheEntryResult>((resolve) => { releaseOld = resolve; });
      })
      .mockImplementationOnce(async () => {
        notifyFreshStarted();
        return { success: true as const, skills: [{ name: 'fresh-after-invalidate' }] };
      });

    const old = h.cache.getOrLoad(
      h.request({ workingDir: project, sessionId: 'cold-old' }),
      h.ports,
      load,
    );
    await oldStarted;

    h.cache.invalidate();
    const fresh = h.cache.getOrLoad(
      h.request({ workingDir: project, sessionId: 'cold-fresh' }),
      h.ports,
      load,
    );
    await freshStarted;
    expect(load).toHaveBeenCalledTimes(2);

    const freshResult = await fresh;
    releaseOld({ success: true, skills: [{ name: 'stale-before-invalidate' }] });
    const oldResult = await old;
    expect(freshResult.skills).toEqual([{ name: 'fresh-after-invalidate' }]);
    expect(oldResult.skills).toEqual([{ name: 'stale-before-invalidate' }]);

    const cached = await h.cache.getOrLoad(
      h.request({ workingDir: project, sessionId: 'cold-cached' }),
      h.ports,
      load,
    );
    expect(cached).toBe(freshResult);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('isolates live activeSessions (including idle keepalive sessions) and Pi reviewMode sessions from cold cache', async () => {
    const root = await makeTempDir('cindy-skill-active-');
    const homeDir = path.join(root, 'home');
    const userDataDir = path.join(root, 'userData');
    const project = path.join(root, 'project');
    await Promise.all([homeDir, userDataDir, project].map((dir) => fsp.mkdir(dir, { recursive: true })));

    const activeSessions = new Set<string>(['live-idle-session']);
    const sessionMeta = new Map<string, AgentSkillListSessionMeta>([
      ['pi-normal', { agentKind: 'pi', reviewMode: false }],
      ['pi-review', { agentKind: 'pi', reviewMode: true }],
      ['ssh-session', { agentKind: 'claude-code', remoteHostId: 'ssh-box' }],
    ]);
    const h = createHarness({ homeDir, userDataDir, activeSessions, sessionMeta });

    const coldRes = await h.cache.getOrLoad(
      h.request({ workingDir: project, sessionId: 'cold-a' }),
      h.ports,
      async () => ({ success: true as const, skills: [{ name: 'fresh-cold' }] }),
    );
    const activeLoad = vi.fn(async () => ({ success: true as const, skills: [{ name: 'frozen-snapshot' }] }));
    const liveRes = await h.cache.getOrLoad(
      h.request({ workingDir: project, sessionId: 'live-idle-session' }),
      h.ports,
      activeLoad,
    );
    expect(activeLoad).toHaveBeenCalledTimes(1);
    expect(liveRes.skills).toEqual([{ name: 'frozen-snapshot' }]);

    const coldAfterActive = await h.cache.getOrLoad(
      h.request({ workingDir: project, sessionId: 'cold-b' }),
      h.ports,
      async () => ({ success: true as const, skills: [{ name: 'unexpected' }] }),
    );
    expect(coldAfterActive).toBe(coldRes);

    activeSessions.delete('live-idle-session');
    const reopenedAsCold = await h.cache.getOrLoad(
      h.request({ workingDir: project, sessionId: 'live-idle-session' }),
      h.ports,
      async () => ({ success: true as const, skills: [{ name: 'unexpected' }] }),
    );
    expect(reopenedAsCold).toBe(coldRes);

    const piNormal = await h.cache.getOrLoad(
      h.request({ kind: 'pi', workingDir: project, sessionId: 'pi-normal' }),
      h.ports,
      async () => ({ success: true as const, skills: [{ name: 'with-packages' }] }),
    );
    const piReviewLoad = vi.fn(async () => ({ success: true as const, skills: [{ name: 'review-only' }] }));
    const piReview = await h.cache.getOrLoad(
      h.request({ kind: 'pi', workingDir: project, sessionId: 'pi-review' }),
      h.ports,
      piReviewLoad,
    );
    expect(piNormal.skills).toEqual([{ name: 'with-packages' }]);
    expect(piReview.skills).toEqual([{ name: 'review-only' }]);
    expect(piReviewLoad).toHaveBeenCalledTimes(1);

    const sshLoad = vi.fn(async () => ({ success: true as const, skills: [] }));
    await h.cache.getOrLoad(
      h.request({ workingDir: project, sessionId: 'ssh-session' }),
      h.ports,
      sshLoad,
    );
    expect(sshLoad).toHaveBeenCalledTimes(1);
  });

  it('invalidates immediately on explicit invalidate, external file edits, added skills, activation file changes, Pi ancestor changes, and TTL expiry', async () => {
    const root = await makeTempDir('cindy-skill-invalidate-');
    const homeDir = path.join(root, 'home');
    const userDataDir = path.join(root, 'userData');
    const project = path.join(root, 'repo', 'packages', 'app');
    const claudeSkills = path.join(project, '.claude', 'skills');
    const existingSkillDir = path.join(claudeSkills, 'deploy');
    const existingSkillFile = path.join(existingSkillDir, 'SKILL.md');
    const activationDir = path.join(userDataDir, 'skillhub');
    const activationFile = path.join(activationDir, 'activation-preferences.json');
    const repoGit = path.join(root, 'repo', '.git');
    const ancestorAgentsSkills = path.join(root, 'repo', '.agents', 'skills');

    await Promise.all([
      fsp.mkdir(homeDir, { recursive: true }),
      fsp.mkdir(existingSkillDir, { recursive: true }),
      fsp.mkdir(activationDir, { recursive: true }),
      fsp.mkdir(repoGit, { recursive: true }),
      fsp.mkdir(ancestorAgentsSkills, { recursive: true }),
    ]);
    await fsp.writeFile(existingSkillFile, '# deploy v1', 'utf8');
    await fsp.writeFile(activationFile, '{"disabledPaths":[]}', 'utf8');

    let clock = 1_000;
    const h = createHarness({ homeDir, userDataDir, now: () => clock, ttlMs: 30_000 });
    let scanCount = 0;
    const loadClaude = async () => {
      scanCount += 1;
      return {
        success: true as const,
        skills: [{ name: `scan-${scanCount}`, path: existingSkillFile }],
      };
    };

    const r1 = await h.cache.getOrLoad(h.request({ workingDir: project }), h.ports, loadClaude);
    expect(r1.skills[0]).toMatchObject({ name: 'scan-1' });
    expect(await h.cache.getOrLoad(h.request({ workingDir: project }), h.ports, loadClaude)).toBe(r1);
    expect(scanCount).toBe(1);

    await fsp.writeFile(existingSkillFile, '# deploy v2 with longer description', 'utf8');
    const r2 = await h.cache.getOrLoad(h.request({ workingDir: project }), h.ports, loadClaude);
    expect(r2.skills[0]).toMatchObject({ name: 'scan-2' });

    await fsp.mkdir(path.join(claudeSkills, 'new-skill'), { recursive: true });
    const r3 = await h.cache.getOrLoad(h.request({ workingDir: project }), h.ports, loadClaude);
    expect(r3.skills[0]).toMatchObject({ name: 'scan-3' });

    await fsp.writeFile(activationFile, '{"disabledPaths":["/some/disabled"]}', 'utf8');
    const r4 = await h.cache.getOrLoad(h.request({ workingDir: project }), h.ports, loadClaude);
    expect(r4.skills[0]).toMatchObject({ name: 'scan-4' });

    h.cache.invalidate();
    const r5 = await h.cache.getOrLoad(h.request({ workingDir: project }), h.ports, loadClaude);
    expect(r5.skills[0]).toMatchObject({ name: 'scan-5' });

    const r6 = await h.cache.getOrLoad(
      h.request({ workingDir: project, forceReload: true }),
      h.ports,
      loadClaude,
    );
    expect(r6.skills[0]).toMatchObject({ name: 'scan-6' });

    clock += 31_000;
    const r7 = await h.cache.getOrLoad(h.request({ workingDir: project }), h.ports, loadClaude);
    expect(r7.skills[0]).toMatchObject({ name: 'scan-7' });

    let piCount = 0;
    const loadPi = async () => {
      piCount += 1;
      return { success: true as const, skills: [{ name: `pi-${piCount}` }] };
    };
    const p1 = await h.cache.getOrLoad(h.request({ kind: 'pi', workingDir: project }), h.ports, loadPi);
    expect(await h.cache.getOrLoad(h.request({ kind: 'pi', workingDir: project }), h.ports, loadPi)).toBe(p1);
    expect(piCount).toBe(1);

    await fsp.mkdir(path.join(ancestorAgentsSkills, 'shared-repo-skill'), { recursive: true });
    const p2 = await h.cache.getOrLoad(h.request({ kind: 'pi', workingDir: project }), h.ports, loadPi);
    expect(p2.skills[0]).toMatchObject({ name: 'pi-2' });
  });

  it('never caches failures, remote device-link invokes, SSH remoteHostId, owner switches, or boundary transitions, and evicts LRU entries', async () => {
    const root = await makeTempDir('cindy-skill-safety-');
    const homeDir = path.join(root, 'home');
    const userDataDir = path.join(root, 'userData');
    const project1 = path.join(root, 'p1');
    const project2 = path.join(root, 'p2');
    const project3 = path.join(root, 'p3');
    await Promise.all([homeDir, userDataDir, project1, project2, project3].map((dir) => fsp.mkdir(dir, { recursive: true })));

    let owner = '["owner-a",1]';
    let boundaryPending = false;
    const h = createHarness({
      homeDir,
      userDataDir,
      ownerScopeKey: () => owner,
      boundaryPending: () => boundaryPending,
      maxEntries: 2,
    });

    const failingLoad = vi.fn()
      .mockRejectedValueOnce(new Error('disk busy'))
      .mockResolvedValueOnce({ success: true as const, skills: [{ name: 'recovered' }] });
    await expect(h.cache.getOrLoad(h.request({ workingDir: project1 }), h.ports, failingLoad)).rejects.toThrow('disk busy');
    const recovered = await h.cache.getOrLoad(h.request({ workingDir: project1 }), h.ports, failingLoad);
    expect(recovered.skills).toEqual([{ name: 'recovered' }]);
    expect(failingLoad).toHaveBeenCalledTimes(2);

    const ownerBLoad = vi.fn(async () => ({ success: true as const, skills: [{ name: 'owner-b-skill' }] }));
    owner = '["owner-b",2]';
    const ownerBRes = await h.cache.getOrLoad(h.request({ workingDir: project1 }), h.ports, ownerBLoad);
    expect(ownerBRes.skills).toEqual([{ name: 'owner-b-skill' }]);
    expect(ownerBLoad).toHaveBeenCalledTimes(1);

    let finishOwnerSwitch!: (value: AgentSkillListCacheEntryResult) => void;
    let notifyOwnerLoadStarted!: () => void;
    const ownerLoadStarted = new Promise<void>((resolve) => { notifyOwnerLoadStarted = resolve; });
    const staleLoad = h.cache.getOrLoad(
      h.request({ workingDir: project2 }),
      h.ports,
      () => {
        notifyOwnerLoadStarted();
        return new Promise((resolve) => { finishOwnerSwitch = resolve; });
      },
    );
    await ownerLoadStarted;
    owner = '["owner-c",3]';
    finishOwnerSwitch({ success: true as const, skills: [{ name: 'stale-owner-b' }] });
    await staleLoad;
    const freshOwnerC = vi.fn(async () => ({ success: true as const, skills: [{ name: 'fresh-owner-c' }] }));
    const ownerCRes = await h.cache.getOrLoad(h.request({ workingDir: project2 }), h.ports, freshOwnerC);
    expect(ownerCRes.skills).toEqual([{ name: 'fresh-owner-c' }]);

    const remoteDeviceLoad = vi.fn(async () => ({ success: true as const, skills: [{ name: 'device-link' }] }));
    await h.cache.getOrLoad(h.request({ workingDir: project1, isDeviceLinkInvoke: true }), h.ports, remoteDeviceLoad);
    await h.cache.getOrLoad(h.request({ workingDir: project1, isDeviceLinkInvoke: true }), h.ports, remoteDeviceLoad);
    expect(remoteDeviceLoad).toHaveBeenCalledTimes(2);

    const sshParamLoad = vi.fn(async () => ({ success: true as const, skills: [] }));
    await h.cache.getOrLoad(h.request({ workingDir: project1, remoteHostId: 'ssh-1' }), h.ports, sshParamLoad);
    await h.cache.getOrLoad(h.request({ workingDir: project1, remoteHostId: 'ssh-1' }), h.ports, sshParamLoad);
    expect(sshParamLoad).toHaveBeenCalledTimes(2);

    boundaryPending = true;
    const boundaryLoad = vi.fn(async () => ({ success: true as const, skills: [{ name: 'boundary' }] }));
    await h.cache.getOrLoad(h.request({ workingDir: project3 }), h.ports, boundaryLoad);
    boundaryPending = false;
    await h.cache.getOrLoad(h.request({ workingDir: project3 }), h.ports, boundaryLoad);
    expect(boundaryLoad).toHaveBeenCalledTimes(2);

    await h.cache.getOrLoad(h.request({ workingDir: project1 }), h.ports, async () => ({ success: true as const, skills: [{ name: 'lru-1' }] }));
    await h.cache.getOrLoad(h.request({ workingDir: project2 }), h.ports, async () => ({ success: true as const, skills: [{ name: 'lru-2' }] }));
    await h.cache.getOrLoad(h.request({ workingDir: project3 }), h.ports, async () => ({ success: true as const, skills: [{ name: 'lru-3' }] }));
    expect(h.cache.size()).toBe(2);
  });

  it('handles win32 case-insensitive paths, symlink working directories, >256 skill bypass, and unreadable directory errors safely', async () => {
    const root = await makeTempDir('cindy-skill-edge-');
    const homeDir = path.join(root, 'home');
    const userDataDir = path.join(root, 'userData');
    const realProject = path.join(root, 'real-project');
    const linkProject = path.join(root, 'link-project');
    const realSkillsDir = path.join(realProject, '.claude', 'skills');
    const lockedProject = path.join(root, 'locked-project');
    const lockedClaudeDir = path.join(lockedProject, '.claude');
    await Promise.all([
      fsp.mkdir(homeDir, { recursive: true }),
      fsp.mkdir(userDataDir, { recursive: true }),
      fsp.mkdir(realSkillsDir, { recursive: true }),
      fsp.mkdir(path.join(lockedClaudeDir, 'skills'), { recursive: true }),
    ]);
    await fsp.symlink(realProject, linkProject);

    const winHarness = createHarness({ homeDir, userDataDir });
    const winPorts = { ...winHarness.ports, platform: 'win32' as const };
    const winLoad = vi.fn(async () => ({ success: true as const, skills: [{ name: 'win-skill' }] }));
    const w1 = await winHarness.cache.getOrLoad(
      winHarness.request({ workingDir: 'C:\\Repo\\App', sessionId: 'w1' }),
      winPorts,
      winLoad,
    );
    const w2 = await winHarness.cache.getOrLoad(
      winHarness.request({ workingDir: 'c:\\repo\\app\\', sessionId: 'w2' }),
      winPorts,
      winLoad,
    );
    expect(w2).toBe(w1);
    expect(winLoad).toHaveBeenCalledTimes(1);

    const symHarness = createHarness({ homeDir, userDataDir });
    let symCount = 0;
    const symLoad = async () => {
      symCount += 1;
      return { success: true as const, skills: [{ name: `sym-${symCount}` }] };
    };
    const s1 = await symHarness.cache.getOrLoad(symHarness.request({ workingDir: linkProject }), symHarness.ports, symLoad);
    expect(await symHarness.cache.getOrLoad(symHarness.request({ workingDir: linkProject }), symHarness.ports, symLoad)).toBe(s1);
    expect(symCount).toBe(1);
    await fsp.mkdir(path.join(realSkillsDir, 'added-via-real'), { recursive: true });
    const s2 = await symHarness.cache.getOrLoad(symHarness.request({ workingDir: linkProject }), symHarness.ports, symLoad);
    expect(symCount).toBe(2);
    expect(s2.skills).toEqual([{ name: 'sym-2' }]);

    const overflowHarness = createHarness({ homeDir, userDataDir });
    const hugeSkills = Array.from({ length: 260 }, (_, idx) => ({
      name: `skill-${idx}`,
      path: path.join(realSkillsDir, `skill-${idx}`, 'SKILL.md'),
    }));
    const overflowLoad = vi.fn(async () => ({ success: true as const, skills: hugeSkills }));
    await overflowHarness.cache.getOrLoad(overflowHarness.request({ workingDir: realProject }), overflowHarness.ports, overflowLoad);
    expect(overflowHarness.cache.size()).toBe(0);
    await overflowHarness.cache.getOrLoad(overflowHarness.request({ workingDir: realProject }), overflowHarness.ports, overflowLoad);
    expect(overflowLoad).toHaveBeenCalledTimes(2);

    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      await fsp.chmod(lockedClaudeDir, 0o000);
      try {
        const permHarness = createHarness({ homeDir, userDataDir });
        const permLoad = vi.fn(async () => ({ success: true as const, skills: [{ name: 'perm-check' }] }));
        await permHarness.cache.getOrLoad(permHarness.request({ workingDir: lockedProject }), permHarness.ports, permLoad);
        expect(permHarness.cache.size()).toBe(0);
        await permHarness.cache.getOrLoad(permHarness.request({ workingDir: lockedProject }), permHarness.ports, permLoad);
        expect(permLoad).toHaveBeenCalledTimes(2);
      } finally {
        await fsp.chmod(lockedClaudeDir, 0o755);
      }
    }
  });

  it('invalidates when a skill is added to an existing grouped folder, an ACP .pi skill root, or a Codex repository ancestor', async () => {
    const root = await makeTempDir('cindy-skill-roots-');
    const homeDir = path.join(root, 'home');
    const userDataDir = path.join(root, 'userData');
    const repo = path.join(root, 'repo');
    const project = path.join(repo, 'packages', 'app');
    const groupedSkillDir = path.join(homeDir, '.claude', 'skills', 'author', 'existing');
    const piSkillDir = path.join(project, '.pi', 'skills', 'existing');
    const codexSkillDir = path.join(repo, '.agents', 'skills', 'existing');
    await Promise.all([
      fsp.mkdir(groupedSkillDir, { recursive: true }),
      fsp.mkdir(piSkillDir, { recursive: true }),
      fsp.mkdir(codexSkillDir, { recursive: true }),
      fsp.mkdir(path.join(repo, '.git'), { recursive: true }),
      fsp.mkdir(userDataDir, { recursive: true }),
    ]);
    const groupedSkill = path.join(groupedSkillDir, 'SKILL.md');
    const piSkill = path.join(piSkillDir, 'SKILL.md');
    const codexSkill = path.join(codexSkillDir, 'SKILL.md');
    await Promise.all([
      fsp.writeFile(groupedSkill, '# grouped', 'utf8'),
      fsp.writeFile(piSkill, '# pi', 'utf8'),
      fsp.writeFile(codexSkill, '# codex', 'utf8'),
    ]);
    const h = createHarness({ homeDir, userDataDir });

    const loadClaude = vi.fn(async () => ({
      success: true as const,
      skills: [{ name: 'existing', path: groupedSkill }],
    }));
    await h.cache.getOrLoad(h.request({ kind: 'claude-code', workingDir: project }), h.ports, loadClaude);
    await fsp.mkdir(path.join(homeDir, '.claude', 'skills', 'author', 'added'), { recursive: true });
    await h.cache.getOrLoad(h.request({ kind: 'claude-code', workingDir: project }), h.ports, loadClaude);
    expect(loadClaude).toHaveBeenCalledTimes(2);

    const loadAcp = vi.fn(async () => ({
      success: true as const,
      skills: [{ name: 'existing', path: piSkill }],
    }));
    await h.cache.getOrLoad(h.request({ kind: 'acp', workingDir: project }), h.ports, loadAcp);
    await fsp.mkdir(path.join(project, '.pi', 'skills', 'added'), { recursive: true });
    await h.cache.getOrLoad(h.request({ kind: 'acp', workingDir: project }), h.ports, loadAcp);
    expect(loadAcp).toHaveBeenCalledTimes(2);

    const loadCodex = vi.fn(async () => ({
      success: true as const,
      skills: [{ name: 'existing', path: codexSkill }],
    }));
    await h.cache.getOrLoad(h.request({ kind: 'codex', workingDir: project }), h.ports, loadCodex);
    await fsp.mkdir(path.join(repo, '.agents', 'skills', 'added'), { recursive: true });
    await h.cache.getOrLoad(h.request({ kind: 'codex', workingDir: project }), h.ports, loadCodex);
    expect(loadCodex).toHaveBeenCalledTimes(2);
  });
});
