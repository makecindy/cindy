import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';
import type { wireAccountRestoredNotice } from './wiring/account-restored-notice.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly accountRestoredNotice: ReturnType<typeof wireAccountRestoredNotice>['accountRestoredNotice'];
  }
}

const channel = 'auth:account-deletion:consume-restored-notice';

export const accountRestoredNoticeAssembly = {
  family: 'account-restored-notice',
  ports: { accountRestoredNotice: 'lazy' },
  replyChannels: [channel],
  replyScope: ctx => captureReplyIdentity(ctx.ownerId, ctx.profileHoldGeneration),
  resultFields: {},
  bind: ctx => ({
    [channel]: (_args, request) => ctx.accountRestoredNotice.consume(request),
  }),
} satisfies HostFamilyAssembly;
