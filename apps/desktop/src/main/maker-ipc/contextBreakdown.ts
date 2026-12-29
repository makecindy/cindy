import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentDbClientSnapshot, tryGetDbClient } from '../localDb/client/current.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { requireString } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import { readContextBreakdown, type ReadSessionContextBreakdownOptions } from './contextBreakdownReadCore.js';
import type { ContextBreakdownResult } from '../../shared/contextBreakdown.js';

export type { ReadSessionContextBreakdownOptions } from './contextBreakdownReadCore.js';

export async function readSessionContextBreakdown(sessionId: string, opts?: ReadSessionContextBreakdownOptions) {
  const db = tryGetDbClient();
  return db ? readContextBreakdown(db, sessionId, opts) : null;
}

export function registerContextBreakdownIpc(ipcMain: {
  handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => Promise<unknown>) => void;
}): void {
  ipcMain.handle(
    MAKER_INVOKE.GET_CONTEXT_BREAKDOWN,
    async (event, sessionId: unknown, opts?: unknown): Promise<ContextBreakdownResult | null> => {
      if (isDeviceLinkInvoke()) return null;

      assertTrustedAppRendererEvent(event as never);

      const validSessionId = requireString(sessionId, 'sessionId');
      const validOpts =
        opts && typeof opts === 'object' && !Array.isArray(opts)
          ? (opts as ReadSessionContextBreakdownOptions)
          : undefined;

      const db = getCurrentDbClientSnapshot();
      if (isAppSessionBoundaryPending() || !db || db.userId !== getActiveAppSession().dataOwnerId) return null;
      const owner = activeOwnerScopeKey();
      const breakdown = await readContextBreakdown(db.client, validSessionId, validOpts);
      return isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner || getCurrentDbClientSnapshot() !== db ? null : breakdown;
    },
  );
}
