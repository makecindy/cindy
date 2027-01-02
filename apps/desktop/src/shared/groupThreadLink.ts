import { DEEP_LINK_SCHEME_RE_GROUP } from './deepLinkSchemes';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const GROUP_THREAD_LINK_SOURCE = `${DEEP_LINK_SCHEME_RE_GROUP}://group-thread/${uuid}/${uuid}/${uuid}`;
const groupThreadLink = new RegExp(`^${GROUP_THREAD_LINK_SOURCE}$`);

export function parseGroupThreadLink(url: string) {
  if (typeof url !== 'string' || !groupThreadLink.test(url)) return null;
  const [, , , groupId, threadRootId, messageId] = url.split('/');
  if (!groupId || !threadRootId || !messageId || threadRootId === messageId) return null;
  return { type: 'chat-message' as const, groupId, threadRootId, messageId };
}
