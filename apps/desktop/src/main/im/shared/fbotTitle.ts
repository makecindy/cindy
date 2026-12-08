import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { persistInitialTaskTitle as persistChannelSourceTitle, refineCreatedTaskTitle } from '../../maker-ipc/createdTaskTitles.js';

export { persistChannelSourceTitle };

export const FBOT_TITLE_PREFIX = 'FBot · ';
export const FBOT_DRAFT_TITLE = `${FBOT_TITLE_PREFIX}New`;

export function fbotTitle(displayName: string, prefix: string = FBOT_TITLE_PREFIX): string {
  const name = normalizeAutoTitle(displayName);
  return normalizeAutoTitle(`${prefix}${name || 'New'}`);
}

export function generateAndPersistFbotTitle(
  sessionId: string,
  seedText: string,
  prefix = FBOT_TITLE_PREFIX,
  initialTitle = FBOT_DRAFT_TITLE,
  compose?: (topic: string) => Promise<string | null>,
): Promise<string | null> {
  const format = (topic: string) => fbotTitle(topic, prefix);
  return refineCreatedTaskTitle(sessionId, seedText, { initialTitle, format, compose });
}
