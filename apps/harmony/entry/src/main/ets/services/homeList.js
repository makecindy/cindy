import { formatCompactTokens, formatRemoteMoney, resolveSessionTotalMoney, remoteSessionDisplayTitle, formatRemoteSessionSidebarTime, isTeammateOwnInboxTask, taskInboxSection, taskInboxWakeAt, taskSnoozeUntil, liveTaskPriorityRank, getSessionListCollapseView, getSessionArchivedActivityAt, getSessionInboxActivityAt, hasPendingSessionInterruption, resolveMobileSessionRightStatus,
  sessionTaskProjectIconDirectory, automationGroupKey, deviceDisplayName } from './protocol.generated';
import { managementText } from './homeManagement';

const MINUTE_MS = 60000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const PROJECT_PREVIEW_LIMIT = 5;

export function homeTaskKey(task) {
  return JSON.stringify(['task', task.host, task.automationGroup?.key || task.id]);
}

export function homeDirectoryState(state, previous, visible = true) {
  const sameAccount = previous && previous.account === state.account;
  if (sameAccount && !visible) return previous;
  const tasks = sameAccount && previous.homeIndex === state.homeIndex ? previous.tasks : new Map();
  if (tasks !== previous?.tasks) {
    for (const row of state.homeIndex || []) tasks.set(homeTaskKey(row), row);
  }
  const liveHosts = state.liveHosts || [];
  const noTasks = !state.homeIndex?.length && !state.shareLabel;
  const empty = noTasks && !state.companions?.length;
  const withBuddies = noTasks && !empty;
  const next = {
    homeGuide: empty && !state.networkUnavailable ? state.homeGuide : undefined,
    companionGuide: withBuddies && !state.networkUnavailable ? state.homeGuide : undefined,
    directoryStatus: noTasks && (empty || state.networkUnavailable || state.directoryStatus === 'failed')
      ? (state.networkUnavailable ? 'offline' : state.directoryStatus) : undefined,
    account: state.account, devices: state.devices, device: state.device, relay: state.relay, linked: state.linked,
    homeDisplay: state.homeDisplay, homeIndex: state.homeIndex, tasks, companions: state.companions,
    companionsCollapsed: state.companionsCollapsed, showCollapsedCompanionAvatars: state.showCollapsedCompanionAvatars,
    companionError: state.companionError, networkUnavailable: state.networkUnavailable, connectionIssue: state.connectionIssue,
    manualUnsyncedHosts: state.manualUnsyncedHosts,
    sharing: !!state.shareLabel, canCreateBuddy: !!state.creationHosts?.length,
    liveHosts: sameAccount && previous.liveHosts.length === liveHosts.length &&
      liveHosts.every((id, index) => previous.liveHosts[index] === id) ? previous.liveHosts : liveHosts };
  return sameAccount && Object.keys(next).every(key => previous[key] === next[key]) ? previous : next;
}

export function homeTaskAccessible(item, state) {
  return !!item.host && state.relay === 'online' && (item.host !== state.device || state.linked) &&
    state.devices.some(device => device.id === item.host && !device.offline);
}

export function homeTaskSwipe(item, directory, pickingShareTarget) {
  if (item.automationGroup || pickingShareTarget || !homeTaskAccessible(item, directory)) return undefined;
  const archived = item.status === 'archived';
  return { leading: item.pinnedAt ? 'unpin' : archived ? '' : 'pin', trailing: archived ? 'restore' : 'archive' };
}

export function formatDeviceLabel(item, devices, locale) {
  if (item?.displayName) return item.displayName;
  const unnamed = managementText(locale, 'unnamed') || 'Unnamed Computer';
  const sources = (devices || []).map(device => ({ deviceId: device.id, name: device.title }));
  return deviceDisplayName(item?.id || '', item?.title, unnamed, sources);
}

