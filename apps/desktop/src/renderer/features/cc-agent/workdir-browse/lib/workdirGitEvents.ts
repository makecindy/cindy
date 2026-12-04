/**
 * 应用内写盘后的变更广播。
 *
 * `FileBodyView` 保存成功时派发一次，`useWorkdirGitChanges` 监听后合并刷新 git 状态：
 * 否则从干净目录打开文件浏览器、改完再存盘，「已更改」列表仍停在打开时的快照
 * （评审 #10979 P2）。用 window 事件而非 props 传递，是因为保存方在 doc 主区、
 * 监听的 store 在侧栏，两侧没有共同的父组件状态。
 */
export const WORKDIR_FILE_SAVED_EVENT = 'workdir-file-saved';

export interface WorkdirFileSavedDetail {
  /** 被写盘文件所属的 workdir 绝对路径；监听方据此过滤掉别的会话。 */
  workdir: string;
}

export function notifyWorkdirFileSaved(workdir: string): void {
  const detail: WorkdirFileSavedDetail = { workdir };
  window.dispatchEvent(new CustomEvent(WORKDIR_FILE_SAVED_EVENT, { detail }));
}
