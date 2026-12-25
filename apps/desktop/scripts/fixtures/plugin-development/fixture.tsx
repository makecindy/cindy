import { useTranslation } from 'react-i18next';
import { mountPage, subscription } from '../../ui-page/harness';
import { GhostPluginDetailView } from '../../../src/renderer/features/plugin/GhostPluginDetailView';
import { MessageSourceLabels } from '../../../src/renderer/components/chat/MessageSourceLabels';
import { ConfirmDialog } from '../../../src/renderer/components/ui/confirm-dialog';
import { GhostInstallConsentContent } from '../../../src/renderer/cindy-brain/GhostInstallConsentHost';
import { toGhostPluginDetail } from '../../../src/renderer/features/plugin/lib/ghostPluginViewModel';
import { evaluateGhostInstallConsent, type GhostInstallConsentFacts } from '../../../src/shared/ghostInstallConsent';
import type { GhostLibraryOverview, GhostManifest, InstalledGhost } from '../../../src/shared/ghost';
import { MyPluginsPage } from '../../../src/renderer/features/plugin/MyPluginsPage';
import type { PluginContributionsApi, MyPluginDetailView, PreparedPluginContribution } from '../../../src/shared/pluginContributions';
import type { GhostPluginListItem } from '../../../src/renderer/features/plugin/lib/ghostPluginViewModel';
import duneWallpaper from '../../../src/renderer/assets/wallpapers/thumbnails/dune-dawn.webp';
import { RetiredFeatureDetail } from '../../../src/renderer/features/plugin/RetiredFeatureDetail';

const ghost: InstalledGhost = {
  manifest: { schemaVersion: 3, id: 'browser-dev', name: 'Browser developer', description: 'Development copy with its own accounts and browser pairing.',
    version: '1.0.0', kind: 'chip', entry: 'main.js', showTaskPreferences: false,
    node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio' },
    browserExtension: { protocol: 'cindy-browser-extension/3', extensionIds: ['a'.repeat(32)], nativeHost: { name: 'com.example.browser', binary: 'native-host' }, pageControl: true },
    cindy: { models: ['decisions', 'rerank'] },
    tools: [{ name: 'inspect', description: 'Read browser state', approval: 'auto' }],
  },
  namespace: 'local', namespaceState: 'confirmed', instanceKey: '_ns__local__browser-dev',
  publishingSource: { kind: 'local', source: 'agent-forge' }, dir: '/fixture/local/browser-dev', enabled: true,
  approval: { state: 'approved', revision: 'fixture-revision' }, approvedAutoTools: ['inspect'],
};
const promptManifest: GhostManifest = {
  schemaVersion: 3, id: 'prompt-example', name: 'Prompt example', version: '1.0.0', kind: 'chip', entry: 'main.js',
  tools: [{ name: 'read_prompt', description: 'Read the selected prompt' }],
  mcpApps: {
    ui: { resources: [{ uri: 'ui://prompt-example/append', file: 'append.html' }], tools: { read_prompt: { visibility: ['app'] } } },
    host: {
      views: [{ id: 'append', title: 'Append prompt', resourceUri: 'ui://prompt-example/append', scope: 'task' }],
      contributions: [{ id: 'prompts', title: 'Prompts', position: 'composer.header', composerAction: 'inline', view: 'append' }],
      capabilities: ['draft'],
    },
  },
};
const promptConsentUi = {
  uiPresentation: { next: {
    conversationPage: false, inlineButtons: [{ id: 'prompts', position: 'composer.header' as const }], backingViews: ['append'],
  } },
};
const promptInstall: GhostInstallConsentFacts = {
  ...evaluateGhostInstallConsent(null, promptManifest)!,
  ...promptConsentUi,
  summary: 'Save frequently used prompts and add them to your draft with one click.',
};
const helper = { entry: 'worker.cjs', protocol: 'json-rpc-stdio' as const };
const beforePromptUpdate: GhostManifest = {
  ...promptManifest, mcpApps: undefined, node: helper, network: { hosts: ['api.example.test'] },
};
const promptUpdate: GhostInstallConsentFacts = {
  ...evaluateGhostInstallConsent({ ...ghost, manifest: beforePromptUpdate }, {
    ...promptManifest, version: '2.0.0', node: { ...helper, lifecycle: 'resident' },
  })!,
  ...promptConsentUi,
  summary: 'Add saved prompt buttons and start the local helper in the background.',
};
const mixedManifest: GhostManifest = {
  ...promptManifest, fs: true, notify: true, launch: 'resident', network: { hosts: ['api.example.test'] },
  agent: { hostTools: ['files'] },
  systemPrompt: [{ id: 'style', text: 'Keep titles brief.', scope: 'selected-task', order: 3, agentKinds: ['codex'] }],
};
const mixedInstall: GhostInstallConsentFacts = { ...evaluateGhostInstallConsent(null, mixedManifest)!, ...promptConsentUi,
  summary: 'Turn selected task notes into a reusable project summary, then insert it into your draft.',
};
const marketGhost: InstalledGhost = { ...ghost, namespace: null, instanceKey: '_root__browser-dev',
  publishingSource: { kind: 'public-market', pluginId: 'fixture-plugin' } };
