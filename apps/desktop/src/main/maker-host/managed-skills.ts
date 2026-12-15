import { getGhostManager, listAvailableGhostsAsync, loadGhostFirstPartyFactsForGhost } from '../cindy-brain/index.js';
import {
  getActiveAppSession,
} from '../appSessionState.js';
import { withSharedGlobalSkillProjectionMutation } from '../authBoundaryQuarantine.js';
import { getAppDataDir } from '../userDataPath.js';
import { prepareCodexGlobalSkillsLinks } from './codex-global-skills.js';
import { sharedBuiltInSkillsRoot } from './built-in-skill-activation.js';
import {
  createManagedSkills,
  readBuiltInSkillDescriptorsInRequestScope,
  runWithManagedSkillsRequestScope,
  type ManagedSkill,
} from './managedSkillsCore.js';

export { readBuiltInSkillDescriptorsInRequestScope, runWithManagedSkillsRequestScope };

const managedSkills = createManagedSkills({
  listAvailableGhosts: () => listAvailableGhostsAsync(),
  getGhostManager: () => getGhostManager(),
  loadGhostFirstPartyFactsForGhost: (id, purpose) => loadGhostFirstPartyFactsForGhost(id, purpose),
});

export async function prepareCindyCodexSkills(codexHome: string, sourceCodexHome?: string): Promise<void> {
  const ownerId = getActiveAppSession().dataOwnerId;
  await withSharedGlobalSkillProjectionMutation(ownerId, async () => {
    await prepareCodexGlobalSkillsLinks(codexHome, {
      sourceCodexHome,
      managedRoots: [...await cindyManagedSkillRoots(), sharedBuiltInSkillsRoot(getAppDataDir())],
      appDataDir: getAppDataDir(),
      managedSkills: await listCindyManagedSkills(),
    });
  });
}

export async function cindyManagedSkillRoots(): Promise<string[]> {
  return managedSkills.cindyManagedSkillRoots();
}

export const listCindyManagedSkills = (): Promise<ManagedSkill[]> => managedSkills.listCindyManagedSkills();

export async function markCindyOfficialSkills<T extends { path?: string }>(
  skills: readonly T[], remoteHostId?: string,
): Promise<Array<T & { cindyOfficial: boolean; enabled?: boolean }>> {
  return managedSkills.markCindyOfficialSkills(skills, remoteHostId);
}
