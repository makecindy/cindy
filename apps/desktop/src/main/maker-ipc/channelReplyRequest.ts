/** Exact accepted input named by a host-stamped handoff, never a last-message heuristic. */
export interface ChannelReplyRequest { sessionId: string; clientId: string }
/** A known destination failed reauthorization; callers must expose this pre-dispatch failure. */
export class ChannelReplyUnavailableError extends Error {
  constructor() { super('CHANNEL_REPLY_SOURCE_UNAVAILABLE: the original reply destination could not be verified; no fallback message was sent'); }
}
