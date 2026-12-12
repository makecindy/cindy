export interface BotDmThreadSummary {
  sessionId: string;
  rootSessionId: string;
  rootClientId: string;
  replyCount: number;
  lastReplyAt: number | null;
  lastAssistantAt: number | null;
  createdAt: number;
}