export function activityFields(signal, interruption, schedule) {
  const running = signal?.isTurnRunning === true || signal?.activityPhase === 'running' || schedule?.running === true;
  const phase = ['running', 'needs-interaction', 'completed', 'error'].includes(signal?.activityPhase) ? signal.activityPhase : undefined;
  const attention = signal?.activityAttention === true;
  const cleared = !attention && (phase === 'completed' || phase === 'error');
  const scheduleUnreadCount = schedule?.unreadCount || 0;
  const scheduleHasUnreadFailedRun = schedule?.hasUnreadFailedRun === true;
  const pendingInteractionCount = phase === 'needs-interaction' ? 1 : 0;
  const rightStatus = resolveMobileSessionRightStatus({
    interruption, livePhase: cleared ? undefined : phase, liveAttention: attention,
    running, pendingInteractionCount, scheduleUnreadCount, scheduleHasUnreadFailedRun,
  });
  const pending = hasPendingSessionInterruption(interruption);
  return {
    running, rightStatus, interrupted: pending && rightStatus === 'error',
    ...(pending && rightStatus === 'awaiting' ? { interruptedAwaitingAnswer: true } : {}),
    ...(pendingInteractionCount > 0 ? { pendingInteractionCount } : {}),
    ...(scheduleUnreadCount > 0 ? { scheduleUnreadCount } : {}),
    ...(scheduleHasUnreadFailedRun ? { scheduleHasUnreadFailedRun: true } : {}),
    ...(signal?.turnInboxPolicy ? { turnInboxPolicy: signal.turnInboxPolicy } : {}),
  };
}

export function isHomeTaskListSession(row) {
  return row.orcaRole !== 'worker' && row.orcaRemoteLead == null;
}

export function homeTask(row, signal, schedule) {
  const money = resolveSessionTotalMoney(row);
  const automationGenerated = row.source === 'scheduler' || (row.title || '').startsWith('[Schedule] ');
  const companion = row.companion?.id && row.companion?.role ? {
    id: row.companion.id,
    role: row.companion.role,
    ...(row.companion.routineId ? { routineId: row.companion.routineId } : {}),
  } : undefined;
  return {
    id: row.id, title: remoteSessionDisplayTitle({ ...row, title: row.title || '' }), pinnedAt: row.pinnedAt || '',
    costLabel: money ? formatRemoteMoney(money) : '', tokenLabel: row.totalTokenUsage > 0 ? formatCompactTokens(row.totalTokenUsage) : '',
    tags: Array.isArray(row.tags) ? row.tags.filter(tag => tag?.id && tag.color).map(tag => ({ id: tag.id, name: tag.name, color: tag.color })) : [],
    teammate: isTeammateOwnInboxTask(row), botId: row.botId || row.companion?.botId,
    ...(row.source ? { source: row.source } : {}),
    ...(row.workspaceKind ? { workspaceKind: row.workspaceKind } : {}),
    ...(companion ? { companion } : {}),
    ...(automationGenerated ? { automationGenerated: true } : {}),
    ...(schedule?.scheduleId ? { scheduleId: schedule.scheduleId } : {}),
    ...(schedule?.scheduleName ? { scheduleName: schedule.scheduleName } : {}),
    ...(schedule?.scheduleStatus ? { scheduleStatus: schedule.scheduleStatus } : {}),
    ...(typeof schedule?.nextFireAt === 'number' ? { scheduleNextFireAt: schedule.nextFireAt } : {}),
    ...(schedule?.latestRunAt ? { scheduleLatestRunAt: schedule.latestRunAt } : {}),
    ...(schedule?.unreadRunIds?.length ? { scheduleUnreadRunIds: schedule.unreadRunIds } : {}),
    ...(schedule?.allStopped ? { scheduleStopped: true } : {}),
    ...(schedule?.autoRuns?.length ? { autoRuns: schedule.autoRuns } : {}),
    snoozedAt: row.snoozedAt, snoozedUntil: row.snoozedUntil, userSendAt: row.userSendAt,
    ...('inboxHandledAt' in row ? { inboxHandledAt: row.inboxHandledAt } : {}),
    ...(row.lastTurnInboxPolicy === 'silent' || row.lastTurnInboxPolicy === 'notify' ? { lastTurnInboxPolicy: row.lastTurnInboxPolicy } : {}),
    ...(row.lastActivityAt ? { lastActivityAt: row.lastActivityAt } : {}),
    ...(row.archivedAt ? { archivedAt: row.archivedAt } : {}),
    remoteHostId: row.remoteHostId || '',
    project: sessionTaskProjectIconDirectory(row) || '', summary: row.preview || row.summary || '',
    inboxActivityAt: getSessionInboxActivityAt(row) || '',
    created: row.createdAt || '', updated: row.lastActivityAt || row.userSendAt || row.updatedAt || row.createdAt || '',
    agentKind: row.agentKind || '', lead: row.orcaRole === 'lead', attached: row.attached === true || row.deviceLinkAttached === true,
    remote: !!row.agentDeviceId, hasDraft: row.hasDraft === true || row.hasPausedQueue === true || row.composerDraft === true,
    scheduled: automationGenerated, status: row.status || '', ...activityFields(signal || row, row, schedule),
  };
}

