import { groupWorkRuns } from './workRunGrouping.js';
import { isContinuationMessage } from './syntheticTrigger.js';
import { describeToolUse, parseToolName } from './toolUseDescriptor.js';
import { isAgentPlanToolName, isDeliveryProseText, isSteerUserRow } from './messageRender.js';
import { isAgentTaskToolName } from './agentTask.js';
import { extractPayloadToolResultMedia, extractPayloadToolResultFiles, extractPayloadToolCardIds } from './payloadSummary.js';
import { isOrcaCommunicationTool, messageContentToPreview, parseMessageToolUse, readExplicitToolResultIsError } from './messageNormalize.js';
import { GENERATE_IMAGE_TOOL_NAME, commandStepImages, generatedImageStepImages, latestWorkFoldImages, type ProcessMediaRef } from './toolProcessMedia.js';
import { dispatchNeedsAttention, isTaskDispatchCall } from './taskDispatchOutcome.js';
import type { HistoryMessageSource, HistoryPluginCall, HistoryViewItem, HistoryWorkSummary } from './historyView.js';

type SourceItem<T extends HistoryMessageSource> = {
  type: 'source';
  row: T;
  activity: boolean;
  archivable: boolean;
};
type GroupItem<T extends HistoryMessageSource> = { type: 'group'; summary: HistoryWorkSummary; children?: HistoryViewItem<T>[] };
type FoldItem<T extends HistoryMessageSource> = { type: 'fold'; items: (SourceItem<T> | GroupItem<T>)[] };

export type HistoryProcessFoldListener = (itemKeys: readonly string[]) => void;

type RowHashPair = readonly [number, number];

function computeSingleRowHash(row: HistoryMessageSource): RowHashPair {
  const text = JSON.stringify(row);
  let forward = 2166136261;
  let backward = 3245307887;
  const last = text.length - 1;
  for (let i = 0; i <= last; i += 1) {
    forward = Math.imul(forward ^ text.charCodeAt(i), 16777619);
    backward = Math.imul(backward ^ text.charCodeAt(last - i), 604107029);
  }
  return [forward >>> 0, backward >>> 0];
}

function historyRowsHash(
  rows: readonly HistoryMessageSource[],
  cache?: Map<HistoryMessageSource, RowHashPair>,
): number {
  let hash = 2166136261;
  for (const row of rows) {
    let pair = cache?.get(row);
    if (!pair) {
      pair = computeSingleRowHash(row);
      cache?.set(row, pair);
    }
    hash = Math.imul(hash ^ pair[0], 16777619);
    hash = Math.imul(hash ^ pair[1], 16777619);
  }
  return hash >>> 0;
}

