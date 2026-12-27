import { parseSlackUploadReservation } from '@cindy/mcps';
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
  OutboundFileStream,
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
const SLACK_SEARCH_LIMIT = 20;
const SLACK_LIST_LIMIT = 50;
const SLACK_SEARCH_CHANNEL_TYPES = ['public_channel', 'private_channel'] as const;
const SLACK_LIST_CHANNEL_TYPES = ['public_channel', 'private_channel', 'mpim', 'im'] as const;
const SLACK_CHANNEL_ID_RE = /(?<![A-Za-z0-9_])([CDG](?=[A-Z0-9]*\d)[A-Z0-9]{7,15})(?![A-Za-z0-9_])/g;
const SLACK_USER_ID_RE = /(?<![A-Za-z0-9_])([UW](?=[A-Z0-9]*\d)[A-Z0-9]{7,15})(?![A-Za-z0-9_])/g;
const CANONICAL_SLACK_CHANNEL_ID_RE = /^[CDG](?=[A-Z0-9]*\d)[A-Z0-9]{7,15}$/;
const CANONICAL_SLACK_USER_ID_RE = /^[UW](?=[A-Z0-9]*\d)[A-Z0-9]{7,15}$/;
const NON_RETRYABLE_TOOL_ERRORS = new Set([
  'HOOK_NOT_CONNECTED',
  'NOT_BOUND',
  'RATE_LIMITED',
  'TIMEOUT',
  'TOKEN_EXPIRED',
  'NO_USER_TOKEN',
  'BUSY',
  'AMBIGUOUS_TEAM',
]);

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

function schemaPropOf(tool: SlackMcpToolDef | undefined, propName: string): Record<string, unknown> | null {
  const props = tool?.inputSchema?.properties;
  if (!props || !isRecord(props)) return null;
  const prop = props[propName];
  return isRecord(prop) ? prop : null;
}

function isRequiredProp(tool: SlackMcpToolDef | undefined, propName: string): boolean {
  return Array.isArray(tool?.inputSchema?.required) && tool.inputSchema.required.includes(propName);
}

function resolveSchemaLimit(tool: SlackMcpToolDef, desired: number): number {
  const prop = schemaPropOf(tool, 'limit');
  let limit = desired;
  if (prop && typeof prop.maximum === 'number' && Number.isFinite(prop.maximum) && prop.maximum >= 1) {
    limit = Math.min(limit, Math.floor(prop.maximum));
  }
  if (prop && typeof prop.minimum === 'number' && Number.isFinite(prop.minimum) && prop.minimum >= 1) {
    limit = Math.max(limit, Math.ceil(prop.minimum));
  }
  return limit;
}

function resolveChannelTypesArg(
  tool: SlackMcpToolDef,
  propName: string,
  preferred: readonly string[],
): string | string[] | undefined {
  if (preferred.length === 0) return undefined;
  const prop = schemaPropOf(tool, propName);
  if (prop?.type === 'array') {
    const items = isRecord(prop.items) ? prop.items : null;
    if (Array.isArray(items?.enum)) {
      const allowed = new Set(items.enum.filter((v): v is string => typeof v === 'string'));
      const matched = preferred.filter((v) => allowed.has(v));
      return matched.length > 0 ? matched : undefined;
    }
    return [...preferred];
  }
  if (Array.isArray(prop?.enum)) {
    const allowed = new Set(prop.enum.filter((v): v is string => typeof v === 'string'));
    const joined = preferred.join(',');
    if (allowed.has(joined)) return joined;
    return preferred.find((v) => allowed.has(v));
  }
  return preferred.join(',');
}

function extractTextForLineParsing(
  parsed: unknown,
  fallbackText: string,
  keys: readonly string[],
): string {
  if (typeof parsed === 'string' && parsed.trim()) return parsed;
  if (isRecord(parsed)) {
    for (const key of keys) {
      if (typeof parsed[key] === 'string' && parsed[key].trim()) {
        return parsed[key];
      }
    }
  }
  return fallbackText;
}

