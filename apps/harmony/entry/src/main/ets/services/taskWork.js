import { isSubagentResultError, groupWorkRuns, isDeliveryProseText, formatDuration, projectHistoryWorkLines, formatToolRowText, englishTool, TOOL_ROW_VERB_I18N_KEY, INTENT_ROW_VERB_KEY } from './protocol.generated';
import { findMessageTodoInsertions, summarizeTodoCardPresentation } from './protocol.generated';
import { buildMessageToolResultPairing, describeToolUse, formatPayloadToolUseSummary, isToolResultFailureLike,
  parseMessageToolUse, projectWorkActivities } from './protocol.generated';

const english = {
  verb: key => englishTool.verb[TOOL_ROW_VERB_I18N_KEY[key].split('.').pop()],
  intentVerb: key => englishTool.verb[INTENT_ROW_VERB_KEY[key].split('.').pop()],
  updateFilesLabel: count => englishTool.fileChange.updatedFiles_other.replace('{{count}}', String(count)),
};

export function toolLabels(row, content, name) {
  const source = { ...row, content: { toolName: name, input: row.toolInput ?? content?.input }, clientId: row.clientId || row.id };
  return projectHistoryWorkLines([source], true).filter(line => line.kind === 'tool').map(line => ({
    zh: formatToolRowText(line.descriptor).label || line.toolName,
    en: formatToolRowText(line.descriptor, english).label || line.toolName,
  }));
}

function time(row) {
  const value = Date.parse(row?.createdAt || '');
  return Number.isFinite(value) ? value : null;
}

function endTime(row) {
  const start = time(row);
  return start === null ? null : start + (row.thinkingMs || 0);
}

function activity(row) {
  return row.role === 'tool_use' || row.role === 'tool_result' || row.role === 'thinking' || row.failedSampling;
}

function answer(row) {
  return row.role === 'assistant' && !row.voiceCall && !row.systemCard && !row.failedSampling && !!row.title.trim();
}

function group(children, next, running, boundary) {
  const first = children.find(activity) || children[0];
  const anchor = time(first);
  const start = boundary !== null && (anchor === null || boundary <= anchor) ? boundary : anchor;
  const end = (next && !activity(next) ? time(next) : null) ?? children.reduce((last, row) => Math.max(last ?? 0, endTime(row) ?? 0) || null, null);
  return { id: 'work:' + first.id, role: 'work', title: start !== null && end !== null && end >= start ? formatDuration(end - start) : '',
    running, children, startedAt: start };
}

const adapter = {
  isUserBoundary: row => row.role === 'user' && !row.steer,
  isContinuationBoundary: row => row.continuation,
  isAnswer: answer, canPrependToAnswer: row => !row.commentary,
  isSealedAnswer: row => row.turnCompleted ?? row.sealed,
  isCompactBoundary: row => row.systemCard === 'compact',
  isActivity: activity,
  isArchivable: row => activity(row) || (answer(row) && !row.actions && !row.media?.length && !isDeliveryProseText(row.title)),
  startTimestamp: time, endTimestamp: endTime, boundaryTimestamp: row => row && !activity(row) ? time(row) : null,
  userBoundaryEnd: (row, prev) => Math.max(time(row) ?? 0, prev ?? 0) || null,
  createGroup: group, createCompletedGroup: (children, next, boundary) => group(children, next, false, boundary),
  activeStandalone: (row, running) => row.role === 'todo' ? { ...row, running } : row,
};

function livePreview(group, locale) {
  const settled = new Set(group.children.filter(row => row.role === 'tool_result' && row.toolKey).map(row => row.toolKey));
  return group.children.flatMap(child => {
    if (child.rangeKey) return (child.rangeLines || []).map(line => ({
      id: line.key, tool: line.kind === 'tool', settled: line.status === 'done',
      title: line.kind === 'tool' ? formatToolRowText(line.descriptor, locale?.startsWith('en') ? english : undefined).label || line.toolName : line.text,
    }));
    if (child.nested || !['thinking', 'tool_use'].includes(child.role)) return [];
    const labels = child.workLabels?.length ? child.workLabels.map(label => locale?.startsWith('en') ? label.en : label.zh) : [child.title];
    return labels.map((title, index) => ({ id: 'line:' + child.id + ':' + index, title: title.replace(/^\*\*(.+?)\*\*$/, '$1'), tool: child.role === 'tool_use', settled: settled.has(child.toolKey) }));
  }).slice(-5);
}

