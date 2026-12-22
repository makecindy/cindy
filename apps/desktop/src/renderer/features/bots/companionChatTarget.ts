export const PARTNER_TASK_DONE_VISIT_PARAM = 'partnerTaskDoneVisit';

export function companionChatTarget(pathname: string, search = ''): string | null {
  if (!pathname.startsWith('/bots/')) return null;
  try {
    if (
      pathname.split('/').some((segment) => {
        const id = decodeURIComponent(segment);
        return id === '.' || id === '..' || id.includes('\\');
      })
    )
      return null;
  } catch {
    return null;
  }
  const match =
    /^\/(bots\/(?:groups\/[^/?#]+|remote\/[^/?#]+\/[^/?#]+|[^/?#]+))(?:\/session\/[^/?#]+)?$/.exec(
      pathname,
    );
  if (!match || /[\\\s]/.test(pathname)) return null;
  const path = '/' + match[1];
  if (['/bots/list', '/bots/roster', '/bots/market', '/bots/groups', '/bots/remote'].includes(path))
    return null;
  if (path.startsWith('/bots/groups/')) {
    if (path !== pathname) return null;
    return new URLSearchParams(search).get('conversationKind') === 'direct'
      ? path + '?conversationKind=direct'
      : path;
  }
  return path;
}

export function isCompanionChatTarget(target: string): boolean {
  const [path, search] = target.split('?');
  return companionChatTarget(path, search) === target;
}

const GROUP_MESSAGE_UUID_RE = /^[0-9a-f-]{36}$/i;

export function companionWindowBootRoute(target: string): string | null {
  const queryIndex = target.indexOf('?');
  const pathname = queryIndex >= 0 ? target.slice(0, queryIndex) : target;
  const search = queryIndex >= 0 ? target.slice(queryIndex + 1) : '';
  const base = companionChatTarget(pathname, search);
  if (!base) return null;
  if (!search) return base;

  const incoming = new URLSearchParams(search);
  const [basePath, baseSearch = ''] = base.split('?');
  if (!basePath.startsWith('/bots/groups/')) {
    const values = incoming.getAll(PARTNER_TASK_DONE_VISIT_PARAM);
    if (values.length !== 1 || [...incoming.keys()].some(key => key !== PARTNER_TASK_DONE_VISIT_PARAM)) return null;
    try {
      const owner = JSON.parse(values[0]!);
      if (owner !== null && (typeof owner !== 'string' || owner.length > 256)) return null;
    } catch {
      return null;
    }
    return `${basePath}?${incoming}`;
  }

  const out = new URLSearchParams(baseSearch);
  const messageId = incoming.get('messageId');
  const threadRootId = incoming.get('threadRootId');
  for (const key of incoming.keys()) {
    if (key !== 'conversationKind' && key !== 'messageId' && key !== 'threadRootId') {
      return null;
    }
  }
  if (incoming.has('conversationKind') && incoming.get('conversationKind') !== 'direct') {
    return null;
  }
  if (threadRootId !== null && !messageId) return null;
  if (messageId !== null) {
    if (!GROUP_MESSAGE_UUID_RE.test(messageId)) return null;
    out.set('messageId', messageId);
  }
  if (threadRootId !== null) {
    if (!GROUP_MESSAGE_UUID_RE.test(threadRootId)) return null;
    out.set('threadRootId', threadRootId);
  }
  const serialized = out.toString();
  return serialized ? `${basePath}?${serialized}` : basePath;
}