function cleanSlackLabel(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^[*`"']+|[*`"',|]+$/g, '')
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeChannelName(
  raw: string | null,
  kind: ImOutboundTargetKind,
  fromMarkdown: boolean,
): string | null {
  if (!raw) return null;
  const cleaned = fromMarkdown ? cleanSlackLabel(raw) : raw.trim() || null;
  if (!cleaned) return null;
  if (kind === 'channel' && !cleaned.startsWith('#')) return `#${cleaned}`;
  return cleaned;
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

interface SlackTextEntrySpec {
  idPattern: RegExp;
  nameFieldPattern: RegExp;
  isSecondaryNameKey: (key: string) => boolean;
  matchInline: (line: string) => { id: string; name: string } | null;
  matchHeading: (trimmed: string) => string | null;
  upsertEntry: (id: string, name: string | null) => { index: number; created: boolean };
  setEntryName: (index: number, name: string) => void;
  hasEntryName: (index: number) => boolean;
}

function normalizeNameFieldKey(rawKey: string): string {
  const normalized = rawKey.trim().toLowerCase().replace(/\s+/g, '_');
  return normalized === 'user_name' ? 'username' : normalized;
}

function parseSlackTextEntries(parseText: string, spec: SlackTextEntrySpec): void {
  const lines = parseText.split('\n');
  let pendingName: string | null = null;
  let pendingIsSecondary = false;
  let pendingKeys = new Set<string>();
  let activeRecord: {
    id: string;
    index: number;
    seenKeys: Set<string>;
    idFirst: boolean;
    nameIsSecondary: boolean;
  } | null = null;

  const clearPending = (): void => {
    pendingName = null;
    pendingIsSecondary = false;
    pendingKeys = new Set<string>();
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (activeRecord !== null && spec.hasEntryName(activeRecord.index)) {
        activeRecord = null;
      }
      continue;
    }
    if (/^[-=]{3,}$/.test(trimmed)) {
      clearPending();
      activeRecord = null;
      continue;
    }
    const inline = spec.matchInline(line);
    if (inline) {
      const res = spec.upsertEntry(inline.id, inline.name);
      clearPending();
      activeRecord =
        res.index >= 0
          ? {
              id: inline.id,
              index: res.index,
              seenKeys: new Set(['inline']),
              idFirst: false,
              nameIsSecondary: false,
            }
          : null;
      continue;
    }

    const lineIds = Array.from(line.matchAll(spec.idPattern), (m) => m[1]!).filter(Boolean);
    const nameMatch = line.match(spec.nameFieldPattern);
    if (nameMatch?.[1] && nameMatch[2]) {
      const key = normalizeNameFieldKey(nameMatch[1]);
      const label = cleanSlackLabel(nameMatch[2]);
      if (label) {
        const isSecondary = spec.isSecondaryNameKey(key);
        const belongsToActive =
          lineIds.length === 0 &&
          activeRecord !== null &&
          !activeRecord.seenKeys.has(key) &&
          (!spec.hasEntryName(activeRecord.index) ||
            activeRecord.idFirst ||
            isSecondary ||
            (activeRecord.nameIsSecondary && !isSecondary));
        if (belongsToActive && activeRecord !== null) {
          if (
            !spec.hasEntryName(activeRecord.index) ||
            (activeRecord.nameIsSecondary && !isSecondary)
          ) {
            spec.setEntryName(activeRecord.index, label);
            activeRecord.nameIsSecondary = isSecondary;
          }
          activeRecord.seenKeys.add(key);
        } else {
          activeRecord = null;
          if (pendingName === null || pendingKeys.has(key) || lineIds.length > 0) {
            pendingName = label;
            pendingIsSecondary = isSecondary;
            pendingKeys = new Set([key]);
          } else if (pendingIsSecondary && !isSecondary) {
            pendingName = label;
            pendingIsSecondary = false;
            pendingKeys.add(key);
          } else {
            pendingKeys.add(key);
          }
        }
      }
    } else {
      const headingLabel = spec.matchHeading(trimmed);
      if (headingLabel) {
        activeRecord = null;
        pendingName = headingLabel;
        pendingIsSecondary = false;
        pendingKeys = new Set(['heading']);
      }
    }

    for (const id of lineIds) {
      const idFirst = pendingName === null;
      const res = spec.upsertEntry(id, pendingName);
      if (res.index >= 0) {
        if (res.created) {
          activeRecord = {
            id,
            index: res.index,
            seenKeys: new Set(pendingKeys),
            idFirst,
            nameIsSecondary: pendingIsSecondary,
          };
        } else if (activeRecord !== null && activeRecord.id === id) {
          if (pendingName !== null) {
            for (const key of pendingKeys) activeRecord.seenKeys.add(key);
            if (!pendingIsSecondary) activeRecord.nameIsSecondary = false;
          }
        } else if (
          activeRecord === null ||
          pendingName !== null ||
          spec.hasEntryName(activeRecord.index)
        ) {
          activeRecord = {
            id,
            index: res.index,
            seenKeys: new Set(pendingKeys),
            idFirst,
            nameIsSecondary: pendingIsSecondary,
          };
        }
      }
      clearPending();
    }
  }
}

function parseSlackChannelsFromResult(
  parsed: unknown,
  text: string,
): Array<{ id: string; name: string | null; kind: ImOutboundTargetKind }> {
  const out: Array<{ id: string; name: string | null; kind: ImOutboundTargetKind }> = [];
  const seen = new Map<string, number>();
  const textualBlocks: string[] = [];
  let recognizedContainer = false;

  const upsertChannel = (
    id: string,
    name: string | null,
    kind: ImOutboundTargetKind,
    fromMarkdown: boolean,
  ): { index: number; created: boolean } => {
    if (!id) return { index: -1, created: false };
    const existingIndex = seen.get(id);
    if (existingIndex !== undefined) {
      const entry = out[existingIndex];
      if (entry && entry.name === null && name) {
        entry.name = normalizeChannelName(name, entry.kind, fromMarkdown);
      }
      return { index: existingIndex, created: false };
    }
    const index = out.length;
    seen.set(id, index);
    out.push({ id, name: normalizeChannelName(name, kind, fromMarkdown), kind });
    return { index, created: true };
  };

  const inspectList = (items: unknown[]): void => {
    for (const item of items) {
      if (typeof item === 'string') {
        if (item.trim()) textualBlocks.push(item);
        continue;
      }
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
      upsertChannel(id, rawName, kind, false);
    }
  };

  if (Array.isArray(parsed)) {
    recognizedContainer = true;
    inspectList(parsed);
  } else if (isRecord(parsed)) {
    for (const key of ['channels', 'results', 'items', 'conversations']) {
      if (Array.isArray(parsed[key])) {
        recognizedContainer = true;
        inspectList(parsed[key] as unknown[]);
      }
    }
    if (!recognizedContainer) {
      const singleId = asString(parsed.id) ?? asString(parsed.channel_id);
      if (singleId && CANONICAL_SLACK_CHANNEL_ID_RE.test(singleId)) {
        recognizedContainer = true;
        inspectList([parsed]);
      }
    }
  }

  const parseText =
    textualBlocks.length > 0
      ? textualBlocks.join('\n---\n')
      : !recognizedContainer
        ? extractTextForLineParsing(parsed, text, [
            'channels',
            'results',
            'items',
            'conversations',
            'result',
            'text',
          ])
        : '';

  if (parseText) {
    parseSlackTextEntries(parseText, {
      idPattern: SLACK_CHANNEL_ID_RE,
      nameFieldPattern: /(Channel\s+Name|Name)[*`]*\s*:\s*[*`]*([^\n,|]+)/i,
      isSecondaryNameKey: () => false,
      matchInline: (line) => {
        const inlineMatch = line.match(
          /[*`]*([#@][^\s(|*`]+)[*`]*\s*\(\s*[*`]*([CDG](?=[A-Z0-9]*\d)[A-Z0-9]{7,15})[*`]*\s*\)/,
        );
        return inlineMatch?.[1] && inlineMatch[2]
          ? { id: inlineMatch[2], name: inlineMatch[1] }
          : null;
      },
      matchHeading: (trimmed) => {
        const headingMatch = trimmed.match(/^#{1,4}\s+(?:\d+\.\s+)?[*`]*(#[^\s(|*`]+)[*`]*/);
        return headingMatch?.[1] ? cleanSlackLabel(headingMatch[1]) : null;
      },
      upsertEntry: (id, name) => {
        const kind: ImOutboundTargetKind = id.startsWith('D') ? 'dm' : 'channel';
        return upsertChannel(id, name, kind, true);
      },
      setEntryName: (index, name) => {
        const entry = out[index];
        if (entry) {
          entry.name = normalizeChannelName(name, entry.kind, true);
        }
      },
      hasEntryName: (index) => out[index]?.name !== null && out[index]?.name !== undefined,
    });
  }

  return out;
}

function formatSlackUserName(
  realName: string | null,
  displayName: string | null,
  handle: string | null,
  email: string | null,
): string | null {
  const primary = realName ?? displayName;
  const normalizedHandle = handle ? handle.replace(/^@+/, '').trim() : null;
  if (primary && normalizedHandle && primary.toLowerCase() !== normalizedHandle.toLowerCase()) {
    return `${primary} (@${normalizedHandle})`;
  }
  if (primary) return primary;
  if (normalizedHandle) return `@${normalizedHandle}`;
  return email;
}

function parseSlackUsersFromResult(
  parsed: unknown,
  text: string,
): Array<{ id: string; name: string | null; kind: 'dm' }> {
  const out: Array<{ id: string; name: string | null; kind: 'dm' }> = [];
  const seen = new Map<string, number>();
  const textualBlocks: string[] = [];
  let recognizedContainer = false;

  const upsertUser = (
    id: string,
    name: string | null,
    fromMarkdown: boolean,
  ): { index: number; created: boolean } => {
    if (!id) return { index: -1, created: false };
    const normalized = name ? (fromMarkdown ? cleanSlackLabel(name) : name.trim() || null) : null;
    const existingIndex = seen.get(id);
    if (existingIndex !== undefined) {
      const entry = out[existingIndex];
      if (entry && entry.name === null && normalized) {
        entry.name = normalized;
      }
      return { index: existingIndex, created: false };
    }
    const index = out.length;
    seen.set(id, index);
    out.push({ id, name: normalized, kind: 'dm' });
    return { index, created: true };
  };

  const inspectList = (items: unknown[]): void => {
    for (const item of items) {
      if (typeof item === 'string') {
        if (item.trim()) textualBlocks.push(item);
        continue;
      }
      if (!isRecord(item) || item.deleted === true) continue;
      const userId = asString(item.id) ?? asString(item.user_id);
      const rawChannelId = asString(item.dm_channel_id) ?? asString(item.channel_id);
      const dmChannelId = rawChannelId && rawChannelId.startsWith('D') ? rawChannelId : null;
      const targetId = dmChannelId ?? userId;
      if (!targetId) continue;
      const profile = isRecord(item.profile) ? item.profile : null;
      const realName =
        asString(profile?.real_name) ??
        asString(profile?.real_name_normalized) ??
        asString(item.real_name);
      const displayName =
        asString(profile?.display_name) ??
        asString(profile?.display_name_normalized) ??
        asString(item.display_name);
      const handle = asString(item.name) ?? asString(item.username);
      const email = asString(profile?.email) ?? asString(item.email);
      upsertUser(targetId, formatSlackUserName(realName, displayName, handle, email), false);
    }
  };

  if (Array.isArray(parsed)) {
    recognizedContainer = true;
    inspectList(parsed);
  } else if (isRecord(parsed)) {
    for (const key of ['users', 'results', 'items', 'members']) {
      if (Array.isArray(parsed[key])) {
        recognizedContainer = true;
        inspectList(parsed[key] as unknown[]);
      }
    }
    if (!recognizedContainer) {
      const singleId = asString(parsed.id) ?? asString(parsed.user_id);
      if (singleId && CANONICAL_SLACK_USER_ID_RE.test(singleId)) {
        recognizedContainer = true;
        inspectList([parsed]);
      }
    }
  }

  const parseText =
    textualBlocks.length > 0
      ? textualBlocks.join('\n---\n')
      : !recognizedContainer
        ? extractTextForLineParsing(parsed, text, [
            'users',
            'results',
            'items',
            'members',
            'result',
            'text',
          ])
        : '';

  if (parseText) {
    parseSlackTextEntries(parseText, {
      idPattern: SLACK_USER_ID_RE,
      nameFieldPattern:
        /(Real\s+Name|Display\s+Name|Full\s+Name|Username|User\s+Name|Name)[*`]*\s*:\s*[*`]*([^\n,|]+)/i,
      isSecondaryNameKey: (key) => key === 'username',
      matchInline: (line) => {
        const mentionMatch = line.match(/<@([UW](?=[A-Z0-9]*\d)[A-Z0-9]{7,15})\|([^>]+)>/);
        if (mentionMatch?.[1] && mentionMatch[2]) {
          return { id: mentionMatch[1], name: mentionMatch[2] };
        }
        const inlineMatch = line.match(
          /^(?:[-*•]\s+|\d+\.\s+|#{1,4}\s+|[Uu][Ss][Ee][Rr]\s*:\s*)?[*`]*([^(\n<|*`][^(\n<|*`]*?)[*`]*\s*(?:<[^>\n]+>\s*)?\(\s*[*`]*([UW](?=[A-Z0-9]*\d)[A-Z0-9]{7,15})[*`]*\s*\)/,
        );
        return inlineMatch?.[1] && inlineMatch[2] && CANONICAL_SLACK_USER_ID_RE.test(inlineMatch[2])
          ? { id: inlineMatch[2], name: inlineMatch[1] }
          : null;
      },
      matchHeading: (trimmed) => {
        if (/(?<![A-Za-z0-9_])[UW](?=[A-Z0-9]*\d)[A-Z0-9]{7,15}(?![A-Za-z0-9_])/.test(trimmed)) {
          return null;
        }
        const headingMatch = trimmed.match(/^#{1,4}\s+(?:\d+\.\s+)?(.+)$/);
        if (!headingMatch?.[1]) return null;
        const headingLabel = cleanSlackLabel(headingMatch[1]);
        if (!headingLabel || /^(?:search\s+results?|users?|results?)$/i.test(headingLabel)) {
          return null;
        }
        return headingLabel;
      },
      upsertEntry: (id, name) => upsertUser(id, name, true),
      setEntryName: (index, name) => {
        const entry = out[index];
        if (entry) {
          entry.name = cleanSlackLabel(name);
        }
      },
      hasEntryName: (index) => out[index]?.name !== null && out[index]?.name !== undefined,
    });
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

function capabilitiesForSlackTarget(
  base: ImOutboundTargetCapabilities,
  chatId: string,
): ImOutboundTargetCapabilities {
  if (!/^[UW]/.test(chatId)) return base;
  return {
    ...base,
    sendFile: false,
    editMessage: false,
    deleteMessage: false,
    reactions: false,
    pinMessage: false,
  };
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
      fileStream?: OutboundFileStream;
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
  outboundFetch: typeof fetch;
}): SlackImOutboundHelper {
  const catalogCache = new Map<string, SlackTeamToolCatalog>();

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
      let anySearchSucceeded = false;
      let needsQueryHint = false;
      let lastError: string | undefined;
      const searchErrors: string[] = [];
      const rawQuery = filter.query?.trim() ?? '';
      const channelQuery = rawQuery.replace(/^#+/, '').trim();
      const userQuery = rawQuery.replace(/^@+/, '').trim();

      const invokeChannelTool = async (
        teamId: string,
        tool: SlackMcpToolDef,
        queryText: string,
      ) => {
        const isSearchTool = tool.name === 'slack_search_channels';
        const props = propNamesOf(tool);
        const queryProp = props.has('query') ? 'query' : props.has('search_term') ? 'search_term' : null;
        const args: Record<string, unknown> = {};
        if (queryProp && queryText) {
          args[queryProp] = queryText;
        }
        if (props.has('limit')) {
          args.limit = resolveSchemaLimit(tool, isSearchTool ? SLACK_SEARCH_LIMIT : SLACK_LIST_LIMIT);
        }
        const typeProp = props.has('channel_types') ? 'channel_types' : props.has('types') ? 'types' : null;
        let optionalTypeProp: string | null = null;
        if (typeProp) {
          const preferred = isSearchTool ? SLACK_SEARCH_CHANNEL_TYPES : SLACK_LIST_CHANNEL_TYPES;
          const resolvedTypes = resolveChannelTypesArg(tool, typeProp, preferred);
          if (resolvedTypes !== undefined) {
            args[typeProp] = resolvedTypes;
            if (!isRequiredProp(tool, typeProp)) {
              optionalTypeProp = typeProp;
            }
          }
        }
        let call = await invokeSlackTool(bridge, teamId, tool.name, args, assertCurrent);
        if (!call.ok && optionalTypeProp && !NON_RETRYABLE_TOOL_ERRORS.has(call.errorCode)) {
          const fallbackArgs = { ...args };
          delete fallbackArgs[optionalTypeProp];
          call = await invokeSlackTool(bridge, teamId, tool.name, fallbackArgs, assertCurrent);
        }
        return { call, usedQueryProp: Boolean(queryProp && queryText) };
      };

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
        const seenChatIds = new Set<string>();
        const pushTarget = (entry: { id: string; name: string | null; kind: ImOutboundTargetKind }): void => {
          if (!entry.id || seenChatIds.has(entry.id)) return;
          seenChatIds.add(entry.id);
          const targetCaps = capabilitiesForSlackTarget(caps, entry.id);
          const spec: ParsedImTargetId = {
            transport: 'official',
            channel: 'slack',
            scopeId: teamId,
            kind: entry.kind,
            chatId: entry.id,
            threadId: null,
          };
          targets.push({
            target_id: encodeImTargetId(spec),
            channel: 'slack',
            transport: 'official',
            kind: entry.kind,
            name: entry.name,
            chat_id: entry.id,
            thread_id: null,
            scope_id: teamId,
            scope_name: teamName,
            can_send_text: targetCaps.sendText,
            can_send_file: targetCaps.sendFile,
            capabilities: targetCaps,
          });
        };

        const listTool = findTool(catalog, ['slack_list_user_channels', 'slack_list_channels', 'conversations_list']);
        const searchTool = findTool(catalog, ['slack_search_channels']);
        const userSearchTool = findTool(catalog, ['slack_search_users']);

        const skipChannelForMention = rawQuery.startsWith('@') && Boolean(userSearchTool);
        if (!skipChannelForMention) {
          const primaryChannelTool = channelQuery ? (searchTool ?? listTool) : (listTool ?? searchTool);
          if (primaryChannelTool) {
            if (!channelQuery && primaryChannelTool.name === 'slack_search_channels') {
              needsQueryHint = true;
            } else {
              let { call, usedQueryProp } = await invokeChannelTool(teamId, primaryChannelTool, channelQuery);
              if (
                !call.ok &&
                primaryChannelTool === searchTool &&
                listTool &&
                !NON_RETRYABLE_TOOL_ERRORS.has(call.errorCode)
              ) {
                const fallback = await invokeChannelTool(teamId, listTool, channelQuery);
                if (fallback.call.ok) {
                  call = fallback.call;
                  usedQueryProp = fallback.usedQueryProp;
                }
              }
              if (call.ok) {
                anySearchSucceeded = true;
                let found = parseSlackChannelsFromResult(call.parsed, call.text);
                if (!usedQueryProp && channelQuery) {
                  const needle = channelQuery.toLowerCase();
                  found = found.filter(
                    (ch) =>
                      ch.id.toLowerCase().includes(needle) ||
                      (ch.name?.toLowerCase().includes(needle) ?? false),
                  );
                }
                for (const ch of found) {
                  pushTarget(ch);
                }
              } else {
                searchErrors.push(`${primaryChannelTool.name}: ${call.error}`);
              }
            }
          }
        }

        if (userQuery && userSearchTool && !rawQuery.startsWith('#')) {
          const userProps = propNamesOf(userSearchTool);
          const userQueryProp = userProps.has('query')
            ? 'query'
            : userProps.has('search_term')
              ? 'search_term'
              : null;
          const userArgs: Record<string, unknown> = {};
          if (userQueryProp) {
            userArgs[userQueryProp] = userQuery;
          }
          if (userProps.has('limit')) {
            userArgs.limit = resolveSchemaLimit(userSearchTool, SLACK_SEARCH_LIMIT);
          }
          const userCall = await invokeSlackTool(bridge, teamId, userSearchTool.name, userArgs, assertCurrent);
          if (userCall.ok) {
            anySearchSucceeded = true;
            const foundUsers = parseSlackUsersFromResult(userCall.parsed, userCall.text);
            for (const user of foundUsers) {
              pushTarget(user);
            }
          } else {
            searchErrors.push(`${userSearchTool.name}: ${userCall.error}`);
          }
        }
      }

      let note: string | undefined;
      if (anyAvailable) {
        const baseNote =
          needsQueryHint && targets.length === 0 && searchErrors.length === 0
            ? 'Slack requires a non-empty query to search channels or users (pass query with a channel name, person name, email, or user ID). Advanced Slack search/canvas tools remain in cindy_slack.'
            : 'Slack targets come from workspace search; pass query to find specific channels or DMs. Advanced Slack search/canvas tools remain in cindy_slack.';
        if (searchErrors.length > 0) {
          const prefix = anySearchSucceeded
            ? 'Partial Slack target search error'
            : 'Slack target search failed';
          note = `${prefix} (${searchErrors.join('; ')}). ${baseNote}`;
        } else {
          note = baseNote;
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
              note,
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
          [fields.length]: params.fileStream?.length ?? params.bytes.byteLength,
        },
        assertCurrent,
      );
      if (!urlRes.ok) return urlRes;
      const reservation = parseSlackUploadReservation(urlRes.parsed);
      if (!reservation) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', error: 'Slack did not return a valid file upload reservation.' };
      }
      const { upload_url: uploadUrl, file_id: fileId } = reservation;
      assertCurrent();
      const postRes = await deps.outboundFetch(uploadUrl, {
        method: 'POST',
        headers: { 'Content-Type': params.mimeType || 'application/octet-stream',
          'Content-Length': String(params.fileStream?.length ?? params.bytes.length) },
        body: params.fileStream?.open() ?? new Uint8Array(params.bytes),
        ...(params.fileStream ? { duplex: 'half' } : {}),
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(15 * 60_000),
      });
      assertCurrent();
      if (!postRes.ok) {
        return { ok: false, errorCode: 'SEND_FAILED', error: `Slack file binary upload failed with HTTP ${postRes.status}.` };
      }
      params.fileStream?.verify();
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
      const tool = catalog.get(params.threadId ? 'slack_read_thread' : 'slack_read_channel');
      if (!tool) {
        return {
          ok: false,
          errorCode: 'UNSUPPORTED',
          error: params.threadId
            ? 'Slack workspace authorization does not expose thread reading.'
            : 'Slack workspace authorization does not expose channel reading.',
        };
      }
      const props = propNamesOf(tool);
      const args: Record<string, unknown> = {
        [pickProp(props, ['channel_id', 'channel'])]: target.chatId,
      };
      if (params.threadId) {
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
