const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export function parseChatInvitationToken(input: string): string | null {
  if (typeof input !== 'string' || input.length > 8192) return null;
  const text = input.trim();
  if (TOKEN.test(text)) return text;
  return /^(?:cindy|cindycn|cindydev):\/\/chat-invite\/([A-Za-z0-9_-]{43})$/.exec(text)?.[1] ?? null;
}

export function parseChatInvitationShareId(input: string): string | null {
  if (typeof input !== 'string' || input.length > 8192) return null;
  const links = input.trim().match(/https?:\/\/(?:\[[0-9A-Fa-f:.]+\])?[^\s<>"'，。！？、（）「」“”‘’[\])]+/g)
    ?.map(link => link.replace(/[.,;!]+$/, ''))
    .filter(link => { try { return new URL(link).pathname.startsWith('/chat-invite/'); } catch { return false; } });
  if (links?.length !== 1) return null;
  try {
    const url = new URL(links[0]);
    if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))) return null;
    return /^\/chat-invite\/([A-Za-z0-9_-]{32})$/.exec(url.pathname)?.[1] ?? null;
  } catch { return null; }
}

const GROUP_ADDRESS = /^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/;

export function parseGroupPublicAddress(input: string): string | null {
  if (typeof input !== 'string' || input.length > 8192) return null;
  const text = input.trim();
  const native = /^(?:cindy|cindycn|cindydev):\/\/public-group\/([^/?#\s]+)$/.exec(text)?.[1];
  if (native !== undefined) return GROUP_ADDRESS.test(native) ? native : null;
  const links = text.match(/https?:\/\/(?:\[[0-9A-Fa-f:.]+\])?[^\s<>"'，。！？、（）「」“”‘’[\])]+/g)
    ?.map(link => link.replace(/[.,;!]+$/, ''))
    .filter(link => { try { return new URL(link).pathname.startsWith('/g/'); } catch { return false; } });
  if (links?.length !== 1) return null;
  try {
    const url = new URL(links[0]);
    if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))) return null;
    const address = /^\/g\/([^/]+)$/.exec(url.pathname)?.[1];
    return address && GROUP_ADDRESS.test(address) ? address : null;
  } catch { return null; }
}
