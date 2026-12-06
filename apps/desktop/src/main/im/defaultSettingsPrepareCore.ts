/**
 * Blocking pre-save backfill for IM channel defaults, with explicit ports so cindy-host can run
 * the same rules without Electron. The desktop passes its orchestrator registry and session
 * control epoch; the Host passes its own. PR #5155: a failed backfill must abort the save (the
 * caller turns the throw into a save refusal) and a changed owner must abort instead of writing
 * one account's migration into another's database.
 */
import type { ImDefaultSettingsChannel } from '../../shared/imDefaultSettings.js';
import type { getDbClient } from '../localDb/client/current';
import { backfillLegacyImDefaultRoutes } from './shared/channelDefaultRouteSync.js';
import type { ImOrchestratorConfig } from './shared/types.js';

export interface PrepareImDefaultSettingsChangePorts {
  /** The channel's live orchestrator config; undefined means nothing local to migrate. */
  readOrchestratorConfig(channel: ImDefaultSettingsChannel): ImOrchestratorConfig | undefined;
  captureOwnerEpoch(): string;
  ownerEpochMatches(epoch: string): boolean;
  getDbClient(): ReturnType<typeof getDbClient>;
  /**
   * Last-moment admission for the backfill's own writes (owner, desktop hold, aborted request).
   * Runs after every await and immediately before each UPDATE; its typed refusal reaches the
   * caller unchanged so the window shows the real reason instead of INTERNAL.
   */
  assertWrite?(): void;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
}

/**
 * What a completed backfill hands back to the save: the account and the exact database the
 * follow-record write went through. The caller reruns it after the backfill and inside the
 * settings-file lock, so a client swap while the save waits cannot commit a settings file that
 * leaves the new database's legacy rows without their follow record.
 */
export interface PreparedImDefaultSettingsChange {
  assertStillCurrent(): void;
}

export async function prepareImDefaultSettingsChangeWith(
  ports: PrepareImDefaultSettingsChangePorts,
  channel: ImDefaultSettingsChannel | undefined,
): Promise<PreparedImDefaultSettingsChange | null> {
  if (!channel) return null;
  const config = ports.readOrchestratorConfig(channel);
  if (!config) return null;
  // The backfill crosses several awaits: capture the owner epoch and the client at entry and
  // reuse that client throughout, then fail the save if the account moved underneath it.
  const ownerEpoch = ports.captureOwnerEpoch();
  const dbClient = ports.getDbClient();
  /**
   * Every backfill write rechecks the account epoch and the captured client, not only hold/owner:
   * a same-owner client swap (logout -> login, storage rebuild) must not write through the old
   * handle. The caller's own guard runs first so its typed refusal keeps precedence.
   */
  const assertWrite = (): void => {
    ports.assertWrite?.();
    if (!ports.ownerEpochMatches(ownerEpoch) || ports.getDbClient() !== dbClient) {
      throw new Error('app session owner or database changed during backfill; retry the save');
    }
  };
  try {
    await backfillLegacyImDefaultRoutes(channel, config, dbClient, { assertWrite });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ports.log.warn('default route backfill failed (blocking settings save)', { channel, error: msg });
    // Keep the guard's own type (PRECONDITION_FAILED / owner change / abort): the caller turns a
    // typed refusal into the same reply, while an untyped failure stays a save refusal.
    throw err;
  }
  if (!ports.ownerEpochMatches(ownerEpoch)) {
    ports.log.warn('default route backfill raced an owner switch; save aborted for retry', { channel });
    throw new Error('app session owner changed during backfill; retry the save');
  }
  // The epoch check is itself after the awaits; a hold or abort may have started since.
  ports.assertWrite?.();
  return {
    assertStillCurrent: (): void => {
      if (!ports.ownerEpochMatches(ownerEpoch) || ports.getDbClient() !== dbClient) {
        throw new Error('app session owner or database changed while the settings save waited; retry the save');
      }
    },
  };
}
