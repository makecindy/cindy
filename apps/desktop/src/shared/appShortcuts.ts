/**
 * 应用级快捷键 registry —— 全部应用级快捷键的单一事实来源。
 *
 * 与 applicationMenuCommands.ts 并列且职责分离: commands 描述「菜单点击派发
 * 什么指令」, 本文件描述「什么按键组合触发什么动作」。两者在消费端 (菜单
 * click / renderer handler) 衔接, 互不合并。
 *
 * 纯常量 + 纯函数, 零 Electron / DOM 依赖 (platform 一律作参数传入),
 * main / preload / renderer 三端可 import。内部规范表示以 KeyboardEvent.code
 * 为基准 (物理键位, 布局无关, 与 voice-input 快捷键体系一致); Electron
 * accelerator 字符串与 before-input-event Input 均通过本文件的转换/匹配函数
 * 与该表示互通, 保证双端判定不漂移。
 *
 * 用户 override 只存差异 (见 main/app-shortcuts/AppShortcutStore), 默认值由
 * 本 registry 随版本演进; getEffectiveAppShortcuts 负责合并。
 */

import type { VoiceInputShortcut } from './voiceInputData';

/** 规范化组合键: code 为 W3C KeyboardEvent.code, key 仅供显示兜底不参与匹配。 */
export interface AppShortcutCombo {
  code: string;
  key?: string;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

/**
 * 冲突检测域: app 与一切重叠; workdir-doc 与 browser / composer 也重叠, 因为
 * 文件预览可同屏挂载右侧浏览器和 chat rail, 且在 window capture 阶段消费快捷键。
 * global = 系统级全局快捷键 (main 用 globalShortcut 注册, Cindy 不在前台也生效),
 * Cindy 在前台时同样先于应用内监听截走按键, 因此与一切重叠。
 * 仅用于改绑冲突判定, 不做展示分组。
 */
export type AppShortcutScope = 'app' | 'workdir-doc' | 'browser' | 'composer' | 'global';

/** 设置页与速查表的展示分组（不影响冲突检测域 scope）。 */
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

/**
 * 侧边栏对话切换槽位: mod+1..9 跳转到侧边栏第 N 个可见对话(含置顶区, 按渲染
 * 顺序, 与 getVisibleSidebarSessionIds 同一口径)。逐 id 注册以完整复用改绑 /
 * 冲突检测 / accelerator 转换体系; 消费端与按住修饰键浮现的序号徽标见
 * renderer CCAgentSidebarUpper。数组序 = 槽位序 (index 0 ↔ 数字键 1)。
 */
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
  /** 设置页与速查表分组。 */
  group: AppShortcutGroup;
  /** i18n key: settings.shortcuts.items.<id>.label */
  labelKey: string;
  /** i18n key: settings.shortcuts.items.<id>.description (设置页条目说明) */
  descriptionKey: string;
  rebindable: boolean;
  /** true = 不在设置页快捷键列表展示 (仍正常生效, 如 ⌘, 打开设置)。 */
  hiddenInSettings?: boolean;
  /**
   * true = 本条目的默认组合对用户既有绑定让位: 与其它 id 的 override 或
   * registry 之外体系的用户键位 (yieldToCombos) 撞键时, 默认组合被压制
   * (该槽位等效无绑定), 写入侧 findAppShortcutConflict 也不把它算作占用。
   * 只用于「批量占键的次要便捷槽位」(switch-session-*): 它们隐藏在设置页
   * 之外, 用户看不到也解不开, 不让位就会一次按键双动作。save-file / ⌘, 等
   * 惯例键虽也 hiddenInSettings 但**不得**设本字段 —— 否则用户把别的键改绑
   * 到 ⌘S 会被放行并静默丢失保存快捷键。
   */
  yieldsToUserBindings?: boolean;
  /**
   * true = darwin 上唯一触发路径是应用菜单 accelerator (无 renderer /
   * before-input-event fallback)。改绑时必须能转换为 Electron accelerator
   * (comboToElectronAccelerator 非 null), 否则 UI 显示已绑定但按键永不生效
   * —— store 与设置页双端都按此校验拦截。
   */
  menuBacked?: boolean;
  /** 缺省 = 全平台可用。 */
  platforms?: ReadonlyArray<'darwin' | 'win32' | 'linux'>;
  /** On Linux this shortcut requires a native X11 session. */
  linuxX11Only?: boolean;
  /**
   * 平台默认组合, 支持多默认 (如 reload = mod+R 与 F5)。用户 override 时以
   * 单个 combo 整体替换整个默认列表。
   */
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

/** darwin 上 mod = ⌘, 其它平台 mod = Ctrl。 */
function modCombo(code: string, platform: string, extra: ComboModifiers = {}): AppShortcutCombo {
  return platform === 'darwin'
    ? combo(code, { ...extra, meta: true })
    : combo(code, { ...extra, ctrl: true });
}

// 数组顺序即各分组内的默认展示顺序。所有新增带默认组合的条目一律设
// yieldsToUserBindings: true, 确保老用户已有改绑（含框选截图与语音输入）始终胜出。
export const APP_SHORTCUT_DEFINITIONS: ReadonlyArray<AppShortcutDefinition<BuiltInShortcutId>> = [
  // ── 全局与导航 (navigation) ─────────────────────────────────────────────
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
  // 任务浏览栈的前进/后退: 与浏览器同一惯例 (⌘[ / ⌘]), 在 ChromeActions
  // 的左上按钮簇里消费。raw 按键在 macOS 上不会被系统菜单吃掉
  // (keyboardReserved 不含 Bracket*), webview 内的 ⌘[ 留给浏览器自己的后退。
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
  // ⌘, 打开设置是 macOS 系统惯例, 保持 hiddenInSettings 兼容旧契约, 新设置页直接可展示改绑。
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
    getDefaultCombos: (platform) => platform === 'win32' || platform === 'darwin'
      ? [modCombo('KeyC', platform, { alt: true })]
      : [],
  },
  // 全局框选截图: 保持既有键位与行为不动；Linux 仅在原生 X11 会话开放, 默认键与 Windows
  // 相同 (Alt+Shift+A): GNOME / 常见 IM 的 Linux 版不占用; Ctrl+Shift+A 被 Chrome 标签搜索、
  // Firefox 附加组件、GNOME 终端全选、JetBrains Find Action、VS Code 块注释占用, 不宜全局注册。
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

