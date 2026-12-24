import { mountPage, subscription } from '../../ui-page/harness';
import { GhostInstallConsentHost } from '../../../src/renderer/cindy-brain/GhostInstallConsentHost';
import { PermissionSummary, PluginPermissionSummary } from '../../../src/renderer/features/plugin/GhostPluginDetailView';
import { usePluginDetailPermissionFacts } from '../../../src/renderer/features/plugin/PluginPermissionList';
import { ghostHostUiPermissionItems, ghostPermissionItems, type GhostManifest } from '../../../src/shared/ghost';
import type { GhostInstallConsentRequest } from '../../../src/shared/ghostInstallConsent';

const manifest: GhostManifest = { schemaVersion: 3, id: 'task-board', name: 'Task Board', version: '1.0.0', kind: 'chip', entry: 'main.js',
  agent: { hostTools: ['usage', 'github', 'groups-read', 'groups-write'] },
  tools: [{ name: 'filter_items', description: 'Synthetic item filter' }], mcpApps: { ui: { resources: [{ uri: 'ui://task-board/page', file: 'ui/page.html' }], tools: {} },
    host: { views: [{ id: 'board', title: 'Task Board', scope: 'task', resourceUri: 'ui://task-board/page' }],
      contributions: [{ id: 'attach', title: 'Filter files', position: 'composer.attachment', tool: 'filter_items',
        arguments: { tags: ['a', 'b'], done: false }, accept: { extensions: ['.pdf'] } },
      { id: 'complete', title: 'Complete items', position: 'composer.completion', tool: 'filter_items', trigger: '/' }],
      settings: [{ id: 'limit', title: 'Limit', type: 'number', default: 0, min: 0, max: 10 }],
      capabilities: ['draft'] } } };
const permissions = [...ghostHostUiPermissionItems(manifest),
  ...ghostPermissionItems(manifest).filter(item => item.key.startsWith('agent:host-tools:'))];
const environmentManifest: GhostManifest = { ...manifest, name: '验收样本，非产品界面',
  node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio', inheritEnv: true } };
const environmentPermissions = ghostPermissionItems(environmentManifest).filter(item => item.kind === 'node');
const computeManifest: GhostManifest = { ...manifest, name: 'Task Board', mcpApps: {
  ui: { resources: [
    { uri: 'ui://board/overview', file: 'overview.html' },
    { uri: 'ui://board/filter', file: 'filter.html', browserFeatures: ['worker'] },
    { uri: 'ui://board/report', file: 'report.html', browserFeatures: ['worker', 'wasm'] },
  ], tools: {} },
} };
const computePermissions = ghostPermissionItems(computeManifest).filter(item => item.key === 'ui:pages');
function ComputeDetails() {
  return <main className="mx-auto max-w-2xl p-5"><PluginPermissionSummary
    items={usePluginDetailPermissionFacts(computePermissions, computeManifest)} /></main>;
}
void mountPage({
  host: { ghosts: {
    onInstallConsentRequest: (callback: (request: GhostInstallConsentRequest) => void) => subscription('hostConsent')((input?: { inheritEnv?: boolean; compute?: boolean }) => callback({
      requestId: 'fixture-host-permissions', initiator: 'user', origin: 'local-file',
      facts: { kind: 'install', ghostId: manifest.id, name: input?.inheritEnv ? environmentManifest.name : manifest.name,
        version: manifest.version, permissions: input?.inheritEnv ? environmentPermissions : input?.compute ? computePermissions : permissions },
    })),
    onInstallConsentDismissed: subscription('hostDismissed'),
    resolveInstallConsent: async () => ({ handled: true }),
  } },
  render: ctx => ctx.case === 'compute-details' ? <ComputeDetails /> : ctx.case === 'default' || ctx.case === 'inherit-install' || ctx.case === 'compute-install'
    ? <GhostInstallConsentHost />
    : <main className="mx-auto max-w-2xl p-5">
      {ctx.case === 'inherit-details' && <p>验收样本，非产品界面</p>}
      <PermissionSummary items={ctx.case === 'inherit-details' ? environmentPermissions : permissions} />
    </main>,
});
