export interface ChannelReplyRequest { sessionId: string; clientId: string }
export class ChannelReplyUnavailableError extends Error {
  constructor() { super('CHANNEL_REPLY_SOURCE_UNAVAILABLE: the original reply destination could not be verified; no fallback message was sent'); }
}