function unpack(children) {
  return children.flatMap(child => child.rangeKey ? child.rangeRows || [] : [child]);
}

// Raw input is only needed for projecting freshly loaded command actions. The
// offline window already retains bounded labels and the user-visible detail.
export function cachedWorkRow(row) {
  if (row.rangeKey) return { ...row, rangeRows: undefined, rangeReady: false, rangeError: false };
  if (row.workInput === undefined) return row;
  const { workInput, ...cached } = row;
  return cached;
}

function expandedActivities(children, open, running, locale, depth) {
  const rows = agentCards(unpack(children), running);
  const sources = rows.map(row => ({ id: row.id, role: row.role, toolUseId: row.toolKey,
    content: row.role === 'tool_use' ? { toolName: row.title, input: row.workInput } : row.title }));
  const receipts = buildMessageToolResultPairing(sources);
  const resultMap = new Map(), settledIds = new Set();
  const receiptsByKey = new Map(rows.filter(row => row.role === 'tool_result' && row.toolKey).map(row => [row.toolKey, row]));
  const projection = projectWorkActivities(rows.map((row, index) => {
    if (row.role === 'tool_use') {
      const tool = parseMessageToolUse(sources[index]);
      const result = receipts.resultContentFor(sources[index], tool);
      if (result !== undefined) resultMap.set(row.id, result);
      if (receipts.hasResultFor(sources[index], tool)) settledIds.add(row.id);
      return { kind: 'tools', key: row.id, resultMap, settledIds, toolCalls: [
        { clientId: row.id, toolName: tool.toolName, toolInput: tool.input }
      ] };
    }
    if (row.role === 'thinking') return { kind: 'thinking', key: row.id, message: { clientId: row.id, content: row.title } };
    return { kind: row.role, key: row.id };
  }), running);
  const wording = locale?.startsWith('en') ? english : undefined;
  return rows.flatMap((row, index) => {
    if (row.role === 'tool_result' && (receipts.toolNameByUseId.has(row.toolKey) ||
        rows[index - 1]?.role === 'tool_use' && receipts.adjacencyResultByMessageKey.has(rows[index - 1].id))) return [];
    const base = { ...row, depth, actions: false };
    const key = 'activity:' + (row.clientId || row.id);
    if (row.role === 'thinking') return row.title.trim() ? [{ ...base, workStep: true, disclosureKey: key, expanded: open.has(key) }] : [];
    if (row.role === 'tool_result') return [{ ...base, workStep: true, status: row.toolFailed ? 'error' : 'done',
      disclosureKey: key, expanded: open.has(key), workOutput: row.title }];
    if (row.role !== 'tool_use') return [base];
    return (projection.toolActivitiesByChildKey.get(row.id) || []).flatMap(activity => {
      const { toolName, toolInput } = activity.message;
      const descriptor = describeToolUse(toolName, toolInput);
      if (descriptor.kind === 'command' && activity.intentOverride) descriptor.intent = activity.intentOverride;
      const text = formatToolRowText(descriptor, wording);
      // A cached legacy call can have multiple preformatted command actions.
      const labels = row.workInput === undefined && row.workLabels?.length ?
        row.workLabels.map(label => wording ? label.en : label.zh) : [text.label || row.title];
      const receipt = receiptsByKey.get(row.toolKey) || (rows[index + 1]?.role === 'tool_result' ? rows[index + 1] : undefined);
      const failed = receipt?.toolFailed || (activity.toolResult !== undefined &&
        isToolResultFailureLike(descriptor, activity.toolResult));
      return labels.map((title, index) => {
        const id = labels.length > 1 ? row.id + ':action:' + index : activity.key;
        const disclosureKey = key + id.slice(row.id.length);
        return { id, clientId: row.clientId, role: row.role, depth, actions: false, title, workStep: true, disclosureKey,
          status: failed ? 'error' : activity.status, repeatCount: activity.repeatCount, expanded: open.has(disclosureKey),
          detail: text.detail || row.detail || formatPayloadToolUseSummary(toolName, toolInput), workOutput: activity.toolResult };
      });
    });
  });
}

