import { and, eq } from 'drizzle-orm';
import type { getDbClient } from '../client/current.js';
import { botProfiles, botProfileVersions } from '../schema.js';
import { migrateBotProfileFolder, readBotProfileFolder } from '../../maker-ipc/botProfileFolder.js';
import { syncBotProfileFromFolder } from '../../maker-ipc/botProfileFolderSync.js';
import { parseJson, safeJson } from './botProfileWriterCore.js';

export async function reconcileBotProfileFolderCore(
  botId: string,
  owner: { client: ReturnType<typeof getDbClient>; userDataDir: string; assertCurrent(): void; assertWritable?: () => void },
  legacyUserDataDir: string,
  warn: (message: string, fields: Record<string, unknown>) => void,
): Promise<{ from: number; to: number } | null> {
  const { userDataDir, client } = owner;
  let derived: { from: number; to: number } | null = null;
  const db = client.drizzle;
  try {
    await syncBotProfileFromFolder(botId, {
      readSnapshot: async (id) => {
        owner.assertCurrent();
        const [profile] = await db
          .select({ currentVersion: botProfiles.currentVersion })
          .from(botProfiles)
          .where(eq(botProfiles.id, id))
          .limit(1);
        if (!profile) return null;
        const [version] = await db
          .select()
          .from(botProfileVersions)
          .where(
            and(
              eq(botProfileVersions.botId, id),
              eq(botProfileVersions.version, profile.currentVersion),
            ),
          )
          .limit(1);
        if (!version) return null;
        return {
          identitySource: version.identitySource,
          config: parseJson(version.capabilitiesJson),
          currentVersion: profile.currentVersion,
        };
      },
      readFolder: (id) => { owner.assertCurrent(); return readBotProfileFolder(userDataDir, id); },
      seedFolder: async (id, seed) => {
        owner.assertCurrent();
        await migrateBotProfileFolder(userDataDir, id, seed, legacyUserDataDir, owner.assertWritable);
      },
      deriveVersion: async (input) => {
        owner.assertCurrent();
        const result = await client.tx<{ currentVersion: number }>('bots.updateProfile', {
          id: input.botId,
          identitySource: input.identitySource,
          capabilitiesJson: safeJson(input.config),
          profileContentChanged: true,
          expectedCurrentVersion: input.expectedCurrentVersion,
          now: Date.now(),
        }, undefined, owner.assertWritable);
        derived = { from: input.expectedCurrentVersion, to: result.currentVersion };
      },
    });
  } catch (cause) {
    owner.assertCurrent();
    owner.assertWritable?.();
    warn('reconcile bot profile folder failed', { botId, error: String(cause) });
  }
  owner.assertCurrent();
  return derived;
}
