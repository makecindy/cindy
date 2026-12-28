import { randomUUID } from 'node:crypto';

import { NETWORK_FILE_KEY_PARAM, windowsNetworkShare } from '../shared/networkPath';

export const networkFileKey = randomUUID();

export function isUnkeyedNetworkFile(url: URL, filePath: string): boolean {
  return (
    process.platform === 'win32' &&
    windowsNetworkShare(filePath) !== null &&
    url.searchParams.get(NETWORK_FILE_KEY_PARAM) !== networkFileKey
  );
}
