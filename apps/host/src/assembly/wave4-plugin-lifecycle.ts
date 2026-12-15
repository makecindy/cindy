import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireWave4PluginLifecycle } from './wiring/wave4-plugin-lifecycle.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly capturePluginLifecycle?: ReturnType<typeof wireWave4PluginLifecycle>['capturePluginLifecycle'];
  }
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
      'description displayAuthor authorSettings publisherKind localVersion localInstallation'),
    [at + '.authorSettings']: shape('anonymous canEdit'),
    [at + '.market']: shape('state version releaseId reason'),
    [at + '.actions']: shape('submitUpdate viewMarket'),
    [at + '.localInstallation|0']: shape('state instanceId version origin enabled'),
    [at + '.localInstallation|1']: shape('state', 'candidates'),
    [at + '.localInstallation|1.candidates[]']: shape('instanceId version origin enabled'),
    ...release(at + '.latestSubmission'),
  };
}

export const wave4PluginLifecycle = {
  family: 'wave4-plugin-lifecycle',
  ports: { capturePluginLifecycle: 'lazy' },
  resultFields: {
    'plugin-contributions:cancel-review': release('result'),
    'plugin-contributions:review-updates': { 'result[]': shape('pluginId key releaseId version sha256 revision status decidedAt unread') },
    'plugin-contributions:list': { result: shape('plugins nextCursor queriedAt'), ...plugin('result.plugins[]') },
    'plugin-contributions:detail': { result: shape('plugin history nextCursor queriedAt'), ...plugin('result.plugin'),
      'result.history[]': shape('eventId type at releaseId version submissionId revision reason', 'pluginStatus'),
      'result.history[].revision': shape('releaseId sha256 displayUpdatedAt') },
    'plugin-contributions:submission': release('result'),
    'plugin-contributions:releases': { result: shape('releases nextCursor queriedAt'), ...release('result.releases[]') },
  },
  bind: ctx => Object.fromEntries(HOST_IPC_FAMILIES['wave4-plugin-lifecycle'].map(({ channel }) => [
    channel, (args: readonly unknown[], request: HostIpcHandlerContext) => {
      const invoke = ctx.capturePluginLifecycle?.(request, channel);
      if (!invoke) throwIpcError('PRECONDITION_FAILED', 'Original plugin operation unavailable');
      return invoke(args[0]);
    },
  ])),
} satisfies HostFamilyAssembly;
