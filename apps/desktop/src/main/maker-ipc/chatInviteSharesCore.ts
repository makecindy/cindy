const shareId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{32}$/.test(v);
const inviteToken = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);

export interface InviteShareAccess {
  assertWritable(): void;
  assertDeliveryCurrent(): void;
  signal?: AbortSignal;
}

export function createChatInviteShares(ports: {
  endpoint(): string;
  packaged(): boolean;
  region(): string;
  account(): { ownerGeneration?: number; user?: { id: string } | null; mode: string };
  realm(): string;
  token(): string | null;
  refresh(): Promise<boolean>;
  fetch(url: string, init: RequestInit): Promise<Response>;
}) {
  function chatInviteShareBase() {
    try {
      const url = new URL(ports.endpoint());
      const local = !ports.packaged() && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || (url.protocol !== 'https:' && !local)) throw Error();
      return url.origin;
    } catch { throw Error('CHAT_ENDPOINT_UNAVAILABLE'); }
  }

  function bind(access: InviteShareAccess) {
    const base = chatInviteShareBase();
    const { ownerGeneration, mode, user } = ports.account();
    const owner = user?.id;
    const realm = ports.realm();
    const delivery = () => {
      access.signal?.throwIfAborted();
      access.assertDeliveryCurrent();
      const now = ports.account();
      if (now.ownerGeneration !== ownerGeneration || now.mode !== mode || now.user?.id !== owner || ports.realm() !== realm ||
          chatInviteShareBase() !== base) throw Error('OWNER_CHANGED');
    };
    const admit = () => { delivery(); access.assertWritable(); };
    async function request(route: string, authenticated: boolean, body?: Record<string, unknown>) {
      for (let attempt = 0; attempt < 2; attempt++) {
        admit();
        const token = authenticated ? ports.token() : null;
        if (authenticated && !token) throw Error('AUTH_REQUIRED');
        const timeout = AbortSignal.timeout(20000);
        let value: Record<string, unknown>;
        let response: Response;
        try {
          response = await ports.fetch(base + route, { method: 'POST', redirect: 'error', cache: 'no-store',
            signal: access.signal ? AbortSignal.any([timeout, access.signal]) : timeout,
            headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
            body: body && JSON.stringify({ ...body, ...(authenticated ? { authRealm: realm } : {}) }) });
          const reader = response.body?.getReader();
          if (!reader) throw Error();
          const chunks: Uint8Array[] = [];
          let size = 0;
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              size += part.value.byteLength;
              if (size > 8192) throw Error();
              chunks.push(part.value);
            }
          } finally { await reader.cancel(); }
          value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch { delivery(); throw Error('REQUEST_FAILED'); }
        delivery();
        if (authenticated && !attempt && response.status === 401 && (value?.error as { code?: string })?.code === 'TOKEN_EXPIRED') {
          admit();
          if (await ports.refresh()) continue;
          delivery();
        }
        if (response.status !== 200) throw Error(response.status === 404 ? 'INVITATION_NOT_FOUND' : response.status === 401 ? 'AUTH_REQUIRED' : 'REQUEST_FAILED');
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('CHAT_RESPONSE_INVALID');
        return value;
      }
      throw Error('AUTH_REQUIRED');
    }
    return { base, delivery, admit, request };
  }

  return {
    chatInviteShareBase,
    async createChatInviteShare(groupId: string, token: string, actorId: string, access: InviteShareAccess) {
      const ctx = bind(access);
      const region = ports.region() === 'global' ? 'global' : 'cn';
      const value = await ctx.request('/api/shares', true, { kind: 'chat-invite', reference: groupId, token, actorId, region,
        lang: region === 'cn' ? 'zh-CN' : 'en', includeAttribution: true });
      ctx.delivery();
      if (value.schemaVersion !== 1 || value.kind !== 'chat-invite' || value.includeAttribution !== true ||
          !shareId(value.shareId) || value.url !== ctx.base + '/chat-invite/' + value.shareId) throw Error('CHAT_RESPONSE_INVALID');
      return value.url as string;
    },
    async resolveChatInviteShare(id: string, access: InviteShareAccess) {
      if (!shareId(id)) throw Error('INVALID_INPUT');
      const ctx = bind(access);
      const value = await ctx.request('/api/chat-invites/' + id + '/token', false);
      ctx.delivery();
      if (!inviteToken(value.token)) throw Error('CHAT_RESPONSE_INVALID');
      return value.token;
    },
    async notifyChatInviteRevoked(id: string, access: InviteShareAccess) {
      if (!shareId(id)) return;
      const ctx = bind(access);
      for (let attempt = 0; attempt < 2; attempt++) {
        ctx.admit();
        try {
          const value = await ctx.request('/api/chat-invites/' + id + '/revoked', true, {});
          ctx.delivery();
          if (value.revoked === true) return;
        } catch (error) {
          ctx.delivery();
          if (attempt) throw error;
        }
      }
      throw Error('CHAT_RESPONSE_INVALID');
    },
  };
}
