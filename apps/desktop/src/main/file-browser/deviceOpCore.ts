import { FileServiceRpcError } from '@cindy/remote-file-service';

const REMOTE_WRITE_REFUSALS = ['FILE_TARGET_CHANGED', 'FILE_NOT_UTF8'] as const;

export type RemoteWriteRefusal = (typeof REMOTE_WRITE_REFUSALS)[number];

export function remoteWriteRefusal(err: unknown): RemoteWriteRefusal | null {
  if (!(err instanceof FileServiceRpcError) || err.code !== 'OPERATION_FAILED') return null;
  return REMOTE_WRITE_REFUSALS.find((code) => err.message.startsWith(`${code}:`)) ?? null;
}
