const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export type ChatInvitationShareRegion = 'cn' | 'global';

const SHARE_HOST_REGION = new Map<string, ChatInvitationShareRegion>([
  ['share.cindy.com.cn', 'cn'],
  ['share.cindy.app', 'global'],
]);

export function parseChatInvitationToken(input: string): string | null {
  if (typeof input !== 'string' || input.length > 8192) return null;
  const text = input.trim();
  if (TOKEN.test(text)) return text;
  return /^(?:cindy|cindycn|cindydev):\/\/chat-invite\/([A-Za-z0-9_-]{43})$/.exec(text)?.[1] ?? null;
}

function chatInvitationShare(input: string): { id: string; url: URL } | null {
  if (typeof input !== 'string' || input.length > 8192) return null;
  const links = input.trim().match(/https?:\/\/(?:\[[0-9A-Fa-f:.]+\])?[^\s<>"'，。！？、（）「」“”‘’[\])]+/g)
    ?.map(link => link.replace(/[.,;!]+$/, ''))
    .filter(link => { try { return new URL(link).pathname.startsWith('/chat-invite/'); } catch { return false; } });
  if (links?.length !== 1) return null;
  try {
    const url = new URL(links[0]);
    if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))) return null;
    const id = /^\/chat-invite\/([A-Za-z0-9_-]{32})$/.exec(url.pathname)?.[1];
    return id ? { id, url } : null;
  } catch { return null; }
}

export function parseChatInvitationShareId(input: string): string | null {
  return chatInvitationShare(input)?.id ?? null;
}

export function foreignChatInvitationRegion(input: string, ownShareBaseUrl: string,
  ownRegion: 'cn' | 'global' | 'dev'): ChatInvitationShareRegion | null {
  const share = chatInvitationShare(input);
  return share ? foreignShareRegion(share.url, ownShareBaseUrl, ownRegion) : null;
}
export function chatInvitationShareHostRegion(input: string): ChatInvitationShareRegion | null {
  const share = chatInvitationShare(input);
  if (!share) return null;
  const host = share.url.hostname.toLowerCase().replace(/\.$/, '');
  return SHARE_HOST_REGION.get(host) ?? null;
}


function foreignShareRegion(url: URL, ownShareBaseUrl: string,
  ownRegion: 'cn' | 'global' | 'dev'): ChatInvitationShareRegion | null {
  let own: URL;
  try { own = new URL(ownShareBaseUrl); } catch { return null; }
  const normalize = (host: string) => host.toLowerCase().replace(/\.$/, '');
  const host = normalize(url.hostname);
  if (host === normalize(own.hostname)) return null;
  const region = SHARE_HOST_REGION.get(host);
  return region && region !== ownRegion ? region : null;
}

const GROUP_ADDRESS = /^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/;

function groupPublicAddress(input: string): { address: string; url: URL | null } | null {
  if (typeof input !== 'string' || input.length > 8192) return null;
  const text = input.trim();
  const native = /^(?:cindy|cindycn|cindydev):\/\/public-group\/([^/?#\s]+)$/.exec(text)?.[1];
  if (native !== undefined) return GROUP_ADDRESS.test(native) ? { address: native, url: null } : null;
  const links = text.match(/https?:\/\/(?:\[[0-9A-Fa-f:.]+\])?[^\s<>"'，。！？、（）「」“”‘’[\])]+/g)
    ?.map(link => link.replace(/[.,;!]+$/, ''))
    .filter(link => { try { return new URL(link).pathname.startsWith('/g/'); } catch { return false; } });
  if (links?.length !== 1) return null;
  try {
    const url = new URL(links[0]);
    if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))) return null;
    const address = /^\/g\/([^/]+)$/.exec(url.pathname)?.[1];
    return address && GROUP_ADDRESS.test(address) ? { address, url } : null;
  } catch { return null; }
}

export function parseGroupPublicAddress(input: string): string | null {
  return groupPublicAddress(input)?.address ?? null;
}

export function groupPublicAddressHostRegion(input: string): ChatInvitationShareRegion | null {
  const group = groupPublicAddress(input);
  if (!group?.url) return null;
  const host = group.url.hostname.toLowerCase().replace(/\.$/, '');
  return SHARE_HOST_REGION.get(host) ?? null;
}

export function foreignGroupPublicAddressRegion(input: string, ownShareBaseUrl: string,
  ownRegion: 'cn' | 'global' | 'dev'): ChatInvitationShareRegion | null {
  const group = groupPublicAddress(input);
  return group?.url ? foreignShareRegion(group.url, ownShareBaseUrl, ownRegion) : null;
}
