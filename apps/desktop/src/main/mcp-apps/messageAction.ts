import { isMessageAction, type GhostHostUi } from '@cindy/plugin-protocol';
import type { PluginActionMessage, PluginMessageBlock, PluginMessageDisplay, PluginUiTarget } from '../../shared/pluginUi.js';

const version = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const blockId = (value: unknown) => typeof value === 'string' && /^\d{1,8}\.\d{1,6}$/.test(value);
const index = (value: number | undefined): value is number => value !== undefined && Number.isSafeInteger(value) && value >= 0;
const invalid = () => new Error('MCP_APP_INVALID_REQUEST');
const invalidState = () => new Error('MCP_APP_INVALID_CONTROL_STATE');

export function projectActionMessage(input: unknown): PluginActionMessage {
  const message = input as PluginActionMessage;
  if (!message || message.role !== 'assistant' || typeof message.clientId !== 'string' || !message.clientId.trim() ||
      message.clientId.length > 256 || !version(message.version) || !Array.isArray(message.blocks) || message.blocks.length > 8192)
    throw invalid();
  const ids = new Set<string>();
  let size = 0, spans = 0;
  const blocks = message.blocks.map((block): PluginMessageBlock => {
    if (!block || !blockId(block.id) || ids.has(block.id) || typeof block.text !== 'string' ||
        !['paragraph', 'heading', 'listItem', 'quote', 'tableCell', 'code', 'math'].includes(block.kind)) throw invalid();
    ids.add(block.id);
    size += block.text.length;
    if (size > 1024 * 1024) throw invalid();
    const result: PluginMessageBlock = { id: block.id, kind: block.kind, text: block.text };
    if (block.kind === 'tableCell') {
      if (!index(block.table) || !index(block.row) || !index(block.column)) throw invalid();
      Object.assign(result, { table: block.table, row: block.row, column: block.column });
    }
    if (block.spans !== undefined) {
      if (!Array.isArray(block.spans) || (spans += block.spans.length) > 32768) throw invalid();
      result.spans = block.spans.map(span => {
        if (!span || !['code', 'math', 'image', 'link'].includes(span.kind) || !index(span.start) || !index(span.end) ||
            span.start > span.end || span.end > block.text.length) throw invalid();
        return { kind: span.kind, start: span.start, end: span.end };
      });
    }
    return result;
  });
  return { clientId: message.clientId, role: 'assistant', version: message.version, blocks };
}

export function projectMessageDisplay(host: GhostHostUi | undefined, id: string, target: PluginUiTarget | undefined,
  raw: PluginMessageDisplay): PluginMessageDisplay {
  const item = host?.contributions?.find(entry => entry.id === id);
  if (!item || !isMessageAction(item) || item.messageAccess === 'read' || !target?.sessionId || !target.clientId ||
      target.deviceId || !raw || !version(raw.version) || !Array.isArray(raw.items) || raw.items.length > 8192 ||
      raw.busy !== undefined && typeof raw.busy !== 'boolean') throw invalidState();
  let views = 0, size = 0;
  const items = raw.items.map(entry => {
    if (!entry || !blockId(entry.block)) throw invalidState();
    const { block, position, text, view } = entry;
    if (position !== 'before' && position !== 'after' && !(position === 'replace' && item.messageAccess === 'transform') &&
        !(typeof position === 'number' && index(position) && view === undefined)) throw invalidState();
    if (view !== undefined && (typeof view !== 'string' || ++views > 4 ||
        !host?.views?.some(page => page.id === view && page.scope === 'task'))) throw invalidState();
    if (text === undefined ? !view : typeof text !== 'string' || (size += text.length) > 512 * 1024) throw invalidState();
    return { block, position, ...(text !== undefined ? { text } : {}), ...(view ? { view } : {}) };
  });
  return { version: raw.version, items, ...(raw.busy !== undefined ? { busy: raw.busy } : {}) };
}
