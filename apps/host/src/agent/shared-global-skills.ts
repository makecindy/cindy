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
  open(): void;
  drain(): Promise<void>;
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
  let sealed = false;
  const inFlight = new Set<Promise<void>>();
  const ensureSharedGlobalSkills = async () => {
    if (sealed || ports.isProfileHeld()) return;
    const work = preparation.ensureSharedGlobalSkills();
    inFlight.add(work);
    try {
      await work;
    } finally {
      inFlight.delete(work);
    }
  };
  return {
    ensureSharedGlobalSkills,
    open() {
      sealed = false;
    },
    async drain() {
      sealed = true;
      while (inFlight.size) await Promise.allSettled([...inFlight]);
    },
    async beforeClaudeLaunch() {
      markClaudeSessionObserved();
      await ensureSharedGlobalSkills();
    },
  };
}
