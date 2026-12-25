import { lazy } from 'react';
import { Terminal as TerminalIcon } from 'lucide-react';
import type { TFunction } from 'i18next';

import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';

const TerminalTabBody = lazy(() =>
  import('./TerminalTabBody').then((module) => ({ default: module.TerminalTabBody })),
);

export interface TerminalState {
  created: boolean;
  exited: { code: number | null; signal: string | null } | null;
  title: string;
  shellId: string;
  shellDisplayName: string;
}

const DEFAULT_STATE: TerminalState = {
  created: false,
  exited: null,
  title: '',
  shellId: '',
  shellDisplayName: '',
};

function TerminalTabPillTitle({ state, t }: { state: TerminalState; t: TFunction }) {
  if (state.title) return <>{state.title}</>;
  return <>{t('rightSidebar.terminal.defaultTitle')}</>;
}

function TerminalTabPillIcon() {
  return <TerminalIcon size={13} />;
}

const plugin: TabKindPlugin<TerminalState> = {
  kind: 'terminal',
  menu: {
    kind: 'terminal',
    labelKey: 'rightSidebar.tabs.kinds.terminal',
    descriptionKey: 'rightSidebar.tabs.descriptions.terminal',
    icon: TerminalIcon,
    order: 30,
    enabled: true,
  },
  TabPillTitle: TerminalTabPillTitle,
  TabPillIcon: TerminalTabPillIcon,
  TabBody: TerminalTabBody,
  defaultState: () => ({ ...DEFAULT_STATE }),
  hydrateState: (raw): TerminalState => {
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_STATE };
    const obj = raw as Record<string, unknown>;
    return {
      created: false,
      exited: null,
      title: typeof obj.title === 'string' ? obj.title : DEFAULT_STATE.title,
      shellId: typeof obj.shellId === 'string' ? obj.shellId : DEFAULT_STATE.shellId,
      shellDisplayName:
        typeof obj.shellDisplayName === 'string'
          ? obj.shellDisplayName
          : DEFAULT_STATE.shellDisplayName,
    };
  },
  onBeforeClose: async (_state, ctx) => {
    try {
      await window.electronAPI.terminal.dispose(ctx.tabId);
    } catch {
    }
    const { disposeXterm } = await import('./lib/xtermPool');
    disposeXterm(ctx.tabId);
  },
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