  // ── 任务管理 (task) ────────────────────────────────────────────────────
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

  // ── 对话与输入框 (composer) ────────────────────────────────────────────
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
    // MainLayout listens at window scope for the following composer commands.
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

  // ── 工作区与面板 (workspace) ───────────────────────────────────────────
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
  // ⌘W / Ctrl+W 是系统级惯例键 (keyboardReserved 保留组合), 保持不可改绑,
  // 新设置页只读透明展示其焦点分层逻辑。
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
  // 缩放三键: macOS 由系统菜单 role (resetZoom/zoomIn/zoomOut) 承担, 仅
  // win/linux 走 renderer 监听。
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

  // ── 文档编辑与查找 (document) ──────────────────────────────────────────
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
  // 保存是文档编辑的通用惯例键 (⌘S), 保持 hiddenInSettings 兼容旧契约, 新设置页直接可展示改绑。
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

  // ── 内置浏览器 (browser) ───────────────────────────────────────────────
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

  // 对话切换 9 槽位 (见 SWITCH_SESSION_SHORTCUT_IDS 注释)。保持 hiddenInSettings
  // 避免设置搜索刷屏，在设置页「全局与导航」组内以可展开子组供用户逐槽改绑。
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
): boolean {
  const def = lookupShortcut(id);
  if (!def) return false;
  if (platform === 'linux' && def.linuxX11Only && !linuxX11) return false;
  if (!def.platforms) return true;
  return (def.platforms as readonly string[]).includes(platform);
}

