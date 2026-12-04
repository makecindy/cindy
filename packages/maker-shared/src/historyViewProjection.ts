import { groupWorkRuns } from './workRunGrouping.js';
import { isContinuationMessage } from './syntheticTrigger.js';
import { describeToolUse, parseToolName } from './toolUseDescriptor.js';
import { isAgentPlanToolName, isDeliveryProseText, isSteerUserRow } from './messageRender.js';
import { isAgentTaskToolName } from './agentTask.js';
import { extractPayloadToolResultMedia, extractPayloadToolResultFiles, extractPayloadToolCardIds } from './payloadSummary.js';
import { isOrcaCommunicationTool, messageContentToPreview, parseMessageToolUse } from './messageNormalize.js';
import type { HistoryMessageSource, HistoryPluginCall, HistoryViewItem, HistoryWorkSummary } from './historyView.js';

type SourceItem<T extends HistoryMessageSource> = {
  type: 'source';
  row: T;
  activity: boolean;
  archivable: boolean;
};
type GroupItem<T extends HistoryMessageSource> = { type: 'group'; summary: HistoryWorkSummary; children?: HistoryViewItem<T>[] };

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

/** Content-sensitive range revision: outline rows carry a body stamp instead of the body.
 *  Caches per-row hashes within one synchronous projection pass so nested groups and
 *  active previews never re-serialize the same row multiple times. */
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

/** A tool can carry a durable card/interaction even before its result exists. */
export function isHistoryDetailTool(name: string): boolean {
  return !!name && !isAgentTaskToolName(name) && !isAgentPlanToolName(name)
    && !isOrcaCommunicationTool(name)
    && !['AskUserQuestion', 'ExitPlanMode', 'Workflow', 'Edit', 'Write', 'MultiEdit', 'edit', 'write'].includes(name)
    && !/(?:^|:|__)(?:create_worker|create_workers|send_to_worker|ghost_call)$/.test(name);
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
  // Source listings often contain these field names and error markers. Only a
  // real result object can claim a card; ordinary tool errors remain activities.
  try {
    const value = JSON.parse(text) as Record<string, unknown> | null;
    return !!value && !Array.isArray(value) && (typeof value.xdt_card_id === 'string'
      || typeof value.xdt_anchor_card_id === 'string'
      // A send_to_session receipt: the teammate chat shows the task it started (BotStartedTasks).
      || (value.ok === true && typeof value.target_session_id === 'string' && typeof value.wake_kind === 'string'));
  } catch { return false; }
}

/**
 * The renderers' turn-end signal (desktop `isCompletedAssistantMessage`, mobile
 * `remoteMessageCompletesTurn`): cost and usage are stamped only when a turn ends,
 * including an interrupted one whose `turnCompleted` is false. Pages count the
 * items this projection folds, so a narrower seal here leaves every progress line
 * of a long interrupted turn as its own page item while clients fold them all.
 * The two renderers differ on usage without tokens (desktop seals, mobile does not);
 * this takes the union. Folding only regroups: every visible row is still delivered
 * and clients regroup it themselves, so an extra seal merely yields a larger page.
 */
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

/**
 * A projection derives the same two facts from a tool row several times per pass,
 * and again on every refresh and page, so (id, role, body) is the key. The outline
 * stamp only covers length plus the last 96 bytes, which an equal-length rewrite of
 * the middle leaves unchanged; hashing the body is cheap next to the parse and regex
 * work it lets us skip. Bounded FIFO: a page works on a few thousand rows at most.
 * shortcut: hashing is linear in the body, so a multi-megabyte outline body costs
 * about what recomputing its facts costs; upgrade only if such bodies dominate.
 */
const ROW_FACTS_LIMIT = 4096;
const rowFacts = new Map<string, RowFacts>();

function computeRowFacts(row: HistoryMessageSource): RowFacts {
  if (row.role === 'tool_use') {
    const tool = parseMessageToolUse(row);
    // Only MCP tools can produce a `fileDelivery` fact; skip non-MCP tools
    // (especially Bash/exec command intent parsing) entirely.
    if (parseToolName(tool.toolName).kind !== 'mcp') return NO_FACTS;
    const descriptor = describeToolUse(tool.toolName, tool.input, { includeCommandIntent: false });
    return { fileDelivery: descriptor.kind === 'mcp' && !!descriptor.createdPath, visibleResult: false };
  }
  if (row.role === 'tool_result') return { fileDelivery: false, visibleResult: hasVisibleHistoryResult(row.content) };
  return NO_FACTS;
}

