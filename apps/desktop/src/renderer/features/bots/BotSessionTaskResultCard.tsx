import { readBotCollaborationMeta } from '../../../shared/botCollaboration';
import { BotTaskCard } from './BotCollaborationCard';

export function BotSessionTaskResultCard({
  data,
  sessionId,
  attached = false,
}: {
  data?: Record<string, unknown>;
  sessionId?: string;
  attached?: boolean;
}) {
  const card = readBotCollaborationMeta(data);
  if (card?.role !== 'delegation-result' || !card.result) return null;
  return <BotTaskCard card={card} sessionId={sessionId} attached={attached} />;
}
