import { markDefaultBotOffered, withDefaultBotProvisioningLock } from '../maker-ipc/botDefaultProvisioning.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { getDbClient } from './client/current.js';
import type { BotsDeleteProfileResult } from './client/tx/types.js';

export async function commitBotProfileDeletion(input: {
  botId: string;
  sessionIds: string[];
  keepTaskHistory: boolean;
  projectSessionIds?: string[];
  preserveProjectSessions?: boolean;
  oldProjectDir?: string;
  retainedProjectDir?: string;
  assertCurrent?(): void;
}): Promise<BotsDeleteProfileResult> {
  const client = getDbClient();
  const owner = activeOwnerScopeKey();
  if (isAppSessionBoundaryPending()) throw new Error('Account is changing');
  const ownerRoot = ownerScopedUserDataPath();
  const assertOwner = () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner || getDbClient() !== client)
      throw new Error('Account changed');
    input.assertCurrent?.();
  };
  return withDefaultBotProvisioningLock(ownerRoot, assertOwner, async () => {
    const preSend = input.assertCurrent ? assertOwner : undefined;
    await markDefaultBotOffered(ownerRoot, preSend);
    assertOwner();
    return client.tx('bots.deleteProfile', {
      botId: input.botId,
      sessionIds: [...new Set(input.sessionIds)],
      keepTaskHistory: input.keepTaskHistory,
      ...(input.projectSessionIds?.length ? { projectSessionIds: [...new Set(input.projectSessionIds)] } : {}),
      ...(input.preserveProjectSessions ? { preserveProjectSessions: true } : {}),
      ...(input.oldProjectDir ? { oldProjectDir: input.oldProjectDir } : {}),
      ...(input.retainedProjectDir ? { retainedProjectDir: input.retainedProjectDir } : {}),
      at: Date.now(),
    }, undefined, preSend);
  });
}
