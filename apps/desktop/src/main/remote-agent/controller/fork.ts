import { parseRemoteAgentForkResult, type RemoteAgentForkRequest } from '@cindy/device-link';
import type { ForkSdkSessionResult } from '@cindy/maker-core';

import { RemoteAgentRunClient, type RemoteAgentInvoke } from './runClient';

export async function forkRemoteAgentSession(
  invoke: RemoteAgentInvoke,
  request: RemoteAgentForkRequest,
  beforeWrite?: () => Promise<void>,
  preSend?: () => void,
): Promise<ForkSdkSessionResult> {
  const caps = await RemoteAgentRunClient.caps(invoke);
  if (!caps.nativeFork) {
    throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] Update Cindy on the computer running this task to fork it.');
  }
  await beforeWrite?.();
  const result = parseRemoteAgentForkResult(await invoke([{ op: 'fork', ...request, acceptsForkFailed: true }], preSend ? { preSend } : undefined));
  return { ...result, uuidMap: new Map(result.uuidMap) };
}