/**
 * Body identity for the row-fact cache. Two independent 32-bit FNV-1a runs over
 * the serialized body — one forward, one backward — because a single 32-bit
 * digest is forgeable: `<tool_use_error>` and `xdt-file:///Al乇坋` collide, and
 * the key decides whether a result stays visible. The outline stamp is mixed in
 * too, so a forged pair must also keep the length and the last 96 bytes.
 * shortcut: hashing is linear in the body, so a multi-MB outline body costs about
 * what recomputing the facts costs; upgrade only if such bodies dominate.
 */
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
    // Non-MCP tool_use rows never produce RowFacts; avoid hashing their bodies
    // and avoid evicting real tool_result / MCP entries from the bounded cache.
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

/**
 * Uses the same turn/seal/delivery boundaries as both renderers. Unknown cards and
 * reference-bearing results stay as source rows, so platform presentation keeps
 * ownership of their rendering. Only contiguous, recoverable work ranges fold.
 */
export function projectHistoryView<T extends HistoryMessageSource>(
  rows: readonly T[],
  streaming: boolean,
  lazyDetails = false,
): HistoryViewItem<T>[] {
  if (lazyDetails) {
    // Several passes inspect the same row. Reuse its facts within this synchronous
    // projection so even a hit in the content-keyed cache only hashes the body once.
    // A new projection gets a new map: callers may mutate rows between reads.
    const facts = new Map<HistoryMessageSource, RowFacts>();
    const readFacts = (row: HistoryMessageSource): RowFacts => {
      if (row.role !== 'tool_use' && row.role !== 'tool_result') return NO_FACTS;
      let value = facts.get(row);
      if (!value) {
        value = factsFor(row);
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
      // Visible artifacts remain available to the desktop's media hoisting.
      const toolId = row.role === 'tool_use' ? parseMessageToolUse(row).toolUseId : row.toolUseId;
      if (!parent || (toolId && visibleTools.has(toolId))) return true;
      const bucket = children.get(parent) ?? [];
      bucket.push(row);
      children.set(parent, bucket);
      return false;
    });
    const results = new Map(rows.filter((row) => row.role === 'tool_result').map((row) => [row.toolUseId, row]));
    const withArtifacts = (row: T): T => row.historyArtifacts?.length ? { ...row, historyArtifacts:
      row.historyArtifacts.filter((file) => {
        const result = file.toolUseId && results.get(file.toolUseId);
        return !result || !messageContentToPreview(result.content).includes('<tool_use_error>');
      }).map((file) => ({ ...file, ready: !file.toolUseId || results.has(file.toolUseId) })) } : row;
    const projected = projectHistorySourceView(visible.map(withArtifacts), streaming, false, readFacts);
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
  return projectHistorySourceView(rows, streaming, true, factsFor);
}

function projectHistorySourceView<T extends HistoryMessageSource>(
  rows: readonly T[], streaming: boolean, preserveMixedSegments: boolean,
  readFacts: (row: HistoryMessageSource) => RowFacts,
): HistoryViewItem<T>[] {
  const names = new Map<string, string>();
  const visibleResults = new Set<string>();
  const settledTools = new Set<string>();
  const nestedCalls = new Set<string>();
  for (const row of rows) {
    if (row.role === 'tool_use') {
      const tool = parseMessageToolUse(row);
      if (tool.toolUseId) names.set(tool.toolUseId, tool.toolName);
      if (!preserveMixedSegments && tool.toolUseId && readFacts(row).fileDelivery) visibleResults.add(tool.toolUseId);
      if (tool.toolUseId && (row.agentMeta as { mcpApp?: unknown } | null)?.mcpApp) visibleResults.add(tool.toolUseId);
      if (tool.toolUseId && (row.agentMeta as { parentUuid?: unknown } | null)?.parentUuid) nestedCalls.add(tool.toolUseId);
    }
    if (row.role === 'tool_result' && row.toolUseId) {
      settledTools.add(row.toolUseId);
      if (readFacts(row).visibleResult
        || (row.agentMeta as { mcpApp?: unknown } | null)?.mcpApp) visibleResults.add(row.toolUseId);
    }
  }
  const source: SourceItem<T>[] = rows.map((row) => {
    const meta = row.agentMeta as Record<string, unknown> | null | undefined;
    const tool = row.role === 'tool_use' ? parseMessageToolUse(row) : null;
    const toolId = tool?.toolUseId ?? row.toolUseId;
    const toolName = tool?.toolName ?? (toolId ? names.get(toolId) : undefined);
    // True child-agent trees are owned by the original platform renderer. A
    // parentless placeholder must never lift their rows into the main timeline.
    const nested = (typeof meta?.parentUuid === 'string' && !!meta.parentUuid) || !!(toolId && nestedCalls.has(toolId));
    const thought = row.content as { text?: string; durationMs?: number; isRedacted?: boolean } | null;
    const visibleThinking = row.role === 'thinking' && (typeof row.content === 'string' ? !!row.content
      : !!thought?.text || !!thought?.durationMs || thought?.isRedacted === true);
    const activity = !nested && (visibleThinking || (
      (row.role === 'tool_use' || row.role === 'tool_result')
      && (isHistoryDetailTool(toolName ?? '') || (!preserveMixedSegments && (
        ['Edit', 'Write', 'MultiEdit', 'edit', 'write'].includes(toolName ?? '')
        // Pending plugin calls may own an interaction. Once settled, ordinary
        // results fold like other tools; media/cards remain source rows below.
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
  // Media/card placement belongs to the original renderer's whole tool segment.
  // Keep a mixed segment as source rather than inserting a thinking placeholder
  // between its tools, which would move the media and create an extra work group.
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
  type Item = SourceItem<T> | GroupItem<T>;
  // thinking 行按块起点落库,结束时刻只留在 content.finishedAt —— 组时长必须用它收口,
  // 否则「用户 → 15s 思考 → 回答」会算成从思考起点就结束。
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
    if (!item) return null;
    const ms = item.type === 'group' ? item.summary.startedAtMs : Date.parse(item.row.createdAt);
    return Number.isFinite(ms) ? ms : null;
  };
  const endTimestamp = (item: Item | undefined): number | null => {
    if (!item) return null;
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
  const group = (run: SourceItem<T>[], active: boolean, boundary: number | null): GroupItem<T> => {
    const first = run[0].row;
    const last = run[run.length - 1].row;
    const anchor = run.find((item) => item.activity && item.row.role !== 'tool_result')?.row ?? first;
    const firstMs = Date.parse(first.createdAt);
    const startedAtMs = boundary !== null && (!Number.isFinite(firstMs) || boundary <= firstMs)
      ? boundary
      : firstMs;
    // 并行的动作可能乱序完成:按起点排的行里,更早的 thinking 可能结束得比最后一行还晚。
    const endedAtMs = run.reduce((end, item) => Math.max(end, rowEndMs(item.row)), 0);
    const hash = historyRowsHash(run.map((item) => item.row), rowHashCache);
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
      messageCount: run.length,
      toolCount: run.filter((item) => item.row.role === 'tool_use').length,
      isStreaming: active,
      revision: `${last.id}:${run.length}:${hash}`,
    } };
  };
  // Consumers read artifacts from leaf summaries only (historyWorkSummaries), so
  // an outer copy would repeat every child's list once per nesting level.
  const nest = (result: GroupItem<T>, children: HistoryViewItem<T>[]): GroupItem<T> => {
    const { artifacts: _leafOnly, pluginCalls: _leafCalls, ...summary } = result.summary;
    return { ...result, summary, children };
  };
  const toViewItem = (item: Item): HistoryViewItem<T> => item.type === 'group'
    ? { type: 'work', key: item.summary.key, summary: item.summary, ...(item.children ? { children: item.children } : {}) }
    : { type: 'messages', key: item.row.clientId || item.row.id, messages: [item.row] };
  const activityGroup = (run: SourceItem<T>[], active: boolean, boundary: number | null): GroupItem<T> => {
    const result = group(run, active, boundary);
    const calls = new Set(run.filter((item) => item.row.role === 'tool_use').map((item) => parseMessageToolUse(item.row).toolUseId));
    const isUnpairedResult = (item: SourceItem<T>) => item.row.role === 'tool_result' && !calls.has(item.row.toolUseId ?? undefined);
    if (run.some(isUnpairedResult)) {
      const children: HistoryViewItem<T>[] = [];
      let segment: SourceItem<T>[] = [];
      const flush = () => {
        if (segment.length) children.push(toViewItem(activityGroup(segment, active, boundary)));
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
    }
    return result;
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
    // 分页游标按消息 id 切:work 的行区间一旦延伸到紧随其后的回答之后,切点落在回答上时
    // 尾随行两页都取不到。这里不并回,渲染端拿到行后自行重新分组。
    foldAnswerTail: false,
    startTimestamp: timestamp,
    endTimestamp,
    boundaryTimestamp,
    userBoundaryEnd: (item, previous) => timestamp(item) ?? previous,
    createGroup: (run, _next, active, boundary) => activityGroup(run, active, boundary),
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
  return grouped.map(toViewItem);
}

/** Resolve complete subagent trees without making orphan rows disappear. */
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
