import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';
import type { wireAccountRestoredNotice } from './wiring/account-restored-notice.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly consumeAccountRestoredNotice: ReturnType<typeof wireAccountRestoredNotice>['consumeAccountRestoredNotice'];
  }
}

const channel = 'auth:account-deletion:consume-restored-notice';

export const accountRestoredNoticeAssembly = {
  family: 'account-restored-notice',
  ports: { consumeAccountRestoredNotice: 'lazy' },
  replyChannels: [channel],
  replyScope: ctx => captureReplyIdentity(ctx.ownerId, ctx.profileHoldGeneration),
  resultFields: {},
  bind: ctx => ({
    [channel]: (_args, request) => ctx.consumeAccountRestoredNotice(request),
  }),
} satisfies HostFamilyAssembly;
