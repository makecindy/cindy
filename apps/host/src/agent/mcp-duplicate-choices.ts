import { createMcpDuplicatePreferences, type McpDuplicatePreferencesPorts } from '../../../desktop/src/main/maker-host/mcpDuplicatePreferencesCore.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';

export type HostCustomMcpReads = Pick<McpDuplicatePreferencesPorts,
  'getBuiltinMcpServerNames' | 'listRegistrableCustomMcpServers' | 'readCustomMcpToken'>;

export function createHostMcpDuplicateChoices(
  customMcp: HostCustomMcpReads,
  options?: { assertWritable?: () => void },
) {
  const preferences = createMcpDuplicatePreferences({
    app: { isPackaged: true, getPath: () => getUserDataDir() },
    getBuiltinMcpServerNames: () => customMcp.getBuiltinMcpServerNames(),
    listRegistrableCustomMcpServers: () => customMcp.listRegistrableCustomMcpServers(),
    readCustomMcpToken: (id) => customMcp.readCustomMcpToken(id),
    assertWritable: options?.assertWritable,
  });
  return {
    listMcpDuplicates: preferences.listMcpDuplicates,
    saveMcpDuplicateChoice: preferences.saveMcpDuplicateChoice,
    resolveLocalMcpDuplicateChoices: preferences.resolveLocalMcpDuplicateChoices,
  };
}
