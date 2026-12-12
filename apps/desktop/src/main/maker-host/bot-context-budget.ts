import { and, eq } from 'drizzle-orm';

import { normalizeContextWindowBudget } from '../../shared/sessionContextWindowBudget.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfileVersions, botProfiles, botSessionLinks } from '../localDb/schema.js';
import { readBuddyContextWindowDefault } from './bot-context-window-default-store.js';

function parseCapabilities(capabilitiesJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(capabilitiesJson) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function readBotContextWindowBudget(sessionId: string): Promise<number | null> {
  try {
    const [row] = await getDbClient().drizzle
      .select({ capabilitiesJson: botProfileVersions.capabilitiesJson })
      .from(botSessionLinks)
      .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .innerJoin(
        botProfileVersions,
        and(
          eq(botProfileVersions.botId, botProfiles.id),
          eq(botProfileVersions.version, botProfiles.currentVersion),
        ),
      )
      .where(eq(botSessionLinks.sessionId, sessionId))
      .limit(1);
    if (!row) return null;
    return normalizeContextWindowBudget(parseCapabilities(row.capabilitiesJson).contextWindowBudget)
      ?? readBuddyContextWindowDefault();
  } catch {
    return null;
  }
}
