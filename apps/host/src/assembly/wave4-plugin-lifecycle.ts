import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import type { GhostPanelSlotAcquireResult } from '../../../desktop/src/main/cindy-brain/ghostPanelSlotCore.js';
import type { releaseDocumentPanelSlot } from '../../../desktop/src/main/cindy-brain/pluginWindowRepliesCore.js';
import type { GhostPanelMediaResolved } from '../../../desktop/src/main/cindy-brain/previewGate.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { GhostHandoffFile, GhostTrustInfo, InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type {
  GithubPluginRelease,
  GithubPluginReleaseInstallResult,
  GithubPluginReleaseResult,
} from '../../../desktop/src/shared/githubPluginRelease.js';
import type { GhostAccountReuseResult } from '../../../desktop/src/shared/pluginAccountReuse.js';
import type { PluginPublisherStartResult } from '../../../desktop/src/main/plugin-publisher/types.js';
import type { PluginHandoffListing } from '../agent/wave4/plugin43/handoff.js';
import {
  WAVE4_PLUGIN_LOCAL_PACKAGE_CHANNELS,
  type Wave4PluginLocalPackageChannel,
} from '../agent/wave4/pluginLocalPackagesCore.js';
import {
  WAVE4_PLUGIN_PANEL_CHANNELS,
  type GhostPackageInspectResult,
  type Wave4PluginPanelChannel,
} from '../agent/wave4/pluginPanelsCore.js';
import type { HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { assembledGithubTokenReader } from './git-github.js';
import type { wireWave4PluginLifecycle } from './wiring/wave4-plugin-lifecycle.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly capturePluginLifecycle?: ReturnType<typeof wireWave4PluginLifecycle>['capturePluginLifecycle'];
    readonly capturePluginPanel?: ReturnType<typeof wireWave4PluginLifecycle>['capturePluginPanel'];
    readonly capturePluginLocalPackage?: ReturnType<typeof wireWave4PluginLifecycle>['capturePluginLocalPackage'];
  }
}

const PANEL_CHANNEL_SET = new Set<string>(WAVE4_PLUGIN_PANEL_CHANNELS);
const LOCAL_PACKAGE_CHANNEL_SET = new Set<string>(WAVE4_PLUGIN_LOCAL_PACKAGE_CHANNELS);

function isPanelChannel(channel: string): channel is Wave4PluginPanelChannel {
  return PANEL_CHANNEL_SET.has(channel);
}

function isLocalPackageChannel(channel: string): channel is Wave4PluginLocalPackageChannel {
  return LOCAL_PACKAGE_CHANNEL_SET.has(channel);
}

function shape(required: string, optional = '') {
  const fields: Record<string, 'required' | 'optional'> = {};
  for (const key of required.split(' ')) fields[key] = 'required';
  for (const key of optional.split(' ').filter(Boolean)) fields[key] = 'optional';
  return fields;
}

function release(at: string) {
  return {
    [at]: shape('releaseId version sha256 revision reviewStatus revisionState submissionId submittedAt reviewedAt reason source content',
      'uploadedSha256 uploadedSizeBytes approvedAt cancelledAt canCancelReview'),
    [at + '.content']: shape('name description iconUrl permissions manifestView'),
    [at + '.content.permissions[]']: shape('key kind labelKey', 'labelArgs detail detailKey detailArgs pageBrowserFeatures'),
    [at + '.content.permissions[].pageBrowserFeatures[]']: shape('uri features'),
  };
}

function plugin(at: string) {
  return {
    [at]: shape('pluginId name iconUrl updatedAt market latestSubmission actions localInstanceId',
      'description displayAuthor authorSettings publisherKind localVersion localInstallation listingRevision delistRequest'),
    [at + '.delistRequest']: shape('status', 'decisionReason'),
    [at + '.authorSettings']: shape('anonymous canEdit'),
    [at + '.market']: shape('state version releaseId reason', 'name'),
    [at + '.actions']: shape('submitUpdate viewMarket'),
    [at + '.localInstallation|0']: shape('state instanceId version origin enabled'),
    [at + '.localInstallation|1']: shape('state', 'candidates'),
    [at + '.localInstallation|1.candidates[]']: shape('instanceId version origin enabled'),
    ...release(at + '.latestSubmission'),
  };
}

const handoffFileFields = {
  ref: 'required',
  name: 'required',
  mimeType: 'required',
  size: 'required',
  sha256: 'required',
  createdAt: 'required',
  expiresAt: 'required',
} satisfies ResultFields<GhostHandoffFile>;

