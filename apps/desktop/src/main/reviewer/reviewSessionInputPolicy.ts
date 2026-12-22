import { throwIpcError } from '../utils/ipcValidate.js';

export type ReviewSessionSourceReader = (
  sessionId: string,
) => string | null | Promise<string | null>;

export async function assertReviewSessionExternalInputAllowed(
  sessionId: string,
  readSessionSource: ReviewSessionSourceReader,
): Promise<void> {
  if ((await readSessionSource(sessionId)) !== 'review') return;
  throwIpcError(
    'UNSUPPORTED_CAPABILITY',
    'Review tasks only accept the host-owned initial review prompt',
  );
}
