import { groupWorkRuns, isDeliveryProseText, formatDuration, projectHistoryWorkLines, formatToolRowText, englishTool, TOOL_ROW_VERB_I18N_KEY, INTENT_ROW_VERB_KEY } from './protocol.generated';

const english = {
  verb: key => englishTool.verb[TOOL_ROW_VERB_I18N_KEY[key].split('.').pop()],
  intentVerb: key => englishTool.verb[INTENT_ROW_VERB_KEY[key].split('.').pop()],
  updateFilesLabel: count => englishTool.fileChange.updatedFiles_other.replace('{{count}}', String(count)),
};

export function toolLabels(row, content, name) {
  const source = { ...row, content: { toolName: name, input: content?.input }, clientId: row.clientId || row.id };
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

export function taskWorkRows(rows, running, open, locale, hasOlder) {
  return groupWorkRuns(rows, running, adapter).flatMap(row => {
    if (!row.children) return [row];
    if (!row.children.some(child => activity(child) || child.commentary)) return row.children;
    const old = open.size && row.children.find(child => open.has('work:' + child.id));
    const expanded = open.has(row.id) || !!old;
    if (old && 'work:' + old.id !== row.id) { open.delete('work:' + old.id); open.add(row.id); }
    const ranges = row.children.filter(child => child.rangeKey);
    const partial = hasOlder && !ranges.length && row.children.includes(rows[0]);
    const details = expanded ? row.children.flatMap(child => child.rangeKey ? child.rangeRows || [] : [child]) : [];
    const workLines = !expanded && row.running ? livePreview(row, locale) : undefined;
    return [{ id: row.id, role: row.role, title: partial ? '' : row.title, startedAt: partial ? undefined : row.startedAt,
      running: row.running, expanded, workLines, rangeKeys: ranges.map(child => child.rangeKey),
      pendingDetails: expanded && ranges.some(child => !child.rangeReady), detailError: expanded && ranges.some(child => child.rangeError) },
      ...details.map(child => ({ ...child, actions: false }))];
  });
}
