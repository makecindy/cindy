import type { ReactNode } from 'react';

import { useBuiltinPanelBridge } from './BuiltinPanelBridge';
import { registerPanelKind, type PanelComponentProps } from './registry';

function bridgeSlot(node: ReactNode | undefined): ReactNode {
  return node ?? null;
}

export function SessionListPanel(_props: PanelComponentProps): ReactNode {
  return bridgeSlot(useBuiltinPanelBridge()?.sessionList);
}

export function ChatMainPanel(_props: PanelComponentProps): ReactNode {
  return bridgeSlot(useBuiltinPanelBridge()?.chatMain);
}

export function RightTabsPanel(_props: PanelComponentProps): ReactNode {
  return bridgeSlot(useBuiltinPanelBridge()?.rightTabs);
}

let registered = false;

export function registerBuiltinPanels(): void {
  if (registered) return;
  registered = true;
  registerPanelKind({ kind: 'session-list', Component: SessionListPanel, collapseMemory: 'global' });
  registerPanelKind({ kind: 'chat-main', Component: ChatMainPanel, collapseMemory: 'none' });
  registerPanelKind({ kind: 'right-tabs', Component: RightTabsPanel, collapseMemory: 'per-session' });
}

export function __resetBuiltinPanelsForTest(): void {
  registered = false;
}
