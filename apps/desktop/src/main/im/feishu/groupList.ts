import type { FeishuIM } from '@cindy/im';

import { safeImAvatarUrl } from '../../../shared/imChatSettings.js';
import type { ImChatEntry } from '../shared/chatSources.js';

const GROUP_LIST_CACHE_MS = 30_000;
const GROUP_LIST_MAX_PAGES = 10;
const GROUP_LIST_PAGE_SIZE = 100;

type GroupListPorts = Pick<FeishuIM, 'callApi'>;

let cache: { botAppId: string; at: number; groups: ImChatEntry[] } | null = null;
let inflight: { botAppId: string; promise: Promise<ImChatEntry[]> } | null = null;

async function fetchBotGroups(im: GroupListPorts): Promise<ImChatEntry[]> {
  const groups: ImChatEntry[] = [];
  let pageToken: string | null = null;
  for (let page = 0; page < GROUP_LIST_MAX_PAGES; page += 1) {
    const res = await im.callApi({
      method: 'GET',
      path: '/open-apis/im/v1/chats',
      params: {
        page_size: String(GROUP_LIST_PAGE_SIZE),
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    });
    const data = (res.data ?? {}) as {
      items?: Array<{ chat_id?: unknown; name?: unknown; avatar?: unknown }>;
      has_more?: unknown;
      page_token?: unknown;
    };
    for (const item of data.items ?? []) {
      if (typeof item.chat_id !== 'string' || !item.chat_id.startsWith('oc_')) continue;
      const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : null;
      groups.push({ chatId: item.chat_id, name, avatarUrl: safeImAvatarUrl(item.avatar), kind: 'group' });
    }
    if (data.has_more !== true || typeof data.page_token !== 'string' || !data.page_token) break;
    pageToken = data.page_token;
  }
  return groups;
}

export async function feishuBotGroups(im: GroupListPorts, botAppId: string, refresh = false): Promise<ImChatEntry[]> {
  if (!refresh && cache && cache.botAppId === botAppId && Date.now() - cache.at < GROUP_LIST_CACHE_MS) {
    return cache.groups;
  }
  if (inflight && inflight.botAppId === botAppId) return inflight.promise;
  const promise = fetchBotGroups(im).then((groups) => {
    cache = { botAppId, at: Date.now(), groups };
    return groups;
  });
  inflight = { botAppId, promise };
  try {
    return await promise;
  } finally {
    if (inflight?.promise === promise) inflight = null;
  }
}

export function cachedFeishuGroupAvatar(botAppId: string, chatId: string): string | null {
  return cache?.botAppId === botAppId ? cache.groups.find((group) => group.chatId === chatId)?.avatarUrl ?? null : null;
}

export const __testing = {
  resetCache(): void {
    cache = null;
    inflight = null;
  },
};
