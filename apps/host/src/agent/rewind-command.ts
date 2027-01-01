import { assertSessionNotRestarting, isSendToSessionLockHeldByCurrentCall, withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { commitGuardedRewind } from '../../../desktop/src/main/maker-orchestration/sessionRewindCommitCore.js';

export async function runRewindAtHead<S>(request: Parameters<typeof commitGuardedRewind<S>>[0], drain: () => Promise<void>) {
  const { authority } = request;
  authority.assertWriter();
  const id = request.args.sessionId;
  if (isSendToSessionLockHeldByCurrentCall(id)) throw new Error('Rewind must enter through the input queue');
  if (request.effects.native?.finalDispatchGuard !== true || request.allowFileRestore && !request.effects.restoreWorkspace)
    throw new Error('Rewind final dispatch guard unavailable');
  await drain();
  authority.assertWriter();
  return withSendToSessionLock(id, async () => {
    const assertWriter = () => {
      assertSessionNotRestarting(id);
      if (!isSendToSessionLockHeldByCurrentCall(id)) throw new Error('Rewind queue head expired');
      authority.assertWriter();
    };
    assertWriter();
    return commitGuardedRewind({ ...request, authority: { ...authority, assertWriter } });
  });
}
