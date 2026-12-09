import type { SlackToolBridge } from '../hook-control/slackToolBridge.js';
import type {
  ImOutboundChannelStatus,
  ImOutboundDeleteOutcome,
  ImOutboundEditOutcome,
  ImOutboundPinOutcome,
  ImOutboundReactionOutcome,
  ImOutboundReadMessageItem,
  ImOutboundReadMessagesOutcome,
  ImOutboundSendOutcome,
  ImOutboundTargetCapabilities,
  ImOutboundTargetEntry,
  ImOutboundTargetKind,
  ParsedImTargetId,
} from './imOutboundMcpServer.js';
import { encodeImTargetId } from './imOutboundMcpServer.js';

interface SlackMcpToolDef {
  name: string;
  description?: string;
  inputSchema?: {
    properties?: Record<string, unknown>;
    required?: string[];
  };
}

interface SlackTeamToolCatalog {
  fetchedAt: number;
  tools: Map<string, SlackMcpToolDef>;
}

const TOOL_CATALOG_TTL_MS = 60_000;
const SLACK_UPLOAD_HOST_RE = /(?:^|\.)slack\.com$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function propNamesOf(tool: SlackMcpToolDef | undefined): Set<string> {
  const props = tool?.inputSchema?.properties;
  return new Set(props && isRecord(props) ? Object.keys(props) : []);
}

function pickProp(props: Set<string>, candidates: readonly string[]): string {
  for (const name of candidates) {
    if (props.has(name)) return name;
  }
  return candidates[0]!;
}

function findTool(
  tools: Map<string, SlackMcpToolDef>,
  candidates: readonly string[],
): SlackMcpToolDef | undefined {
  for (const name of candidates) {
    const found = tools.get(name);
    if (found) return found;
  }
  return undefined;
}

function unwrapMcpCallResult(raw: unknown): {
  isError: boolean;
  text: string;
  parsed: unknown;
} {
  if (!isRecord(raw)) {
    return { isError: false, text: String(raw ?? ''), parsed: raw };
  }
  const isError = raw.isError === true;
  if (raw.structuredContent !== undefined) {
    const text =
      typeof raw.structuredContent === 'string'
        ? raw.structuredContent
        : JSON.stringify(raw.structuredContent);
    return { isError, text, parsed: raw.structuredContent };
  }
  if (Array.isArray(raw.content)) {
    const texts: string[] = [];
    for (const block of raw.content) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
        texts.push(block.text);
      }
    }
    const joined = texts.join('\n').trim();
    if (joined) {
      try {
        return { isError, text: joined, parsed: JSON.parse(joined) as unknown };
      } catch {
        return { isError, text: joined, parsed: null };
      }
    }
  }
  return { isError, text: JSON.stringify(raw), parsed: raw };
}

