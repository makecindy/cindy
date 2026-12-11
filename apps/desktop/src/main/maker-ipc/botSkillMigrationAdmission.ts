import { eq } from 'drizzle-orm';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { botProfiles } from '../localDb/schema.js';

export class BotSkillMigrationAdmissionError extends Error {
  readonly code = 'PRECONDITION_FAILED';
}

export interface BotSkillMigrationAdmission {
  ownerId: string;
  assertWritable(): void;
  verifyBot(botId: string): Promise<void>;
  readProjectMode(botId: string): Promise<boolean>;
}

let captureHostWriteAdmission: (() => () => void) | undefined;

export function setBotSkillMigrationWriteAdmission(capture?: () => () => void): void {
  captureHostWriteAdmission = capture;
}

export function captureBotSkillMigrationAdmission(ownerRoot: string): BotSkillMigrationAdmission {
  const owner = getActiveDataOwnerPushStamp();
  const database = getCurrentDbClientSnapshot();
  const checkHostWrite = captureHostWriteAdmission?.();
  if (!owner.dataOwnerId || !database || database.userId !== owner.dataOwnerId) {
    throw new BotSkillMigrationAdmissionError('MIGRATION_OWNER_CHANGED');
  }
  const assertWritable = () => {
    const current = getActiveDataOwnerPushStamp();
    if (isAppSessionBoundaryPending() || current.dataOwnerId !== owner.dataOwnerId ||
      current.ownerGeneration !== owner.ownerGeneration || getCurrentDbClientSnapshot() !== database ||
      ownerScopedUserDataPath() !== ownerRoot) {
      throw new BotSkillMigrationAdmissionError('MIGRATION_OWNER_CHANGED');
    }
    try {
      checkHostWrite?.();
    } catch (cause) {
      throw new BotSkillMigrationAdmissionError('MIGRATION_PROFILE_UNAVAILABLE', { cause });
    }
  };
  return {
    ownerId: owner.dataOwnerId,
    assertWritable,
    async readProjectMode(botId) {
      const { readTeammateProjectMode } = await import('./botWorkspaceRuntime.js');
      return readTeammateProjectMode(botId, database.client);
    },
    async verifyBot(botId) {
      assertWritable();
      const [bot] = await database.client.drizzle.select({ status: botProfiles.status })
        .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
      assertWritable();
      if (!bot || bot.status === 'deleting') throw new BotSkillMigrationAdmissionError('MIGRATION_BOT_UNAVAILABLE');
    },
  };
}
