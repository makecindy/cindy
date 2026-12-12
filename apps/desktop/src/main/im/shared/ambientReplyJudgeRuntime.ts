import { eq } from 'drizzle-orm';

import { getDbClient } from '../../localDb/client/current';
import { botProfiles } from '../../localDb/schema';
import { getMaker } from '../../maker-host/index';
import { requestUtilityText } from '../../utility-model/oneShotCandidates';
import { createAmbientReplyJudge, type AmbientReplyJudge } from './ambientReplyJudge';

let shared: AmbientReplyJudge | null = null;

export function getAmbientReplyJudge(): AmbientReplyJudge {
  if (!shared) {
    shared = createAmbientReplyJudge((prompt, opts) => requestUtilityText(getMaker(), prompt, { ...opts, source: 'ambient-reply' }));
  }
  return shared;
}

export function describeCompanionForAmbientJudge(
  botId: string,
): () => Promise<{ name: string; description: string }> {
  return async () => {
    const [row] = await getDbClient()
      .drizzle.select({ displayName: botProfiles.displayName, description: botProfiles.description })
      .from(botProfiles)
      .where(eq(botProfiles.id, botId))
      .limit(1);
    return { name: row?.displayName ?? '', description: row?.description ?? '' };
  };
}
