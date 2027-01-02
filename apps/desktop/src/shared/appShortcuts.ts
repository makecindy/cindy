import { isAwayGuardSupportedPlatform } from './awayGuard';
import type { VoiceInputShortcut } from './voiceInputData';

export interface AppShortcutCombo {
  code: string;
  key?: string;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export type AppShortcutScope = 'app' | 'workdir-doc' | 'browser' | 'composer' | 'global';

export type AppShortcutGroup =
  | 'navigation'
  | 'task'
  | 'composer'
  | 'workspace'
  | 'document'
  | 'browser';

export const APP_SHORTCUT_GROUPS: readonly AppShortcutGroup[] = [
  'navigation',
  'task',
  'composer',
  'workspace',
  'document',
  'browser',
];

export const APP_SHORTCUT_IDS = [
  'command-palette',
  'command-palette-commands',
  'search-tasks',
  'new-maker',
  'toggle-inbox',
  'session-prev',
  'session-next',
  'session-next-attention',
  'session-history-back',
  'session-history-forward',
  'open-settings',
  'shortcut-cheatsheet',
  'show-main-window',
  'region-screenshot',
  'archive-or-complete-task',
  'snooze-task',
  'edit-task-tags',
  'delete-task',
  'toggle-task-pin',
  'rename-task',
  'toggle-task-mute',
  'copy-session-link',
  'fork-task',
  'copy-conversation-markdown',
  'open-task-new-window',
  'focus-composer',
  'cycle-permission-mode',
  'open-model-picker',
  'toggle-plan-mode',
  'toggle-fast-mode',
  'increase-reasoning-effort',
  'decrease-reasoning-effort',
  'toggle-sidebar',
  'toggle-right-sidebar',
  'open-terminal',
  'toggle-review-tab',
  'open-file-browser',
  'right-tab-prev',
  'right-tab-next',
  'switch-split-pane',
  'open-browser-tab',
  'reopen-closed-tab',
  'close-tab-or-window',
  'zoom-in',
  'zoom-out',
  'zoom-reset',
  'find-in-page',
  'search-in-project',
  'save-file',
  'browser-focus-url',
  'browser-back',
  'browser-forward',
  'browser-reload',
  'away-guard',
  'switch-session-1',
  'switch-session-2',
  'switch-session-3',
  'switch-session-4',
  'switch-session-5',
  'switch-session-6',
  'switch-session-7',
  'switch-session-8',
  'switch-session-9',
] as const;

const COMPANION_SHORTCUT_PREFIX = 'open-companion:' as const;
export type CompanionShortcutId = `${typeof COMPANION_SHORTCUT_PREFIX}${string}`;
type BuiltInShortcutId = (typeof APP_SHORTCUT_IDS)[number];
export type AppShortcutId = BuiltInShortcutId | CompanionShortcutId;

export function companionShortcutId(botId: string): CompanionShortcutId {
  return `${COMPANION_SHORTCUT_PREFIX}${botId}`;
}

export function isCompanionShortcutId(id: unknown): id is CompanionShortcutId {
  return typeof id === 'string' && id.startsWith(COMPANION_SHORTCUT_PREFIX) && id.length > COMPANION_SHORTCUT_PREFIX.length;
}

export function companionIdFromShortcut(id: CompanionShortcutId): string {
  return id.slice(COMPANION_SHORTCUT_PREFIX.length);
}

export const SWITCH_SESSION_SHORTCUT_IDS = [
  'switch-session-1',
  'switch-session-2',
  'switch-session-3',
  'switch-session-4',
  'switch-session-5',
  'switch-session-6',
  'switch-session-7',
  'switch-session-8',
  'switch-session-9',
] as const satisfies readonly AppShortcutId[];

export interface AppShortcutDefinition<Id extends AppShortcutId = AppShortcutId> {
  id: Id;
  scope: AppShortcutScope;
  group: AppShortcutGroup;
  labelKey: string;
  descriptionKey: string;
  rebindable: boolean;
  hiddenInSettings?: boolean;
  yieldsToUserBindings?: boolean;
  menuBacked?: boolean;
  platforms?: ReadonlyArray<'darwin' | 'win32' | 'linux'>;
  linuxX11Only?: boolean;
  getDefaultCombos(platform: string): AppShortcutCombo[];
}

type ComboModifiers = Partial<Pick<AppShortcutCombo, 'meta' | 'ctrl' | 'alt' | 'shift'>>;

function combo(code: string, modifiers: ComboModifiers = {}): AppShortcutCombo {
  return {
    code,
    meta: Boolean(modifiers.meta),
    ctrl: Boolean(modifiers.ctrl),
    alt: Boolean(modifiers.alt),
    shift: Boolean(modifiers.shift),
  };
}

function modCombo(code: string, platform: string, extra: ComboModifiers = {}): AppShortcutCombo {
  return platform === 'darwin'
    ? combo(code, { ...extra, meta: true })
    : combo(code, { ...extra, ctrl: true });
}

export const APP_SHORTCUT_DEFINITIONS: ReadonlyArray<AppShortcutDefinition<BuiltInShortcutId>> = [
  {
    id: 'command-palette',
    scope: 'app',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.command-palette.label',
    descriptionKey: 'settings.shortcuts.items.command-palette.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('KeyK', platform)],
  },
  {
    id: 'command-palette-commands',
    scope: 'app',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.command-palette-commands.label',
    descriptionKey: 'settings.shortcuts.items.command-palette-commands.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('KeyP', platform, { shift: true })],
  },
  {
    id: 'search-tasks',
    scope: 'app',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.search-tasks.label',
    descriptionKey: 'settings.shortcuts.items.search-tasks.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('KeyK', platform, { shift: true })],
  },
  {
    id: 'new-maker',
    scope: 'app',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.new-maker.label',
    descriptionKey: 'settings.shortcuts.items.new-maker.description',
    rebindable: true,
    menuBacked: true,
    getDefaultCombos: (platform) => [modCombo('KeyN', platform)],
  },
  {
    id: 'toggle-inbox',
    scope: 'app',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.toggle-inbox.label',
    descriptionKey: 'settings.shortcuts.items.toggle-inbox.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('KeyI', platform)],
  },
  {
    id: 'session-prev',
    scope: 'app',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.session-prev.label',
    descriptionKey: 'settings.shortcuts.items.session-prev.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: () => [combo('ArrowUp', { alt: true })],
  },
  {
    id: 'session-next',
    scope: 'app',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.session-next.label',
    descriptionKey: 'settings.shortcuts.items.session-next.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: () => [combo('ArrowDown', { alt: true })],
  },
  {
    id: 'session-next-attention',
    scope: 'app',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.session-next-attention.label',
    descriptionKey: 'settings.shortcuts.items.session-next-attention.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('KeyU', platform)],
  },
  {
    id: 'session-history-back',
    scope: 'app',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.session-history-back.label',
    descriptionKey: 'settings.shortcuts.items.session-history-back.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('BracketLeft', platform)],
  },
  {
    id: 'session-history-forward',
    scope: 'app',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.session-history-forward.label',
    descriptionKey: 'settings.shortcuts.items.session-history-forward.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('BracketRight', platform)],
  },
  {
    id: 'open-settings',
    scope: 'app',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.open-settings.label',
    descriptionKey: 'settings.shortcuts.items.open-settings.description',
    rebindable: true,
    hiddenInSettings: true,
    menuBacked: true,
    platforms: ['darwin'],
    getDefaultCombos: () => [combo('Comma', { meta: true })],
  },
  {
    id: 'shortcut-cheatsheet',
    scope: 'app',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.shortcut-cheatsheet.label',
    descriptionKey: 'settings.shortcuts.items.shortcut-cheatsheet.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('Slash', platform)],
  },
  {
    id: 'show-main-window',
    scope: 'global',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.show-main-window.label',
    descriptionKey: 'settings.shortcuts.items.show-main-window.description',
    rebindable: true,
    yieldsToUserBindings: true,
    platforms: ['darwin', 'win32', 'linux'],
    linuxX11Only: true,
    getDefaultCombos: (platform) => platform === 'win32' ? [modCombo('KeyC', platform, { alt: true })] : [],
  },
  {
    id: 'region-screenshot',
    scope: 'global',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.region-screenshot.label',
    descriptionKey: 'settings.shortcuts.items.region-screenshot.description',
    rebindable: true,
    platforms: ['darwin', 'win32', 'linux'],
    linuxX11Only: true,
    getDefaultCombos: (platform) =>
      platform === 'darwin'
        ? [combo('KeyA', { ctrl: true, shift: true })]
        : [combo('KeyA', { alt: true, shift: true })],
  },

  {
    id: 'archive-or-complete-task',
    scope: 'app',
    group: 'task',
    labelKey: 'settings.shortcuts.items.archive-or-complete-task.label',
    descriptionKey: 'settings.shortcuts.items.archive-or-complete-task.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('KeyE', platform)],
  },
  {
    id: 'snooze-task',
    scope: 'app',
    group: 'task',
    labelKey: 'settings.shortcuts.items.snooze-task.label',
    descriptionKey: 'settings.shortcuts.items.snooze-task.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('KeyH', platform, { shift: true })],
  },
  {
    id: 'edit-task-tags',
    scope: 'app',
    group: 'task',
    labelKey: 'settings.shortcuts.items.edit-task-tags.label',
    descriptionKey: 'settings.shortcuts.items.edit-task-tags.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('KeyT', platform)],
  },
  {
    id: 'delete-task',
    scope: 'app',
    group: 'task',
    labelKey: 'settings.shortcuts.items.delete-task.label',
    descriptionKey: 'settings.shortcuts.items.delete-task.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('Backspace', platform, { shift: true })],
  },
  {
    id: 'toggle-task-pin',
    scope: 'app',
    group: 'task',
    labelKey: 'settings.shortcuts.items.toggle-task-pin.label',
    descriptionKey: 'settings.shortcuts.items.toggle-task-pin.description',
    rebindable: true,
    getDefaultCombos: () => [],
  },
  {
    id: 'rename-task',
    scope: 'app',
    group: 'task',
    labelKey: 'settings.shortcuts.items.rename-task.label',
    descriptionKey: 'settings.shortcuts.items.rename-task.description',
    rebindable: true,
    getDefaultCombos: () => [],
  },
  {
    id: 'toggle-task-mute',
    scope: 'app',
    group: 'task',
    labelKey: 'settings.shortcuts.items.toggle-task-mute.label',
    descriptionKey: 'settings.shortcuts.items.toggle-task-mute.description',
    rebindable: true,
    getDefaultCombos: () => [],
  },
  {
    id: 'copy-session-link',
    scope: 'app',
    group: 'task',
    labelKey: 'settings.shortcuts.items.copy-session-link.label',
    descriptionKey: 'settings.shortcuts.items.copy-session-link.description',
    rebindable: true,
    getDefaultCombos: () => [],
  },
  {
    id: 'fork-task',
    scope: 'app',
    group: 'task',
    labelKey: 'settings.shortcuts.items.fork-task.label',
    descriptionKey: 'settings.shortcuts.items.fork-task.description',
    rebindable: true,
    getDefaultCombos: () => [],
  },
  {
    id: 'copy-conversation-markdown',
    scope: 'app',
    group: 'task',
    labelKey: 'settings.shortcuts.items.copy-conversation-markdown.label',
    descriptionKey: 'settings.shortcuts.items.copy-conversation-markdown.description',
    rebindable: true,
    getDefaultCombos: () => [],
  },
  {
    id: 'open-task-new-window',
    scope: 'app',
    group: 'task',
    labelKey: 'settings.shortcuts.items.open-task-new-window.label',
    descriptionKey: 'settings.shortcuts.items.open-task-new-window.description',
    rebindable: true,
    getDefaultCombos: () => [],
  },

  {
    id: 'focus-composer',
    scope: 'app',
    group: 'composer',
    labelKey: 'settings.shortcuts.items.focus-composer.label',
    descriptionKey: 'settings.shortcuts.items.focus-composer.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('KeyJ', platform)],
  },
  {
    id: 'away-guard',
    scope: 'global',
    group: 'navigation',
    labelKey: 'settings.shortcuts.items.away-guard.label',
    descriptionKey: 'settings.shortcuts.items.away-guard.description',
    rebindable: true,
    platforms: ['darwin'],
    yieldsToUserBindings: true,
    getDefaultCombos: () => [combo('KeyL', { ctrl: true, meta: true })],
  },
  {
    id: 'cycle-permission-mode',
    scope: 'composer',
    group: 'composer',
    labelKey: 'settings.shortcuts.items.cycle-permission-mode.label',
    descriptionKey: 'settings.shortcuts.items.cycle-permission-mode.description',
    rebindable: true,
    getDefaultCombos: () => [combo('Tab', { shift: true })],
  },
  {
    id: 'open-model-picker',
    scope: 'app',
    group: 'composer',
    labelKey: 'settings.shortcuts.items.open-model-picker.label',
    descriptionKey: 'settings.shortcuts.items.open-model-picker.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('Period', platform)],
  },
  {
    id: 'toggle-plan-mode',
    scope: 'app',
    group: 'composer',
    labelKey: 'settings.shortcuts.items.toggle-plan-mode.label',
    descriptionKey: 'settings.shortcuts.items.toggle-plan-mode.description',
    rebindable: true,
    getDefaultCombos: () => [],
  },
  {
    id: 'toggle-fast-mode',
    scope: 'app',
    group: 'composer',
    labelKey: 'settings.shortcuts.items.toggle-fast-mode.label',
    descriptionKey: 'settings.shortcuts.items.toggle-fast-mode.description',
    rebindable: true,
    getDefaultCombos: () => [],
  },
  {
    id: 'increase-reasoning-effort',
    scope: 'app',
    group: 'composer',
    labelKey: 'settings.shortcuts.items.increase-reasoning-effort.label',
    descriptionKey: 'settings.shortcuts.items.increase-reasoning-effort.description',
    rebindable: true,
    getDefaultCombos: () => [],
  },
  {
    id: 'decrease-reasoning-effort',
    scope: 'app',
    group: 'composer',
    labelKey: 'settings.shortcuts.items.decrease-reasoning-effort.label',
    descriptionKey: 'settings.shortcuts.items.decrease-reasoning-effort.description',
    rebindable: true,
    getDefaultCombos: () => [],
  },

  {
    id: 'toggle-sidebar',
    scope: 'app',
    group: 'workspace',
    labelKey: 'settings.shortcuts.items.toggle-sidebar.label',
    descriptionKey: 'settings.shortcuts.items.toggle-sidebar.description',
    rebindable: true,
    getDefaultCombos: (platform) => [modCombo('KeyB', platform)],
  },
  {
    id: 'toggle-right-sidebar',
    scope: 'app',
    group: 'workspace',
    labelKey: 'settings.shortcuts.items.toggle-right-sidebar.label',
    descriptionKey: 'settings.shortcuts.items.toggle-right-sidebar.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('KeyB', platform, { shift: true })],
  },
  {
    id: 'open-terminal',
    scope: 'app',
    group: 'workspace',
    labelKey: 'settings.shortcuts.items.open-terminal.label',
    descriptionKey: 'settings.shortcuts.items.open-terminal.description',
    rebindable: true,
    getDefaultCombos: () => [combo('Backquote', { ctrl: true })],
  },
  {
    id: 'toggle-review-tab',
    scope: 'app',
    group: 'workspace',
    labelKey: 'settings.shortcuts.items.toggle-review-tab.label',
    descriptionKey: 'settings.shortcuts.items.toggle-review-tab.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('KeyD', platform)],
  },
  {
    id: 'open-file-browser',
    scope: 'app',
    group: 'workspace',
    labelKey: 'settings.shortcuts.items.open-file-browser.label',
    descriptionKey: 'settings.shortcuts.items.open-file-browser.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('KeyO', platform)],
  },
  {
    id: 'right-tab-prev',
    scope: 'app',
    group: 'workspace',
    labelKey: 'settings.shortcuts.items.right-tab-prev.label',
    descriptionKey: 'settings.shortcuts.items.right-tab-prev.description',
    rebindable: true,
    getDefaultCombos: (platform) =>
      platform === 'darwin'
        ? [combo('BracketLeft', { meta: true, shift: true }), combo('Tab', { ctrl: true, shift: true })]
        : [combo('PageUp', { ctrl: true }), combo('Tab', { ctrl: true, shift: true })],
  },
  {
    id: 'right-tab-next',
    scope: 'app',
    group: 'workspace',
    labelKey: 'settings.shortcuts.items.right-tab-next.label',
    descriptionKey: 'settings.shortcuts.items.right-tab-next.description',
    rebindable: true,
    getDefaultCombos: (platform) =>
      platform === 'darwin'
        ? [combo('BracketRight', { meta: true, shift: true }), combo('Tab', { ctrl: true })]
        : [combo('PageDown', { ctrl: true }), combo('Tab', { ctrl: true })],
  },
  {
    id: 'switch-split-pane',
    scope: 'app',
    group: 'workspace',
    labelKey: 'settings.shortcuts.items.switch-split-pane.label',
    descriptionKey: 'settings.shortcuts.items.switch-split-pane.description',
    rebindable: true,
    getDefaultCombos: () => [],
  },
  {
    id: 'open-browser-tab',
    scope: 'app',
    group: 'workspace',
    labelKey: 'settings.shortcuts.items.open-browser-tab.label',
    descriptionKey: 'settings.shortcuts.items.open-browser-tab.description',
    rebindable: true,
    getDefaultCombos: () => [],
  },
  {
    id: 'reopen-closed-tab',
    scope: 'app',
    group: 'workspace',
    labelKey: 'settings.shortcuts.items.reopen-closed-tab.label',
    descriptionKey: 'settings.shortcuts.items.reopen-closed-tab.description',
    rebindable: true,
    yieldsToUserBindings: true,
    getDefaultCombos: (platform) => [modCombo('KeyT', platform, { shift: true })],
  },
  {
    id: 'close-tab-or-window',
    scope: 'app',
    group: 'workspace',
    labelKey: 'settings.shortcuts.items.close-tab-or-window.label',
    descriptionKey: 'settings.shortcuts.items.close-tab-or-window.description',
    rebindable: false,
    hiddenInSettings: true,
    getDefaultCombos: (platform) => [modCombo('KeyW', platform)],
  },
  {
    id: 'zoom-in',
    scope: 'app',
    group: 'workspace',
    labelKey: 'settings.shortcuts.items.zoom-in.label',
    descriptionKey: 'settings.shortcuts.items.zoom-in.description',
    rebindable: true,
    platforms: ['win32', 'linux'],
    getDefaultCombos: () => [
      combo('Equal', { ctrl: true }),
      combo('Equal', { ctrl: true, shift: true }),
      combo('NumpadAdd', { ctrl: true }),
    ],
  },
  {
    id: 'zoom-out',
    scope: 'app',
    group: 'workspace',
    labelKey: 'settings.shortcuts.items.zoom-out.label',
    descriptionKey: 'settings.shortcuts.items.zoom-out.description',
    rebindable: true,
    platforms: ['win32', 'linux'],
    getDefaultCombos: () => [
      combo('Minus', { ctrl: true }),
      combo('NumpadSubtract', { ctrl: true }),
    ],
  },
  {
    id: 'zoom-reset',
    scope: 'app',
    group: 'workspace',
    labelKey: 'settings.shortcuts.items.zoom-reset.label',
    descriptionKey: 'settings.shortcuts.items.zoom-reset.description',
    rebindable: true,
    platforms: ['win32', 'linux'],
    getDefaultCombos: () => [
      combo('Digit0', { ctrl: true }),
      combo('Numpad0', { ctrl: true }),
    ],
  },

  {
    id: 'find-in-page',
    scope: 'app',
    group: 'document',
    labelKey: 'settings.shortcuts.items.find-in-page.label',
    descriptionKey: 'settings.shortcuts.items.find-in-page.description',
    rebindable: true,
    getDefaultCombos: (platform) => [modCombo('KeyF', platform)],
  },
  {
    id: 'search-in-project',
    scope: 'workdir-doc',
    group: 'document',
    labelKey: 'settings.shortcuts.items.search-in-project.label',
    descriptionKey: 'settings.shortcuts.items.search-in-project.description',
    rebindable: true,
    getDefaultCombos: (platform) => [modCombo('KeyF', platform, { shift: true })],
  },
  {
    id: 'save-file',
    scope: 'workdir-doc',
    group: 'document',
    labelKey: 'settings.shortcuts.items.save-file.label',
    descriptionKey: 'settings.shortcuts.items.save-file.description',
    rebindable: true,
    hiddenInSettings: true,
    getDefaultCombos: (platform) => [modCombo('KeyS', platform)],
  },

  {
    id: 'browser-focus-url',
    scope: 'browser',
    group: 'browser',
    labelKey: 'settings.shortcuts.items.browser-focus-url.label',
    descriptionKey: 'settings.shortcuts.items.browser-focus-url.description',
    rebindable: true,
    getDefaultCombos: (platform) => [modCombo('KeyL', platform)],
  },
  {
    id: 'browser-back',
    scope: 'browser',
    group: 'browser',
    labelKey: 'settings.shortcuts.items.browser-back.label',
    descriptionKey: 'settings.shortcuts.items.browser-back.description',
    rebindable: true,
    getDefaultCombos: () => [combo('ArrowLeft', { alt: true })],
  },
  {
    id: 'browser-forward',
    scope: 'browser',
    group: 'browser',
    labelKey: 'settings.shortcuts.items.browser-forward.label',
    descriptionKey: 'settings.shortcuts.items.browser-forward.description',
    rebindable: true,
    getDefaultCombos: () => [combo('ArrowRight', { alt: true })],
  },
  {
    id: 'browser-reload',
    scope: 'browser',
    group: 'browser',
    labelKey: 'settings.shortcuts.items.browser-reload.label',
    descriptionKey: 'settings.shortcuts.items.browser-reload.description',
    rebindable: true,
    getDefaultCombos: (platform) => [modCombo('KeyR', platform), combo('F5')],
  },

  ...SWITCH_SESSION_SHORTCUT_IDS.map(
    (id, index): AppShortcutDefinition<BuiltInShortcutId> => ({
      id,
      scope: 'app',
      group: 'navigation',
      labelKey: `settings.shortcuts.items.${id}.label`,
      descriptionKey: `settings.shortcuts.items.${id}.description`,
      rebindable: true,
      hiddenInSettings: true,
      yieldsToUserBindings: true,
      getDefaultCombos: (platform) => [modCombo(`Digit${index + 1}`, platform)],
    }),
  ),
];

const DEFINITION_MAP: ReadonlyMap<AppShortcutId, AppShortcutDefinition> = new Map(
  APP_SHORTCUT_DEFINITIONS.map((def) => [def.id, def]),
);

function lookupShortcut(id: AppShortcutId): AppShortcutDefinition | undefined {
  if (!isCompanionShortcutId(id)) return DEFINITION_MAP.get(id);
  return {
    id, scope: 'app', group: 'navigation', rebindable: true, platforms: ['win32'],
    labelKey: 'settings.shortcuts.openCompanion.label',
    descriptionKey: 'settings.shortcuts.openCompanion.description',
    getDefaultCombos: () => [],
  };
}

export function shortcutDefinitionsWithOverrides(overrides: AppShortcutOverrides): readonly AppShortcutDefinition[] {
  const companionIds = Object.keys(overrides).filter(isCompanionShortcutId);
  if (!companionIds.length) return APP_SHORTCUT_DEFINITIONS;
  return [...APP_SHORTCUT_DEFINITIONS, ...companionIds.map(getAppShortcutDefinition)];
}

export function isAppShortcutId(value: unknown): value is AppShortcutId {
  return isCompanionShortcutId(value) || (typeof value === 'string' && DEFINITION_MAP.has(value as AppShortcutId));
}

export function getAppShortcutDefinition(id: AppShortcutId): AppShortcutDefinition {
  const def = lookupShortcut(id);
  if (!def) throw new Error(`unknown app shortcut id: ${id}`);
  return def;
}

export function isAppShortcutAvailableOnPlatform(
  id: AppShortcutId,
  platform: string,
  linuxX11 = false,
  osRelease?: string,
): boolean {
  const def = lookupShortcut(id);
  if (!def) return false;
  if (id === 'away-guard' && osRelease !== undefined && !isAwayGuardSupportedPlatform(platform, osRelease)) return false;
  if (platform === 'linux' && def.linuxX11Only && !linuxX11) return false;
  if (!def.platforms) return true;
  return (def.platforms as readonly string[]).includes(platform);
}

export type AppShortcutOverrideValue = AppShortcutCombo | null;
export type AppShortcutOverrides = Partial<Record<AppShortcutId, AppShortcutOverrideValue>>;

export function normalizeAppShortcutCombo(raw: unknown): AppShortcutCombo | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<AppShortcutCombo>;
  if (typeof candidate.code !== 'string' || candidate.code.trim().length === 0) return null;
  if (MODIFIER_CODES.has(candidate.code)) return null;
  return {
    code: candidate.code,
    key: typeof candidate.key === 'string' ? candidate.key : undefined,
    meta: Boolean(candidate.meta),
    ctrl: Boolean(candidate.ctrl),
    alt: Boolean(candidate.alt),
    shift: Boolean(candidate.shift),
  };
}

