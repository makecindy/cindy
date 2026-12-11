import {
  createSharedGlobalSkillsPreparation,
  preparationScope,
  type SharedGlobalSkillsPreparationPorts,
} from '../../../desktop/src/main/maker-host/sharedGlobalSkillsPreparationCore.ts';
import { markClaudeSessionObserved } from '../../../desktop/src/main/maker-host/shared-global-skills.ts';
import { getAppDataDir, getUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { explicitPorts } from './explicit-ports.ts';

export interface HostSharedGlobalSkills {
  ensureSharedGlobalSkills(): Promise<void>;
  beforeClaudeLaunch(): Promise<void>;
}

export function createHostSharedGlobalSkills(ports: {
  isProfileHeld(): boolean;
  bundledSystemSkillsRoot(): string;
}): HostSharedGlobalSkills {
  const preparation = createSharedGlobalSkillsPreparation(explicitPorts<SharedGlobalSkillsPreparationPorts>({
    preparationScope,
    bundledSystemSkillsRoot: () => ports.bundledSystemSkillsRoot(),
    userDataDir: () => getUserDataDir(),
    appDataDir: () => getAppDataDir(),
  }));
  const ensureSharedGlobalSkills = async () => {
    if (ports.isProfileHeld()) return;
    await preparation.ensureSharedGlobalSkills();
  };
  return {
    ensureSharedGlobalSkills,
    async beforeClaudeLaunch() {
      markClaudeSessionObserved();
      await ensureSharedGlobalSkills();
    },
  };
}
