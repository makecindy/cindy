import path from 'node:path';

export function feishuWorkingDirectory(ownerRoot: string, appId: string): string {
  return path.join(ownerRoot, 'im-working-dir', appId);
}