function collidesWithNonRebindableDefault(
  comboValue: AppShortcutCombo,
  platform: string,
): boolean {
  for (const def of APP_SHORTCUT_DEFINITIONS) {
    if (def.rebindable) continue;
    if (!isAppShortcutAvailableOnPlatform(def.id, platform)) continue;
    if (def.getDefaultCombos(platform).some((c) => appShortcutCombosEqual(c, comboValue))) {
      return true;
    }
  }
  return false;
}

export function appShortcutOverridesOf(file: unknown): unknown {
  if (!file || typeof file !== 'object' || Array.isArray(file)) return undefined;
  return 'overrides' in file || 'version' in file ? (file as { overrides?: unknown }).overrides : file;
}

export function normalizeAppShortcutOverrides(raw: unknown, platform: string): AppShortcutOverrides {
  if (!raw || typeof raw !== 'object') return {};
  const result: AppShortcutOverrides = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isAppShortcutId(key)) continue;
    const def = lookupShortcut(key);
    if (!def || !def.rebindable) continue;
    if (!isAppShortcutAvailableOnPlatform(key, platform, true)) continue;
    if (value === null) {
      result[key] = null;
      continue;
    }
    const normalized = normalizeAppShortcutCombo(value);
    if (!normalized) continue;
    if (collidesWithNonRebindableDefault(normalized, platform)) continue;
    result[key] = normalized;
  }
  return result;
}