function rowAutomationBaseKey(row) {
  return automationGroupKey({
    title: row.title || '',
    session: {
      id: row.id,
      title: row.title || '',
      source: row.automationGenerated ? 'scheduler' : (row.source || ''),
      orcaRole: row.lead ? 'lead' : undefined,
      workspaceKind: row.workspaceKind || (row.project ? 'project' : 'dialogue'),
      workingDir: row.project || null,
      projectDir: row.project || null,
      companion: row.companion || null,
    },
    scheduleInfo: row.scheduleId ? { scheduleId: row.scheduleId, scheduleName: row.scheduleName } : null,
  });
}

function pickPrimaryAutomationRow(group) {
  return group.find(row => row.interrupted || row.scheduleHasUnreadFailedRun || row.rightStatus === 'error')
    || group.find(row => row.interruptedAwaitingAnswer)
    || group.reduce((best, row) => ((Date.parse(row.updated || '') || 0) > (Date.parse(best.updated || '') || 0) ? row : best));
}

function mergedAutomationStatus(group, running, unreadCount, waitingCount, hasUnreadFailedRun, interrupted) {
  if (interrupted || hasUnreadFailedRun || group.some(row => row.rightStatus === 'error')) return 'error';
  if (waitingCount > 0 || group.some(row => row.rightStatus === 'awaiting')) return 'awaiting';
  if (running) return 'running';
  if (unreadCount > 0 || group.some(row => row.rightStatus === 'done')) return 'done';
  return 'time';
}