const promptGhost: InstalledGhost = {
  ...ghost, manifest: { ...promptManifest, name: 'Prompt example · 验收样本' },
  dir: '/fixture/local/prompt-example', instanceKey: '_ns__local__prompt-example',
  uiCapabilityApproved: true, approvedAutoTools: [],
};
const storageGhost: InstalledGhost = { ...ghost, manifest: { ...ghost.manifest, library: true } };
const surfaceGhost: InstalledGhost = {
  ...storageGhost, taskCapabilityApproved: true, manifest: {
    ...storageGhost.manifest, showTaskPreferences: true, agent: { tasks: true, hiddenTasks: true },
    mainView: { html: 'main-view.html', title: 'Browser workspace' },
    fileOpener: { extensions: ['.md'] },
    subscribe: { hooks: ['will-schedule-run'] },
    tools: [{ name: 'archive', description: 'Archive files', parameters: {
      type: 'object', properties: { cindy_handoff_files: { type: 'array', items: { type: 'string' } } },
    } }],
  },
};
const storageOverview: GhostLibraryOverview = {
  supported: true, state: 'ready', reason: null, location: 'default', customCandidate: null,
  usedBytes: 48 * 1024 * 1024, fileCount: 12, diskFreeBytes: 64 * 1024 ** 3,
  softLimitBytes: 1024 ** 3, softLimitExceeded: false,
  orphaned: false, legacyLibrary: null, legacyLibraryInUse: false,
};
const unavailableStorageOverview: GhostLibraryOverview = {
  ...storageOverview, state: 'unavailable', reason: 'disk-missing', location: 'custom',
  customCandidate: '/Volumes/ExternalStorage/Documents/PluginData/BrowserArchive',
  diskFreeBytes: null,
};
const hostToolsGhost: InstalledGhost = { ...ghost, manifest: { ...ghost.manifest,
  name: 'Task dashboard', agent: { hostTools: ['history', 'control', 'handoff', 'settings', 'scheduler'] },
  subscribe: { topics: ['message', 'task-state'] },
} };
const candidateInstances = [
  { instanceId: '_root__example', version: '1.0.0', origin: 'public' as const, enabled: true },
  { instanceId: '_ns__local__example', version: '1.1.0', origin: 'local' as const, enabled: true },
];
const authorDetail: MyPluginDetailView = {
  plugin: { pluginId: 'fixture-plugin', name: 'Example plugin', iconUrl: null, updatedAt: '2026-11-01T00:00:00Z',
    market: { state: 'available', version: '1.0.0', releaseId: 'published', reason: null }, latestSubmission: null,
    actions: { submitUpdate: true, viewMarket: true }, localInstanceId: null,
    localInstallation: { state: 'unavailable', candidates: candidateInstances } },
  history: [], nextCursor: null, queriedAt: '2026-11-01T00:00:00Z',
};
const unsupported = async (): Promise<never> => { throw new Error('Not part of this renderer fixture'); };
const authorApi: PluginContributionsApi = {
  reviewUpdates: async () => [], markReviewRead: async () => {},
  list: async () => ({ plugins: [authorDetail.plugin], nextCursor: null, queriedAt: authorDetail.queriedAt }),
  detail: async () => authorDetail, releases: async () => ({ releases: [], nextCursor: null, queriedAt: authorDetail.queriedAt }),
  prepare: async instanceId => ({ preparedId: 'preview', instanceId, pluginId: 'fixture-plugin', ghostId: 'example',
    name: 'Example plugin', description: 'Development version selected for review', version: '1.1.0',
    sha256: 'a'.repeat(64), sizeBytes: 100, expiresAt: '2099-01-01T00:00:00Z',
    preflight: { subject: { authority: 'https://example.test', membershipId: 'fixture-user' },
      queriedAt: authorDetail.queriedAt, policyVersion: 2,
      target: { pluginId: 'fixture-plugin', ghostId: 'example', version: '1.1.0', expectedRelease: null },
      pendingRelease: null, blockers: [], actions: { canSubmit: true } } } as PreparedPluginContribution),
  discard: async () => {}, submit: unsupported, status: unsupported, cancel: unsupported,
  cancelReview: unsupported, submission: unsupported, setAnonymity: unsupported,
};
const authorCache = {};
const noop = () => {};
function ConsentPreviewDialog({ facts }: { facts: GhostInstallConsentFacts }) {
  const { t } = useTranslation();
  const updating = facts.kind === 'update';
  const source = t('settings.ghosts.installConsent.originLocalFile');
  return <ConfirmDialog open title={t(updating ? 'settings.ghosts.installConsent.updateTitle' : 'settings.ghosts.installConsent.installTitle', { name: facts.name })}
      description={updating
        ? t('settings.ghosts.installConsent.updateMeta', { from: facts.previousVersion, to: facts.version, source })
        : t('settings.ghosts.installConsent.installMeta', { version: facts.version, source })}
      maxWidth={440} showCancel contentSelectable describeContent onOpenChange={noop}
      confirmText={t(updating ? 'settings.ghosts.installConsent.confirmUpdate' : 'settings.ghosts.installConsent.confirmInstall')}
      cancelText={t('settings.ghosts.installConsent.cancel')}
      content={<GhostInstallConsentContent origin="local-file" facts={facts} />} />;
}

