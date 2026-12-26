import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
export interface BlueBubblesAttachment {
  guid: string;
  transferName?: string;
  mimeType?: string;
  totalBytes?: number;
}

export interface BlueBubblesChat {
  guid: string;
  displayName?: string;
  participants?: Array<{ address: string; service?: string }>;
}

export interface BlueBubblesMessage {
  guid: string;
  text?: string | null;
  isFromMe: boolean;
  service?: string | null;
  tempGuid?: string;
  error?: number | string;
  dateCreated: number;
  handle?: { address: string; service?: string };
  chats?: BlueBubblesChat[];
  attachments?: BlueBubblesAttachment[];
  threadOriginatorGuid?: string;
  associatedMessageGuid?: string;
  associatedMessageType?: number | string;
  replyToGuid?: string | null;
  attributedBody?: unknown;
}

export const BLUEBUBBLES_REACTIONS = ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question'] as const;
export type BlueBubblesReaction = (typeof BLUEBUBBLES_REACTIONS)[number];
export interface BlueBubblesCapabilities {
  privateApi: boolean;
  helperConnected: boolean;
  enhanced: boolean;
}

const WITH_MESSAGE = 'chats,chats.participants,attachments,attributed-body';
export const BLUEBUBBLES_MAX_BYTES = 64 * 1024 * 1024;
export const BLUEBUBBLES_ORIGINAL_MAX_BYTES = 4 * 1024 * 1024 * 1024;

export function blueBubblesOrigin(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || url.search || url.hash || !['', '/'].includes(url.pathname)) {
    throw new Error('BLUEBUBBLES_INVALID_ORIGIN');
  }
  return url.origin;
}

export class BlueBubblesApiError extends Error {
  constructor(readonly code: string) { super(code); }
}

export const AUTOMATION_DENIED = 'BLUEBUBBLES_AUTOMATION_DENIED';

async function readResponseBytes(response: Response, limit: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new BlueBubblesApiError('BLUEBUBBLES_EMPTY_RESPONSE');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new BlueBubblesApiError('BLUEBUBBLES_RESPONSE_TOO_LARGE');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return Buffer.concat(chunks);
}

async function sendHttpError(response: Response, path: string): Promise<BlueBubblesApiError> {
  const fallback = new BlueBubblesApiError(`BLUEBUBBLES_HTTP_${response.status}`);
  if (response.status !== 500 || !['/api/v1/message/text', '/api/v1/message/attachment'].includes(path)) return fallback;
  try {
    const bytes = await readResponseBytes(response, 64 * 1024);
    const envelope = JSON.parse(bytes.toString('utf8'));
    const detail = envelope?.error?.message;
    const lastLine = typeof detail === 'string' ? detail.trimEnd().split('\n').pop() : '';
    if (envelope?.status === 500 && envelope.error?.type === 'iMessage Error'
      && /^(?:\d+:\d+: )?execution error: [^\r\n]+\(-1743\)$/.test(lastLine ?? '')) {
      return new BlueBubblesApiError(AUTOMATION_DENIED);
    }
  } catch { }
  return fallback;
}

export class BlueBubblesApi {
  readonly origin: string;
  private groupSendMethod: 'apple-script' | 'private-api' = 'apple-script';
  private privateApi = false;
  private helperConnected = false;
  constructor(origin: string, private readonly password: string, private readonly fetcher: typeof fetch = fetch) {
    this.origin = blueBubblesOrigin(origin);
    if (!password) throw new BlueBubblesApiError('BLUEBUBBLES_PASSWORD_REQUIRED');
  }
  get capabilities(): BlueBubblesCapabilities {
    return { privateApi: this.privateApi, helperConnected: this.helperConnected, enhanced: this.privateApi && this.helperConnected };
  }