const PROTECTED_ORCA_CALL_TOOLS: ReadonlySet<string> = new Set([
  'create_worker',
  'create_workers',
  'send_to_worker',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isProtectedOrcaCallTool(
  toolName: string,
  input: unknown,
): input is { name: string; args?: Record<string, unknown> } {
  const parsed = parseToolName(toolName);
  if (parsed.kind !== 'mcp' || parsed.server !== 'cindy_orca' || parsed.tool !== 'call_tool') return false;
  if (!isPlainObject(input)) return false;
  if (!Object.keys(input).every((key) => key === 'name' || key === 'args')) return false;
  if (typeof input.name !== 'string' || !PROTECTED_ORCA_CALL_TOOLS.has(input.name)) return false;
  return input.args === undefined || isPlainObject(input.args);
}

export function resolveHistoryToolName(toolName: string, input?: unknown): string {
  return isProtectedOrcaCallTool(toolName, input) ? `mcp:cindy_orca:${input.name}` : toolName;
}

export function isHistoryDetailTool(name: string, input?: unknown): boolean {
  const resolved = resolveHistoryToolName(name, input);
  return !!resolved && !isAgentTaskToolName(resolved) && !isAgentPlanToolName(resolved)
    && !isOrcaCommunicationTool(resolved)
    && !['AskUserQuestion', 'ExitPlanMode', 'Workflow', 'Edit', 'Write', 'MultiEdit', 'edit', 'write'].includes(resolved)
    && !/(?:^|:|__)(?:create_worker|create_workers|send_to_worker|ghost_call)$/.test(resolved);
}

export function hasVisibleHistoryResult(content: unknown): boolean {
  const text = messageContentToPreview(content);
  if (
    !text ||
    (!text.includes('xdt_') &&
      !text.includes('xdt-file:') &&
      !text.includes('cindy-media:') &&
      !text.includes('target_session_id') &&
      !text.includes('\\u'))
  ) {
    return false;
  }
  if (extractPayloadToolResultMedia(text).length > 0 || extractPayloadToolResultFiles(text).length > 0 || extractPayloadToolCardIds(text).length > 0 || /^(?:cindy-media|xdt-file):\/\/\S+$/.test(text.trim())) return true;
  try {
    const value = JSON.parse(text) as Record<string, unknown> | null;
    return !!value && !Array.isArray(value) && (typeof value.xdt_card_id === 'string'
      || typeof value.xdt_anchor_card_id === 'string'
      || (value.ok === true && typeof value.target_session_id === 'string' && typeof value.wake_kind === 'string'));
  } catch { return false; }
}

export function completesHistoryTurn(row: HistoryMessageSource): boolean {
  const meta = row.agentMeta as Record<string, unknown> | null | undefined;
  if (!meta) return false;
  const positive = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0;
  const money = (value: unknown) => positive((value as { amount?: unknown } | null)?.amount);
  return meta.turnCompleted === true
    || money(meta.userTurnCost) || money(meta.turnCost)
    || positive(meta.userTurnCostUsd) || positive(meta.turnCostUsd)
    || (typeof meta.turnUsageDetails === 'object' && meta.turnUsageDetails !== null);
}

type RowFacts = { fileDelivery: boolean; visibleResult: boolean };
const NO_FACTS: RowFacts = { fileDelivery: false, visibleResult: false };

const ROW_FACTS_LIMIT = 4096;
const rowFacts = new Map<string, RowFacts>();

function computeRowFacts(row: HistoryMessageSource): RowFacts {
  if (row.role === 'tool_use') {
    const tool = parseMessageToolUse(row);
    if (parseToolName(tool.toolName).kind !== 'mcp') return NO_FACTS;
    const descriptor = describeToolUse(tool.toolName, tool.input, { includeCommandIntent: false });
    return { fileDelivery: descriptor.kind === 'mcp' && !!descriptor.createdPath, visibleResult: false };
  }
  if (row.role === 'tool_result') return { fileDelivery: false, visibleResult: hasVisibleHistoryResult(row.content) };
  return NO_FACTS;
}

function contentDigest(content: unknown): string {
  const text = typeof content === 'string' ? content : JSON.stringify(content) ?? '';
  let forward = 2166136261;
  let backward = 3245307887;
  const last = text.length - 1;
  for (let index = 0; index <= last; index += 1) {
    forward = Math.imul(forward ^ text.charCodeAt(index), 16777619);
    backward = Math.imul(backward ^ text.charCodeAt(last - index), 604107029);
  }
  return `${text.length}:${forward >>> 0}:${backward >>> 0}`;
}

function factsFor(row: HistoryMessageSource): RowFacts {
  if (row.role === 'tool_use') {
    const tool = parseMessageToolUse(row);
    if (parseToolName(tool.toolName).kind !== 'mcp') return NO_FACTS;
  } else if (row.role === 'tool_result') {
    if (row.content == null || row.content === '' || row.content === '<tool_use_error>') {
      return NO_FACTS;
    }
  } else {
    return NO_FACTS;
  }
  const key = `${row.id}\u0000${row.role}\u0000${row.historyContentStamp ?? ''}\u0000${contentDigest(row.content)}`;
  const hit = rowFacts.get(key);
  if (hit) {
    rowFacts.delete(key);
    rowFacts.set(key, hit);
    return hit;
  }
  const facts = computeRowFacts(row);
  rowFacts.set(key, facts);
  if (rowFacts.size > ROW_FACTS_LIMIT) rowFacts.delete(rowFacts.keys().next().value!);
  return facts;
}

const GENERATED_IMAGE_FACTS: RowFacts = { fileDelivery: false, visibleResult: true };

function generatedImageStepIds(rows: readonly HistoryMessageSource[]): Set<string> {
  const ids = new Set<string>();
  if (!rows.some((row) => row.role === 'tool_result' && messageContentToPreview(row.content).includes('cindy_process_media'))) return ids;
  for (const row of rows) {
    if (row.role !== 'tool_use') continue;
    const tool = parseMessageToolUse(row);
    if (tool.toolUseId && tool.toolName === GENERATE_IMAGE_TOOL_NAME) ids.add(tool.toolUseId);
  }
  return ids;
}

function withGeneratedImageFacts(rows: readonly HistoryMessageSource[]): (row: HistoryMessageSource) => RowFacts {
  const generated = generatedImageStepIds(rows);
  if (generated.size === 0) return factsFor;
  return (row) => row.role === 'tool_result' && !!row.toolUseId && generated.has(row.toolUseId)
    && generatedImageStepImages(GENERATE_IMAGE_TOOL_NAME, messageContentToPreview(row.content)).length > 0
    ? GENERATED_IMAGE_FACTS : factsFor(row);
}

export function projectHistoryView<T extends HistoryMessageSource>(
  rows: readonly T[],
  streaming: boolean,
  lazyDetails = false,
  detachedSubagentRows?: ReadonlySet<string>,
  onProcessFold?: HistoryProcessFoldListener,
): HistoryViewItem<T>[] {
  const rowFactsFor = withGeneratedImageFacts(rows);
  if (lazyDetails) {
    const facts = new Map<HistoryMessageSource, RowFacts>();
    const readFacts = (row: HistoryMessageSource): RowFacts => {
      if (row.role !== 'tool_use' && row.role !== 'tool_result') return NO_FACTS;
      let value = facts.get(row);
      if (!value) {
        value = rowFactsFor(row);
        facts.set(row, value);
      }
      return value;
    };
    const scopes = historySubagentScopes(rows);
    const visibleTools = new Set(rows.filter((row) => row.role === 'tool_result' && readFacts(row).visibleResult).map((row) => row.toolUseId));
    for (const row of rows) if (readFacts(row).fileDelivery) visibleTools.add(parseMessageToolUse(row).toolUseId);
    const children = new Map<string, T[]>();
    const visible = rows.filter((row) => {
      const parent = scopes.get(row.id);
      const toolId = row.role === 'tool_use' ? parseMessageToolUse(row).toolUseId : row.toolUseId;
      if ((!parent && !detachedSubagentRows?.has(row.id)) || (toolId && visibleTools.has(toolId))) return true;
      if (!parent) return false;
      const bucket = children.get(parent) ?? [];
      bucket.push(row);
      children.set(parent, bucket);
      return false;
    });
    const results = new Map(rows.filter((row) => row.role === 'tool_result').map((row) => [row.toolUseId, row]));
    const withArtifacts = (row: T): T => row.historyArtifacts?.length ? { ...row, historyArtifacts:
      row.historyArtifacts.filter((file) => {
        const result = file.toolUseId && results.get(file.toolUseId);
        const failed = result
          ? readExplicitToolResultIsError(result.agentMeta) ?? messageContentToPreview(result.content).includes('<tool_use_error>')
          : false;
        return !failed;
      }).map((file) => ({ ...file, ready: !file.toolUseId || results.has(file.toolUseId) })) } : row;
    const projected = projectHistorySourceView(visible.map(withArtifacts), streaming, false, readFacts, onProcessFold);
    const attach = (items: HistoryViewItem<T>[]): HistoryViewItem<T>[] => items.map((item) => {
      if (item.type === 'work') return { ...item, ...(item.children ? { children: attach(item.children) } : {}) };
      const header = item.messages.find((row) => row.role === 'tool_use');
      const toolId = header && parseMessageToolUse(header).toolUseId;
      const body = toolId ? children.get(toolId) : undefined;
      if (!header || !toolId || !body?.length) return item;
      const first = body[0], last = body[body.length - 1];
      const model = body.map((row) => row.agentMeta as { parentUuid?: string; model?: unknown } | null)
        .find((meta) => meta?.parentUuid === toolId && typeof meta.model === 'string' && meta.model)?.model;
      return { ...item, deferred: {
        key: `subagent-work-${header.clientId}`, anchorClientId: header.clientId,
        parentToolUseId: toolId,
        ...(typeof model === 'string' ? { model } : {}),
        firstMessageId: first.id, lastMessageId: last.id,
        ...(body.some((row) => row.id.startsWith('history-live:')) ? {
          firstStoredMessageId: body.find((row) => !row.id.startsWith('history-live:'))?.id,
          lastStoredMessageId: [...body].reverse().find((row) => !row.id.startsWith('history-live:'))?.id,
          liveMessageIds: body.filter((row) => row.id.startsWith('history-live:')).map((row) => row.id),
        } : {}),
        startedAtMs: Date.parse(first.createdAt), endedAtMs: Date.parse(last.createdAt),
        artifacts: body.flatMap((row) => withArtifacts(row).historyArtifacts ?? []),
        messageCount: body.length, toolCount: body.filter((row) => row.role === 'tool_use').length,
        isStreaming: streaming, revision: `${last.id}:${body.length}:${historyRowsHash(body)}`,
      } };
    });
    return attach(projected);
  }
  return projectHistorySourceView(rows, streaming, true, rowFactsFor, onProcessFold);
}

function projectHistorySourceView<T extends HistoryMessageSource>(
  rows: readonly T[], streaming: boolean, preserveMixedSegments: boolean,
  readFacts: (row: HistoryMessageSource) => RowFacts,
  onProcessFold?: HistoryProcessFoldListener,
): HistoryViewItem<T>[] {
  const names = new Map<string, string>();
  const inputs = new Map<string, unknown>();
  const latestCalls = new Map<string, T>();
  const imagesByCall = new Map<T, ProcessMediaRef[]>();
  const visibleResults = new Set<string>();
  const settledTools = new Set<string>();
  const nestedCalls = new Set<string>();
  for (const row of rows) {
    if (row.role === 'tool_use') {
      const tool = parseMessageToolUse(row);
      if (tool.toolUseId) { names.set(tool.toolUseId, tool.toolName); inputs.set(tool.toolUseId, tool.input); latestCalls.set(tool.toolUseId, row); }
      if (!preserveMixedSegments && tool.toolUseId && readFacts(row).fileDelivery) visibleResults.add(tool.toolUseId);
      if (tool.toolUseId && (row.agentMeta as { mcpApp?: unknown } | null)?.mcpApp) visibleResults.add(tool.toolUseId);
      if (tool.toolUseId && (row.agentMeta as { parentUuid?: unknown } | null)?.parentUuid) nestedCalls.add(tool.toolUseId);
    }
    if (row.role === 'tool_result' && row.toolUseId) {
      settledTools.add(row.toolUseId);
      const call = latestCalls.get(row.toolUseId);
      if (call) {
        const images = commandStepImages(typeof row.content === 'string' ? row.content : JSON.stringify(row.content));
        if (images.length) imagesByCall.set(call, [...(imagesByCall.get(call) ?? []), ...images]);
      }
      if (readFacts(row).visibleResult
        || (row.agentMeta as { mcpApp?: unknown } | null)?.mcpApp) visibleResults.add(row.toolUseId);
    }
  }
  const runningTurnStart = streaming ? rows.findLastIndex((row) => row.role === 'user' && !isSteerUserRow(row)) : rows.length;
  const undelivered = new Set<string>();
  rows.forEach((row, index) => {
    if (row.role === 'tool_use') {
      const { toolName, toolUseId, input } = parseMessageToolUse(row);
      if (toolUseId && index < runningTurnStart && isTaskDispatchCall(toolName, input)) undelivered.add(toolUseId);
    } else if (row.role === 'tool_result' && row.toolUseId && isTaskDispatchCall(names.get(row.toolUseId) ?? '', inputs.get(row.toolUseId))) {
      if (dispatchNeedsAttention(row.content)) undelivered.add(row.toolUseId);
      else undelivered.delete(row.toolUseId);
    }
  });
  for (const toolUseId of undelivered) visibleResults.add(toolUseId);
  const source: SourceItem<T>[] = rows.map((row) => {
    const meta = row.agentMeta as Record<string, unknown> | null | undefined;
    const tool = row.role === 'tool_use' ? parseMessageToolUse(row) : null;
    const toolId = tool?.toolUseId ?? row.toolUseId;
    const toolName = tool?.toolName ?? (toolId ? names.get(toolId) : undefined);
    const toolInput = tool ? tool.input : (toolId ? inputs.get(toolId) : undefined);
    const nested = (typeof meta?.parentUuid === 'string' && !!meta.parentUuid) || !!(toolId && nestedCalls.has(toolId));
    const thought = row.content as { text?: string; durationMs?: number; isRedacted?: boolean } | null;
    const visibleThinking = row.role === 'thinking' && (typeof row.content === 'string' ? !!row.content
      : !!thought?.text || !!thought?.durationMs || thought?.isRedacted === true);
    const activity = !nested && (visibleThinking || (
      (row.role === 'tool_use' || row.role === 'tool_result')
      && (isHistoryDetailTool(toolName ?? '', toolInput) || (!preserveMixedSegments && (
        ['Edit', 'Write', 'MultiEdit', 'edit', 'write'].includes(toolName ?? '')
        || (!!toolId && settledTools.has(toolId) && /(?:^|:|__)ghost_call$/.test(toolName ?? ''))
      )))
      && !(toolId && visibleResults.has(toolId))
    ));
    const plainAssistant = !nested && row.role === 'assistant' && typeof row.content === 'string'
      && !meta?.botCollaboration && !meta?.botDirectMessage && !meta?.voiceCall
      && !meta?.systemCardType && !meta?.goalCompletion && !meta?.goalNotice && !meta?.reviewRun && !meta?.pluginModelRoute;
    return { type: 'source', row, activity, archivable: activity || (
      plainAssistant && !isDeliveryProseText(row.content as string)
    ) };
  });
  let toolSegment: SourceItem<T>[] = [];
  const flushToolSegment = () => {
    if ((preserveMixedSegments || toolSegment.some((item) => item.row.role === 'tool_result' && readFacts(item.row).visibleResult))
      && toolSegment.some((item) => !item.activity)) {
      for (const item of toolSegment) { item.activity = false; item.archivable = false; }
    }
    toolSegment = [];
  };
  for (const item of source) {
    if (item.row.role === 'tool_use' || item.row.role === 'tool_result') toolSegment.push(item);
    else flushToolSegment();
  }
  flushToolSegment();
  type Item = SourceItem<T> | GroupItem<T> | FoldItem<T>;
  const rowEndMs = (row: T): number => {
    const started = Date.parse(row.createdAt);
    if (row.role !== 'thinking') return started;
    const content = row.content && typeof row.content === 'object' && !Array.isArray(row.content)
      ? row.content as Record<string, unknown> : null;
    const finishedAt = typeof content?.finishedAt === 'number' && Number.isFinite(content.finishedAt)
      ? content.finishedAt : null;
    return finishedAt ?? started;
  };
  const timestamp = (item: Item | undefined): number | null => {
    if (!item || item.type === 'fold') return null;
    const ms = item.type === 'group' ? item.summary.startedAtMs : Date.parse(item.row.createdAt);
    return Number.isFinite(ms) ? ms : null;
  };
  const endTimestamp = (item: Item | undefined): number | null => {
    if (!item || item.type === 'fold') return null;
    const ms = item.type === 'group' ? item.summary.endedAtMs : rowEndMs(item.row);
    return Number.isFinite(ms) ? ms : null;
  };
  const interactionAcceptedAtMs = (row: T): number | null => {
    const autoReview = (row.agentMeta as { autoReviewUserText?: { acceptedAt?: unknown } } | null | undefined)?.autoReviewUserText;
    const acceptedAt = autoReview?.acceptedAt;
    return typeof acceptedAt === 'number' && Number.isFinite(acceptedAt) && acceptedAt > 0 ? acceptedAt : null;
  };
  const boundaryTimestamp = (item: Item | undefined): number | null => {
    if (!item) return null;
    if (item.type === 'source' && (item.row.role === 'ask_user' || item.row.role === 'plan_review')) {
      return interactionAcceptedAtMs(item.row);
    }
    return timestamp(item);
  };
  const rowHashCache = new Map<HistoryMessageSource, RowHashPair>();
  const group = (
    run: SourceItem<T>[],
    active: boolean,
    boundary: number | null,
    runningToolIndexes: readonly number[] = [],
  ): GroupItem<T> => {
    const first = run[0].row;
    const last = run[run.length - 1].row;
    const anchor = run.find((item) => item.activity && item.row.role !== 'tool_result')?.row ?? first;
    const firstMs = Date.parse(first.createdAt);
    const startedAtMs = boundary !== null && (!Number.isFinite(firstMs) || boundary <= firstMs)
      ? boundary
      : firstMs;
    const endedAtMs = run.reduce((end, item) => Math.max(end, rowEndMs(item.row)), 0);
    const hash = historyRowsHash(run.map((item) => item.row), rowHashCache);
    const hasRunningTools = runningToolIndexes.length > 0;
    const pluginCalls = run.flatMap<HistoryPluginCall>(({ row }, index) => {
      if (row.role !== 'tool_use' || (row.agentMeta as { parentUuid?: unknown } | null)?.parentUuid) return [];
      const tool = parseMessageToolUse(row);
      const input = tool.input as Record<string, unknown> | null;
      if (!/(?:^|:|__)ghost_call$/.test(tool.toolName) || !input || typeof input.ghost_id !== 'string'
        || (input.namespace !== undefined && input.namespace !== null && typeof input.namespace !== 'string')) return [];
      const replyToClientId = (row.agentMeta as { replyToClientId?: unknown } | null)?.replyToClientId;
      return [{ clientId: row.clientId, toolName: tool.toolName, toolUseId: tool.toolUseId,
        ...(typeof replyToClientId === 'string' ? { replyToClientId } : {}),
        ghostId: input.ghost_id, ...(input.namespace === undefined ? {} : { namespace: input.namespace }),
        settled: tool.toolUseId ? settledTools.has(tool.toolUseId) : run[index + 1]?.row.role === 'tool_result' }];
    });
    const images = latestWorkFoldImages(run.flatMap(({ row }) => imagesByCall.get(row) ?? []));
    return { type: 'group', summary: {
      key: `work-${anchor.clientId || anchor.id}`,
      anchorClientId: anchor.clientId || anchor.id,
      firstMessageId: first.id, lastMessageId: last.id,
      ...(run.some((item) => item.row.id.startsWith('history-live:')) ? {
        firstStoredMessageId: run.find((item) => !item.row.id.startsWith('history-live:'))?.row.id,
        lastStoredMessageId: [...run].reverse().find((item) => !item.row.id.startsWith('history-live:'))?.row.id,
        liveMessageIds: run.filter((item) => item.row.id.startsWith('history-live:')).map((item) => item.row.id),
      } : {}),
      startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : 0,
      endedAtMs: Number.isFinite(endedAtMs) ? endedAtMs : 0,
      ...(run.some((item) => item.row.historyArtifacts?.length) ? { artifacts: run.flatMap((item) => item.row.historyArtifacts ?? []) } : {}),
      ...(pluginCalls.length ? { pluginCalls } : {}),
      ...(images.length ? { images } : {}),
      messageCount: run.length,
      toolCount: run.filter((item) => item.row.role === 'tool_use').length,
      isStreaming: active,
      ...(hasRunningTools ? { hasRunningTools: true } : {}),
      revision: `${last.id}:${run.length}:${hash}${hasRunningTools ? `:running:${runningToolIndexes.join(',')}` : ''}${
        images.length ? `:images:${contentDigest(images.map((image) => image.url))}` : ''}`,
    } };
  };
  const nest = (result: GroupItem<T>, children: HistoryViewItem<T>[]): GroupItem<T> => {
    const { artifacts: _leafOnly, pluginCalls: _leafCalls, images: _leafImages, ...summary } = result.summary;
    return { ...result, summary, children };
  };
  const toViewItem = (item: SourceItem<T> | GroupItem<T>): HistoryViewItem<T> => item.type === 'group'
    ? { type: 'work', key: item.summary.key, summary: item.summary, ...(item.children ? { children: item.children } : {}) }
    : { type: 'messages', key: item.row.clientId || item.row.id, messages: [item.row] };
  const activityGroup = (
    run: SourceItem<T>[],
    active: boolean,
    boundary: number | null,
    activeTurn = false,
  ): GroupItem<T> => {
    const runningToolIndexes = activeTurn && !active
      ? run.flatMap(({ row }, index) => {
          if (row.role !== 'tool_use') return [];
          const tool = parseMessageToolUse(row);
          const settled = tool.toolUseId
            ? settledTools.has(tool.toolUseId)
            : run[index + 1]?.row.role === 'tool_result';
          return settled ? [] : [index];
        })
      : [];
    const result = group(run, active, boundary, runningToolIndexes);
    const calls = new Set(run.filter((item) => item.row.role === 'tool_use').map((item) => parseMessageToolUse(item.row).toolUseId));
    const isUnpairedResult = (item: SourceItem<T>) => item.row.role === 'tool_result' && !calls.has(item.row.toolUseId ?? undefined);
    if (run.some(isUnpairedResult)) {
      const children: HistoryViewItem<T>[] = [];
      let segment: SourceItem<T>[] = [];
      const flush = () => {
        if (segment.length) children.push(toViewItem(activityGroup(segment, active, boundary, activeTurn)));
        segment = [];
      };
      for (const item of run) {
        if (isUnpairedResult(item)) { flush(); children.push(toViewItem(item)); }
        else segment.push(item);
      }
      flush();
      return nest(result, children);
    }
    if (active) {
      const indexes = run.flatMap((item, index) => item.row.role === 'thinking' || item.row.role === 'tool_use' ? [index] : []);
      const tail = run.slice(indexes[Math.max(0, indexes.length - 5)] ?? 0);
      result.summary.preview = { ...group(tail, true, boundary).summary, key: `preview-${result.summary.key}` };
    } else if (runningToolIndexes.length > 0) {
      const keptRunning = runningToolIndexes.slice(-5);
      const startIndex = keptRunning[0] ?? 0;
      const tail = run.slice(startIndex);
      result.summary.preview = {
        ...group(tail, false, boundary, keptRunning.map((index) => index - startIndex)).summary,
        key: `running-preview-${result.summary.key}`,
      };
    }
    return result;
  };
  const settledPlainCall = ({ row }: SourceItem<T>): boolean => {
    if (row.role !== 'tool_use' && row.role !== 'tool_result') return false;
    const toolId = row.role === 'tool_use' ? parseMessageToolUse(row).toolUseId : row.toolUseId;
    const toolName = toolId ? names.get(toolId) : undefined;
    return !!toolId && !!toolName && settledTools.has(toolId) && !visibleResults.has(toolId)
      && toolName !== 'AskUserQuestion' && toolName !== 'ExitPlanMode' && !isAgentPlanToolName(toolName);
  };
  const grouped = groupWorkRuns<Item, SourceItem<T>>(source, streaming, {
    isUserBoundary: (item) => item.type === 'source' && item.row.role === 'user' && !isSteerUserRow(item.row),
    isContinuationBoundary: (item) => item.type === 'source' && isContinuationMessage(item.row),
    isAnswer: (item) => item.type === 'source' && item.row.role === 'assistant'
      && typeof item.row.content === 'string' && !!item.row.content.trim(),
    isSealedAnswer: (item) => item.type === 'source' && completesHistoryTurn(item.row),
    canPrependToAnswer: (item) => item.type !== 'source'
      || (item.row.agentMeta as Record<string, unknown> | null | undefined)?.assistantPhase !== 'commentary',
    isCompactBoundary: (item) => item.type === 'source' && item.row.role === 'system',
    isActivity: (item): item is SourceItem<T> => item.type === 'source' && item.activity,
    isArchivable: (item): item is SourceItem<T> => item.type === 'source' && item.archivable,
    joinsProcessFold: (item) => item.type === 'source' && settledPlainCall(item),
    createProcessFold: (children) => ({ type: 'fold', items: children.flatMap((item) => item.type === 'fold' ? item.items : [item]) }),
    foldAnswerTail: false,
    startTimestamp: timestamp,
    endTimestamp,
    boundaryTimestamp,
    userBoundaryEnd: (item, previous) => timestamp(item) ?? previous,
    createGroup: (run, _next, active, boundary, activeTurn) => activityGroup(run, active, boundary, activeTurn === true),
    createCompletedGroup: (run, _next, boundary) => {
      if (!run.some((item) => !item.activity)) return activityGroup(run, false, boundary);
      const result = group(run, false, boundary);
      result.summary.key = `work-summary-${result.summary.anchorClientId}`;
      const children: HistoryViewItem<T>[] = [];
      let activities: SourceItem<T>[] = [];
      let previous = boundary;
      const flush = () => {
        if (activities.length) children.push(toViewItem(activityGroup(activities, false, previous)));
        activities = [];
      };
      for (const item of run) {
        if (item.activity) activities.push(item);
        else { flush(); children.push(toViewItem(item)); previous = boundaryTimestamp(item); }
      }
      flush();
      return nest(result, children);
    },
  });
  return grouped.flatMap((item) => {
    if (item.type !== 'fold') return [toViewItem(item)];
    const items = item.items.map(toViewItem);
    onProcessFold?.(items.map(({ key }) => key));
    return items;
  });
}

export function historySubagentScopes(rows: readonly HistoryMessageSource[], rootToolUseId?: string): Map<string, string> {
  const parents = new Map<string, string>();
  const agents = new Set<string>(rootToolUseId ? [rootToolUseId] : []);
  for (const row of rows) {
    if (row.role !== 'tool_use') continue;
    const tool = parseMessageToolUse(row);
    if (!tool.toolUseId) continue;
    if (tool.toolName === 'Agent') agents.add(tool.toolUseId);
    const parent = (row.agentMeta as { parentUuid?: string } | null)?.parentUuid;
    if (parent) parents.set(tool.toolUseId, parent);
  }
  const result = new Map<string, string>();
  for (const row of rows) {
    let parent = (row.agentMeta as { parentUuid?: string } | null)?.parentUuid
      || (row.toolUseId ? parents.get(row.toolUseId) : undefined);
    if (!parent || !agents.has(parent)) continue;
    const seen = new Set<string>();
    while (parents.has(parent) && agents.has(parents.get(parent)!) && !seen.has(parent)) {
      seen.add(parent); parent = parents.get(parent)!;
    }
    result.set(row.id, parent);
  }
  return result;
}