function defaultYieldsToUserBindings(def: AppShortcutDefinition, platform: string): boolean {
  return def.yieldsToUserBindings === true || (def.linuxX11Only === true && platform === 'linux');
}

export function isAppShortcutOverrideYieldedToVoice(
  id: AppShortcutId,
  binding: AppShortcutCombo | null | undefined,
  voice: readonly AppShortcutCombo[],
): binding is AppShortcutCombo {
  return id === 'show-main-window' && binding != null && voice.some(combo => appShortcutCombosEqual(combo, binding));
}

export function getEffectiveAppShortcuts(
  overrides: AppShortcutOverrides,
  platform: string,
  yieldToCombos: ReadonlyArray<AppShortcutCombo> = [],
  linuxX11 = false,
  osRelease?: string,
): Map<AppShortcutId, AppShortcutCombo[]> {
  const definitions = shortcutDefinitionsWithOverrides(overrides);
  const overrideEntries: Array<{ id: AppShortcutId; scope: AppShortcutScope; combo: AppShortcutCombo }> = [];
  for (const def of definitions) {
    if (!isAppShortcutAvailableOnPlatform(def.id, platform, linuxX11, osRelease)) continue;
    const override = overrides[def.id];
    if (override) overrideEntries.push({ id: def.id, scope: def.scope, combo: override });
  }
  const result = new Map<AppShortcutId, AppShortcutCombo[]>();
  for (const def of definitions) {
    if (!isAppShortcutAvailableOnPlatform(def.id, platform, linuxX11, osRelease)) continue;
    const override = overrides[def.id];
    if (override === null) {
      result.set(def.id, []);
      continue;
    }
    if (override) {
      if (isAppShortcutOverrideYieldedToVoice(def.id, override, yieldToCombos)) {
        result.set(def.id, []);
        continue;
      }
      const shadowed =
        def.linuxX11Only === true &&
        platform === 'linux' &&
        overrideEntries.some(
          (o) =>
            o.id !== def.id &&
            appShortcutScopesOverlap(def.scope, o.scope) &&
            appShortcutCombosEqual(o.combo, override),
        );
      result.set(def.id, shadowed ? [] : [override]);
      continue;
    }
    let combos = def.getDefaultCombos(platform);
    if (defaultYieldsToUserBindings(def, platform)) {
      combos = combos.filter(
        (c) =>
          !overrideEntries.some(
            (o) => appShortcutScopesOverlap(def.scope, o.scope) && appShortcutCombosEqual(o.combo, c),
          ) && !yieldToCombos.some((y) => appShortcutCombosEqual(y, c)),
      );
    }
    result.set(def.id, combos);
  }
  return result;
}

