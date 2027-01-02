import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { CINDY_MEDIA_RESULT_FIELDS, cindyMediaIpcBindings } from '../ipc-bindings/cindy-media.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export const cindyMediaFamily = {
  family: 'cindy-media',
  resultFields: CINDY_MEDIA_RESULT_FIELDS,
  bind: ctx => cindyMediaIpcBindings({
    getUserDataDir: () => ctx.profileDir,
    isOwnerCurrent: stamp => matchesHostIpcOwnerStamp(stamp, ctx.localDbAdmission.readOwnerStamp()),
    isOwnerBoundaryPending: () => ctx.localDbAdmission.isOwnerBoundaryPending(),
  }),
  replyChannels: ['image-cache:preview-size', 'image-cache:read-base64'],
  replyScope: ctx => {
    const sameDatabase = captureReplyIdentity(getCurrentDbClientSnapshot);
    return () => sameDatabase() && !ctx.localDbAdmission.isOwnerBoundaryPending();
  },
} satisfies HostFamilyAssembly;