export const wave4PluginLifecycle = {
  family: 'wave4-plugin-lifecycle',
  ports: { capturePluginLifecycle: 'lazy', capturePluginPanel: 'lazy', capturePluginLocalPackage: 'lazy' },
  resultFields: {
    'ghosts:acquire-panel-slot': {
      result: {
        acquired: 'required',
        token: 'required',
      } satisfies ResultFields<GhostPanelSlotAcquireResult>,
    },
    'ghosts:github-release': {
      'result|0': {
        status: 'required',
        release: 'required',
      } satisfies ResultFields<Extract<GithubPluginReleaseResult, { release: GithubPluginRelease }>>,
      'result|0.release': {
        version: 'required',
        assetId: 'required',
        sha256: 'required',
        size: 'required',
        prerelease: 'required',
      } satisfies ResultFields<GithubPluginRelease>,
      'result|1': {
        status: 'required',
      } satisfies ResultFields<Extract<GithubPluginReleaseResult, { status: 'empty' | 'sign-in' | 'forbidden' | 'unavailable' }>>,
      'result|2': {
        status: 'required',
        version: 'required',
      } satisfies ResultFields<Extract<GithubPluginReleaseResult, { status: 'updated' }>>,
    },
    'ghosts:handoff-list': {
      'result|0[]': handoffFileFields,
      'result|1': {
        files: 'required',
        source: 'required',
      } satisfies ResultFields<Extract<PluginHandoffListing, { files: GhostHandoffFile[] }>>,
      'result|1.files[]': handoffFileFields,
    },
    'ghosts:inspect': {
      result: {
        manifest: 'required',
        trust: 'required',
        packageSha256: 'required',
        unsupportedSlots: 'required',
        iconDataUrl: 'optional',
      } satisfies ResultFields<GhostPackageInspectResult>,
      'result.trust': {
        level: 'required',
        publisherSigned: 'required',
        publisherVerified: 'required',
        reviewed: 'required',
        publisherName: 'optional',
        publisherKeyId: 'optional',
        reviewerName: 'optional',
        unknownReviewer: 'optional',
      } satisfies ResultFields<GhostTrustInfo>,
    },
    'ghosts:install': {
      result: { ghost: 'required' } satisfies ResultFields<{ ghost: InstalledGhost }>,
    },
    'ghosts:install-github-release': {
      'result|0': {
        status: 'required',
        instanceId: 'required',
        version: 'required',
      } satisfies ResultFields<Extract<GithubPluginReleaseInstallResult, { status: 'installed' }>>,
      'result|1': {
        status: 'required',
      } satisfies ResultFields<Exclude<GithubPluginReleaseInstallResult, { status: 'installed' }>>,
    },
    'ghosts:open-retirement': {
      result: {
        ok: 'required',
      } satisfies ResultFields<{ ok: true }>,
    },
    'ghosts:release-panel-slot': {
      result: {
        released: 'required',
      } satisfies ResultFields<ReturnType<typeof releaseDocumentPanelSlot>>,
    },
    'ghosts:resolve-panel-media': {
      'result|0': {
        url: 'required',
        kind: 'required',
      } satisfies ResultFields<Extract<GhostPanelMediaResolved, { kind: 'image' }>>,
      'result|1': {
        url: 'required',
        kind: 'required',
        absPath: 'required',
        size: 'required',
        name: 'required',
        ext: 'required',
        mimeType: 'required',
      } satisfies ResultFields<Extract<GhostPanelMediaResolved, { kind: 'video' }>>,
    },
    'ghosts:reuse-account': {
      'result|0': { ok: 'required' } satisfies ResultFields<Extract<GhostAccountReuseResult, { ok: true }>>,
      'result|1': { ok: 'required', error: 'required' } satisfies ResultFields<Extract<GhostAccountReuseResult, { ok: false }>>,
    },
    'ghosts:update': {
      result: { ghost: 'required' } satisfies ResultFields<{ ghost: InstalledGhost }>,
    },
    'plugin-contributions:cancel-review': release('result'),
    'plugin-contributions:delist': { result: shape('status eventId version submittedAt') },
    'plugin-contributions:review-updates': { 'result[]': shape('pluginId key releaseId version sha256 revision status decidedAt unread') },
    'plugin-contributions:list': { result: shape('plugins nextCursor queriedAt'), ...plugin('result.plugins[]') },
    'plugin-contributions:detail': { result: shape('plugin history nextCursor queriedAt'), ...plugin('result.plugin'),
      'result.history[]': shape('eventId type at releaseId version submissionId revision reason', 'pluginStatus'),
      'result.history[].revision': shape('releaseId sha256 displayUpdatedAt') },
    'plugin-contributions:submission': release('result'),
    'plugin-contributions:handoff-issue': { result: shape('version instance challenge') },
    'plugin-contributions:handoff-accept': { result: shape('accepted') },
    'plugin-contributions:handoff-return': { 'result|0': shape('version handoffId instance drained') },
    'plugin-contributions:releases': { result: shape('releases nextCursor queriedAt'), ...release('result.releases[]') },
    'plugin-publisher:resolve-confirm': {
      result: { handled: 'required' } satisfies ResultFields<{ handled: boolean }>,
    },
    'plugin-publisher:start-installed': {
      result: { transferId: 'required', uploadId: 'required' } satisfies ResultFields<PluginPublisherStartResult>,
    },
  },
  bind: ctx => Object.fromEntries(HOST_IPC_FAMILIES['wave4-plugin-lifecycle'].map(({ channel }) => [
    channel, (args: readonly unknown[], request: HostIpcHandlerContext) => {
      if (isPanelChannel(channel)) {
        if (!ctx.capturePluginPanel) throwIpcError('PRECONDITION_FAILED', 'Original plugin operation unavailable');
        return ctx.capturePluginPanel(request, channel, args);
      }
      if (isLocalPackageChannel(channel)) {
        if (!ctx.capturePluginLocalPackage) throwIpcError('PRECONDITION_FAILED', 'Original plugin operation unavailable');
        const readGithubToken = ctx.github ? assembledGithubTokenReader(ctx as HostAssemblyContext) : undefined;
        return ctx.capturePluginLocalPackage(ctx, request, channel, args, readGithubToken);
      }
      const invoke = ctx.capturePluginLifecycle?.(request, channel);
      if (!invoke) throwIpcError('PRECONDITION_FAILED', 'Original plugin operation unavailable');
      return invoke(channel === 'ghosts:reuse-account' ? args : args[0]);
    },
  ])),
} satisfies HostFamilyAssembly;
