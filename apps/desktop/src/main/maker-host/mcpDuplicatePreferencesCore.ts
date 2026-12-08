import os from 'node:os';
import path from 'node:path';
import { workspaceSettingsFiles } from '@cindy/maker-core';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { isUiMockDataEnabled } from '../localDb/uiMockSeed.js';
import { groupMcpDuplicateConnections, type McpDuplicateChoice } from '../../shared/customMcp.js';
import { createOverrideSettingsFile } from './override-settings-file.js';
import { detectMcpDuplicates, readMcpJson, resolveMcpDuplicateChoices } from './mcp-duplicate-detection.js';

export interface McpDuplicatePreferencesPorts {
  app: { readonly isPackaged: boolean; getPath(name: 'userData'): string };
  readCustomMcpToken: (mcpId: string) => string | null;
  getBuiltinMcpServerNames: () => string[];
  listRegistrableCustomMcpServers: ReturnType<typeof import('../mcp-integrations/custom-mcp-registry.js').createCustomMcpRegistry>['listRegistrableCustomMcpServers'];
  assertWritable?: () => void;
}

export function createMcpDuplicatePreferences(ports: McpDuplicatePreferencesPorts) {
const { app, readCustomMcpToken, getBuiltinMcpServerNames, listRegistrableCustomMcpServers, assertWritable } = ports;


const store = createOverrideSettingsFile<{ choices: Record<string, McpDuplicateChoice> }>({
  filePath: () => path.join(ownerScopedUserDataPath(), 'mcp-duplicate-preferences.json'),
  defaults: { choices: {} },
  normalize: raw => {
    const choices = (raw as { choices?: unknown } | null)?.choices;
    return { choices: Object.fromEntries(Object.entries(choices && typeof choices === 'object' ? choices : {})
      .filter(([key, value]) => /^[a-f0-9]{64}$/.test(key) && ['cindy', 'claude', 'both'].includes(value))) };
  },
  scopeKey: activeOwnerScopeKey,
  log: createLogger('mcp-duplicate-preferences'),
  label: 'MCP duplicate preferences',
  preserveUnreadableFile: true,
  logLoadedValue: false,
  logReadErrorDetails: false,
  maxBytes: 1024 * 1024,
  assertWritable,
});

function listMcpDuplicates(input?: { env: NodeJS.ProcessEnv; workingDir?: string }) {
  const mock = !input && !app.isPackaged && isUiMockDataEnabled() && process.env.XDT_ISOLATED === '1';
  const context = input ?? { env: mock
    ? { CLAUDE_CONFIG_DIR: path.join(app.getPath('userData'), 'ui-mock', 'claude') }
    : process.env };
  return detectMcpDuplicates({
    home: os.homedir(), readJson: readMcpJson, listCustom: listRegistrableCustomMcpServers, readToken: readCustomMcpToken,
    workspaceSettingsFiles,
    builtinNames: getBuiltinMcpServerNames,
    readChoices: () => { store.invalidateIfChanged(); return store.read().choices; },
  }, context);
}

async function saveMcpDuplicateChoice(id: string, choice: McpDuplicateChoice | null): Promise<boolean> {
  const owner = activeOwnerScopeKey();
  const report = await listMcpDuplicates();
  const selected = report.connections.find(pair => pair.id === id);
  if (!report.complete || !selected || owner !== activeOwnerScopeKey()) return false;
  const related = groupMcpDuplicateConnections(report.connections)
    .find(group => group.some(pair => pair.id === id))!;
  await store.updateAtomic(current => {
    assertWritable?.();
    if (owner !== activeOwnerScopeKey()) throw new Error('MCP preference owner changed');
    const choices = { ...current.value.choices };
    for (const pair of related) {
      if (choice === null) delete choices[pair.id]; else choices[pair.id] = choice;
    }
    return { choices };
  });
  return true;
}

async function resolveLocalMcpDuplicateChoices(input: { env: NodeJS.ProcessEnv; workingDir: string }) {
  const owner = activeOwnerScopeKey();
  store.invalidateIfChanged();
  const savedChoices = store.read().choices;
  if (!Object.values(savedChoices).some(choice => choice === 'cindy' || choice === 'claude')) {
    return { skipHostServers: [], denyNativeServers: [], nativeServersToKeep: [] };
  }
  const report = await listMcpDuplicates(input);
  if (owner !== activeOwnerScopeKey()) return { skipHostServers: [], denyNativeServers: [], nativeServersToKeep: [] };
  const choices = resolveMcpDuplicateChoices(report);
  return { ...choices, nativeServersToKeep: [...new Set(report.connections
    .filter(pair => choices.skipHostServers.includes(pair.cindyId)).map(pair => pair.claudeName))] };
}

return { listMcpDuplicates, saveMcpDuplicateChoice, resolveLocalMcpDuplicateChoices };
}
