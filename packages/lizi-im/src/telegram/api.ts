const API_BASE = 'https://api.telegram.org';

export class TelegramApiError extends Error {
  constructor(
    readonly method: string,
    readonly errorCode: number,
    description: string,
    readonly retryAfterSec?: number,
  ) {
    super(`telegram ${method} failed: ${errorCode} ${description}`);
    this.name = 'TelegramApiError';
  }
}

export interface TelegramApiClient {
  call<T = unknown>(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<T>;
  callForm<T = unknown>(method: string, form: FormData, signal?: AbortSignal): Promise<T>;
  fileUrl(filePath: string): string;
  fetchFile?(filePath: string, signal: AbortSignal): Promise<Response>;
}

function transportCodeOf(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export function createTelegramApiClient(
  token: string,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): TelegramApiClient {
  const base = `${API_BASE}/bot${token}`;
  const fileUrl = (filePath: string) => `${API_BASE}/file/bot${token}/${filePath}`;
  const redact = (value: string) => token
    ? value.replaceAll(token, '[redacted]').replaceAll(encodeURIComponent(token), '[redacted]')
    : value;

  async function request(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetcher(url, init);
    } catch (error) {
      if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
        throw new DOMException(redact(error.message), error.name);
      if (!(error instanceof Error)) throw new Error('Telegram request failed');
      const code = transportCodeOf(error);
      const wrapped = new Error(`${redact(error.message)}${code ? ` (${code})` : ''}`) as Error & { code?: string };
      if (code) wrapped.code = code;
      throw wrapped;
    }
  }

  async function parseResponse<T>(method: string, res: Response): Promise<T> {
    const body = (await res.json().catch(() => null)) as
      | { ok?: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } }
      | null;
    if (body?.ok === true) return body.result as T;
    const errorCode = typeof body?.error_code === 'number' ? body.error_code : res.status;
    const description = typeof body?.description === 'string' ? redact(body.description) : `HTTP ${res.status}`;
    const retryAfter = body?.parameters?.retry_after;
    throw new TelegramApiError(method, errorCode, description, typeof retryAfter === 'number' ? retryAfter : undefined);
  }

  return {
    async call<T>(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
      const res = await request(`${base}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params ?? {}),
        ...(signal ? { signal } : {}),
      });
      return parseResponse<T>(method, res);
    },
    async callForm<T>(method: string, form: FormData, signal?: AbortSignal): Promise<T> {
      const res = await request(`${base}/${method}`, {
        method: 'POST',
        body: form,
        ...(signal ? { signal } : {}),
      });
      return parseResponse<T>(method, res);
    },
    fileUrl,
    fetchFile: (filePath, signal) => request(fileUrl(filePath), { signal }),
  };
}

export function fetchTelegramDownload(api: TelegramApiClient, filePath: string, signal: AbortSignal): Promise<Response> {
  return api.fetchFile ? api.fetchFile(filePath, signal) : fetch(api.fileUrl(filePath), { signal });
}

export interface TgUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}

export interface TgChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
}

export interface TgPhotoSize {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TgDocument {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TgMediaFile {
  file_id: string;
  file_unique_id?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TgMessageEntity {
  type: string;
  offset: number;
  length: number;
  user?: TgUser;
}

export type TgMessageOrigin =
  | { type: 'user'; date: number; sender_user: TgUser }
  | { type: 'hidden_user'; date: number; sender_user_name: string }
  | { type: 'chat'; date: number; sender_chat: TgChat; author_signature?: string }
  | {
      type: 'channel';
      date: number;
      chat: TgChat;
      message_id: number;
      author_signature?: string;
    };

export interface TgExternalReplyInfo {
  origin: TgMessageOrigin;
  chat?: TgChat;
  message_id?: number;
  has_protected_content?: boolean;
  has_media_spoiler?: boolean;
  photo?: TgPhotoSize[];
  document?: TgDocument;
  sticker?: { emoji?: string; set_name?: string };
  voice?: TgMediaFile & { duration?: number };
  audio?: TgMediaFile & { file_name?: string };
  video?: TgMediaFile & { file_name?: string };
  video_note?: TgMediaFile & { duration?: number };
  animation?: TgMediaFile & { file_name?: string };
}

export interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: TgChat;
  date: number;
  message_thread_id?: number;
  media_group_id?: string;
  is_topic_message?: boolean;
  has_protected_content?: boolean;
  forward_origin?: TgMessageOrigin;
  forward_from?: TgUser;
  forward_from_chat?: TgChat;
  forward_sender_name?: string;
  forward_date?: number;
  reply_to_message?: TgMessage;
  external_reply?: TgExternalReplyInfo;
  quote?: { text: string; position?: number };
  rich_message?: { blocks?: unknown };
  text?: string;
  caption?: string;
  entities?: TgMessageEntity[];
  caption_entities?: TgMessageEntity[];
  photo?: TgPhotoSize[];
  document?: TgDocument;
  sticker?: { emoji?: string; set_name?: string };
  voice?: TgMediaFile & { duration?: number };
  audio?: TgMediaFile & { file_name?: string };
  video?: TgMediaFile & { file_name?: string };
  video_note?: TgMediaFile & { duration?: number };
  new_chat_members?: TgUser[];
  left_chat_member?: TgUser;
  reply_markup?: { inline_keyboard?: Array<Array<{ callback_data?: string }>> };
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgChatMemberUpdated {
  chat: TgChat;
  from: TgUser;
  date: number;
  old_chat_member: { status: TgChatMemberStatus; user: TgUser };
  new_chat_member: { status: TgChatMemberStatus; user: TgUser };
}

export type TgChatMemberStatus =
  | 'creator'
  | 'administrator'
  | 'member'
  | 'restricted'
  | 'left'
  | 'kicked';

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
  my_chat_member?: TgChatMemberUpdated;
}

export interface TgFile {
  file_id: string;
  file_size?: number;
  file_path?: string;
}
