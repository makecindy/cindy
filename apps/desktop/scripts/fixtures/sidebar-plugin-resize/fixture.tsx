import { useEffect, useState } from 'react';
import { Sidebar } from '../../../src/renderer/components/sidebar/Sidebar';
import { FeatureSidebarSlotProvider } from '../../../src/renderer/features/feature-context';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { mountPage, subscription } from '../../ui-page/harness';

const ghost = { enabled: true, dir: '/fixture', installationSource: { kind: 'local' as const },
  approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
    kind: 'chip', entry: 'main.js', version: '1', tools: [], mcpApps: {
      ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: {} }, host: {
        views: ['view', 'alternate'].map(id => ({ id, title: 'Weekly plan', resourceUri: 'ui://view', scope: 'global' })),
        contributions: [{ id: 'summary', title: 'Weekly plan', position: 'sidebar.section', view: 'view' }],
      },
    } } };
const entry = { ghost, instanceId: 'planner', contribution: ghost.manifest.mcpApps.host.contributions[0] };
const secondEntry = { ...entry, contribution: { ...entry.contribution, id: 'details', title: 'Plan details' } };
const collapsedEntry = { ...entry, contribution: { ...entry.contribution, id: 'notes', title: 'Plan notes' } };
const alternateEntry = { ...entry, contribution: { ...entry.contribution, view: 'alternate' } };

function Specimen() {
  const collapsedSibling = window.__uiPage.ctx.case === 'collapsed-sibling';
  const multiple = collapsedSibling || ['multiple', 'restored', 'collapse-restored'].includes(window.__uiPage.ctx.case);
  const [mount, setMount] = useState(0);
  const [alternate, setAlternate] = useState(false);
  useEffect(() => {
    setDataOwnerGeneration('fixture-owner');
    localStorage.setItem('sidebar.pluginSection.v2:planner:summary.owner.fixture-owner', 'true');
    if (multiple) localStorage.setItem('sidebar.pluginSection.v2:planner:details.owner.fixture-owner', 'true');
    const remount = () => setMount(current => current + 1);
    const switchView = () => setAlternate(current => !current);
    window.addEventListener('fixture-remount-sidebar', remount);
    window.addEventListener('fixture-switch-sidebar-view', switchView);
    return () => {
      window.removeEventListener('fixture-remount-sidebar', remount);
      window.removeEventListener('fixture-switch-sidebar-view', switchView);
    };
  }, [multiple]);
  return <FeatureSidebarSlotProvider isCollapsed={false}>
    <div data-sidebar-mount={mount} className="relative flex h-screen text-foreground" style={{ background: 'var(--surface)' }}>
      <Sidebar key={mount} isCollapsed={false} width={360} pluginSessionId={null}
        pluginSections={collapsedSibling ? [entry, collapsedEntry, secondEntry] : multiple ? [entry, secondEntry] : [alternate ? alternateEntry : entry]} />
      <main className="min-w-0 flex-1 p-8">
        <h1 className="text-16 font-medium">Project workspace</h1>
        <p className="mt-2 text-13 text-[var(--text-secondary)]">Fixture project content</p>
      </main>
    </div>
  </FeatureSidebarSlotProvider>;
}

void mountPage({
  host: {
    theme: { setSidebarWidth: () => {} },
    getFullscreenState: async () => false,
    onFullscreenChange: subscription('fullscreen'),
  },
  render: () => <Specimen />,
});
