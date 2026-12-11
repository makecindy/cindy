export interface BotSessionRoleLike {
  role?: unknown;
  kind?: unknown;
}

export function isBotGroupLaneSession(session: BotSessionRoleLike | null | undefined): boolean {
  return !!session && (session.role === 'group' || session.kind === 'group');
}

export function withoutBotGroupLanes<T extends BotSessionRoleLike>(sessions: readonly T[]): T[] {
  return sessions.filter((session) => !isBotGroupLaneSession(session));
}

export function isBotChannelLaneSession(session: BotSessionRoleLike | null | undefined): boolean {
  return !!session && (session.role === 'channel' || session.kind === 'channel');
}

export function isBotHiddenLaneSession(session: BotSessionRoleLike | null | undefined): boolean {
  return isBotGroupLaneSession(session) || isBotChannelLaneSession(session);
}

export function withoutBotHiddenLanes<T extends BotSessionRoleLike>(sessions: readonly T[]): T[] {
  return sessions.filter((session) => !isBotHiddenLaneSession(session));
}
