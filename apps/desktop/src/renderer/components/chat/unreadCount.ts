export interface UnreadCountMessage {
  clientId: string;
  role: string;
  isSyntheticTrigger?: boolean;
  delivery?: string;
  systemCardType?: string;
}

export interface CollectUnreadKeysArgs {
  prevIds: ReadonlySet<string>;
  messages: readonly UnreadCountMessage[];
  nearBottom: boolean;
  isLocalUserSend?: (clientId: string) => boolean;
}

function isTurnBoundary(m: UnreadCountMessage): boolean {
  if (m.role === 'user') return m.delivery !== 'steer';
  return (
    m.role === 'assistant' &&
    (m.systemCardType === 'cindy-make' ||
      m.systemCardType === 'cindy-make-doctor' ||
      m.systemCardType === 'review')
  );
}

const UNKNOWN_TURN_KEY = 'turn:';

export interface UnreadKeyUpdate {
  keys: string[];
  supersedes: string[];
}

export function collectUnreadKeys({
  prevIds,
  messages,
  nearBottom,
  isLocalUserSend,
}: CollectUnreadKeysArgs): UnreadKeyUpdate {
  const none: UnreadKeyUpdate = { keys: [], supersedes: [] };
  if (nearBottom) return none;
  let start = 0;
  if (prevIds.size > 0) {
    let lastSeenIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (prevIds.has(messages[i].clientId)) {
        lastSeenIdx = i;
        break;
      }
    }
    if (lastSeenIdx === -1) return none;
    start = lastSeenIdx + 1;
  }
  let turnKey = UNKNOWN_TURN_KEY;
  let boundaryBeforeStart = false;
  for (let i = start - 1; i >= 0; i--) {
    if (isTurnBoundary(messages[i])) {
      turnKey = `turn:${messages[i].clientId}`;
      boundaryBeforeStart = !prevIds.has(messages[i].clientId);
      break;
    }
  }
  const keys = new Set<string>();
  const supersedes: string[] = [];
  for (let i = start; i < messages.length; i++) {
    const m = messages[i];
    if (isTurnBoundary(m)) {
      turnKey = `turn:${m.clientId}`;
      boundaryBeforeStart = false;
    }
    if (prevIds.has(m.clientId)) continue;
    if (m.isSyntheticTrigger) continue;
    if (m.role === 'assistant') {
      keys.add(turnKey);
      if (boundaryBeforeStart && !supersedes.includes(UNKNOWN_TURN_KEY)) {
        supersedes.push(UNKNOWN_TURN_KEY);
      }
    } else if (m.role === 'ask_user' || m.role === 'plan_review') {
      keys.add(m.clientId);
    } else if (m.role === 'user' && prevIds.size > 0 && isLocalUserSend?.(m.clientId) === false) {
      keys.add(m.clientId);
    }
  }
  return { keys: [...keys], supersedes };
}