  async request<T>(method: string, path: string, body?: unknown, binary = false, timeoutMs = 30_000, allowMissingData = false): Promise<T> {
    if (!path.startsWith('/api/v1/') || path.includes('#')) throw new BlueBubblesApiError('BLUEBUBBLES_INVALID_ROUTE');
    const url = new URL(path, this.origin);
    url.searchParams.set('password', this.password);
    try {
      const response = await this.fetcher(url, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        ...(body instanceof FormData ? { body } : body === undefined ? {} : {
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }),
      });
      if (!response.ok) throw await sendHttpError(response, path);
      const bytes = await readResponseBytes(response, BLUEBUBBLES_MAX_BYTES);
      if (binary) return bytes as T;
      const result = JSON.parse(bytes.toString('utf8')) as { status?: number; data?: T };
      if (result.status !== undefined && result.status !== 200) throw new BlueBubblesApiError('BLUEBUBBLES_API_ERROR');
      if (method !== 'DELETE' && !allowMissingData && !Object.hasOwn(result, 'data')) throw new BlueBubblesApiError('BLUEBUBBLES_INVALID_RESPONSE');
      return result.data as T;
    } catch (error) {
      if (error instanceof BlueBubblesApiError) throw error;
      throw new BlueBubblesApiError('BLUEBUBBLES_REQUEST_FAILED');
    }
  }

  recordServerInfo(info: { private_api?: boolean; helper_connected?: boolean }): void {
    this.privateApi = info.private_api === true;
    this.helperConnected = info.helper_connected === true;
    this.groupSendMethod = this.capabilities.enhanced ? 'private-api' : 'apple-script';
  }
  async info(): Promise<{ server_version?: string; private_api?: boolean; helper_connected?: boolean }> {
    const info = await this.request<{server_version?: string; private_api?: boolean; helper_connected?: boolean}>('GET', '/api/v1/server/info');
    this.recordServerInfo(info);
    return info;
  }
  iMessageAccount(): Promise<{ vetted_aliases?: unknown } | null> {
    return this.request('GET', '/api/v1/icloud/account', undefined, false, 2_000);
  }
  message(guid: string): Promise<BlueBubblesMessage> {
    return this.request('GET', `/api/v1/message/${encodeURIComponent(guid)}?with=${WITH_MESSAGE}`);
  }
  chat(guid: string): Promise<BlueBubblesChat> {
    return this.request('GET', `/api/v1/chat/${encodeURIComponent(guid)}?with=participants`);
  }
  history(chatGuid: string, after: number, before: number, offset = 0): Promise<BlueBubblesMessage[]> {
    return this.request('POST', '/api/v1/message/query', {
      chatGuid, after, before, offset, limit: 100, sort: 'ASC', with: WITH_MESSAGE.split(','),
    });
  }
  download(guid: string): Promise<Uint8Array> {
    return this.request('GET', `/api/v1/attachment/${encodeURIComponent(guid)}/download?original=true`, undefined, true);
  }
  downloadImagePreview(guid: string): Promise<Uint8Array> {
    return this.request('GET', `/api/v1/attachment/${encodeURIComponent(guid)}/download?original=false&width=1600&quality=better`, undefined, true);
  }
  async downloadToFile(guid: string, dest: string, limit = BLUEBUBBLES_ORIGINAL_MAX_BYTES, timeoutMs = 15 * 60_000): Promise<number> {
    const url = new URL(`/api/v1/attachment/${encodeURIComponent(guid)}/download?original=true`, this.origin);
    url.searchParams.set('password', this.password);
    const partial = `${dest}.${randomUUID()}.partial`;
    let size = 0;
    try {
      const response = await this.fetcher(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) throw new BlueBubblesApiError(`BLUEBUBBLES_HTTP_${response.status}`);
      if (!response.body) throw new BlueBubblesApiError('BLUEBUBBLES_EMPTY_RESPONSE');
      const counted = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream).on('data', (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > limit) counted.destroy(new BlueBubblesApiError('BLUEBUBBLES_RESPONSE_TOO_LARGE'));
      });
      await pipeline(counted, createWriteStream(partial, { mode: 0o600, flags: 'wx' }));
      const backoff = [10, 20, 40, 80, 160];
      for (let attempt = 0; ; attempt += 1) {
        try {
          await fs.rename(partial, dest);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          const delay = backoff[attempt];
          if (delay === undefined || !code || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error;
          await new Promise<void>(resolve => setTimeout(resolve, delay));
        }
      }
      return size;
    } catch (error) {
      await fs.rm(partial, { force: true }).catch(() => {});
      if (error instanceof BlueBubblesApiError) throw error;
      throw new BlueBubblesApiError('BLUEBUBBLES_REQUEST_FAILED');
    }
  }
  sendText(chatGuid: string, message: string, tempGuid: string, opts?: { selectedMessageGuid?: string }): Promise<{ guid: string }> {
    const selectedMessageGuid = this.capabilities.enhanced && typeof opts?.selectedMessageGuid === 'string' && opts.selectedMessageGuid
      ? opts.selectedMessageGuid : undefined;
    const group = chatGuid.split(';')[1] === '+';
    return this.request('POST', '/api/v1/message/text', {
      chatGuid, message, tempGuid,
      method: selectedMessageGuid ? 'private-api' : group ? this.groupSendMethod : 'apple-script',
      ...(selectedMessageGuid ? { selectedMessageGuid } : {}),
    });
  }
  async setTyping(chatGuid: string, typing: boolean): Promise<boolean> {
    if (!this.capabilities.enhanced) return false;
    const path = `/api/v1/chat/${encodeURIComponent(chatGuid)}/typing`;
    if (typing) await this.request('POST', path, undefined, false, 5_000, true);
    else await this.request('DELETE', path, undefined, false, 5_000, true);
    return true;
  }
  async react(chatGuid: string, selectedMessageGuid: string, reaction: BlueBubblesReaction, remove = false,
    onSent?: (guid: string) => void): Promise<boolean> {
    if (!this.capabilities.enhanced || !BLUEBUBBLES_REACTIONS.includes(reaction)) return false;
    const result = await this.request<{ guid?: unknown } | null>('POST', '/api/v1/message/react', {
      chatGuid, selectedMessageGuid, reaction: remove ? `-${reaction}` : reaction,
    });
    if (typeof result?.guid === 'string' && result.guid) onSent?.(result.guid);
    return true;
  }
  sendFile(chatGuid: string, data: Blob | Uint8Array, name: string, tempGuid: string): Promise<{ guid: string }> {
    const form = new FormData();
    form.set('chatGuid', chatGuid);
    form.set('tempGuid', tempGuid);
    form.set('method', chatGuid.split(';')[1] === '+' ? this.groupSendMethod : 'apple-script');
    form.set('name', name);
    form.set('attachment', data instanceof Blob ? data : new Blob([new Uint8Array(data)]), name);
    return this.request('POST', '/api/v1/message/attachment', form, false, 15 * 60_000);
  }
  async unregisterWebhook(url: string, beforeDelete?: () => void): Promise<void> {
    const rows = await this.request<Array<{ id: number; url: string }>>('GET', '/api/v1/webhook');
    if (!Array.isArray(rows)) throw new BlueBubblesApiError('BLUEBUBBLES_INVALID_WEBHOOKS');
    for (const row of rows.filter(item => item.url === url)) {
      if (!Number.isSafeInteger(row.id) || row.id <= 0) throw new BlueBubblesApiError('BLUEBUBBLES_INVALID_WEBHOOK');
      beforeDelete?.();
      await this.request('DELETE', `/api/v1/webhook/${row.id}`);
    }
  }
  async registerWebhook(url: string): Promise<void> {
    const rows = await this.request<Array<{ url: string; events: Array<string | { value: string }> }>>('GET', '/api/v1/webhook');
    if (!Array.isArray(rows)) throw new BlueBubblesApiError('BLUEBUBBLES_INVALID_WEBHOOKS');
    const existing = rows.filter(row => row.url === url);
    if (existing.length === 1 && existing[0]!.events.some(event =>
      ['new-message', '*'].includes(typeof event === 'string' ? event : event.value))) return;
    if (existing.length) throw new BlueBubblesApiError('BLUEBUBBLES_WEBHOOK_CONFLICT');
    await this.request('POST', '/api/v1/webhook', { url, events: ['new-message'] });
    const verified = await this.request<Array<{ url: string }>>('GET', '/api/v1/webhook');
    if (!Array.isArray(verified) || verified.filter(row => row.url === url).length !== 1) throw new BlueBubblesApiError('BLUEBUBBLES_WEBHOOK_NOT_REGISTERED');
  }
}
