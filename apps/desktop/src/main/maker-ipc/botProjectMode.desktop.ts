import { listProjectAliases, upsertProjectAlias } from '../localDb/ipc/projectAliases.js';
import {
  createBotProjectNamer, prepareBotProjectWorkspace as prepareWorkspace, type BotProjectWorkspaceInput,
} from './botProjectMode.js';

export const nameBotProject = createBotProjectNamer({ list: listProjectAliases, upsert: upsertProjectAlias });

export function prepareBotProjectWorkspace(input: BotProjectWorkspaceInput) {
  return prepareWorkspace(input, nameBotProject);
}
