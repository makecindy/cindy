import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Maker } from '@cindy/maker-core';

const mockDirs = vi.hoisted(() => ({
  userData: '',
  appData: '',
}));

vi.mock('../../userDataPath', () => ({
  getUserDataDir: () => mockDirs.userData,
  getAppDataDir: () => mockDirs.appData,
}));

import {
  agentSkillListCache,
  createAgentSkillListCache,
  invalidateAgentSkillListCache,
} from '../agentSkillListCacheCore';
import {
  clearSkillActivationSnapshot,
  renameSkillWithActivation,
  setCindySkillEnabled,
  snapshotSkillActivation,
} from '../../skillhub/activationPreferences';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  invalidateAgentSkillListCache();
  await Promise.all(tempDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

describe('agentSkillListCache main-process integration', () => {
  it('invalidates the shared singleton cache immediately on setCindySkillEnabled, clearSkillActivationSnapshot, and renameSkillWithActivation', async () => {
    const root = await makeTempDir('cindy-skill-int-activation-');
    const userData = path.join(root, 'userData');
    const appData = path.join(root, 'appData');
    const project = path.join(root, 'project');
    const skillDir = path.join(project, '.claude', 'skills', 'deploy');
    const renamedSkillDir = path.join(project, '.claude', 'skills', 'deploy-v2');
    await Promise.all([
      fsp.mkdir(userData, { recursive: true }),
      fsp.mkdir(appData, { recursive: true }),
      fsp.mkdir(skillDir, { recursive: true }),
    ]);
    const skillFile = path.join(skillDir, 'SKILL.md');
    await fsp.writeFile(skillFile, '# deploy', 'utf8');
    mockDirs.userData = userData;
    mockDirs.appData = appData;
    invalidateAgentSkillListCache();

    let loads = 0;
    const ports = {
      currentOwnerScopeKey: () => '["owner-int",1]',
      isBoundaryPending: () => false,
      isActiveSession: () => false,
      readSessionMeta: async () => null,
      userDataDir: () => userData,
      homeDir: () => root,
    };
    const req = {
      ownerScopeKey: '["owner-int",1]',
      kind: 'claude-code' as const,
      workingDir: project,
      sessionId: 'cold-1',
      isDeviceLinkInvoke: false,
      isBoundaryPending: false,
      palettePreview: true,
    };

    const first = await agentSkillListCache.getOrLoad(req, ports, async () => {
      loads += 1;
      return { success: true as const, skills: [{ name: `v${loads}`, path: skillFile }] };
    });
    expect(loads).toBe(1);
    const cached = await agentSkillListCache.getOrLoad({ ...req, sessionId: 'cold-2' }, ports, async () => {
      loads += 1;
      return { success: true as const, skills: [{ name: `v${loads}`, path: skillFile }] };
    });
    expect(cached).toBe(first);
    expect(loads).toBe(1);

    await setCindySkillEnabled(skillFile, false);
    expect(agentSkillListCache.size()).toBe(0);
    await agentSkillListCache.getOrLoad({ ...req, sessionId: 'cold-3' }, ports, async () => {
      loads += 1;
      return { success: true as const, skills: [] };
    });
    expect(loads).toBe(2);

    const snapshot = snapshotSkillActivation(skillFile);
    expect(snapshot).not.toBeNull();
    await clearSkillActivationSnapshot(snapshot!, () => true);
    expect(agentSkillListCache.size()).toBe(0);
    await agentSkillListCache.getOrLoad({ ...req, sessionId: 'cold-4' }, ports, async () => {
      loads += 1;
      return { success: true as const, skills: [{ name: 'restored', path: skillFile }] };
    });
    expect(loads).toBe(3);

    await renameSkillWithActivation(
      skillDir,
      renamedSkillDir,
      () => {},
      () => true,
    );
    expect(agentSkillListCache.size()).toBe(0);
  });

  it('isolates an idle keepalive Maker session snapshot from cold sessions and invalidates Codex symlink changes', async () => {
    const root = await makeTempDir('cindy-skill-int-maker-');
    const userData = path.join(root, 'userData');
    const project = path.join(root, 'project');
    const skillADir = path.join(project, '.claude', 'skills', 'alpha');
    const skillBDir = path.join(project, '.claude', 'skills', 'beta');
    const skillA = path.join(skillADir, 'SKILL.md');
    const skillB = path.join(skillBDir, 'SKILL.md');
    await Promise.all([
      fsp.mkdir(userData, { recursive: true }),
      fsp.mkdir(skillADir, { recursive: true }),
      fsp.mkdir(skillBDir, { recursive: true }),
    ]);
    await fsp.writeFile(skillA, '# alpha', 'utf8');
    await fsp.writeFile(skillB, '# beta', 'utf8');

    const cache = createAgentSkillListCache();
    const agentListSkills = vi.fn(async () => ({
      skills: [
        { kind: 'agent-skill' as const, name: 'alpha', source: 'skill' as const, path: skillA },
        { kind: 'agent-skill' as const, name: 'beta', source: 'skill' as const, path: skillB },
      ],
    }));
    const filterActiveSkillCommands = vi.fn(
      (
        result: { skills: Array<{ name: string; path?: string }> },
        _remoteHostId?: string,
        snapshot?: readonly string[],
        current?: readonly string[],
      ) => {
        const disabled = new Set(snapshot ?? current ?? []);
        return {
          ...result,
          skills: result.skills.filter((s) => !s.path || !disabled.has(s.path)),
        };
      },
    );
    const liveIdleSession = {
      agentKind: 'claude-code' as const,
      getDisabledSkillPaths: () => [skillA],
    };
    const activeMap = new Map<string, typeof liveIdleSession>([['idle-live-1', liveIdleSession]]);
    const makerLike = {
      storage: { get: async () => null },
      requireAgent: () => ({ listAgentSkills: agentListSkills, filterActiveSkillCommands }),
      getSession: (id: string) => activeMap.get(id),
      listAgentSkills: Maker.prototype.listAgentSkills,
    };

    const ports = {
      currentOwnerScopeKey: () => '["owner-maker",1]',
      isBoundaryPending: () => false,
      isActiveSession: (id: string) => Boolean(makerLike.getSession(id)),
      readSessionMeta: async () => null,
      userDataDir: () => userData,
      homeDir: () => root,
    };

    const listViaMaker = (sessionId: string) =>
      cache.getOrLoad(
        {
          ownerScopeKey: '["owner-maker",1]',
          kind: 'claude-code',
          workingDir: project,
          sessionId,
          isDeviceLinkInvoke: false,
          isBoundaryPending: false,
          palettePreview: true,
        },
        ports,
        async () => {
          const result = await makerLike.listAgentSkills(
            'claude-code',
            { workingDir: project, sessionId },
            async () => [skillB],
          );
          return { success: true as const, ...result };
        },
      );

    const cold1 = await listViaMaker('cold-1');
    const cold2 = await listViaMaker('cold-2');
    expect((cold1.skills as Array<{ name: string }>).map((s) => s.name)).toEqual(['alpha']);
    expect(cold2).toBe(cold1);
    expect(agentListSkills).toHaveBeenCalledTimes(1);

    const liveIdle = await listViaMaker('idle-live-1');
    expect((liveIdle.skills as Array<{ name: string }>).map((s) => s.name)).toEqual(['beta']);
    expect(agentListSkills).toHaveBeenCalledTimes(2);

    const cold3 = await listViaMaker('cold-3');
    expect(cold3).toBe(cold1);
    expect(agentListSkills).toHaveBeenCalledTimes(2);

    const codexAgentsDir = path.join(project, '.agents', 'skills');
    const codexSkillsDir = path.join(project, '.codex', 'skills');
    await fsp.mkdir(codexAgentsDir, { recursive: true });
    let codexLoads = 0;
    const loadCodex = () =>
      cache.getOrLoad(
        {
          ownerScopeKey: '["owner-maker",1]',
          kind: 'codex',
          workingDir: project,
          sessionId: `codex-${codexLoads}`,
          isDeviceLinkInvoke: false,
          isBoundaryPending: false,
          palettePreview: true,
        },
        ports,
        async () => {
          codexLoads += 1;
          await fsp.mkdir(codexSkillsDir, { recursive: true });
          const linkTarget = path.join(codexAgentsDir, 'linked-skill');
          await fsp.mkdir(linkTarget, { recursive: true });
          const linkPath = path.join(codexSkillsDir, 'linked-skill');
          await fsp.symlink(linkTarget, linkPath).catch(() => undefined);
          return { success: true as const, skills: [{ name: `codex-v${codexLoads}`, path: linkPath }] };
        },
      );

    const cx1 = await loadCodex();
    const cx2 = await loadCodex();
    expect(cx2).toBe(cx1);
    expect(codexLoads).toBe(1);

    await fsp.rm(path.join(codexSkillsDir, 'linked-skill'), { force: true });
    const cx3 = await loadCodex();
    expect(codexLoads).toBe(2);
    expect(cx3.skills).toEqual([{ name: 'codex-v2', path: path.join(codexSkillsDir, 'linked-skill') }]);
  });
});
