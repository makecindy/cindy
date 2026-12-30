import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createWallpaperReceipts } from '../agent/wave4/wallpaperReceiptCore.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';

const image = 'appearance-settings:ensure-wallpaper-image';
const video = 'appearance-settings:ensure-wallpaper-video';

function denied(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original wallpaper window unavailable');
}

function bindWallpaper(ctx: HostAssemblyContext) {
  let receipts: ReturnType<typeof createWallpaperReceipts> | undefined;
  function bind(channel: typeof image | typeof video): HostIpcBinding {
    return async (args, request) => {
      if (request.caller !== 'local' || !request.nativeHostInstance || !request.callerDocument ||
          !request.assertCallerAuthorized || !request.registerReplyCheck) denied();
      const lease = ctx.admission;
      if (ctx.mediaAdmission?.() !== lease) denied();
      const grant = ctx.mediaRuntime?.().capture(request) ?? denied();
      const perform = grant.operation('wallpaper', channel) ?? denied();
      grant.scope.assertBeforeCommit();
      const url = await perform(args);
      grant.scope.assertCurrent();
      if (url === null) return null;
      if (typeof url !== 'string') denied();
      receipts ??= createWallpaperReceipts(lease);
      const current = await receipts(args[0], channel === image ? 'image' : 'video', url);
      grant.scope.assertCurrent();
      if (!current()) denied();
      request.registerReplyCheck(current);
      return url;
    };
  }
  return { [image]: bind(image), [video]: bind(video) };
}

export const wave4WallpaperFamily = {
  family: 'wave4-wallpaper',
  bind: bindWallpaper,
  replyChannels: [image, video],
  replyScope(ctx) {
    const lease = ctx.mediaAdmission?.();
    return () => !!lease && lease === ctx.mediaAdmission?.() && !ctx.localDbAdmission.isOwnerBoundaryPending();
  },
  resultFields: {},
} satisfies HostFamilyAssembly;
