import type { ImDefaultSettingsChannel } from '../../shared/imDefaultSettings.js';
import type { getDbClient } from '../localDb/client/current';
import { backfillLegacyImDefaultRoutes } from './shared/channelDefaultRouteSync.js';
import type { ImOrchestratorConfig } from './shared/types.js';

export interface PrepareImDefaultSettingsChangePorts {
  readOrchestratorConfig(channel: ImDefaultSettingsChannel): ImOrchestratorConfig | undefined;
  captureOwnerEpoch(): string;
  ownerEpochMatches(epoch: string): boolean;
  getDbClient(): ReturnType<typeof getDbClient>;
  assertWrite?(): void;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
}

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
  const ownerEpoch = ports.captureOwnerEpoch();
  const dbClient = ports.getDbClient();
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
    throw err;
  }
  if (!ports.ownerEpochMatches(ownerEpoch)) {
    ports.log.warn('default route backfill raced an owner switch; save aborted for retry', { channel });
    throw new Error('app session owner changed during backfill; retry the save');
  }
  ports.assertWrite?.();
  return {
    assertStillCurrent: (): void => {
      if (!ports.ownerEpochMatches(ownerEpoch) || ports.getDbClient() !== dbClient) {
        throw new Error('app session owner or database changed while the settings save waited; retry the save');
      }
    },
  };
}
