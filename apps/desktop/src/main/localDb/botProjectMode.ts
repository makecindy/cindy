import { and, eq } from 'drizzle-orm';
import { readBotProjectMode } from '../../shared/botProjectMode.js';
import { getDbClient } from './client/current.js';
import { botProfileVersions, botProfiles } from './schema.js';

export async function readTeammateProjectMode(botId: string, client = getDbClient()): Promise<boolean> {
  const [row] = await client.drizzle
    .select({ config: botProfileVersions.capabilitiesJson })
    .from(botProfiles)
    .innerJoin(botProfileVersions, and(
      eq(botProfileVersions.botId, botProfiles.id),
      eq(botProfileVersions.version, botProfiles.currentVersion),
    ))
    .where(eq(botProfiles.id, botId))
    .limit(1);
  try {
    return readBotProjectMode(JSON.parse(row?.config ?? '{}') as Record<string, unknown>);
  } catch {
    return false;
  }
}