// Only completed rounds with intermediate prose have a second disclosure level.
// A single uninterrupted tool run still opens its details in one tap.
function expandedRound(children, open, running, locale) {
  if (running || !children.some(answer)) return expandedActivities(children, open, running, locale, 1);
  const rows = [];
  for (let i = 0; i < children.length;) {
    const child = children[i];
    if (!activity(child)) {
      rows.push({ ...child, depth: 1, actions: false });
      i++;
      continue;
    }
    const start = i++;
    while (i < children.length && activity(children[i])) i++;
    const run = children.slice(start, i);
    const inner = group(run, children[i], false, time(children[start - 1]));
    const id = 'step:' + child.id;
    const expanded = open.has(id);
    const ranges = run.filter(row => row.rangeKey);
    const duration = run.length === 1 && child.rangeKey ? formatDuration(child.thinkingMs) : inner.title;
    rows.push({ id, role: 'work', title: duration, depth: 1, expanded, searchChildren: expanded ? undefined : unpack(run), rangeKeys: ranges.map(row => row.rangeKey),
      pendingDetails: expanded && ranges.some(row => !row.rangeReady), detailError: expanded && ranges.some(row => row.rangeError) });
    if (expanded) rows.push(...expandedActivities(run, open, false, locale, 2));
  }
  return rows;
}

// SDK parent_tool_use_id is stored as parentUuid, including in lazily hydrated Host ranges.
function agentCards(rows, running) {
  if (rows.some(row => row.agentRange && row.rangeRows?.length)) {
    const explicit = new Set(rows.map(row => row.id));
    rows = rows.flatMap(row => row.agentRange ? [row,...(row.rangeRows || []).filter(item => !explicit.has(item.id))] : [row]);
  }
  // Old Claude history can omit both tool IDs. Only pair an immediately adjacent, unclaimed result.
  if (rows.some(row => row.agentCall && !row.toolKey)) {
    rows = rows.map((row,index) => {
      if (row.agentCall && !row.toolKey) return {...row,toolKey:'legacy-agent:'+row.id};
      const previous = rows[index-1];
      if (row.role === 'tool_result' && !row.toolKey && previous?.agentCall && !previous.toolKey && previous.parentTool === row.parentTool) {
        return {...row,toolKey:'legacy-agent:'+previous.id};
      }
      return row;
    });
  }
  const agents = new Map(rows.filter(row => row.agentCall && row.toolKey).map(row => [row.toolKey,row]));
  if (!agents.size) return rows;
  const children = new Map(), roots = [];
  for (const row of rows) {
    let owner = row.role === 'tool_result' && agents.has(row.toolKey) ? row.toolKey : row.parentTool;
    if (!agents.has(owner)) { roots.push(row); continue; }
    // Broken or cyclic ancestry stays visible at this level.
    const path = new Set(row.agentCall ? [row.toolKey] : []);
    for (let parent = owner; agents.has(parent); parent = agents.get(parent).parentTool) {
      if (path.has(parent) || path.size >= 5) { owner = null; break; }
      path.add(parent);
    }
    if (!owner) { roots.push(row); continue; }
    if (!children.has(owner)) children.set(owner, []);
    children.get(owner).push(row);
  }
  const build = row => {
    if (!row.agentCall || !row.toolKey) return row;
    const owned = children.get(row.toolKey) || [];
    const ranges = owned.filter(item => item.agentRange);
    const logs = owned.filter(item => !item.agentRange);
    const result = logs.filter(item => item.role === 'tool_result' && item.toolKey === row.toolKey).at(-1);
    const start = time(row), end = time(result);
    return {id:'agent:'+row.id, role:'subagent', depth:row.depth, title:row.agentDescription || '', agentType:row.agentType,
      duration:start !== null && end !== null && end >= start ? formatDuration(end-start) : undefined,
      detail:[row.agentType,ranges.find(r => r.agentModel)?.agentModel].filter(Boolean).join(' · '),
      rangeKeys:ranges.map(r => r.rangeKey), pendingDetails:ranges.some(r => !r.rangeReady), detailError:ranges.some(r => r.rangeError),
      createdAt:row.createdAt, running:!row.agentStatus && !result && running,
      status:row.agentStatus || (isSubagentResultError(result?.title) ? 'failed' : result || !running ? 'completed' : 'running'),
      agentRows:[...logs.filter(item => item.role !== 'tool_result' || item.toolKey !== row.toolKey).map(build),
        ...(result ? [{...result, role:'agent-result', actions:false}] : [])], searchChildren:logs };
  };
  return roots.map(build);
}

