import type { LiziMcpSessionContext } from '@cindy/mcps';

const NON_DESKTOP_SETUP_SOURCES = new Set([
  'feishu',
  'feishu-hook',
  'discord',
  'discord-hook',
  'slack-hook',
  'telegram',
  'wecom',
  'wecom-hook',
  'dingtalk-hook',
  'imessage',
]);

const headlessTurnDepthBySession = new Map<string, number>();

export function beginHeadlessGhostSetupTurn(sessionId: string): () => void {
  headlessTurnDepthBySession.set(
    sessionId,
    (headlessTurnDepthBySession.get(sessionId) ?? 0) + 1,
  );
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (headlessTurnDepthBySession.get(sessionId) ?? 1) - 1;
    if (next > 0) headlessTurnDepthBySession.set(sessionId, next);
    else headlessTurnDepthBySession.delete(sessionId);
  };
}

export function isHeadlessGhostSetupTurn(sessionId: string): boolean {
  return (headlessTurnDepthBySession.get(sessionId) ?? 0) > 0;
}

export function ghostSetupInteractionSessionId(
  context: LiziMcpSessionContext | undefined,
): string | null {
  // Device Link routes setup replies to the peer, which cannot resolve a viewer-local prompt.
  if (context?.deviceId) return null;
  if (context?.sessionId && isHeadlessGhostSetupTurn(context.sessionId)) return null;
  const source = context?.vendorOptions?.source;
  if (typeof source === 'string' && NON_DESKTOP_SETUP_SOURCES.has(source)) return null;
  return context?.sessionId ?? null;
}
