import {
  HISTORY_WORK_LINE_TEXT_CHARS, isHistoryDetailTool, hasVisibleHistoryResult,
  type HistoryMessageSource, type HistoryViewPage, type HistoryWorkPatch,
} from '@cindy/maker-shared/message-window';
import { generatedImageStepImages } from '@cindy/maker-shared/tool-process-media';
import type { HistoryPageShape } from '../localDb/ipc/historyViewReader';
function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
export function isDeferredHistoryPush(channel: string, payload: unknown, toolName: (id: string) => string): boolean {
  const push = record(payload);
  if (!push) return false;
  if (channel === 'local-db:messages:created') {
    const row = record(push.message);
    if (!row) return false;
    if (row.role === 'thinking') return true;
    const content = record(row.content);
    if (row.role === 'tool_use') return isHistoryDetailTool(String(content?.toolName ?? ''), content?.input);
    if (row.role !== 'tool_result' || hasVisibleHistoryResult(row.content) || typeof row.toolUseId !== 'string') return false;
    const name = toolName(row.toolUseId);
    return isHistoryDetailTool(name) && !showsGeneratedImages(name, row.content);
  }
  if (channel !== 'maker:event') return false;
  const event = record(push.event);
  const data = record(event?.data);
  if (!event || !data || data.isError === true) return false;
  if (event.type === 'thinking') return true;
  if (event.type === 'tool_use') return isHistoryDetailTool(String(data.toolName ?? ''), data.input);
  if (event.type !== 'tool_result' && event.type !== 'tool_result_full') return false;
  if ([push.resolvedContent, data.summary, data.fullText].some(hasVisibleHistoryResult)) return false;
  const ids = typeof data.toolUseId === 'string' ? [data.toolUseId] : data.toolUseIds;
  return Array.isArray(ids) && ids.length > 0 && ids.every((id) => typeof id === 'string' && isHistoryDetailTool(toolName(id))
    && ![push.resolvedContent, data.summary, data.fullText].some((body) => showsGeneratedImages(toolName(id), body)));
}

function showsGeneratedImages(toolName: string, content: unknown): boolean {
  return typeof content === 'string' && generatedImageStepImages(toolName, content).length > 0;
}

export function deferredToolBoundary(payload: unknown): unknown | null {
  const push = record(payload);
  const event = record(push?.event);
  const data = record(event?.data);
  return push && event?.type === 'tool_use' && data
    ? { ...push, event: { ...event, data: { toolUseId: data.toolUseId, toolName: data.toolName, input: null } } }
    : null;
}

const HISTORY_WORK_PATCH_MAX_BYTES = 64 * 1024;

type WorkPageReader = (sessionId: string, onShape: (shape: HistoryPageShape) => void) => Promise<HistoryViewPage<HistoryMessageSource>>;
let workPageReader: WorkPageReader | null = null;

export function setHistoryWorkPageReader(reader: WorkPageReader | null): void {
  workPageReader = reader;
}

export function historyWorkPatchKey(delivered: HistoryPageShape, next: HistoryPageShape): string | null {
  if (next.running.size !== 1 || delivered.running.size !== 1) return null;
  if (delivered.keys.length !== next.keys.length || delivered.keys.some((key, index) => key !== next.keys[index])) return null;
  if (delivered.fingerprints.some((value, index) => value !== next.fingerprints[index])) return null;
  const [key] = next.running.keys();
  return delivered.running.has(key) ? key : null;
}

export type HistoryWorkPatchResult =
  | { kind: 'patch'; patch: HistoryWorkPatch; shape: HistoryPageShape }
  | { kind: 'unchanged' }
  | { kind: 'refresh' };

export async function buildHistoryWorkPatch(sessionId: string, delivered: HistoryPageShape): Promise<HistoryWorkPatchResult> {
  if (!workPageReader) return { kind: 'refresh' };
  let shape: HistoryPageShape | undefined;
  let page: HistoryViewPage<HistoryMessageSource>;
  try {
    page = await workPageReader(sessionId, (value) => { shape = value; });
  } catch {
    return { kind: 'refresh' };
  }
  const key = shape ? historyWorkPatchKey(delivered, shape) : null;
  const item = key ? page.items.find((value) => value.key === key) : undefined;
  if (!shape || !key || item?.type !== 'work' || item.children) return { kind: 'refresh' };
  const baseRevision = delivered.running.get(key)!;
  if (item.summary.revision === baseRevision) return { kind: 'unchanged' };
  const patch: HistoryWorkPatch = { version: 1, sessionId, baseRevision, item: { type: 'work', key, summary: item.summary } };
  if (Buffer.byteLength(JSON.stringify(patch), 'utf8') > HISTORY_WORK_PATCH_MAX_BYTES) return { kind: 'refresh' };
  return { kind: 'patch', shape, patch };
}

const thinkingLinePrefixes = new Map<string, { blockId: unknown; visible: string; pendingSpace: boolean }>();
export function thinkingDeltaUpdatesWorkLine(sessionId: string, payload: unknown): boolean {
  const event = record(record(payload)?.event);
  const data = record(event?.data);
  if (event?.type !== 'thinking' || data?.stage !== 'delta') return false;
  const current = thinkingLinePrefixes.get(sessionId);
  const state = current && current.blockId === data.blockId
    ? current : { blockId: data.blockId, visible: '', pendingSpace: false };
  const before = state.visible;
  const text = typeof data.text === 'string' ? data.text : '';
  for (let index = 0; index < text.length && state.visible.length <= HISTORY_WORK_LINE_TEXT_CHARS; index += 1) {
    const char = text[index];
    if (/\s/.test(char)) {
      state.pendingSpace = state.visible.length > 0;
      continue;
    }
    if (state.pendingSpace) state.visible += ' ';
    state.pendingSpace = false;
    state.visible += char;
  }
  thinkingLinePrefixes.delete(sessionId);
  thinkingLinePrefixes.set(sessionId, state);
  if (thinkingLinePrefixes.size > 256) thinkingLinePrefixes.delete(thinkingLinePrefixes.keys().next().value!);
  return state.visible !== before;
}
