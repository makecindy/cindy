import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

type Current = { assertCurrent(): void };
type Grant = Current & { assertBeforeCommit(): void; document: Current };
type Request = Pick<HostIpcHandlerContext, 'onReplyFinished' | 'signal'>;

export function captureContributionScope(request: Request, grant: Grant, lifetime: AbortSignal,
  ports: { profileHoldGeneration(): number; assertWritable(): void }, lease: Current) {
  const { document } = grant;
  const generation = ports.profileHoldGeneration();
  let active: Grant | undefined = grant;
  let cancelled = false;
  if (!request.onReplyFinished) throwIpcError('PRECONDITION_FAILED', 'Missing contribution request lifetime');
  request.onReplyFinished(() => {
    cancelled = request.signal.aborted;
    active = undefined;
  });

  function assertDeliveryCurrent() {
    if (cancelled) throwIpcError('PRECONDITION_FAILED', 'Contribution request cancelled');
    lifetime.throwIfAborted();
    document.assertCurrent();
    active?.assertCurrent();
  }
  function assertCurrent() {
    assertDeliveryCurrent();
    if (active) return active.assertBeforeCommit();
    lease.assertCurrent();
    ports.assertWritable();
    if (ports.profileHoldGeneration() !== generation)
      throwIpcError('PRECONDITION_FAILED', 'Contribution write admission changed');
  }
  return { assertCurrent, assertDeliveryCurrent };
}
