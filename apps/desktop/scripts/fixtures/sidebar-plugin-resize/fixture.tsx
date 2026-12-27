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
const tallEntry = { ...entry, contribution: { ...entry.contribution, id: 'tall', title: 'Plan totals' } };
const collapsedEntry = { ...entry, contribution: { ...entry.contribution, id: 'notes', title: 'Plan notes' } };
const collapsedEntries = [entry, ...Array.from({ length: 6 }, (_, index) => ({
  ...collapsedEntry, contribution: { ...collapsedEntry.contribution, id: `notes-${index}` },
}))];
const alternateEntry = { ...entry, contribution: { ...entry.contribution, view: 'alternate' } };

function Specimen() {
  const collapsedSibling = window.__uiPage.ctx.case === 'collapsed-sibling';
  const headersOverflow = window.__uiPage.ctx.case === 'headers-overflow';
  const stackedOverflow = window.__uiPage.ctx.case === 'stacked-overflow';
  const collapseAuto = window.__uiPage.ctx.case === 'collapse-auto';
  const resetManual = window.__uiPage.ctx.case === 'reset-manual';
  const autoShrink = window.__uiPage.ctx.case === 'auto-shrink';
  const dragReturn = window.__uiPage.ctx.case === 'drag-return';
  const dragCommit = window.__uiPage.ctx.case === 'drag-commit';
  const dragClamped = window.__uiPage.ctx.case === 'drag-clamped';
  const multiple = resetManual || collapsedSibling || collapseAuto || stackedOverflow || autoShrink || dragReturn || dragCommit || ['multiple', 'restored', 'collapse-restored'].includes(window.__uiPage.ctx.case);
  const [mount, setMount] = useState(0);
  const [alternate, setAlternate] = useState(false);
  const entries = headersOverflow ? collapsedEntries : stackedOverflow || dragClamped ? [entry, secondEntry, tallEntry]
    : collapsedSibling ? [entry, collapsedEntry, secondEntry]
    : multiple ? [entry, secondEntry] : [alternate ? alternateEntry : entry];
  useEffect(() => {
    setDataOwnerGeneration('fixture-owner');
    for (const item of entries) {
      const storageKey = `sidebar.pluginSection.v2:${item.instanceId}:${item.contribution.id}.owner.fixture-owner`;
      if (item.contribution.id.startsWith('notes')) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, 'true');
    }
    const remount = () => setMount(current => current + 1);
    const switchView = () => setAlternate(current => !current);
    window.addEventListener('fixture-remount-sidebar', remount);
    window.addEventListener('fixture-switch-sidebar-view', switchView);
    return () => {
      window.removeEventListener('fixture-remount-sidebar', remount);
      window.removeEventListener('fixture-switch-sidebar-view', switchView);
    };
  }, [multiple, headersOverflow, stackedOverflow, collapsedSibling, collapseAuto, resetManual, autoShrink, dragReturn, dragCommit, dragClamped, alternate]);
  return <FeatureSidebarSlotProvider isCollapsed={false}>
    <div data-sidebar-mount={mount} className="relative flex h-screen text-foreground" style={{ background: 'var(--surface)' }}>
      <Sidebar key={mount} isCollapsed={false} width={360} pluginSessionId={null} pluginSections={entries} />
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
