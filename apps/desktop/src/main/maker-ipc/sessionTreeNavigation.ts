import { createId } from '@paralleldrive/cuid2';
import type { NavigateSessionTreeResult } from '@cindy/maker-core';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current';
import { recomputePrRefsForSession } from '../git-context/prRefsStore';
import { invalidateShownCards } from '../git-context/shownCards';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate';

const log = createLogger('maker-ipc/session-tree');

export function assertSessionTreeOwner(
  owner: CurrentDbClientSnapshot | null,
): asserts owner is CurrentDbClientSnapshot {
  if (!owner) throwIpcError('PRECONDITION_FAILED', 'DbClient not ready');
  if (getCurrentDbClientSnapshot() !== owner) {
    throwIpcError('PERMISSION_DENIED', 'Session tree account changed');
  }
}

export async function navigateAndRehydrateSessionTree(
  sessionId: string,
  owner: CurrentDbClientSnapshot,
  navigate: () => Promise<NavigateSessionTreeResult>,
  assertWritable?: (committed?: boolean) => void,
  onBranchChanged?: (sessionId: string) => void,
) {
  assertSessionTreeOwner(owner);
  assertWritable?.();
  const result = await navigate();
  assertWritable?.();
  assertSessionTreeOwner(owner);
  const now = Date.now();
  if (result.cancelled) return { result, hiddenClientIds: [] as string[], now };
  onBranchChanged?.(sessionId);
  const args = {
    sessionId,
    now,
    contextTokens: result.contextTokens,
    contextWindow: result.contextWindow,
    messages: result.messages.map((message) => ({
      id: createId(),
      clientId: message.clientId,
      role: message.role,
      content: JSON.stringify(message.content),
      toolUseId: message.toolUseId ?? null,
      agentMeta: message.agentMeta ? JSON.stringify(message.agentMeta) : null,
      agentKind: 'pi',
      createdAt: message.createdAt,
    })),
  };
  const { hiddenClientIds } = await (assertWritable
    ? owner.client.tx('session.treeRehydrate', args, undefined, () => assertWritable())
    : owner.client.tx('session.treeRehydrate', args)).finally(() => invalidateShownCards(owner.client, sessionId));
  assertWritable?.(true);
  assertSessionTreeOwner(owner);
  if (assertWritable) {
    const check: (committed: boolean, derivedWrite: boolean) => void = assertWritable;
    let writeRejected = false;
    const guard = () => {
      try {
        assertSessionTreeOwner(owner);
        check(true, true);
      } catch (err) {
        writeRejected = true;
        throw err;
      }
    };
    await recomputePrRefsForSession(sessionId, {
      dbClient: owner.client,
      isCurrent: () => { guard(); return true; },
      commit: query => {
        const { sql, params } = query.toSQL();
        guard();
        return owner.client.exec(sql, params, guard);
      },
    }).catch(err => {
      assertSessionTreeOwner(owner);
      assertWritable(true);
      if (!writeRejected) {
        log.warn('recompute pr refs failed', {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    });
    assertWritable(true);
  } else {
    await recomputePrRefsForSession(sessionId, {
      dbClient: owner.client, isCurrent: () => getCurrentDbClientSnapshot() === owner,
    });
  }
  assertSessionTreeOwner(owner);
  return { result, hiddenClientIds, now };
}
