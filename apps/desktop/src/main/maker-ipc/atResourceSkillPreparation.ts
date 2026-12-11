import type { ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import { projectSkillLinkWrites } from '../maker-host/projectSkillLinkWrites.js';
import { prepareSharedProjectSkillLinks } from '../maker-host/shared-global-skills.js';
import { createProjectSkillPreparation } from './agentSkillListIpcBoundary.js';

async function prepareRegisteredProject(workingDir: string, root: ProjectRootIdentity, check: () => void,
  reportWarning: (warning: string) => void): Promise<void> {
  const writes = await projectSkillLinkWrites(root, check);
  const result = await prepareSharedProjectSkillLinks({ workingDir, writes });
  for (const warning of result.warningsToReport) reportWarning(warning);
}

const prepareOnce = createProjectSkillPreparation(prepareRegisteredProject);

export function prepareAtResourceSkillLinks(ownerScope: string, root: ProjectRootIdentity, check: () => void,
  reportWarning: (warning: string) => void): Promise<void> {
  check();
  return prepareOnce(JSON.stringify([ownerScope, root.ancestors]), root.canonical, root, check, reportWarning);
}
