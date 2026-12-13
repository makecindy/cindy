import { useState } from 'react';
import { TabStrip } from '../../../src/renderer/features/right-sidebar/TabBar';
import type { TabState } from '../../../src/renderer/features/right-sidebar/types';
import { ctx, mountPage } from '../../ui-page/harness';

const kinds: TabState['kind'][] = [
  'file-browser', 'web-browser', 'terminal', 'review', 'side-chat', 'subagents',
  'background-tasks', 'resource-usage', 'orca-workers',
];

function SidebarTabs() {
  const [active, setActive] = useState<string | null>(ctx.case === 'restore-last' ? 'orca-workers' : null);
  const [tabs, setTabs] = useState<TabState[]>(() =>
    kinds.map((kind) => ({ id: kind, kind, state: null })),
  );
  return (
    <div className="flex h-screen items-center bg-content-area px-4 text-foreground">
      <TabStrip
        tabs={tabs}
        sessionId="sidebar-tabs-check"
        activeTabId={active}
        onActivate={setActive}
        onClose={(id) => setTabs((items) => items.filter((tab) => tab.id !== id))}
        onReorder={(ids) => setTabs(ids.map((id) => tabs.find((tab) => tab.id === id)!))}
        creationMenu={{ items: [], select: () => {} }}
      />
    </div>
  );
}

void mountPage({ render: () => <SidebarTabs /> });
