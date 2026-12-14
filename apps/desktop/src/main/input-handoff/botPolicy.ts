import { and, eq } from 'drizzle-orm';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../localDb/schema.js';

export async function isInputHandoffDisabledForSession(sessionId: string): Promise<boolean> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({ config: botProfileVersions.capabilitiesJson })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .innerJoin(
      botProfileVersions,
      and(eq(botProfileVersions.botId, botProfiles.id), eq(botProfileVersions.version, botProfiles.currentVersion)),
    )
    .where(and(eq(botSessionLinks.sessionId, sessionId), eq(sessions.source, 'bot')))
    .limit(1);
  if (!row) return false;
  return readInputHandoffSetting(row.config) === false;
}

export function readInputHandoffSetting(capabilitiesJson: string): boolean {
  try {
    const parsed = JSON.parse(capabilitiesJson) as unknown;
    if (parsed && typeof parsed === 'object' && (parsed as { inputHandoff?: unknown }).inputHandoff === false) return false;
  } catch {
  }
  return true;
}