interface PressedKeyState {
  code: string;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

function matchesNormalized(pressed: PressedKeyState, comboValue: AppShortcutCombo): boolean {
  return (
    pressed.code === comboValue.code &&
    pressed.meta === comboValue.meta &&
    pressed.ctrl === comboValue.ctrl &&
    pressed.alt === comboValue.alt &&
    pressed.shift === comboValue.shift
  );
}

export function matchesKeyboardEvent(
  event: { code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean },
  comboValue: AppShortcutCombo,
): boolean {
  return matchesNormalized(
    {
      code: event.code,
      meta: event.metaKey,
      ctrl: event.ctrlKey,
      alt: event.altKey,
      shift: event.shiftKey,
    },
    comboValue,
  );
}

export function matchesElectronInput(
  input: { code: string; meta: boolean; control: boolean; alt: boolean; shift: boolean },
  comboValue: AppShortcutCombo,
): boolean {
  return matchesNormalized(
    {
      code: input.code,
      meta: input.meta,
      ctrl: input.control,
      alt: input.alt,
      shift: input.shift,
    },
    comboValue,
  );
}

export function matchesAnyCombo<E>(
  event: E,
  combos: AppShortcutCombo[] | undefined,
  matcher: (event: E, comboValue: AppShortcutCombo) => boolean,
): boolean {
  if (!combos || combos.length === 0) return false;
  return combos.some((c) => matcher(event, c));
}

const ACCELERATOR_KEY_BY_CODE: Record<string, string> = {
  Comma: ',',
  Period: '.',
  Semicolon: ';',
  Quote: "'",
  Slash: '/',
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  Space: 'Space',
  Tab: 'Tab',
  Enter: 'Enter',
  Escape: 'Esc',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
};

export function comboToElectronAccelerator(
  comboValue: AppShortcutCombo,
  platform: string,
): string | null {
  const keyPart = acceleratorKeyForCode(comboValue.code);
  if (!keyPart) return null;
  const parts: string[] = [];
  if (comboValue.ctrl) parts.push('Ctrl');
  if (comboValue.alt) parts.push('Alt');
  if (comboValue.shift) parts.push('Shift');
  if (comboValue.meta) parts.push(platform === 'darwin' ? 'Command' : 'Super');
  parts.push(keyPart);
  return parts.join('+');
}

function acceleratorKeyForCode(code: string): string | null {
  const letter = code.match(/^Key([A-Z])$/)?.[1];
  if (letter) return letter;
  const digit = code.match(/^Digit([0-9])$/)?.[1];
  if (digit) return digit;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  return ACCELERATOR_KEY_BY_CODE[code] ?? null;
}

const DISPLAY_KEY_LABELS: Record<string, string> = {
  Comma: ',',
  Period: '.',
  Semicolon: ';',
  Quote: "'",
  Slash: '/',
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  Space: 'Space',
  Tab: 'Tab',
  Enter: 'Enter',
  Escape: 'Esc',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  NumpadAdd: 'Num +',
  NumpadSubtract: 'Num -',
  Numpad0: 'Num 0',
};

export interface ShortcutKeyToken {
  label: string;
  isSymbol: boolean;
}

export type AppShortcutModifiers = Pick<AppShortcutCombo, 'ctrl' | 'alt' | 'shift' | 'meta'>;

const SYMBOL_KEY_LABELS = new Set(['⌃', '⌥', '⇧', '⌘', '⌫', '↑', '↓', '←', '→']);

export function tokenizeAppShortcutModifiers(
  modifiers: AppShortcutModifiers,
  platform: string,
): ShortcutKeyToken[] {
  const isMac = platform === 'darwin';
  const defs: ReadonlyArray<[boolean, string]> = isMac
    ? [
        [modifiers.ctrl, '⌃'],
        [modifiers.alt, '⌥'],
        [modifiers.shift, '⇧'],
        [modifiers.meta, '⌘'],
      ]
    : [
        [modifiers.ctrl, 'Ctrl'],
        [modifiers.alt, 'Alt'],
        [modifiers.shift, 'Shift'],
        [modifiers.meta, 'Meta'],
      ];
  return defs.filter(([active]) => active).map(([, label]) => ({ label, isSymbol: isMac }));
}

export function tokenizeAppShortcutCombo(
  comboValue: AppShortcutCombo,
  platform: string,
): ShortcutKeyToken[] {
  const keyLabel = displayKeyForCode(comboValue.code, comboValue.key, platform);
  return [
    ...tokenizeAppShortcutModifiers(comboValue, platform),
    { label: keyLabel, isSymbol: SYMBOL_KEY_LABELS.has(keyLabel) },
  ];
}

export function formatAppShortcutCombo(comboValue: AppShortcutCombo, platform: string): string {
  const labels = tokenizeAppShortcutCombo(comboValue, platform).map((token) => token.label);
  return platform === 'darwin' ? labels.join('') : labels.join('+');
}

const CODE_SEARCH_ALIASES: Record<string, readonly string[]> = {
  Period: ['dot'],
  Backquote: ['backtick'],
  Equal: ['+', 'plus'],
  Enter: ['return'],
  Escape: ['esc'],
  Backspace: ['delete'],
  Delete: ['del'],
  ArrowUp: ['up'],
  ArrowDown: ['down'],
  ArrowLeft: ['left'],
  ArrowRight: ['right'],
  PageUp: ['pgup'],
  PageDown: ['pgdn'],
  NumpadAdd: ['num+', '+'],
  NumpadSubtract: ['num-', '-'],
  Numpad0: ['num0', '0'],
};

const MODIFIER_QUERY_ALIAS_MAP: ReadonlyMap<string, keyof AppShortcutModifiers> = new Map([
  ['cmd', 'meta'],
  ['command', 'meta'],
  ['meta', 'meta'],
  ['super', 'meta'],
  ['win', 'meta'],
  ['⌘', 'meta'],
  ['ctrl', 'ctrl'],
  ['control', 'ctrl'],
  ['⌃', 'ctrl'],
  ['alt', 'alt'],
  ['opt', 'alt'],
  ['option', 'alt'],
  ['⌥', 'alt'],
  ['shift', 'shift'],
  ['⇧', 'shift'],
]);

const MAC_MODIFIER_GLYPH_CHARS = new Set(['⌃', '⌥', '⇧', '⌘']);

function parseShortcutQueryTokens(rawQuery: string): string[] {
  const normalized = rawQuery.trim().toLowerCase();
  if (!normalized) return [];
  const rawSegs = normalized.split(/\s+/).filter(Boolean);
  const tokens: string[] = [];

  for (let i = 0; i < rawSegs.length; i += 1) {
    let seg = rawSegs[i];
    if (
      seg === '+' &&
      i > 0 &&
      i < rawSegs.length - 1 &&
      MODIFIER_QUERY_ALIAS_MAP.has(rawSegs[i - 1])
    ) {
      continue;
    }
    while (seg.length > 0 && MAC_MODIFIER_GLYPH_CHARS.has(seg[0])) {
      tokens.push(seg[0]);
      seg = seg.slice(1);
    }
    while (seg.length > 1) {
      const plusIdx = seg.indexOf('+');
      if (plusIdx <= 0) break;
      const prefix = seg.slice(0, plusIdx);
      if (!MODIFIER_QUERY_ALIAS_MAP.has(prefix)) break;
      tokens.push(prefix);
      seg = seg.slice(plusIdx + 1);
    }
    if (seg) tokens.push(seg);
  }
  return tokens;
}

function getComboKeySearchTokens(comboValue: AppShortcutCombo, platform: string): Set<string> {
  const tokens = new Set<string>();
  tokens.add(displayKeyForCode(comboValue.code, comboValue.key, platform).toLowerCase());
  if (!/^(?:Key|Digit)/.test(comboValue.code)) {
    tokens.add(comboValue.code.toLowerCase());
  }
  if (comboValue.key && comboValue.key.length === 1 && comboValue.key !== ' ') {
    tokens.add(comboValue.key.toLowerCase());
  }
  const aliases = CODE_SEARCH_ALIASES[comboValue.code];
  if (aliases) {
    for (const alias of aliases) tokens.add(alias);
  }
  return tokens;
}

export function matchesAppShortcutComboQuery(
  comboValue: AppShortcutCombo,
  query: string,
  platform: string,
): boolean {
  const tokens = parseShortcutQueryTokens(query);
  if (tokens.length === 0) return false;

  const requiredMods = new Set<keyof AppShortcutModifiers>();
  const keyTerms: string[] = [];
  for (const token of tokens) {
    const mod = MODIFIER_QUERY_ALIAS_MAP.get(token);
    if (mod) requiredMods.add(mod);
    else keyTerms.push(token);
  }

  for (const mod of requiredMods) {
    if (!comboValue[mod]) return false;
  }
  if (keyTerms.length === 0) return requiredMods.size > 0;

  const keyTokens = getComboKeySearchTokens(comboValue, platform);
  return keyTerms.every((term) => {
    if (term.length === 1) return keyTokens.has(term);
    for (const candidate of keyTokens) {
      if (candidate === term || candidate.startsWith(term)) return true;
    }
    return false;
  });
}

export function matchesAppShortcutSearch(
  query: string,
  textHaystack: string,
  combos: readonly AppShortcutCombo[],
  platform: string,
): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  const terms = normalized.split(/\s+/).filter(Boolean);
  const lowerText = textHaystack.toLowerCase();
  if (terms.every((term) => lowerText.includes(term))) return true;
  return combos.some((comboValue) => matchesAppShortcutComboQuery(comboValue, normalized, platform));
}