function revealAgent(row, open, depth = row.depth || 0) {
  if (row.role !== 'subagent') return [row];
  const expanded = open.has(row.id);
  return [{...row, depth, expanded, actions:false}, ...(expanded ? row.agentRows.flatMap(item =>
    revealAgent({...item, depth:depth+1, actions:false}, open, depth+1)) : [])];
}

// Project across the whole loaded window so paging, a reopened turn and repeated
// tool snapshots use Android's ownership boundaries and stable card identity.
function taskPlanRows(rows, toggled) {
  if (!rows.some(row => row.planSource)) return rows;
  const planTools = new Set();
  const sources = rows.map(row => {
    if (row.planSource) {
      if (row.toolKey) planTools.add(row.toolKey);
      return row.planSource;
    }
    if (row.role === 'tool_result') return { role: row.role, toolUseId: row.toolKey, content: row.title };
    return row.planBoundary === false ? {} : row;
  });
  const cards = findMessageTodoInsertions(sources);
  return rows.flatMap((row, index) => {
    const card = cards.get(index);
    if (card) {
      const presentation = summarizeTodoCardPresentation(card);
      return [{ id: card.key, role: 'todo', createdAt: card.createdAt, title: presentation.title,
        todos: card.todos, expanded: !toggled.has(card.key) }];
    }
    return row.planSource || (row.role === 'tool_result' && planTools.has(row.toolKey)) ? [] : [row];
  });
}

export function taskWorkRows(rows, running, open, locale, hasOlder) {
  const entries = taskPlanRows(agentCards(rows, running), open);
  return groupWorkRuns(entries, running, adapter).flatMap(row => {
    if (!row.children) return [row];
    if (!row.children.some(child => activity(child) || child.commentary)) return row.children;
    const old = open.size && row.children.find(child => open.has('work:' + child.id));
    const expanded = open.has(row.id) || !!old;
    if (old && 'work:' + old.id !== row.id) { open.delete('work:' + old.id); open.add(row.id); }
    const ranges = row.children.filter(child => child.rangeKey);
    const partial = hasOlder && !ranges.length && row.children.includes(rows[0]);
    const nested = !row.running && row.children.some(answer);
    const requested = nested ? [] : ranges;
    const details = expanded ? expandedRound(row.children, open, row.running, locale) : [];
    const waiting = requested.some(child => !child.rangeReady);
    const workLines = row.running && (!expanded || (waiting && !details.length)) ? livePreview(row, locale) : undefined;
    return [{ id: row.id, role: row.role, title: partial ? '' : row.title, startedAt: partial ? undefined : row.startedAt,
      running: row.running, expanded, workLines, searchChildren: expanded ? undefined : unpack(row.children), rangeKeys: requested.map(child => child.rangeKey),
      pendingDetails: expanded && requested.some(child => !child.rangeReady), detailError: expanded && requested.some(child => child.rangeError) },
      ...details];
  }).flatMap(row => revealAgent(row, open));
}
