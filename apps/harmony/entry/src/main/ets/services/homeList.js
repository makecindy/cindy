import { formatCompactTokens, formatRemoteMoney, resolveSessionTotalMoney, remoteSessionDisplayTitle, formatRemoteSessionSidebarTime, isTeammateOwnInboxTask, taskInboxSection, taskSnoozeUntil, liveTaskPriorityRank, getSessionListCollapseView, getSessionArchivedActivityAt, hasPendingSessionInterruption, resolveMobileSessionRightStatus,
  sessionTaskProjectIconDirectory } from './protocol.generated';

export function activityFields(signal, interrupted, schedule) {
  const running = signal?.isTurnRunning === true || signal?.activityPhase === 'running' || schedule?.running === true;
  const phase = ['running', 'needs-interaction', 'completed', 'error'].includes(signal?.activityPhase) ? signal.activityPhase : undefined;
  const attention = signal?.activityAttention === true;
  const cleared = !attention && (phase === 'completed' || phase === 'error');
  const scheduleUnreadCount = schedule?.unreadCount || 0;
  const scheduleHasUnreadFailedRun = schedule?.hasUnreadFailedRun === true;
  const rightStatus = interrupted ? 'error' : resolveMobileSessionRightStatus({
    livePhase: cleared ? undefined : phase, liveAttention: attention,
    running, pendingInteractionCount: 0, scheduleUnreadCount, scheduleHasUnreadFailedRun,
  });
  return {
    running, rightStatus,
    ...(scheduleUnreadCount > 0 ? { scheduleUnreadCount } : {}),
    ...(scheduleHasUnreadFailedRun ? { scheduleHasUnreadFailedRun: true } : {}),
    ...(signal?.turnInboxPolicy ? { turnInboxPolicy: signal.turnInboxPolicy } : {}),
  };
}

export function homeTask(row, signal, schedule) {
  const interrupted = hasPendingSessionInterruption(row);
  const money = resolveSessionTotalMoney(row);
  return {
    id: row.id, title: remoteSessionDisplayTitle({ ...row, title: row.title || '' }), pinnedAt: row.pinnedAt || '',
    costLabel: money ? formatRemoteMoney(money) : '', tokenLabel: row.totalTokenUsage > 0 ? formatCompactTokens(row.totalTokenUsage) : '',
    tags: Array.isArray(row.tags) ? row.tags.filter(tag => tag?.id && tag.color).map(tag => ({ id: tag.id, name: tag.name, color: tag.color })) : [],
    teammate: isTeammateOwnInboxTask(row), botId: row.botId || row.companion?.botId,
    snoozedAt: row.snoozedAt, snoozedUntil: row.snoozedUntil, userSendAt: row.userSendAt,
    ...('inboxHandledAt' in row ? { inboxHandledAt: row.inboxHandledAt } : {}),
    ...(row.lastActivityAt ? { lastActivityAt: row.lastActivityAt } : {}),
    ...(row.archivedAt ? { archivedAt: row.archivedAt } : {}),
    remoteHostId: row.remoteHostId || '',
    project: sessionTaskProjectIconDirectory(row) || '', summary: row.preview || row.summary || '',
    created: row.createdAt || '', updated: row.lastActivityAt || row.userSendAt || row.updatedAt || row.createdAt || '',
    agentKind: row.agentKind || '', lead: row.orcaRole === 'lead', attached: row.attached === true || row.deviceLinkAttached === true,
    remote: !!row.agentDeviceId, hasDraft: row.hasDraft === true || row.hasPausedQueue === true || row.composerDraft === true,
    scheduled: row.source === 'scheduler' || (row.title || '').startsWith('[Schedule] '), status: row.status || '', interrupted, ...activityFields(signal || row, interrupted, schedule),
  };
}

export function buddySidebarTime(timestamp, localize) {
  if (!Number.isFinite(timestamp) || !timestamp) return '';
  return formatRemoteSessionSidebarTime(new Date(timestamp).toISOString(), Date.now(), {
    translate: (key, fallback, values) => localize('buddy_time_' + key.split('.').pop().toLowerCase(), values?.count ?? 0) || fallback,
  });
}

// Existing mirrors stored the scheduler prefix in the display title. Normalize it on read as well.
export function cachedHomeTitle(row) {
  return row.title?.startsWith('[Schedule] ') ? remoteSessionDisplayTitle({ ...row, source: 'scheduler' }) : row.title;
}

// Keep standalone tasks interleaved with projects in the user's chosen sort order.
export function groupHomeRows(rows, groupProjects, flat, searching, deviceOrder = [], collapsed = []) {
  const groups = [], projects = new Map();
  const pinned = [];
  for (const row of rows) {
    if (!flat && row.pinnedAt) { pinned.push(row); continue; }
    if (flat || !groupProjects || !row.project) {
      groups.push({ key: JSON.stringify(['task', row.host, row.id]), kind: 'task', head: row, rows: [row], total: 1 });
      continue;
    }
    const key = JSON.stringify(['project', row.host, row.project]);
    let group = projects.get(key);
    if (!group) {
      group = { key, kind: 'project', head: row, rows: [], total: 0 };
      projects.set(key, group);
      groups.push(group);
    }
    group.rows.push(row);
  }
  const nowMs = Date.now();
  for (const group of projects.values()) {
    const preview = getSessionListCollapseView({
      entries: group.rows, showAll: false, isFiltering: searching,
      disableCollapse: false, isActiveEntry: () => false, nowMs, getActivityMs: row => Date.parse(row.updated),
      hasAttentionEntry: row => row.running || (row.rightStatus && row.rightStatus !== 'time'),
    });
    group.total = preview.totalCount;
    group.rows = preview.visibleEntries;
  }
  if (!flat && deviceOrder.length > 1) {
    const byHost = new Map();
    for (const group of groups) {
      const host = group.head.host;
      if (!byHost.has(host)) byHost.set(host, []);
      byHost.get(host).push(group);
    }
    if (byHost.size > 1) {
      groups.length = 0;
      for (const host of deviceOrder) {
        const children = byHost.get(host);
        if (!children) continue;
        const key = JSON.stringify(['device', host]);
        groups.push({ key, kind: 'device', head: children[0].head, rows: [], total: 0 });
        if (!collapsed.includes(key)) groups.push(...children);
      }
    }
  }
  if (pinned.length) {
    pinned.sort((a, b) => Date.parse(b.pinnedAt) - Date.parse(a.pinnedAt));
    groups.unshift({ key: 'pinned', kind: 'pinned', head: pinned[0], rows: pinned, total: pinned.length });
  }
  return groups;
}

