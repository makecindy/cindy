import { checkHostIpcValue, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';

export type TransferStatusMethod = 'plugin.publisherStatus' | 'plugin.contributionStatus';

export function checkedTransferStatus(method: TransferStatusMethod, id: string, value: unknown): unknown {
  const publisher = method === 'plugin.publisherStatus';
  const entry = findHostIpcEntry(publisher ? 'plugin-publisher:status' : 'plugin-contributions:status');
  if (!entry || checkHostIpcValue(entry.result, value) !== null) throw Error('Invalid plugin transfer status');
  const transferId = publisher ? (value as { progress?: { transferId: string } }).progress?.transferId
    : (value as { localId: string }).localId;
  if (transferId !== id) throw Error('Invalid plugin transfer identity');
  return value;
}
