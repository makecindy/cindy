import { buildMessageToolResultPairing, parseMessageToolUse, type MessageToolResultPairing } from '@cindy/maker-shared/message-normalize';
import type { RemoteMessage } from './types';

export interface PluginInvocation {
  id: string;
  namespace?: string | null;
  name: string;
  tools: string[];
  hasPendingCalls: boolean;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown) => typeof value === 'string' && value.length <= 256 ? value : undefined;
const pluginNamespace = (value: unknown): string | null | undefined =>
  value === null ? null : typeof value === 'string' && value.length <= 128 ? value : undefined;
const identityKey = (id: string, namespace: string | null | undefined) =>
  JSON.stringify([id, namespace === undefined ? false : namespace]);

function infoName(raw: string | undefined, id: string): string | undefined {
  if (!raw) return;
  try {
    let value: unknown = JSON.parse(raw);
    for (let depth = 0; depth < 3; depth++) {
      const obj = record(value);
      const ghost = record(obj?.ghost);
      if (obj?.ok === true && ghost?.id === id) return text(ghost.name);
      const content = obj?.content;
      if (!Array.isArray(content) || content.length !== 1) return;
      const block = record(content[0]);
      if (block?.type !== 'text' || typeof block.text !== 'string') return;
      value = JSON.parse(block.text);
    }
  } catch {
    const prefix = /^\s*\{\s*"ok"\s*:\s*true\s*,\s*"ghost"\s*:\s*\{\s*"id"\s*:\s*("(?:[^"\\]|\\.)*")\s*,\s*"name"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(raw);
    if (prefix) {
      try { if (JSON.parse(prefix[1]) === id) return text(JSON.parse(prefix[2])); } catch { }
    }
  }
}

export function collectPluginInvocations(
  messages: readonly RemoteMessage[], pairing: MessageToolResultPairing<RemoteMessage>,
): Map<string, PluginInvocation[]> {
  const names = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== 'tool_use') continue;
    const tool = parseMessageToolUse(message);
    const input = record(tool.input);
    const id = text(input?.ghost_id);
    if (!id || !/(?:^|:|__)ghost_info$/.test(tool.toolName)) continue;
    const raw = pairing.resultContentFor(message, tool);
    const name = infoName(raw, id);
    if (name) names.set(identityKey(id, pluginNamespace(input?.namespace)), name);
  }
  const turns = new Map<string, PluginInvocation[]>();
  let owner: string | undefined;
  for (const message of messages) {
    if (message.role === 'user' && message.agentMeta?.delivery !== 'steer') {
      owner = message.clientId || message.id;
      continue;
    }
    if (!owner || message.role !== 'tool_use' || message.agentMeta?.parentUuid) continue;
    const tool = parseMessageToolUse(message);
    if (!/(?:^|:|__)ghost_call$/.test(tool.toolName)) continue;
    const input = record(tool.input);
    const id = text(input?.ghost_id);
    if (!id || input?.grant_only === true) continue;
    const namespace = pluginNamespace(input?.namespace);
    const calls = turns.get(owner) ?? [];
    let plugin = calls.find((call) => call.id === id && call.namespace === namespace);
    if (!plugin) {
      plugin = { id, ...(namespace !== undefined ? { namespace } : {}), name: names.get(identityKey(id, namespace)) ?? id, tools: [], hasPendingCalls: false };
      calls.push(plugin);
    }
    const settled = tool.toolUseId
      ? pairing.resultByToolUseId.has(tool.toolUseId)
      : pairing.hasResultFor(message, tool);
    plugin.hasPendingCalls ||= !settled;
    const name = text(input?.tool);
    if (name && !plugin.tools.includes(name)) plugin.tools.push(name);
    turns.set(owner, calls);
  }
  return turns;
}

export function companionPluginWorkEntries(items: readonly import('./messageRenderModel').MobileMessageRenderItem[], invocations?: ReadonlyMap<string, PluginInvocation[]>) {
  const entries = new Map<string, { plugins: PluginInvocation[]; sessionId: string; running: boolean }>();
  let owner: { plugins: PluginInvocation[]; sessionId: string; running: boolean } | undefined;
  let attached = false;
  for (const item of items) {
    if (item.type === 'message' && item.message.kind === 'user' && item.message.source.agentMeta?.delivery !== 'steer') {
      const plugins = invocations?.get(item.message.source.clientId || item.message.source.id) ?? item.message.pluginInvocations;
      owner = plugins?.length
        ? { plugins, sessionId: item.message.source.sessionId, running: false }
        : undefined;
      attached = false;
    } else if (item.type === 'work_group' && owner) {
      owner.running ||= item.isStreaming === true;
      if (!attached) entries.set(item.key, owner);
      attached = true;
    }
  }
  return entries;
}

const PAIRING_BOUNDARY_ROW: RemoteMessage = {
  id: '', clientId: '', sessionId: '', role: 'assistant', content: '', toolUseId: null, agentMeta: null, createdAt: '',
};

export function companionPluginSourceMessages(messages: readonly RemoteMessage[]): RemoteMessage[] {
  const rows: RemoteMessage[] = [];
  let afterToolUse = false;
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'tool_use' || message.role === 'tool_result') rows.push(message);
    else if (afterToolUse) rows.push(PAIRING_BOUNDARY_ROW);
    afterToolUse = message.role === 'tool_use';
  }
  return rows;
}

export function collectCompanionPluginInvocations(messages: readonly RemoteMessage[]) {
  return collectPluginInvocations(messages, buildMessageToolResultPairing(messages, {
    contentToPreview: (content) => typeof content === 'string' ? content : JSON.stringify(content) ?? '',
  }));
}
