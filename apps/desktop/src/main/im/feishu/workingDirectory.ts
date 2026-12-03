import path from 'node:path';

/** Desktop's IM startup and legacy backfill recognize this managed suffix. */
export function feishuWorkingDirectory(ownerRoot: string, appId: string): string {
  return path.join(ownerRoot, 'im-working-dir', appId);
}
