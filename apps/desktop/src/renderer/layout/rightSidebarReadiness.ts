/**
 * 右栏面板是否「就绪到可以据此调整窗口宽度」。
 *
 * 任务语境必须等该任务的开合存档读进来：窗口刚起来时还没读到记忆，这时把展开当成
 * 用户开栏会把窗口拉宽（bootstrap 门）。无任务语境的全局具名页（`/plugins` 等）没有
 * 存档可等，出现即就绪 —— 否则直接从这里打开全局视图永远走未就绪分支，只压缩内容区。
 *
 * 关掉最后一个全局页签时 `globalViewAvailable` 会先变 false：这时面板已被间接收起
 * （见 MainLayout 的 `handleRightSidebarEmptied`），不能按「离开就绪区间」去收窄窗口。
 */
export interface RightSidebarReadiness {
  /** main 已返回分离/打开状态，且内置 Shell 已装载。 */
  windowLoaded: boolean;
  /** 侧栏正在独立窗口里。 */
  detached: boolean;
  /** 当前路由视图声明了任务侧栏（全屏聊天视图在场）。 */
  taskSidebarAvailable: boolean;
  /** 该任务记住的开合状态已读入。 */
  tabsRestored: boolean;
  /** 无任务语境下仍可用的全局具名页。 */
  globalViewAvailable: boolean;
}

export function rightSidebarExpansionReady(ready: RightSidebarReadiness): boolean {
  if (!ready.windowLoaded || ready.detached) return false;
  return ready.taskSidebarAvailable ? ready.tabsRestored : ready.globalViewAvailable;
}

/**
 * 面板失去就绪时要不要把宽度还给窗口。
 *
 * 离开任务语境（设置页接管、分离到独立窗口、离开聊天视图）要还：窗口本来就没被这次
 * 展示占宽。任务之间的加载空档不要还：切 A→B 时会话元数据还没投影，`CindyMakeSessionGate`
 * 会先返回 null 让声明消失，这时按「离开就绪区间」收窄窗口，就成了「切任务改了窗口宽度」，
 * 而 B 挂载后按被动的落地处理、不会再把宽度拉回来。关掉最后一个全局页签这类自动收起
 * 也保持窗口矩形（见 LayoutRoot 的 settle 分支）。
 */
export interface RightSidebarRetraction {
  /** 设置页接管：面板歇业但路由没变。 */
  settingsRoute: boolean;
  /** 面板正停在自己的独立窗口里。 */
  detached: boolean;
  /** 面板当前是收起的（收起的展示本来就没占窗口宽度）。 */
  collapsed: boolean;
  /** 刚刚关掉最后一个全局具名页，面板还在等被动收起。 */
  lastNamedGlobalPageClosed: boolean;
  /** 内容区仍在任务会话路由上（`isTaskSessionRoute`）。 */
  taskSessionRoute: boolean;
}

export function rightSidebarRetractOnUnready(input: RightSidebarRetraction): boolean {
  if (input.detached || input.settingsRoute) return true;
  if (input.taskSessionRoute) return false;
  return !input.collapsed && !input.lastNamedGlobalPageClosed;
}