export function matchingCompanions(rows, query, scope) {
  const needle = query.normalize('NFKC').trim().toLocaleLowerCase();
  return rows.filter(row => (!scope || row.host === scope || (row.group && !row.host)) &&
    (!needle || [row.title, row.searchText || ''].some(value => value.normalize('NFKC').toLocaleLowerCase().includes(needle))));
}

const infoFields = ['harness', 'time', 'project', 'buddy', 'pr', 'tokens', 'cost'];
const uniqueStrings = values => Array.isArray(values) ? [...new Set(values.filter(v => typeof v === 'string'))] : [];
export function readHomeDisplay(raw) {
  let value;
  try { value = JSON.parse(raw || '{}') || {}; } catch { value = {}; }
  return { layout: value.layout === 'text' ? 'text' : 'list', inbox: value.inbox === true,
    projectOrder: value.projectOrder === 'custom' ? 'custom' : 'activity', manual: uniqueStrings(value.manual),
    projects: uniqueStrings(value.projects), engines: uniqueStrings(value.engines).filter(v => ['pi','cc','codex'].includes(v)),
    days: [1,3,7,30].includes(value.days) ? value.days : 0,
    fields: Array.isArray(value.fields) ? infoFields.filter(k => value.fields.includes(k)) : ['time','harness','project','buddy'],
    hideAutomation: value.hideAutomation === true, hideBuddies: value.hideBuddies === true, priority: value.priority === true };
}
export function matchesHomeDisplay(row, options, now) {
  return (!options.engines.length || options.engines.includes(row.agentKind === 'claude-code' ? 'cc' : row.agentKind)) &&
    (!options.projects.length || options.projects.includes(JSON.stringify([row.host || '', row.project || '']))) &&
    (!options.days || Date.parse(row.updated || '') >= now - options.days * 86400000) &&
    !(options.hideAutomation && row.scheduled) && !(options.hideBuddies && row.teammate);
}
const waiting = row => row.interrupted || row.rightStatus === 'awaiting' || row.rightStatus === 'error' || row.scheduleHasUnreadFailedRun === true;
const unread = row => row.rightStatus === 'done' || (row.scheduleUnreadCount || 0) > 0;
const rank = row => liveTaskPriorityRank({ waiting: waiting(row), unread: unread(row), running: row.running === true });
export function compareHomePriority(a, b) { return rank(a) - rank(b); }
const archivedActivity = row => getSessionArchivedActivityAt({
  archivedAt: row.archivedAt,
  lastActivityAt: row.lastActivityAt,
  userSendAt: row.userSendAt,
  updatedAt: row.updated || '',
}) || row.updated || '';
export function inboxGroups(rows, now) {
  const sections = new Map(['inbox', 'working', 'snoozed', 'archived'].map(kind =>
    [kind, { key: 'inbox-' + kind, kind: 'inbox', head: { id: kind, title: '' }, rows: [], total: 0 }]));
  const pinned = [];
  for (const row of rows) {
    if (row.pinnedAt) pinned.push(row);
    const kind = taskInboxSection(row, {
      waiting: waiting(row), running: row.running === true, unread: unread(row),
      following: row.followingSchedule === true, teammate: row.teammate,
      projectMuted: row.projectMuted === true, turnInboxPolicy: row.turnInboxPolicy,
    }, now);
    if (kind) sections.get(kind).rows.push(row);
  }
  for (const [kind, section] of sections) {
    const activityAt = kind === 'archived' ? archivedActivity : row => row.updated || '';
    section.rows.sort((a, b) => (kind === 'snoozed' ? taskSnoozeUntil(a) - taskSnoozeUntil(b) : 0)
      || (Date.parse(activityAt(b)) || 0) - (Date.parse(activityAt(a)) || 0) || a.id.localeCompare(b.id));
    section.total = section.rows.length;
  }
  const result = [...sections.values()];
  if (pinned.length) {
    pinned.sort((a, b) => Date.parse(b.pinnedAt) - Date.parse(a.pinnedAt));
    result.unshift({ key: 'pinned', kind: 'pinned', head: pinned[0], rows: pinned, total: pinned.length });
  }
  return result;
}
// Sort project slots within their device section. Standalone tasks and pinned sections keep their positions.
export function orderHomeGroups(groups, manual) {
  if (!manual.length) return groups;
  const order = new Map(manual.map((key, i) => [key, i]));
  const result = groups.slice();
  let start = 0;
  while (start < result.length) {
    let end = start + 1;
    while (end < result.length && result[end].kind !== 'device') end++;
    const slots = [];
    for (let i=start; i<end; i++) if (result[i].kind === 'project') slots.push(i);
    const sorted = slots.map(i => result[i]).sort((a,b) => (order.get(a.key) ?? Infinity) - (order.get(b.key) ?? Infinity));
    slots.forEach((index,i) => { result[index] = sorted[i]; });
    start = end;
  }
  return result;
}