function parseSlackChannelsFromResult(
  parsed: unknown,
  text: string,
): Array<{ id: string; name: string | null; kind: ImOutboundTargetKind }> {
  const out: Array<{ id: string; name: string | null; kind: ImOutboundTargetKind }> = [];
  const seen = new Set<string>();

  const pushChannel = (id: string, name: string | null, kind: ImOutboundTargetKind): void => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({ id, name, kind });
  };

  const inspectList = (items: unknown[]): void => {
    for (const item of items) {
      if (!isRecord(item)) continue;
      const id = asString(item.id) ?? asString(item.channel_id);
      if (!id) continue;
      const isIm = item.is_im === true || id.startsWith('D');
      const isMpim = item.is_mpim === true;
      const kind: ImOutboundTargetKind = isIm ? 'dm' : isMpim ? 'group' : 'channel';
      const rawName =
        asString(item.name) ??
        asString(item.display_name) ??
        asString(item.user_name) ??
        asString(item.user);
      const name = rawName ? (kind === 'channel' && !rawName.startsWith('#') ? `#${rawName}` : rawName) : null;
      pushChannel(id, name, kind);
    }
  };

  if (Array.isArray(parsed)) {
    inspectList(parsed);
  } else if (isRecord(parsed)) {
    for (const key of ['channels', 'results', 'items', 'conversations']) {
      if (Array.isArray(parsed[key])) {
        inspectList(parsed[key] as unknown[]);
      }
    }
  }

  if (out.length === 0 && text) {
    const idRe = /\b([CDG][A-Z0-9]{8,15})\b/g;
    const lines = text.split('\n');
    let pendingName: string | null = null;
    for (const line of lines) {
      const nameMatch = line.match(/(?:Channel Name|Name)\s*:\s*([^\n,|]+)/i);
      if (nameMatch?.[1]) {
        pendingName = nameMatch[1].trim();
      }
      const inlineMatch = line.match(/([#@][^\s(|]+)\s*\(([CDG][A-Z0-9]{8,15})\)/);
      if (inlineMatch?.[1] && inlineMatch?.[2]) {
        const id = inlineMatch[2];
        const kind: ImOutboundTargetKind = id.startsWith('D') ? 'dm' : 'channel';
        pushChannel(id, inlineMatch[1].trim(), kind);
        pendingName = null;
        continue;
      }
      for (const match of line.matchAll(idRe)) {
        const id = match[1]!;
        const kind: ImOutboundTargetKind = id.startsWith('D') ? 'dm' : 'channel';
        pushChannel(id, pendingName, kind);
        pendingName = null;
      }
    }
  }

  return out;
}

function parseSlackTimestamp(parsed: unknown, text: string): string | null {
  if (isRecord(parsed)) {
    for (const key of ['ts', 'message_ts', 'messageId', 'timestamp']) {
      const val = asString(parsed[key]);
      if (val) return val;
    }
    if (isRecord(parsed.message)) {
      const val = asString(parsed.message.ts);
      if (val) return val;
    }
  }
  const tsMatch = text.match(/\b(\d{10}\.\d{4,8})\b/);
  return tsMatch?.[1] ?? null;
}

function parseSlackCreatedAtMs(ts: string | null): number | null {
  if (!ts) return null;
  const sec = Number.parseFloat(ts);
  if (!Number.isFinite(sec) || sec <= 0) return null;
  return Math.round(sec * 1000);
}

function parseSlackMessagesFromResult(
  parsed: unknown,
  text: string,
): { messages: ImOutboundReadMessageItem[]; nextCursor: string | null } {
  const messages: ImOutboundReadMessageItem[] = [];
  let nextCursor: string | null = null;

  const inspectList = (items: unknown[]): void => {
    for (const item of items) {
      if (!isRecord(item)) continue;
      const ts = asString(item.ts) ?? asString(item.message_ts) ?? asString(item.id);
      if (!ts) continue;
      const body = typeof item.text === 'string' ? item.text : typeof item.message === 'string' ? item.message : '';
      const userId = asString(item.user) ?? asString(item.user_id) ?? asString(item.bot_id);
      const userName =
        asString(item.username) ??
        asString(item.user_name) ??
        asString(item.display_name) ??
        (isRecord(item.user_profile) ? asString(item.user_profile.display_name) ?? asString(item.user_profile.real_name) : null);
      const isBot = Boolean(item.bot_id || item.subtype === 'bot_message');
      const threadTs = asString(item.thread_ts);
      const attachments: Array<{ name: string; mimeType?: string | null }> = [];
      if (Array.isArray(item.files)) {
        for (const f of item.files) {
          if (!isRecord(f)) continue;
          const name = asString(f.name) ?? asString(f.title);
          if (name) {
            attachments.push({ name, ...(asString(f.mimetype) ? { mimeType: asString(f.mimetype) } : {}) });
          }
        }
      }
      messages.push({
        messageId: ts,
        senderId: userId,
        senderName: userName,
        isBot,
        text: body,
        createdAt: parseSlackCreatedAtMs(ts),
        ...(threadTs && threadTs !== ts ? { threadId: threadTs } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      });
    }
  };

  if (Array.isArray(parsed)) {
    inspectList(parsed);
  } else if (isRecord(parsed)) {
    for (const key of ['messages', 'results', 'items']) {
      if (Array.isArray(parsed[key])) {
        inspectList(parsed[key] as unknown[]);
      }
    }
    nextCursor =
      asString(parsed.next_cursor) ??
      (isRecord(parsed.response_metadata) ? asString(parsed.response_metadata.next_cursor) : null);
  }

  if (messages.length === 0 && text.trim()) {
    const ts = parseSlackTimestamp(null, text) ?? 'summary';
    messages.push({
      messageId: ts,
      senderId: null,
      senderName: 'Slack',
      isBot: false,
      text: text.trim().slice(0, 8_000),
      createdAt: parseSlackCreatedAtMs(ts),
    });
  }

  return { messages, nextCursor };
}

function slackUploadFields(tools: Map<string, SlackMcpToolDef>) {
  const reserve = tools.get('slack_get_file_upload_url');
  const complete = tools.get('slack_complete_file_upload');
  const reserveProps = propNamesOf(reserve);
  const completeProps = propNamesOf(complete);
  const filename = ['filename', 'file_name'].find(key => reserveProps.has(key));
  const length = ['content_length', 'length', 'size'].find(key => reserveProps.has(key));
  const file = ['file_id', 'files'].find(key => completeProps.has(key));
  const channel = ['channel_id', 'channel'].find(key => completeProps.has(key));
  if (!reserve || !complete || !filename || !length || !file || !channel) return null;
  return { reserve, complete, filename, length, file, channel,
    caption: ['initial_comment', 'comment'].find(key => completeProps.has(key)),
    thread: ['thread_ts', 'thread_id'].find(key => completeProps.has(key)) };
}

function capabilitiesFromSlackTools(tools: Map<string, SlackMcpToolDef>): ImOutboundTargetCapabilities {
  const canSend = Boolean(findTool(tools, ['slack_send_message', 'chat_postMessage']));
  const canUpload = Boolean(slackUploadFields(tools));
  const canEdit = Boolean(findTool(tools, ['slack_update_message', 'slack_edit_message']));
  const canDelete = Boolean(findTool(tools, ['slack_delete_message']));
  const canReact = Boolean(findTool(tools, ['slack_add_reaction', 'slack_remove_reaction']));
  const canPin = Boolean(findTool(tools, ['slack_pin_message', 'slack_unpin_message']));
  const canRead = Boolean(findTool(tools, ['slack_read_channel', 'slack_read_thread']));
  return {
    sendText: canSend,
    sendFile: canUpload,
    editMessage: canEdit,
    deleteMessage: canDelete,
    replyMessage: canSend,
    reactions: canReact,
    pinMessage: canPin,
    readMessages: canRead,
    sendPoll: false,
  };
}

function isAllowedSlackUploadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && SLACK_UPLOAD_HOST_RE.test(parsed.hostname);
  } catch {
    return false;
  }
}

export interface SlackImOutboundHelper {
  listTargets(
    targets: ImOutboundTargetEntry[],
    channels: ImOutboundChannelStatus[],
    filter: { query?: string; refresh?: boolean },
    explicitFilter: boolean,
    assertCurrent: () => void,
  ): Promise<void>;
  sendMessage(
    target: ParsedImTargetId,
    params: { text: string; threadId: string | null; replyToMessageId?: string },
    assertCurrent: () => void,
  ): Promise<ImOutboundSendOutcome>;
  sendFile(
    target: ParsedImTargetId,
    params: {
      bytes: Buffer;
      fileName: string;
      mimeType: string;
      caption?: string;
      threadId: string | null;
      replyToMessageId?: string;
    },
    assertCurrent: () => void,
  ): Promise<ImOutboundSendOutcome>;
  editMessage(
    target: ParsedImTargetId,
    params: { messageId: string; text: string },
    assertCurrent: () => void,
  ): Promise<ImOutboundEditOutcome>;
  deleteMessage(
    target: ParsedImTargetId,
    params: { messageIds: string[] },
    assertCurrent: () => void,
  ): Promise<ImOutboundDeleteOutcome>;
  setReaction(
    target: ParsedImTargetId,
    params: { messageId: string; emoji?: string; remove?: boolean },
    assertCurrent: () => void,
  ): Promise<ImOutboundReactionOutcome>;
  pinMessage(
    target: ParsedImTargetId,
    params: { messageId: string; unpin?: boolean },
    assertCurrent: () => void,
  ): Promise<ImOutboundPinOutcome>;
  readMessages(
    target: ParsedImTargetId,
    params: { threadId: string | null; limit: number; cursor?: string },
    assertCurrent: () => void,
  ): Promise<ImOutboundReadMessagesOutcome>;
}

export function createSlackImOutboundHelper(deps: {
  getBridge: () => SlackToolBridge | null;
  fetchFn?: typeof fetch;
}): SlackImOutboundHelper {
  const catalogCache = new Map<string, SlackTeamToolCatalog>();
  const doFetch = deps.fetchFn ?? fetch;

  const DEFAULT_LEGACY_SCOPE = 'default';

  function teamArgOf(scopeId: string): string | null {
    return scopeId === DEFAULT_LEGACY_SCOPE ? null : scopeId;
  }

  function requireBoundTeam(scopeId: string): { bridge: SlackToolBridge } | { errorCode: string; error: string } {
    const bridge = deps.getBridge();
    if (!bridge) {
      return { errorCode: 'HOOK_NOT_CONNECTED', error: 'Slack bridge is not initialized.' };
    }
    const avail = bridge.availability();
    if (!avail.connected) {
      return { errorCode: 'HOOK_NOT_CONNECTED', error: 'Slack connection is not online.' };
    }
    if (!avail.bound || !avail.serverSupportsTools) {
      return { errorCode: 'NOT_BOUND', error: 'Slack workspace is not bound or server does not support Slack tools.' };
    }
    if (avail.bindings.length > 0 && !avail.bindings.some((b) => b.teamId === scopeId)) {
      return { errorCode: 'NOT_BOUND', error: `Slack workspace ${scopeId} is no longer bound.` };
    }
    if (avail.bindings.length === 0 && scopeId !== DEFAULT_LEGACY_SCOPE) {
      return { errorCode: 'NOT_BOUND', error: `Slack workspace ${scopeId} is not bound.` };
    }
    return { bridge };
  }

  async function discoverTools(
    bridge: SlackToolBridge,
    scopeId: string,
    refresh = false,
  ): Promise<Map<string, SlackMcpToolDef> | { errorCode: string; error: string }> {
    const cached = catalogCache.get(scopeId);
    if (!refresh && cached && Date.now() - cached.fetchedAt < TOOL_CATALOG_TTL_MS) {
      return cached.tools;
    }
    const res = await bridge.callTool('listTools', undefined, teamArgOf(scopeId));
    if (!res.ok) {
      return { errorCode: res.error.code, error: res.error.message };
    }
    const tools = new Map<string, SlackMcpToolDef>();
    const rawList = isRecord(res.result) && Array.isArray(res.result.tools) ? res.result.tools : [];
    for (const item of rawList) {
      if (!isRecord(item) || typeof item.name !== 'string' || !item.name) continue;
      tools.set(item.name, {
        name: item.name,
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
        ...(isRecord(item.inputSchema) ? { inputSchema: item.inputSchema as SlackMcpToolDef['inputSchema'] } : {}),
      });
    }
    catalogCache.set(scopeId, { fetchedAt: Date.now(), tools });
    return tools;
  }

  async function invokeSlackTool(
    bridge: SlackToolBridge,
    scopeId: string,
    name: string,
    args: Record<string, unknown>,
    assertCurrent: () => void,
  ): Promise<{ ok: true; text: string; parsed: unknown } | { ok: false; errorCode: string; error: string; retryable?: boolean }> {
    assertCurrent();
    const checked = requireBoundTeam(scopeId);
    if ('errorCode' in checked) return { ok: false, ...checked };
    const res = await bridge.callTool('callTool', { name, arguments: args }, teamArgOf(scopeId));
    assertCurrent();
    if (!res.ok) {
      return {
        ok: false,
        errorCode: res.error.code,
        error: res.error.message,
        retryable: res.error.code === 'RATE_LIMITED',
      };
    }
    const unwrapped = unwrapMcpCallResult(res.result);
    if (unwrapped.isError) {
      return {
        ok: false,
        errorCode: 'SLACK_TOOL_ERROR',
        error: unwrapped.text.slice(0, 300) || `Slack tool ${name} failed.`,
      };
    }
    return { ok: true, text: unwrapped.text, parsed: unwrapped.parsed };
  }

  return {
    async listTargets(targets, channels, filter, explicitFilter, assertCurrent) {
      const bridge = deps.getBridge();
      if (!bridge) {
        if (explicitFilter) {
          channels.push({ channel: 'slack', transport: 'official', available: false, reason: 'not_initialized' });
        }
        return;
      }
      const avail = bridge.availability();
      if (!avail.bound) {
        if (explicitFilter || avail.connected) {
          channels.push({ channel: 'slack', transport: 'official', available: false, reason: 'not_bound' });
        }
        return;
      }
      if (!avail.connected) {
        channels.push({ channel: 'slack', transport: 'official', available: false, reason: 'not_connected' });
        return;
      }
      if (!avail.serverSupportsTools) {
        channels.push({
          channel: 'slack',
          transport: 'official',
          available: false,
          reason: 'server_too_old',
          note: 'Slack hook server does not advertise tool support.',
        });
        return;
      }

      const bindings =
        avail.bindings.length > 0
          ? avail.bindings
          : [{ teamId: DEFAULT_LEGACY_SCOPE, teamName: avail.binding?.slackUserName ?? null }];

      let anyAvailable = false;
      let lastError: string | undefined;
      for (const binding of bindings) {
        const teamId = binding.teamId;
        const teamName = binding.teamName ?? null;
        const catalog = await discoverTools(bridge, teamId, filter.refresh === true);
        assertCurrent();
        if (!(catalog instanceof Map)) {
          lastError = catalog.error;
          continue;
        }
        anyAvailable = true;
        const caps = capabilitiesFromSlackTools(catalog);
        const searchTool = findTool(catalog, ['slack_search_channels', 'slack_list_channels', 'conversations_list']);
        if (!searchTool) continue;
        const props = propNamesOf(searchTool);
        const searchArgs: Record<string, unknown> = {};
        if (props.has('query')) {
          searchArgs.query = filter.query?.trim() || ' ';
        }
        if (props.has('limit')) {
          searchArgs.limit = 50;
        }
        if (props.has('channel_types')) {
          searchArgs.channel_types = 'public_channel,private_channel,mpim,im';
        } else if (props.has('types')) {
          searchArgs.types = 'public_channel,private_channel,mpim,im';
        }
        const call = await invokeSlackTool(bridge, teamId, searchTool.name, searchArgs, assertCurrent);
        if (!call.ok) continue;
        const found = parseSlackChannelsFromResult(call.parsed, call.text);
        for (const ch of found) {
          const spec: ParsedImTargetId = {
            transport: 'official',
            channel: 'slack',
            scopeId: teamId,
            kind: ch.kind,
            chatId: ch.id,
            threadId: null,
          };
          targets.push({
            target_id: encodeImTargetId(spec),
            channel: 'slack',
            transport: 'official',
            kind: ch.kind,
            name: ch.name,
            chat_id: ch.id,
            thread_id: null,
            scope_id: teamId,
            scope_name: teamName,
            can_send_text: caps.sendText,
            can_send_file: caps.sendFile,
            capabilities: caps,
          });
        }
      }

      channels.push({
        channel: 'slack',
        transport: 'official',
        available: anyAvailable,
        ...(!anyAvailable ? { reason: 'slack_unavailable', ...(lastError ? { note: lastError } : {}) } : {}),
        ...(anyAvailable
          ? {
              incomplete: true,
              note: 'Slack targets come from workspace search; pass query to find specific channels or DMs. Advanced Slack search/canvas tools remain in cindy_slack.',
            }
          : {}),
      });
    },

    async sendMessage(target, params, assertCurrent) {
      const targetId = encodeImTargetId(target);
      const checked = requireBoundTeam(target.scopeId);
      if ('errorCode' in checked) return { ok: false, ...checked };
      const catalog = await discoverTools(checked.bridge, target.scopeId);
      assertCurrent();
      if (!(catalog instanceof Map)) return { ok: false, ...catalog };
      const sendTool = findTool(catalog, ['slack_send_message', 'chat_postMessage']);
      if (!sendTool) {
        return { ok: false, errorCode: 'UNSUPPORTED', error: 'Slack workspace authorization does not expose slack_send_message.' };
      }
      const props = propNamesOf(sendTool);
      const args: Record<string, unknown> = {
        [pickProp(props, ['channel_id', 'channel'])]: target.chatId,
        [pickProp(props, ['message', 'text'])]: params.text,
      };
      const effectiveThread = params.threadId ?? params.replyToMessageId ?? null;
      if (effectiveThread) {
        args[pickProp(props, ['thread_ts', 'thread_id'])] = effectiveThread;
      }
      const res = await invokeSlackTool(checked.bridge, target.scopeId, sendTool.name, args, assertCurrent);
      if (!res.ok) return res;
      const ts = parseSlackTimestamp(res.parsed, res.text) ?? 'sent';
      return {
        ok: true,
        deliveryState: 'sent',
        messageId: ts,
        target_id: targetId,
        channel: 'slack',
        transport: 'official',
        renderedMode: 'markdown',
      };
    },

    async sendFile(target, params, assertCurrent) {
      const targetId = encodeImTargetId(target);
      const checked = requireBoundTeam(target.scopeId);
      if ('errorCode' in checked) return { ok: false, ...checked };
      const catalog = await discoverTools(checked.bridge, target.scopeId);
      assertCurrent();
      if (!(catalog instanceof Map)) return { ok: false, ...catalog };
      const fields = slackUploadFields(catalog);
      if (!fields) {
        return {
          ok: false,
          errorCode: 'UNSUPPORTED',
          error: 'Slack file upload requires files:write authorization (use cindy_slack cindy_request_file_upload_access to grant it).',
        };
      }
      const effectiveThread = params.threadId ?? params.replyToMessageId ?? null;
      if ((params.caption && !fields.caption) || (effectiveThread && !fields.thread)) {
        return { ok: false, errorCode: 'UNSUPPORTED', error: 'Slack upload tools do not support the requested caption or thread.' };
      }
      const urlRes = await invokeSlackTool(
        checked.bridge,
        target.scopeId,
        fields.reserve.name,
        {
          [fields.filename]: params.fileName,
          [fields.length]: params.bytes.byteLength,
        },
        assertCurrent,
      );
      if (!urlRes.ok) return urlRes;
      const parsedUrlObj = isRecord(urlRes.parsed) ? urlRes.parsed : {};
      const uploadUrl = asString(parsedUrlObj.upload_url);
      const fileId = asString(parsedUrlObj.file_id);
      if (!uploadUrl || !fileId) {
        return { ok: false, errorCode: 'SEND_FAILED', error: 'Slack did not return upload_url and file_id.' };
      }
      if (!isAllowedSlackUploadUrl(uploadUrl)) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Rejected untrusted Slack upload URL host.' };
      }
      assertCurrent();
      const postRes = await doFetch(uploadUrl, {
        method: 'POST',
        headers: { 'Content-Type': params.mimeType || 'application/octet-stream' },
        body: new Uint8Array(params.bytes),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      assertCurrent();
      if (!postRes.ok) {
        return { ok: false, errorCode: 'SEND_FAILED', error: `Slack file binary upload failed with HTTP ${postRes.status}.` };
      }
      const completeArgs: Record<string, unknown> = {
        [fields.file]: fields.file === 'file_id' ? fileId : [{ id: fileId, title: params.fileName }],
        [fields.channel]: target.chatId,
      };
      if (params.caption && fields.caption) {
        completeArgs[fields.caption] = params.caption;
      }
      if (effectiveThread && fields.thread) {
        completeArgs[fields.thread] = effectiveThread;
      }
      const doneRes = await invokeSlackTool(
        checked.bridge,
        target.scopeId,
        fields.complete.name,
        completeArgs,
        assertCurrent,
      );
      if (!doneRes.ok) return doneRes;
      return {
        ok: true,
        deliveryState: 'sent',
        messageId: parseSlackTimestamp(doneRes.parsed, doneRes.text) ?? fileId,
        target_id: targetId,
        channel: 'slack',
        transport: 'official',
      };
    },

    async editMessage(target, params, assertCurrent) {
      const targetId = encodeImTargetId(target);
      const checked = requireBoundTeam(target.scopeId);
      if ('errorCode' in checked) return { ok: false, ...checked };
      const catalog = await discoverTools(checked.bridge, target.scopeId);
      assertCurrent();
      if (!(catalog instanceof Map)) return { ok: false, ...catalog };
      const editTool = findTool(catalog, ['slack_update_message', 'slack_edit_message']);
      if (!editTool) {
        return { ok: false, errorCode: 'UNSUPPORTED', error: 'Slack workspace authorization does not expose message editing.' };
      }
      const props = propNamesOf(editTool);
      const res = await invokeSlackTool(
        checked.bridge,
        target.scopeId,
        editTool.name,
        {
          [pickProp(props, ['channel_id', 'channel'])]: target.chatId,
          [pickProp(props, ['ts', 'message_ts', 'timestamp'])]: params.messageId,
          [pickProp(props, ['message', 'text'])]: params.text,
        },
        assertCurrent,
      );
      if (!res.ok) return res;
      return {
        ok: true,
        edited: true,
        messageId: params.messageId,
        target_id: targetId,
        channel: 'slack',
        transport: 'official',
        renderedMode: 'markdown',
      };
    },

    async deleteMessage(target, params, assertCurrent) {
      const targetId = encodeImTargetId(target);
      const checked = requireBoundTeam(target.scopeId);
      if ('errorCode' in checked) return { ok: false, ...checked };
      const catalog = await discoverTools(checked.bridge, target.scopeId);
      assertCurrent();
      if (!(catalog instanceof Map)) return { ok: false, ...catalog };
      const deleteTool = findTool(catalog, ['slack_delete_message']);
      if (!deleteTool) {
        return { ok: false, errorCode: 'UNSUPPORTED', error: 'Slack workspace authorization does not expose message deletion.' };
      }
      const props = propNamesOf(deleteTool);
      const deletedIds: string[] = [];
      const failed: Array<{ messageId: string; code: string; message: string }> = [];
      for (const msgId of params.messageIds) {
        const res = await invokeSlackTool(
          checked.bridge,
          target.scopeId,
          deleteTool.name,
          {
            [pickProp(props, ['channel_id', 'channel'])]: target.chatId,
            [pickProp(props, ['ts', 'message_ts', 'timestamp'])]: msgId,
          },
          assertCurrent,
        );
        if (res.ok) deletedIds.push(msgId);
        else failed.push({ messageId: msgId, code: res.errorCode, message: res.error });
      }
      if (deletedIds.length === 0) {
        const first = failed[0];
        return {
          ok: false,
          errorCode: first?.code ?? 'DELETE_FAILED',
          error: first?.message ?? 'Failed to delete Slack messages.',
        };
      }
      return {
        ok: true,
        deleted: true,
        deletedIds,
        ...(failed.length > 0 ? { failed } : {}),
        target_id: targetId,
        channel: 'slack',
        transport: 'official',
      };
    },

    async setReaction(target, params, assertCurrent) {
      const targetId = encodeImTargetId(target);
      const checked = requireBoundTeam(target.scopeId);
      if ('errorCode' in checked) return { ok: false, ...checked };
      const catalog = await discoverTools(checked.bridge, target.scopeId);
      assertCurrent();
      if (!(catalog instanceof Map)) return { ok: false, ...catalog };
      const remove = params.remove === true;
      const emoji = params.emoji?.replace(/^:+|:+$/g, '').trim() ?? '';
      if (!emoji) {
        return { ok: false, errorCode: 'INVALID_ARGS', error: 'Slack requires an emoji shortcode name (e.g. thumbsup).' };
      }
      const tool = remove
        ? findTool(catalog, ['slack_remove_reaction'])
        : findTool(catalog, ['slack_add_reaction']);
      if (!tool) {
        return {
          ok: false,
          errorCode: 'UNSUPPORTED',
          error: `Slack workspace authorization does not expose ${remove ? 'slack_remove_reaction' : 'slack_add_reaction'}.`,
        };
      }
      const props = propNamesOf(tool);
      const res = await invokeSlackTool(
        checked.bridge,
        target.scopeId,
        tool.name,
        {
          [pickProp(props, ['channel_id', 'channel'])]: target.chatId,
          [pickProp(props, ['timestamp', 'message_ts', 'ts'])]: params.messageId,
          [pickProp(props, ['name', 'emoji', 'reaction'])]: emoji,
        },
        assertCurrent,
      );
      if (!res.ok) return res;
      return {
        ok: true,
        messageId: params.messageId,
        emoji,
        removed: remove,
        target_id: targetId,
        channel: 'slack',
        transport: 'official',
      };
    },

    async pinMessage(target, params, assertCurrent) {
      const targetId = encodeImTargetId(target);
      const checked = requireBoundTeam(target.scopeId);
      if ('errorCode' in checked) return { ok: false, ...checked };
      const catalog = await discoverTools(checked.bridge, target.scopeId);
      assertCurrent();
      if (!(catalog instanceof Map)) return { ok: false, ...catalog };
      const unpin = params.unpin === true;
      const tool = unpin
        ? findTool(catalog, ['slack_unpin_message'])
        : findTool(catalog, ['slack_pin_message']);
      if (!tool) {
        return {
          ok: false,
          errorCode: 'UNSUPPORTED',
          error: `Slack workspace authorization does not expose ${unpin ? 'slack_unpin_message' : 'slack_pin_message'}.`,
        };
      }
      const props = propNamesOf(tool);
      const res = await invokeSlackTool(
        checked.bridge,
        target.scopeId,
        tool.name,
        {
          [pickProp(props, ['channel_id', 'channel'])]: target.chatId,
          [pickProp(props, ['timestamp', 'message_ts', 'ts'])]: params.messageId,
        },
        assertCurrent,
      );
      if (!res.ok) return res;
      return {
        ok: true,
        pinned: !unpin,
        messageId: params.messageId,
        target_id: targetId,
        channel: 'slack',
        transport: 'official',
      };
    },

    async readMessages(target, params, assertCurrent) {
      const targetId = encodeImTargetId(target);
      const checked = requireBoundTeam(target.scopeId);
      if ('errorCode' in checked) return { ok: false, ...checked };
      const catalog = await discoverTools(checked.bridge, target.scopeId);
      assertCurrent();
      if (!(catalog instanceof Map)) return { ok: false, ...catalog };
      const tool = params.threadId
        ? findTool(catalog, ['slack_read_thread', 'slack_read_channel'])
        : findTool(catalog, ['slack_read_channel']);
      if (!tool) {
        return { ok: false, errorCode: 'UNSUPPORTED', error: 'Slack workspace authorization does not expose channel/thread reading.' };
      }
      const props = propNamesOf(tool);
      const args: Record<string, unknown> = {
        [pickProp(props, ['channel_id', 'channel'])]: target.chatId,
      };
      if (params.threadId && tool.name.includes('thread')) {
        args[pickProp(props, ['message_ts', 'thread_ts', 'ts'])] = params.threadId;
      }
      if (props.has('limit')) args.limit = params.limit;
      if (params.cursor && props.has('cursor')) args.cursor = params.cursor;
      const res = await invokeSlackTool(checked.bridge, target.scopeId, tool.name, args, assertCurrent);
      if (!res.ok) return res;
      const { messages, nextCursor } = parseSlackMessagesFromResult(res.parsed, res.text);
      return {
        ok: true,
        messages,
        source: 'live_api',
        ...(nextCursor ? { nextCursor } : {}),
        target_id: targetId,
        channel: 'slack',
        transport: 'official',
      };
    },
  };
}
