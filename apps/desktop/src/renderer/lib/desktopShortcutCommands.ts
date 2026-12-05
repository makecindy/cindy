import type { AppShortcutId } from '../../shared/appShortcuts';

/**
 * 桌面端快捷键 / 命令面板的统一渲染进程命令总线。
 *
 * 与 sessionSwitchCommands / inputDeviceActions 同款轻量模块级事件总线，
 * 避免跨布局层级透传回调：
 * - dispatchDesktopShortcutCommand：供命令面板、Webview 转发与快捷键共用同一执行入口。
 * - subscribeDesktopShortcutCommand：由各功能宿主（MainLayout / Sidebar / SessionHeader / ChatInput）
 *   订阅，最新挂载的活跃宿主优先消费（返回 true 即停止冒泡）。
 */
export type DesktopShortcutCommand =
  | { type: 'open-command-palette'; mode: 'all' | 'commands' }
  | { type: 'open-shortcut-cheatsheet' }
  | { type: 'search-tasks' }
  | { type: 'toggle-inbox' }
  | { type: 'session-next-attention' }
  | { type: 'archive-or-complete-task' }
  | { type: 'snooze-task' }
  | { type: 'edit-task-tags' }
  | { type: 'delete-task' }
  | { type: 'rename-task' }
  | { type: 'toggle-task-mute' }
  | { type: 'open-task-new-window' }
  | { type: 'copy-session-link' }
  | { type: 'open-model-picker' }
  | { type: 'open-file-browser' }
  | { type: 'switch-split-pane' }
  /** 展开左侧栏并定位到项目（命令面板选中项目后回车）。projectKey 同 requestProjectFocus 的入参。 */
  | { type: 'reveal-project'; projectKey: string };

type CommandHandler = (command: DesktopShortcutCommand) => boolean | void;
type ForwardedShortcutHandler = (id: AppShortcutId) => boolean | void;

export type DesktopShortcutCommandPriority = 'primary' | 'normal' | 'fallback';

interface CommandSubscription {
  handler: CommandHandler;
  priority: DesktopShortcutCommandPriority;
}

const PRIORITY_RANK: Record<DesktopShortcutCommandPriority, number> = {
  primary: 0,
  normal: 1,
  fallback: 2,
};

const commandHandlers = new Set<CommandSubscription>();
const forwardedHandlers = new Set<ForwardedShortcutHandler>();

export function subscribeDesktopShortcutCommand(
  handler: CommandHandler,
  options?: { priority?: DesktopShortcutCommandPriority },
): () => void {
  const entry: CommandSubscription = {
    handler,
    priority: options?.priority ?? 'normal',
  };
  commandHandlers.add(entry);
  return () => {
    commandHandlers.delete(entry);
  };
}

export function dispatchDesktopShortcutCommand(command: DesktopShortcutCommand): boolean {
  const ordered = [...commandHandlers]
    .reverse()
    .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]);
  for (const { handler } of ordered) {
    try {
      if (handler(command) === true) return true;
    } catch {
      // A broken subscriber must not poison-pill other listeners.
    }
  }
  return false;
}

/** 订阅来自 <webview> guest before-input-event 转发的应用级快捷键。 */
export function subscribeForwardedAppShortcut(handler: ForwardedShortcutHandler): () => void {
  forwardedHandlers.add(handler);
  return () => {
    forwardedHandlers.delete(handler);
  };
}

export function dispatchForwardedAppShortcut(id: AppShortcutId): boolean {
  for (const handler of [...forwardedHandlers].reverse()) {
    try {
      if (handler(id) === true) return true;
    } catch {
      // Ignore failing subscriber.
    }
  }
  return false;
}