/** 用户 override 集合: 只含用户显式改过的 id。 */
/**
 * 用户 override 值: combo = 改绑到新组合; null = 删除绑定 (该快捷键禁用,
 * 生效组合为空列表, 所有消费端自然不匹配)。
 */
export type AppShortcutOverrideValue = AppShortcutCombo | null;
export type AppShortcutOverrides = Partial<Record<AppShortcutId, AppShortcutOverrideValue>>;

/** 校验并规整单个 combo; 结构非法返回 null。 */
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

/**
 * 非可改绑快捷键的默认组合是"代码保留键" (如 close-tab-or-window 的 mod+W)。
 * 历史版本存下的 override 可能与之撞键 —— 该保留键引入前, 用户把 toggle-sidebar /
 * open-terminal / browser-* 等改绑到同一组合是合法写入, 而冲突只在新写入时校验,
 * load 不重查。撞键的存量 override 必须在归一化时丢弃 (该 id 自愈回默认值),
 * 否则消费端各自独立的监听 (renderer useAppShortcut / guest before-input-event)
 * 会让旧动作与保留键动作并发触发。
 */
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

/**
 * 规整 override 集合: 丢弃未知 id、不可改绑 id、当前平台不可用 id、非法
 * combo、与不可改绑快捷键默认组合撞键的存量 combo。null 值 (删除绑定) 原样
 * 保留。版本升级删除某 id 后, 存量 override 在 load 时自动自愈。
 */
export function normalizeAppShortcutOverrides(raw: unknown, platform: string): AppShortcutOverrides {
  if (!raw || typeof raw !== 'object') return {};
  const result: AppShortcutOverrides = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isAppShortcutId(key)) continue;
    const def = lookupShortcut(key);
    if (!def || !def.rebindable) continue;
    // Keep X11 overrides when the same profile is opened on Wayland.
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

/**
 * 默认值 + override 合并出每个 id 的生效组合列表。override 为单 combo 时
 * 整体替换默认列表; null (删除绑定) → 空列表; 平台不可用的 id 不出现在
 * 结果里 (消费端对 undefined / 空列表自动不挂监听)。
 *
 * yieldsToUserBindings 条目的默认组合对用户既有绑定让位: 冲突只在写入时
 * 校验, 历史版本合法写下的绑定可能与后续版本新增的批量默认撞键 (如
 * switch-session-* 一次性占入 mod+1..9)。这些槽位不在设置页出现, 用户
 * 看不到占用者也无法解绑, 若不让位则一次按键触发两个动作。让位后该槽位
 * 等效无绑定 (消费端与序号徽标端对空组合天然兼容); 其余条目 —— 包括
 * save-file / open-settings 等同样 hiddenInSettings 的惯例键 —— 不让位,
 * 维持既有行为 (见 yieldsToUserBindings 字段注释)。让位对象有两类:
 * 1. 本 registry 内其它 id 的用户 override (overrides 参数);
 * 2. registry 之外体系的用户键位 (yieldToCombos 参数, 如语音输入的键盘
 *    快捷键) —— 由知道该体系的消费端传入; 无此类消费的调用点 (如 main 的
 *    菜单 accelerator, 这些隐藏槽位本就不进菜单) 不传即可, 行为不变。
 */
/**
 * Defaults that give way to bindings users already made. Besides the hidden
 * batch slots (yieldsToUserBindings), a linuxX11Only default is new on Linux:
 * users could legally bind the same keys there before it existed (or while on
 * Wayland), and a new default must not take a global key away from them. New
 * writes still treat it as occupied, so findAppShortcutConflict stays strict.
 */
function defaultYieldsToUserBindings(def: AppShortcutDefinition, platform: string): boolean {
  return def.yieldsToUserBindings === true || (def.linuxX11Only === true && platform === 'linux');
}

