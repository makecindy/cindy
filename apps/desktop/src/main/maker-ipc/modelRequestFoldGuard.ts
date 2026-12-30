import { createHash } from 'node:crypto';

type Row = Record<string, unknown>;
type ToolText = { id: string; size: number; digest: string; protectedPrefix: boolean };

const MIN_LOSS = 128_000;
const MAX_MARKS = 32_768;
const record = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(record) : [];

const hasCacheControl = (value: unknown): boolean => record(value)
  && (value.cache_control != null || (Array.isArray(value.content) && value.content.some(hasCacheControl)));

export function isToolResultBreakpoint(message: unknown): boolean {
  if (!record(message) || message.role !== 'user' || message.cache_control != null || !Array.isArray(message.content)) return false;
  const blocks = message.content;
  const last = blocks[blocks.length - 1];
  if (!record(last) || !record(last.cache_control) || last.cache_control.type !== 'ephemeral') return false;
  return blocks.every((block, index) => record(block) && block.type === 'tool_result'
    && (index === blocks.length - 1 || block.cache_control == null)
    && !(Array.isArray(block.content) && block.content.some(hasCacheControl)));
}

export function isRollingTail(message: unknown): boolean {
  if (!record(message) || message.role !== 'user' || message.cache_control != null || !Array.isArray(message.content)) return false;
  const last = message.content.at(-1);
  if (!record(last) || !record(last.cache_control) || last.cache_control.type !== 'ephemeral') return false;
  const control = last.cache_control;
  if (Object.keys(control).some(key => key !== 'type' && key !== 'ttl')
    || (control.ttl !== undefined && control.ttl !== '5m' && control.ttl !== '1h')) return false;
  return isToolResultBreakpoint(message) || message.content.every(block => record(block) && block.type === 'text'
    && typeof block.text === 'string' && (block === last || block.cache_control == null) && block.content == null);
}

function toolText(request: Row, sizes: ReadonlyMap<string, number>) {
  const outputs: ToolText[] = [];
  const anonymous = new Map<string, number>();
  function add(id: unknown, content: unknown, protectedPrefix = false, name?: unknown) {
    const parts = typeof content === 'string' ? [content] : Array.isArray(content) ? content : [];
    let size = 0;
    const hash = createHash('sha256');
    for (const block of parts) {
      let text: unknown = block;
      if (record(block)) {
        if (block.inlineData || block.fileData || block.blob || (block.type && !['text', 'input_text', 'output_text'].includes(String(block.type)))) return;
        text = block.text ?? block.input_text ?? block.content;
      }
      if (typeof text !== 'string') return;
      const token = /^__cindy_retained__:([0-9a-f]{16})$/.exec(text)?.[1];
      size += token ? sizes.get(token) ?? text.length : text.length;
      if (size > 4 * 1024 * 1024) return;
      hash.update(String(text.length)).update(':').update(text, 'utf16le');
    }
    if (!size) return;
    const digest = hash.digest('hex');
    if (typeof id !== 'string' && typeof name === 'string') {
      const key = JSON.stringify([name, digest]);
      const index = anonymous.get(key) ?? 0;
      anonymous.set(key, index + 1);
      id = key + '#' + index;
    }
    if (typeof id === 'string' && id) outputs.push({ id, size, digest, protectedPrefix });
  }

  for (const item of rows(request.input)) {
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') add(item.call_id, item.output);
  }
  const messages = rows(request.messages);
  let fixed = -1;
  for (const [index, message] of messages.entries()) {
    if (hasCacheControl(message) && (index !== messages.length - 1 || !isRollingTail(message))) fixed = index;
  }
  for (const [index, message] of messages.entries()) {
    if (message.role === 'tool') add(message.tool_call_id, message.content, index <= fixed);
    if (message.role !== 'user') continue;
    for (const block of rows(message.content)) {
      if (block.type === 'tool_result' && !block.is_error) add(block.tool_use_id, block.content, index <= fixed);
    }
  }
  for (const message of rows(request.contents)) {
    for (const part of rows(message.parts)) {
      const fn = part.functionResponse;
      if (!record(fn)) continue;
      const response = fn.response;
      if (record(response) && (response.inlineData || response.fileData || response.blob)) continue;
      add(fn.id, record(response) ? response.output ?? response.content ?? response.parts : response, false, fn.name);
    }
  }
  return outputs;
}

export function createModelRequestFoldGuard() {
  const marks = new Map<string, number>();
  return (owner: string, sessionId: string, agent: string, request: Row, retained?: readonly { token: string; chars: number }[]) => {
    if (request.previous_response_id) return;
    const sizes = new Map(retained?.map(item => [item.token, item.chars]));
    const old = toolText(request, sizes).slice(0, -4);
    if (old.reduce((n, item) => n + item.size, 0) < MIN_LOSS) return;
    const ids = new Set<string>();
    const duplicate = new Set<string>();
    for (const { id } of old) {
      if (ids.has(id)) duplicate.add(id);
      ids.add(id);
    }
    const branch = createHash('sha256').update(JSON.stringify([owner, sessionId, agent, old.slice(0, 4).map(item => item.id)]));
    const history = old.filter(item => !duplicate.has(item.id)).map(item => ({
      ...item,
      key: branch.copy().update(JSON.stringify([item.id, item.size, item.digest])).digest('hex'),
    }));
    return (result: Row) => {
      const kept = result === request ? undefined : new Map(toolText(result, sizes).map(item => [item.id, item.size]));
      let prior = 0;
      let lost = 0;
      let total = 0;
      let raw = 0;
      let count = 0;
      const updates: [string, number][] = [];
      for (const item of history) {
        const remaining = kept ? Math.min(item.size, kept.get(item.id) ?? 0) : item.size;
        const saved = item.size - remaining;
        const previous = marks.get(item.key) ?? 0;
        prior += previous;
        lost += Math.max(0, previous - saved);
        if (!item.protectedPrefix && item.size > 4096) {
          count++;
          total += item.size;
          raw += remaining;
        }
        if (saved > 0) updates.push([item.key, Math.max(previous, saved)]);
      }
      if (lost >= MIN_LOSS && (lost * 2 > prior || lost >= 512_000)) return true;
      if (count >= 32 && total >= 1_048_576 && raw >= 512_000 && raw * 3 > total) return true;
      for (const [key, value] of updates) {
        marks.delete(key);
        marks.set(key, value);
        if (marks.size > MAX_MARKS) marks.delete(marks.keys().next().value!);
      }
      return false;
    };
  };
}
