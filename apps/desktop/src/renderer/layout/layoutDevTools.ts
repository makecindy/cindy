import {
  removeRootSplitPaneByKind,
  type Layout,
  type SplitNode,
} from '../../shared/layoutTree';
import { clearAllRightTabsPreferredWidths } from './rightTabsWidthPrefs';

export function makeRootSwappedLayout(layout: Layout): Layout | null {
  if (layout.content.type !== 'split' || layout.content.children.length < 2) return null;
  const next = structuredClone(layout);
  (next.content as SplitNode).children.reverse();
  return next;
}

interface LayoutDevToolsApi {
  get: () => Layout;
  swap: () => Promise<string>;
  reset: () => Promise<string>;
  removePane: (kind: string) => Promise<string>;
}

declare global {
  interface Window {
    __cindyLayout?: LayoutDevToolsApi;
  }
}

export function installLayoutDevTools(): void {
  if (!import.meta.env.DEV) return;
  if (window.__cindyLayout) return;
  window.__cindyLayout = {
    get: () => window.electronAPI.layout.getStateSync().layout,
    swap: async () => {
      const current = window.electronAPI.layout.getStateSync().layout;
      const next = makeRootSwappedLayout(current);
      if (!next) return 'content 不是多子分割,无可交换';
      await window.electronAPI.layout.set(next);
      return '已交换根分割 children 顺序;界面应即时重排,重启后保持';
    },
    reset: async () => {
      await window.electronAPI.layout.reset();
      clearAllRightTabsPreferredWidths();
      return '已重置为默认布局';
    },
    removePane: async (kind: string) => {
      const current = window.electronAPI.layout.getStateSync().layout;
      const op = removeRootSplitPaneByKind(current, kind);
      if (!op.applied) return `移除失败: ${op.reason ?? 'unknown'}`;
      await window.electronAPI.layout.set(op.layout);
      return `已从布局树移除 ${kind} 的 pane(位置记忆已丢弃)`;
    },
  };
}