function foldAutomationRows(rows, scopeOf) {
  const groups = new Map();
  const keys = new Map();
  for (const row of rows) {
    const baseKey = rowAutomationBaseKey(row);
    if (!baseKey) continue;
    const key = scopeOf(row) + '|' + baseKey;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(row);
    keys.set(row, key);
  }
  const emitted = new Set();
  const result = [];
  for (const row of rows) {
    const key = keys.get(row);
    const list = key ? groups.get(key) : undefined;
    if (!key || !list || list.length <= 1) {
      result.push(row);
      continue;
    }
    if (emitted.has(key)) continue;
    emitted.add(key);
    const primary = pickPrimaryAutomationRow(list);
    const unreadRunIds = [...new Set(list.flatMap(item => item.scheduleUnreadRunIds || []))];
    const unreadCount = unreadRunIds.length || list.reduce((sum, item) => sum + (item.scheduleUnreadCount || 0), 0);
    const waitingCount = list.reduce((sum, item) => sum + (item.pendingInteractionCount || (item.rightStatus === 'awaiting' ? 1 : 0)), 0);
    const running = list.some(item => item.running === true);
    const hasUnreadFailedRun = list.some(item => item.scheduleHasUnreadFailedRun === true);
    const interrupted = list.some(item => item.interrupted === true);
    const allStopped = list.every(item => item.scheduleStopped === true);
    const scheduleStatus = primary.scheduleStatus || list.find(item => item.scheduleStatus)?.scheduleStatus || '';
    const nextFireAt = typeof primary.scheduleNextFireAt === 'number'
      ? primary.scheduleNextFireAt
      : list.find(item => typeof item.scheduleNextFireAt === 'number')?.scheduleNextFireAt;
    const latestUpdated = list.reduce((best, item) => ((Date.parse(item.updated || '') || 0) > (Date.parse(best) || 0) ? (item.updated || '') : best), primary.updated || '');
    const latestCreated = list.reduce((best, item) => ((Date.parse(item.created || item.updated || '') || 0) > (Date.parse(best) || 0) ? (item.created || item.updated || '') : best), primary.created || primary.updated || '');
    const title = primary.scheduleName || list.find(item => item.scheduleName)?.scheduleName || primary.title;
    const rightStatus = mergedAutomationStatus(list, running, unreadCount, waitingCount, hasUnreadFailedRun, interrupted);
    result.push({
      ...primary,
      title,
      updated: latestUpdated,
      created: latestCreated,
      running,
      interrupted,
      rightStatus,
      scheduleStopped: allStopped,
      scheduleUnreadCount: unreadCount,
      scheduleHasUnreadFailedRun: hasUnreadFailedRun,
      automationGroup: {
        key,
        host: primary.host || '',
        title,
        total: list.length,
        items: list.slice(),
        running,
        unreadCount,
        waitingCount,
        hasUnreadFailedRun,
        allStopped,
        scheduleStatus,
        ...(typeof nextFireAt === 'number' ? { nextFireAt } : {}),
      },
    });
  }
  return result;
}

function nextRunText(diffMs, locale) {
  if (diffMs < MINUTE_MS) return managementText(locale, 'preview.imminent');
  if (diffMs < HOUR_MS) return managementText(locale, 'preview.nextRunMinutes', { count: Math.floor(diffMs / MINUTE_MS) });
  if (diffMs < DAY_MS) return managementText(locale, 'preview.nextRunHours', { count: Math.floor(diffMs / HOUR_MS) });
  return managementText(locale, 'preview.nextRunDays', { count: Math.floor(diffMs / DAY_MS) });
}

export function automationPreviewText(group, locale, now = Date.now()) {
  if (!group) return '';
  const unread = group.unreadCount || 0;
  const waiting = group.waitingCount || 0;
  if (unread > 0 || waiting > 0) {
    return [
      unread > 0 ? managementText(locale, 'preview.needAttention', { count: unread }) : '',
      waiting > 0 ? managementText(locale, 'preview.waiting', { count: waiting }) : '',
    ].filter(Boolean).join(' · ');
  }
  if (group.running) return managementText(locale, 'preview.automationRunning');
  const runCount = managementText(locale, 'preview.runCount', { count: group.total });
  if (group.allStopped) return managementText(locale, 'preview.stopped') + ' · ' + runCount;
  if (group.scheduleStatus === 'active' && typeof group.nextFireAt === 'number') {
    return nextRunText(group.nextFireAt - now, locale) + ' · ' + runCount;
  }
  return managementText(locale, 'preview.totalRuns', { count: group.total });
}

export function automationViewAllText(count, locale) {
  return managementText(locale, 'viewAllRuns', { count });
}

export function collapseAutomationChildren(items, nowMs = Date.now()) {
  const preview = getSessionListCollapseView({
    entries: items || [],
    minVisibleCount: PROJECT_PREVIEW_LIMIT,
    showAll: false,
    disableCollapse: false,
    isFiltering: false,
    isActiveEntry: () => false,
    nowMs,
    getActivityMs: row => Date.parse(row.updated || ''),
    hasAttentionEntry: row => row.interrupted || row.running || (row.rightStatus && row.rightStatus !== 'time'),
  });
  return { rows: [...preview.visibleEntries], hiddenCount: preview.hiddenCount, total: preview.totalCount };
}

