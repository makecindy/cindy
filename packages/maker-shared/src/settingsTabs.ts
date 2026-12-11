export type SettingsTab =
  | 'general'
  | 'appearance'
  | 'billing'
  | 'usage'
  | 'personalization'
  | 'providers'
  | 'model-groups'
  | 'api-keys'
  | 'voice-input'
  | 'shortcuts'
  | 'agent-island'
  | 'import'
  | 'connections'
  | 'remote-control'
  | 'shared-tasks'
  | 'tina'
  | 'ghosts'
  | 'builtin-tools'
  | 'pi-extensions'
  | 'computer-use'
  | 'cindy-make'
  | 'im-bot'
  | 'help'
  | 'about'
  | 'storage';

export const TAB_IDS = [
  'general',
  'appearance',
  'personalization',
  'providers',
  'billing',
  'usage',
  'model-groups',
  'voice-input',
  'im-bot',
  'shortcuts',
  'agent-island',
  'import',
  'remote-control',
  'shared-tasks',
  'ghosts',
  'builtin-tools',
  'computer-use',
  'storage',
  'help',
  'about',
] as const satisfies ReadonlyArray<SettingsTab>;

export type VisibleSettingsTab = (typeof TAB_IDS)[number];

export const TAB_LABEL_KEY: Record<SettingsTab, string> = {
  general: 'settings.tabs.general',
  appearance: 'settings.tabs.appearance',
  billing: 'settings.tabs.billing',
  usage: 'settings.tabs.usage',
  personalization: 'settings.tabs.personalization',
  'api-keys': 'settings.tabs.apiKeys',
  'voice-input': 'settings.tabs.voiceInput',
  shortcuts: 'settings.tabs.shortcuts',
  'agent-island': 'settings.tabs.agentIsland',
  import: 'settings.tabs.import',
  connections: 'settings.tabs.connections',
  providers: 'settings.tabs.providers',
  'model-groups': 'settings.tabs.modelGroups',
  'remote-control': 'settings.tabs.remoteControl',
  'shared-tasks': 'sharedTask.title',
  tina: 'settings.tabs.tina',
  ghosts: 'settings.tabs.ghosts',
  'builtin-tools': 'settings.tabs.builtinTools',
  'pi-extensions': 'settings.tabs.piExtensions',
  'computer-use': 'settings.tabs.computerUse',
  'cindy-make': 'settings.tabs.cindyMake',
  'im-bot': 'settings.tabs.imBot',
  help: 'settings.tabs.help',
  about: 'settings.tabs.about',
  storage: 'settings.tabs.storage',
};

export function isSettingsTab(value: string | null): value is SettingsTab {
  return value !== null && (TAB_IDS as ReadonlyArray<string>).includes(value);
}