function displayKeyForCode(code: string, key?: string, platform?: string): string {
  if (code === 'Backspace' && platform === 'darwin') return '⌫';
  const explicit = DISPLAY_KEY_LABELS[code];
  if (explicit) return explicit;
  const letter = code.match(/^Key([A-Z])$/)?.[1];
  if (letter) return letter;
  const digit = code.match(/^Digit([0-9])$/)?.[1];
  if (digit) return digit;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  if (key && key.length === 1 && key !== ' ') return key.toUpperCase();
  return key || code;
}

const MODIFIER_CODES = new Set([
  'AltLeft',
  'AltRight',
  'ControlLeft',
  'ControlRight',
  'MetaLeft',
  'MetaRight',
  'ShiftLeft',
  'ShiftRight',
  'Fn',
  'FnLock',
  'CapsLock',
]);

export function isAppShortcutModifierCode(code: string): boolean {
  return MODIFIER_CODES.has(code);
}

export function createAppShortcutComboFromEvent(event: {
  code: string;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): AppShortcutCombo | null {
  if (!event.code || MODIFIER_CODES.has(event.code)) return null;
  return {
    code: event.code,
    key: event.key,
    meta: event.metaKey,
    ctrl: event.ctrlKey,
    alt: event.altKey,
    shift: event.shiftKey,
  };
}

const SHIFT_ONLY_ALLOWED_CODES = /^(Tab|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|F([1-9]|1[0-9]|2[0-4]))$/;

export function isAppShortcutComboBindable(comboValue: AppShortcutCombo): boolean {
  if (comboValue.meta || comboValue.ctrl || comboValue.alt) return true;
  if (comboValue.shift) return SHIFT_ONLY_ALLOWED_CODES.test(comboValue.code);
  return /^F([1-9]|1[0-9]|2[0-4])$/.test(comboValue.code);
}

const GLOBAL_EDITING_CODES = new Set(['KeyA', 'KeyC', 'KeyV', 'KeyX', 'KeyY', 'KeyZ']);

export function isGlobalAppShortcutComboUsable(
  comboValue: AppShortcutCombo,
  platform: string,
): boolean {
  if (comboToElectronAccelerator(comboValue, platform) === null) return false;
  const editingModifier = platform === 'darwin' ? comboValue.meta : comboValue.ctrl;
  const otherModifiers =
    platform === 'darwin'
      ? comboValue.ctrl || comboValue.alt || comboValue.shift
      : comboValue.meta || comboValue.alt || comboValue.shift;
  return !(editingModifier && !otherModifiers && GLOBAL_EDITING_CODES.has(comboValue.code));
}

export function voiceInputShortcutToAppShortcutCombo(
  shortcut: VoiceInputShortcut,
): AppShortcutCombo | null {
  if (shortcut.trigger === 'modifier' || shortcut.modifiers.fn) return null;
  return {
    code: shortcut.code,
    key: shortcut.key,
    meta: shortcut.modifiers.meta,
    ctrl: shortcut.modifiers.ctrl,
    alt: shortcut.modifiers.alt,
    shift: shortcut.modifiers.shift,
  };
}

export function findVoiceInputOverrideConflict(shortcut: VoiceInputShortcut, overrides: AppShortcutOverrides): AppShortcutId | null {
  const combo = voiceInputShortcutToAppShortcutCombo(shortcut);
  if (!combo) return null;
  for (const def of shortcutDefinitionsWithOverrides(overrides)) {
    const binding = overrides[def.id];
    if (binding && appShortcutCombosEqual(binding, combo)) return def.id;
  }
  return null;
}

export function appShortcutCombosEqual(a: AppShortcutCombo, b: AppShortcutCombo): boolean {
  return (
    a.code === b.code &&
    a.meta === b.meta &&
    a.ctrl === b.ctrl &&
    a.alt === b.alt &&
    a.shift === b.shift
  );
}

const OVERLAPPING_SCOPE_PAIRS = new Set(['browser:workdir-doc', 'composer:workdir-doc']);

export function appShortcutScopesOverlap(a: AppShortcutScope, b: AppShortcutScope): boolean {
  if (a === 'app' || b === 'app' || a === 'global' || b === 'global' || a === b) return true;
  const pair = [a, b].sort().join(':');
  return OVERLAPPING_SCOPE_PAIRS.has(pair);
}

function matchesRetainedSessionOverride(
  def: AppShortcutDefinition,
  overrides: AppShortcutOverrides,
  platform: string,
  linuxX11: boolean,
  comboValue: AppShortcutCombo,
  osRelease?: string,
): boolean {
  const retained = overrides[def.id];
  return Boolean(
    retained &&
      !isAppShortcutAvailableOnPlatform(def.id, platform, linuxX11, osRelease) &&
      isAppShortcutAvailableOnPlatform(def.id, platform, true) &&
      appShortcutCombosEqual(retained, comboValue),
  );
}

export function findAppShortcutConflict(
  id: AppShortcutId,
  comboValue: AppShortcutCombo,
  overrides: AppShortcutOverrides,
  platform: string,
  linuxX11 = false,
  osRelease?: string,
): AppShortcutId | null {
  const selfDef = lookupShortcut(id);
  if (!selfDef) return null;
  const effective = getEffectiveAppShortcuts(overrides, platform, [], linuxX11, osRelease);
  for (const def of shortcutDefinitionsWithOverrides(overrides)) {
    if (def.id === id) continue;
    if (!appShortcutScopesOverlap(selfDef.scope, def.scope)) continue;
    if (def.yieldsToUserBindings && overrides[def.id] === undefined) continue;
    const combos = effective.get(def.id);
    if (combos?.some((c) => appShortcutCombosEqual(c, comboValue))) return def.id;
    if (matchesRetainedSessionOverride(def, overrides, platform, linuxX11, comboValue, osRelease)) return def.id;
  }
  return null;
}

export function findInteractiveAppShortcutConflict(
  id: AppShortcutId,
  comboValue: AppShortcutCombo,
  overrides: AppShortcutOverrides,
  platform: string,
  yieldToCombos: ReadonlyArray<AppShortcutCombo> = [],
  linuxX11 = false,
  osRelease?: string,
): AppShortcutId | null {
  const selfDef = lookupShortcut(id);
  if (!selfDef) return null;
  const effective = getEffectiveAppShortcuts(overrides, platform, yieldToCombos, linuxX11, osRelease);
  for (const def of shortcutDefinitionsWithOverrides(overrides)) {
    if (def.id === id) continue;
    if (!appShortcutScopesOverlap(selfDef.scope, def.scope)) continue;
    const combos = effective.get(def.id);
    if (combos?.some((c) => appShortcutCombosEqual(c, comboValue))) return def.id;
    if (matchesRetainedSessionOverride(def, overrides, platform, linuxX11, comboValue, osRelease)) return def.id;
  }
  return null;
}

export type YieldedAppShortcutReason =
  | { kind: 'shortcut'; ownerId: AppShortcutId }
  | { kind: 'voice' };

export function findYieldedAppShortcutReason(
  id: AppShortcutId,
  overrides: AppShortcutOverrides,
  platform: string,
  yieldToCombos: ReadonlyArray<AppShortcutCombo> = [],
  linuxX11 = false,
  osRelease?: string,
): YieldedAppShortcutReason | null {
  const def = lookupShortcut(id);
  if (!def || !isAppShortcutAvailableOnPlatform(id, platform, linuxX11, osRelease)) return null;
  const override = overrides[id];
  if (override !== undefined) {
    return isAppShortcutOverrideYieldedToVoice(id, override, yieldToCombos)
      ? { kind: 'voice' }
      : null;
  }
  if (!defaultYieldsToUserBindings(def, platform)) return null;
  const defaults = def.getDefaultCombos(platform);
  if (defaults.length === 0) return null;
  const effective = getEffectiveAppShortcuts(overrides, platform, yieldToCombos, linuxX11, osRelease).get(id) ?? [];
  if (effective.length > 0) return null;
  for (const c of defaults) {
    for (const other of shortcutDefinitionsWithOverrides(overrides)) {
      if (other.id === id) continue;
      if (!isAppShortcutAvailableOnPlatform(other.id, platform, linuxX11, osRelease)) continue;
      const otherOverride = overrides[other.id];
      if (
        otherOverride &&
        appShortcutScopesOverlap(def.scope, other.scope) &&
        appShortcutCombosEqual(otherOverride, c)
      ) {
        return { kind: 'shortcut', ownerId: other.id };
      }
    }
    if (yieldToCombos.some((y) => appShortcutCombosEqual(y, c))) {
      return { kind: 'voice' };
    }
  }
  return null;
}