export function buddySidebarTime(timestamp, localize) {
  if (!Number.isFinite(timestamp) || !timestamp) return '';
  return formatRemoteSessionSidebarTime(new Date(timestamp).toISOString(), Date.now(), {
    translate: (key, fallback, values) => localize('buddy_time_' + key.split('.').pop().toLowerCase(), values?.count ?? 0) || fallback,
  });
}

export function cachedHomeTitle(row) {
  return row.title?.startsWith('[Schedule] ') ? remoteSessionDisplayTitle({ ...row, source: 'scheduler' }) : row.title;
}

export function groupHomeRows(rows, groupProjects, flat, searching, deviceOrder = [], collapsed = [], foldAutomations = !flat) {
  const groups = [], projects = new Map();
  const pinned = [];
  const regular = [];
  for (const row of rows) {
    if (!flat && row.pinnedAt) { pinned.push(row); continue; }
    regular.push(row);
  }
  const sourceRows = !flat && foldAutomations
    ? foldAutomationRows(regular, row => (groupProjects && row.project
      ? JSON.stringify(['project', row.host || '', row.project])
      : JSON.stringify(['dialogue', row.host || ''])))
    : regular;
  for (const row of sourceRows) {
    if (flat || !groupProjects || !row.project) {
      groups.push({ key: homeTaskKey(row), kind: 'task', head: row, rows: [row], total: row.automationGroup?.total || 1, hiddenCount: 0 });
      continue;
    }
    const key = JSON.stringify(['project', row.host, row.project]);
    let group = projects.get(key);
    if (!group) {
      group = { key, kind: 'project', head: row, rows: [], total: 0, hiddenCount: 0 };
      projects.set(key, group);
      groups.push(group);
    }
    group.rows.push(row);
  }
  const nowMs = Date.now();
  for (const group of projects.values()) {
    const totalSessions = group.rows.reduce((sum, row) => sum + (row.automationGroup?.total || 1), 0);
    const preview = getSessionListCollapseView({
      entries: group.rows, minVisibleCount: PROJECT_PREVIEW_LIMIT, showAll: false, isFiltering: searching,
      disableCollapse: false, isActiveEntry: () => false, nowMs, getActivityMs: row => Date.parse(row.updated),
      hasAttentionEntry: row => row.interrupted || row.running || (row.rightStatus && row.rightStatus !== 'time'),
    });
    group.total = totalSessions;
    group.hiddenCount = preview.hiddenCount;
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
export function sortHomeRows(rows, byCreated, byPriority) {
  if (rows.length < 2) return rows;
  return rows.map(row => ({
    row,
    priority: byPriority ? rank(row) : 0,
    time: Date.parse((byCreated ? row.created || row.updated : row.updated) || '') || 0,
  })).sort((a, b) => a.priority - b.priority || b.time - a.time).map(entry => entry.row);
}
const archivedActivity = row => getSessionArchivedActivityAt({
  archivedAt: row.archivedAt,
  lastActivityAt: row.lastActivityAt,
  userSendAt: row.userSendAt,
  updatedAt: row.updated || '',
}) || row.updated || '';
export function scheduleInboxRefresh(rows, now, refresh) {
  let next = Infinity;
  for (const row of rows) next = Math.min(next, taskInboxWakeAt(row, row.autoRuns, now));
  if (!Number.isFinite(next)) return -1;
  return setTimeout(refresh, Math.min(0x7fffffff, Math.max(0, next - Date.now())));
}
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
      autoRuns: row.autoRuns,
    }, now);
    if (kind) sections.get(kind).rows.push(row);
  }
  for (const [kind, section] of sections) {
    const activityAt = kind === 'archived' ? archivedActivity : row => row.inboxActivityAt || row.updated || '';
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
