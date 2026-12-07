import { createMcpDuplicatePreferences, type McpDuplicatePreferencesPorts } from '../../../desktop/src/main/maker-host/mcpDuplicatePreferencesCore.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';

export type HostCustomMcpReads = Pick<McpDuplicatePreferencesPorts,
  'getBuiltinMcpServerNames' | 'listRegistrableCustomMcpServers' | 'readCustomMcpToken'>;

/**
 * The desktop's MCP duplicate preferences (mcp-duplicate-preferences.ts), shared by
 * Claude runtime resolution and the local client-mode MCP settings IPC:
 * the same core, the owner's custom MCP registry reads from the Host plugin gateway, and the same
 * owner-scoped mcp-duplicate-preferences.json file. Electron's app is read only by the settings UI
 * mock fixture; the Host answers as a packaged runtime.
 */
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