mountPage({
  route: '/plugins?myPlugins=1&contribution=fixture-plugin',
  host: ctx => ({
    getFullscreenState: async () => false, onFullscreenChange: subscription('fullscreen'),
    pluginMarket: {
      authorUsage: async () => null,
      reviewTarget: async () => ({ pluginId: authorDetail.plugin.pluginId, serverRoot: 'https://example.test',
        ownerKey: 'fixture-user', installedVersion: null }),
      reviews: async () => ({ items: [], nextCursor: null, summary: { count: 0, average: null } }),
    },
    ghosts: { activateBrowser: async () => ({ ok: true }), listSync: () => ({ ghosts: [ghost] }),
      libraryOverview: async () => ctx.case === 'storage-custom' ? unavailableStorageOverview : storageOverview,
      errandPrefsSync: () => ({ config: {}, auxiliaryModelLabel: null }),
      fileOpener: async () => ({ declared: true, enabled: false }),
      listBackgroundTasks: async () => ({ items: [] }),
      getControlPoints: async () => [{ id: 'will-schedule-run', declared: true, active: true, actions: ['skip'], timeoutMs: 5000 }],
      handoffList: async () => [], handoffFolder: async () => null },
  }),
  render: ctx => {
    if (ctx.case === 'surface-alignment' || ctx.case === 'retired-wallpaper') {
      document.documentElement.style.setProperty('--app-wallpaper-image', `url("${duneWallpaper}")`);
      document.documentElement.style.setProperty('--app-wallpaper-veil', '35%');
    }
    if (ctx.case === 'retired-wallpaper') {
      const simulator = { ...ghost, manifest: { ...ghost.manifest, id: 'ios-simulator', name: 'iOS Simulator' },
        retirement: { id: 'embedded-ios-simulator', eligible: true, unread: true } };
      return <RetiredFeatureDetail ghost={simulator} busy={false} onBack={noop} onDismiss={noop} onReplace={noop} onUninstall={noop} />;
    }
    const installed = ctx.case === 'mcp-app-permissions' ? promptGhost : ctx.case === 'market' ? marketGhost : ctx.case === 'host-tools' ? hostToolsGhost
      : ctx.case === 'surface-alignment' ? surfaceGhost
        : ctx.case === 'storage' || ctx.case === 'storage-custom' ? storageGhost : ghost;
    return ctx.case === 'remote-source'
    ? <main className="p-6"><MessageSourceLabels sourcePlugin={{ pluginId: 'source-device::dashboard', name: 'Dashboard' }} /></main>
    : ctx.case === 'authoring'
    ? <MyPluginsPage reader={authorApi} cache={authorCache} installedPluginCount={2}
      localPlugins={candidateInstances.map(item => ({ id: item.instanceId, name: 'Example plugin', version: item.version } as GhostPluginListItem))}
      onViewLocal={noop} onSubmitUpdate={async instanceId => { document.documentElement.dataset.submittedInstance = instanceId; return false; }} />
    : ctx.case === 'mixed-install' || ctx.case === 'prompt-install' || ctx.case === 'prompt-update'
    ? <ConsentPreviewDialog facts={ctx.case === 'mixed-install' ? mixedInstall : ctx.case === 'prompt-install' ? promptInstall : promptUpdate} />
    : ctx.case === 'permissions' || ctx.case === 'host-tool-permissions'
    ? <main className="mx-auto max-w-xl p-6"><GhostInstallConsentContent facts={
      evaluateGhostInstallConsent(null, ctx.case === 'host-tool-permissions' ? hostToolsGhost.manifest : ghost.manifest)!
    } /></main>
    : <PluginDetailPreview ghost={installed} />;
  },
});

function PluginDetailPreview({ ghost }: { ghost: InstalledGhost }) {
  return <GhostPluginDetailView ghost={ghost} detail={toGhostPluginDetail(ghost)} panelStatus={null}
      onBack={noop} onToggle={noop} onUse={noop} onUpdate={noop} onUpdateFromFile={noop} onUninstall={noop} toggleDisabled={false} />;
}
