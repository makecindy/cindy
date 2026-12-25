import path from 'node:path';
import type { Session } from '@cindy/maker-core';
import { managedWorktreeBaseRepo } from '@cindy/maker-shared/worktree-paths';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { getBackgroundCheckoutFailure } from './backgroundCheckoutFailure.js';
import { pathKey } from './liveSessionRefs.js';
import { ensureBackgroundCheckoutReady, hasActiveBackgroundCheckout } from './WorktreeManager.js';
import { getForRead } from './worktreeStore.js';

const log = createLogger('worktreeTurn');
let nextWarningAt = 0;

export async function ensureLocalTurnCheckout(
  session: Pick<Session, 'id' | 'agentKind' | 'agentDeviceId' | 'remoteHostId' | 'workDir'>,
  signal?: AbortSignal,
): Promise<void> {
  if (session.agentDeviceId || session.remoteHostId) return;
  if (session.agentKind === 'acp') return ensureBackgroundCheckoutReady(session.id, signal);
  const cwd = pathKey(session.workDir);
  if (!cwd || !managedWorktreeBaseRepo(cwd) || hasActiveBackgroundCheckout(session.id)) return;
  signal?.throwIfAborted();
  try {
    const meta = getForRead(session.id);
    if (!meta?.backgroundCheckoutPending && !getBackgroundCheckoutFailure(session.id)) return;
    const root = pathKey(meta?.path);
    if (!root || (cwd !== root && !cwd.startsWith(root + path.sep))) return;
    await ensureBackgroundCheckoutReady(session.id, signal);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (Date.now() >= nextWarningAt) {
      nextWarningAt = Date.now() + 60_000;
      log.warn('Local turn blocked by Git checkout', {
        code: error === getBackgroundCheckoutFailure(session.id) ? 'CHECKOUT_FAILED' : 'CHECKOUT_UNCONFIRMED',
      });
    }
    throwIpcError('PRECONDITION_FAILED', 'Git checkout did not complete. Check the local repository and retry worktree creation.');
  }
}
