import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import type { OrganizationReviewSnapshot } from '../../../desktop/src/shared/pluginAuthor.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';

export type PluginAuthorReviewCapture = (
  request: HostIpcHandlerContext,
) => ((payload: unknown) => Promise<unknown>) | null | undefined;

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly capturePluginAuthorReview?: PluginAuthorReviewCapture;
  }
}

export const wave4PluginAuthorReview = {
  family: 'wave4-plugin-author-review',
  ports: { capturePluginAuthorReview: 'lazy' },
  resultFields: {
    'plugin-author:review-updates': {
      result: { updates: 'required', changeToken: 'required' } satisfies ResultFields<OrganizationReviewSnapshot>,
      'result.updates[]': {
        pluginId: 'required',
        key: 'required',
        releaseId: 'required',
        version: 'required',
        sha256: 'required',
        revision: 'required',
        status: 'required',
        decidedAt: 'required',
        unread: 'required',
      } satisfies ResultFields<OrganizationReviewSnapshot['updates'][number]>,
    },
  },
  bind: ctx => Object.fromEntries(HOST_IPC_FAMILIES['wave4-plugin-author-review'].map(({ channel }) => [
    channel,
    (args: readonly unknown[], request: HostIpcHandlerContext) => {
      const invoke = ctx.capturePluginAuthorReview?.(request);
      if (!invoke) throwIpcError('PRECONDITION_FAILED', 'Original plugin author review operation unavailable');
      return invoke(args[0]);
    },
  ])),
} satisfies HostFamilyAssembly;
