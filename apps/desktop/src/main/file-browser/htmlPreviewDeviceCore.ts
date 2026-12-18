import { isSharedTaskPeer } from '@cindy/device-link';
import { toWorkdirRel } from '../../shared/workdirPath.js';
import type { HtmlPreviewArgs } from './html-preview.js';

export function sharedPreviewTarget(args: HtmlPreviewArgs, root: string, relPath: string) {
  if (args.origin.kind !== 'device' || args.origin.ssh || !isSharedTaskPeer(args.origin.deviceId))
    return undefined;
  const target = toWorkdirRel(args.workdir, `${root}/${relPath}`);
  if (!target || target.includes('\\')) throw new Error('[PERMISSION_DENIED]');
  return { workdir: args.workdir, relPath: target };
}
