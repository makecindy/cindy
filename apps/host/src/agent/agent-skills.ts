import path from 'node:path';

import type { AgentDeps, EngineKind, Maker } from '@cindy/maker-core';

import {
  readBuiltInSkillDescriptorsInRequestScope,
  runWithManagedSkillsRequestScope,
} from '../../../desktop/src/main/maker-host/managedSkillsCore.ts';
import { withHostSuppressedSkillPaths } from '../../../desktop/src/main/maker-host/capability-routing.ts';
import { projectSkillPaths } from '../../../desktop/src/main/maker-host/managedSkillsCore.ts';
import { getAppDataDir, getUserDataDir } from '../../../desktop/src/main/userDataPath.ts';

export interface HostAgentSkillListPorts {
  maker(): Pick<Maker, 'listAgentSkills'> | null;
  listManagedSkills: NonNullable<AgentDeps['getManagedSkills']>;
  hasAgent(kind: EngineKind): boolean;
  readStoredWorkDir(sessionId: string): Promise<{ found: boolean; workDir?: string | null }>;
  isProfileHeld(): boolean;
  ensureSharedGlobalSkills(): Promise<void>;
}

export function createHostAgentSkillList(ports: HostAgentSkillListPorts) {
  return async (input: { agentKind?: string; workingDir?: string; sessionId?: string; forceReload?: boolean }) => {
    const rawKind = String(input.agentKind ?? '');
    const kind: EngineKind = rawKind === 'codex' ? 'codex'
      : rawKind === 'pi' ? 'pi'
      : rawKind === 'acp' ? 'acp'
      : 'claude-code';
    const maker = ports.maker();
    if (!maker || !ports.hasAgent(kind)) return { success: false, error: `Agent '${kind}' is not registered` };
    const stored = input.sessionId ? await ports.readStoredWorkDir(input.sessionId) : null;
    if (input.sessionId && !stored?.found) throw new Error('session not found');
    const workingDir = stored?.workDir || input.workingDir || undefined;
    if (workingDir && !path.isAbsolute(workingDir)) throw new Error('workingDir must be absolute');
    return runWithManagedSkillsRequestScope(async () => {
      if (kind !== 'codex' && !ports.isProfileHeld()) await ports.ensureSharedGlobalSkills();
      const readDisabled = async (projectRoot?: string) => {
        const userDisabledPaths = await projectSkillPaths(projectRoot, workingDir, ports.listManagedSkills,
          await readBuiltInSkillDescriptorsInRequestScope(getUserDataDir(), getAppDataDir()),
        );
        return kind === 'claude-code' || kind === 'codex'
          ? withHostSuppressedSkillPaths(userDisabledPaths)
          : userDisabledPaths;
      };
      const result = await maker.listAgentSkills(kind, {
        ...(workingDir ? { workingDir } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(kind === 'pi' && input.forceReload === true && !ports.isProfileHeld() ? { forceReload: true } : {}),
      }, readDisabled);
      return { success: true, skills: result.skills ?? [], learnRuntime: true };
    });
  };
}