export function getEffectiveAppShortcuts(
  overrides: AppShortcutOverrides,
  platform: string,
  yieldToCombos: ReadonlyArray<AppShortcutCombo> = [],
  linuxX11 = false,
): Map<AppShortcutId, AppShortcutCombo[]> {
  const definitions = shortcutDefinitionsWithOverrides(overrides);
  const overrideEntries: Array<{ id: AppShortcutId; scope: AppShortcutScope; combo: AppShortcutCombo }> = [];
  for (const def of definitions) {
    if (!isAppShortcutAvailableOnPlatform(def.id, platform, linuxX11)) continue;
    const override = overrides[def.id];
    if (override) overrideEntries.push({ id: def.id, scope: def.scope, combo: override });
  }
  const result = new Map<AppShortcutId, AppShortcutCombo[]>();
  for (const def of definitions) {
    if (!isAppShortcutAvailableOnPlatform(def.id, platform, linuxX11)) continue;
    const override = overrides[def.id];
    if (override === null) {
      result.set(def.id, []);
      continue;
    }
    if (override) {
      // A linuxX11Only key saved on X11 is invisible to writes made on Wayland
      // by older builds. If another id now holds the same keys, that binding is
      // the newer choice: never let one key press trigger both.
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

// ---------------------------------------------------------------------------
// 匹配
// ---------------------------------------------------------------------------

interface PressedKeyState {
  code: string;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

/** 双端共用的核心判定 —— renderer / main 两个入口都摊平到这里, 物理上不会漂移。 */
function matchesNormalized(pressed: PressedKeyState, comboValue: AppShortcutCombo): boolean {
  return (
    pressed.code === comboValue.code &&
    pressed.meta === comboValue.meta &&
    pressed.ctrl === comboValue.ctrl &&
    pressed.alt === comboValue.alt &&
    pressed.shift === comboValue.shift
  );
}

/** renderer KeyboardEvent 形态匹配 (结构化参数, 不依赖 DOM 类型)。 */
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

/** main 进程 before-input-event Input 形态匹配。 */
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

// ---------------------------------------------------------------------------
// Electron accelerator 转换
// ---------------------------------------------------------------------------

/** code → Electron accelerator key 部分的显式映射 (仅可安全映射的键)。 */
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

/**
 * combo → Electron accelerator 字符串。无法映射的 code 返回 null: 该组合的
 * 菜单项静默降级为无 accelerator (点击仍可用), 实际按键由匹配路径生效。
 */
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

// ---------------------------------------------------------------------------
// 显示格式化
// ---------------------------------------------------------------------------

/** code → 人类可读键名 (显示用)。 */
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

/** 修饰键逐键拆分: 供完整组合键与录制态实时修饰键回显共享单一事实来源。 */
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

/** 拆分为逐键渲染单元: 供独立物理键帽组件和纯文本格式化共享单一事实来源。 */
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

/**
 * 跨平台显示格式化: mac 用 ⌃⌥⇧⌘ 无分隔符 (Apple 惯例顺序), 其它平台
 * Ctrl+Alt+Shift+Meta+Key。与 RolePillDropdown 既有的 '⌘N' / 'Ctrl+N' 呈现一致。
 */
export function formatAppShortcutCombo(comboValue: AppShortcutCombo, platform: string): string {
  const labels = tokenizeAppShortcutCombo(comboValue, platform).map((token) => token.label);
  return platform === 'darwin' ? labels.join('') : labels.join('+');
}

/** 非显式 code 名的额外检索别名（供按键查询按词元匹配，不与修饰键别名混拼）。 */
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
    // 保留独立的 "+" 按键查询（如 "cmd +" / "ctrl + +"），仅剥离位于修饰键与后续键之间的 "+" 连接符。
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
  // KeyX / DigitN 的前缀 "key" 含字母 k，不纳入键名集合，避免污染字母检索。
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

/**
 * 判断单个快捷键组合是否命中按键检索（修饰键与主键分别匹配，避免 "cmd m" 因
 * 修饰键别名 "command/meta" 含字母 m 而误中其它 ⌘ 快捷键）。
 */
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

/**
 * 统一快捷键搜索判定：要么所有词元命中名称/说明/ID 文本，要么命中任一绑定组合的按键检索。
 * 两者独立判定，避免 "cmd m" 在修饰键命中组合的同时用字母 "m" 误中命令 ID。
 */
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

// ---------------------------------------------------------------------------
// 录制与合法性
// ---------------------------------------------------------------------------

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

/** 设置页录制用: 纯修饰键事件返回 null (等用户按出主键)。 */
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

/** Shift 单修饰时允许的非打印键 (Shift+字母/数字是正常输入, 不许占用)。 */
const SHIFT_ONLY_ALLOWED_CODES = /^(Tab|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|F([1-9]|1[0-9]|2[0-4]))$/;

/**
 * 裸键限制: 无修饰键仅允许 F1-F24; 仅 Shift 时只允许非打印键 (如 Shift+Tab);
 * 含 meta/ctrl/alt 任意一个即合法。
 */
export function isAppShortcutComboBindable(comboValue: AppShortcutCombo): boolean {
  if (comboValue.meta || comboValue.ctrl || comboValue.alt) return true;
  if (comboValue.shift) return SHIFT_ONLY_ALLOWED_CODES.test(comboValue.code);
  return /^F([1-9]|1[0-9]|2[0-4])$/.test(comboValue.code);
}

/** 单修饰 (mac ⌘ / 其它 Ctrl) + 这些键是所有应用的编辑惯例键, 全局占用会让别的应用失灵。 */
const GLOBAL_EDITING_CODES = new Set(['KeyA', 'KeyC', 'KeyV', 'KeyX', 'KeyY', 'KeyZ']);

/**
 * global scope 条目的额外约束: 必须能表达为 Electron accelerator (globalShortcut
 * 只认 accelerator, 表达不了 = 绑定了也永远不触发), 且不得占用编辑惯例键 ——
 * 全局快捷键会在所有应用里截走按键。系统保留键另由 keyboardReserved 判定。
 */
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

/** Only keyboard shortcuts without Fn can collide with app shortcut listeners. */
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

/** 冲突检测域判定: app / global 与一切重叠; workdir-doc 与 browser / composer 同屏重叠。 */
export function appShortcutScopesOverlap(a: AppShortcutScope, b: AppShortcutScope): boolean {
  if (a === 'app' || b === 'app' || a === 'global' || b === 'global' || a === b) return true;
  const pair = [a, b].sort().join(':');
  return OVERLAPPING_SCOPE_PAIRS.has(pair);
}

/**
 * A custom key kept for a session type that is not active now (an X11-only
 * shortcut while on Wayland) still owns its keys: it becomes active again when
 * the user returns to X11. Its default does not, so it may yield.
 */
function matchesRetainedSessionOverride(
  def: AppShortcutDefinition,
  overrides: AppShortcutOverrides,
  platform: string,
  linuxX11: boolean,
  comboValue: AppShortcutCombo,
): boolean {
  const retained = overrides[def.id];
  return Boolean(
    retained &&
      !isAppShortcutAvailableOnPlatform(def.id, platform, linuxX11) &&
      isAppShortcutAvailableOnPlatform(def.id, platform, true) &&
      appShortcutCombosEqual(retained, comboValue),
  );
}

/**
 * 跨 id 冲突检测: 给 id 绑 comboValue 时, 是否与其它 id 在重叠 scope 域内的
 * 生效组合 (默认 + overrides 合并后) 撞键。返回占用者 id, 无冲突返回 null。
 * renderer 设置页预检与 main store 写入兜底共用本函数, 校验口径不漂移。
 */
export function findAppShortcutConflict(
  id: AppShortcutId,
  comboValue: AppShortcutCombo,
  overrides: AppShortcutOverrides,
  platform: string,
  linuxX11 = false,
): AppShortcutId | null {
  const selfDef = lookupShortcut(id);
  if (!selfDef) return null;
  const effective = getEffectiveAppShortcuts(overrides, platform, [], linuxX11);
  for (const def of shortcutDefinitionsWithOverrides(overrides)) {
    if (def.id === id) continue;
    if (!appShortcutScopesOverlap(selfDef.scope, def.scope)) continue;
    // 未被 override 的让位槽位默认不构成占用: 用户显式改绑获胜 ——
    // getEffectiveAppShortcuts 会让该槽位的默认让位。否则用户想绑这些
    // 组合时会被一个设置页里看不到、也无法解绑的条目永久卡死。范围严格
    // 限定 yieldsToUserBindings, 不含 save-file 等惯例隐藏键 (那些仍占用,
    // 新绑定照常报冲突)。
    if (def.yieldsToUserBindings && overrides[def.id] === undefined) continue;
    const combos = effective.get(def.id);
    if (combos?.some((c) => appShortcutCombosEqual(c, comboValue))) return def.id;
    if (matchesRetainedSessionOverride(def, overrides, platform, linuxX11, comboValue)) return def.id;
  }
  return null;
}

/**
 * 设置页交互式冲突检测：检查所有当前实际生效的快捷键（包含可见的新增默认项与
 * 已展开的 switch-session-*），以及在当前会话保留但未激活的自定义键（如 Wayland
 * 下的 X11 截图自定义键），用于给出「已被 XXX 占用，可一键替换」或冲突拦截提示。
 */
export function findInteractiveAppShortcutConflict(
  id: AppShortcutId,
  comboValue: AppShortcutCombo,
  overrides: AppShortcutOverrides,
  platform: string,
  yieldToCombos: ReadonlyArray<AppShortcutCombo> = [],
  linuxX11 = false,
): AppShortcutId | null {
  const selfDef = lookupShortcut(id);
  if (!selfDef) return null;
  const effective = getEffectiveAppShortcuts(overrides, platform, yieldToCombos, linuxX11);
  for (const def of shortcutDefinitionsWithOverrides(overrides)) {
    if (def.id === id) continue;
    if (!appShortcutScopesOverlap(selfDef.scope, def.scope)) continue;
    const combos = effective.get(def.id);
    if (combos?.some((c) => appShortcutCombosEqual(c, comboValue))) return def.id;
    if (matchesRetainedSessionOverride(def, overrides, platform, linuxX11, comboValue)) return def.id;
  }
  return null;
}

export type YieldedAppShortcutReason =
  | { kind: 'shortcut'; ownerId: AppShortcutId }
  | { kind: 'voice' };

/**
 * 若某新增默认键因 yieldsToUserBindings（或 Linux X11 新增默认）对老用户已有改绑或
 * 语音快捷键让位导致生效组合为空，返回让位对象，便于设置页给出清晰提示而非只显示「未设置」。
 */
export function findYieldedAppShortcutReason(
  id: AppShortcutId,
  overrides: AppShortcutOverrides,
  platform: string,
  yieldToCombos: ReadonlyArray<AppShortcutCombo> = [],
  linuxX11 = false,
): YieldedAppShortcutReason | null {
  const def = lookupShortcut(id);
  if (!def || !defaultYieldsToUserBindings(def, platform) || overrides[id] !== undefined) return null;
  if (!isAppShortcutAvailableOnPlatform(id, platform, linuxX11)) return null;
  const defaults = def.getDefaultCombos(platform);
  if (defaults.length === 0) return null;
  const effective = getEffectiveAppShortcuts(overrides, platform, yieldToCombos, linuxX11).get(id) ?? [];
  if (effective.length > 0) return null;
  for (const c of defaults) {
    for (const other of shortcutDefinitionsWithOverrides(overrides)) {
      if (other.id === id) continue;
      if (!isAppShortcutAvailableOnPlatform(other.id, platform, linuxX11)) continue;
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
