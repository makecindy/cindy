import { describe, expect, it } from 'vitest';
import type { AgentEvent, InteractionRequest } from '@cindy/maker-core';
import { DEFAULT_TOOL_ROW_WORDING } from '@cindy/maker-shared/message-presentation';
import { DEFAULT_AGENT_ISLAND_STRINGS } from '../../../shared/agentIsland.js';
import { SUPPORTED_LOCALES } from '../../../shared/locale.js';
import { buildMenubarActivities } from '../../menubar/activity.js';
import { MENUBAR_CINDY_LOGO, MENUBAR_HARNESS_LOGOS } from '../../menubar/logos.js';
import { createMenubarTranslate } from '../../menubar/strings.js';
import { createMainI18n } from '../../i18n.js';
import { toSessionActivity } from '../sessionActivitySnapshot.js';
import { resolveMobileSessionRightStatus } from '../../../../../mobile/src/session/sessionRightStatus';

import {
  acknowledgeAgentIslandSessionRead,
  applyAgentIslandEvent,
  applyAgentIslandInteractionDismissed,
  applyAgentIslandInteractionRequest,
  applyAgentIslandMetadata,
  syncAgentIslandGroupChat,
  revealAgentIslandGroupChat,
  applyAgentIslandUserPrompt,
  AGENT_ISLAND_COMPLETION_DWELL_MS,
  AGENT_ISLAND_COMPLETION_REVEAL_DWELL_MS,
  AGENT_ISLAND_MESSAGE_PREVIEW_MIN_DWELL_MS,
  AGENT_ISLAND_COMPLETED_RETENTION_MS,
  AGENT_ISLAND_UNREAD_TRANSIENT_TTL_MS,
  buildAgentIslandDisplayState,
  buildAgentIslandTaskOverview,
  buildLocalAgentIslandTaskOverview,
  buildAllSessionActivitySnapshots,
  getAgentIslandCompletionToken,
  readSessionActivityFlags,
  closeAgentIslandSessionPreservingUnread,
  completedReplySummary,
  createAgentIslandState,
  dismissAgentIslandActiveReveal,
  getNextAgentIslandTimerAt,
  isAgentIslandPendingFocusAck,
  markAgentIslandSessionAttention,
  patchAgentIslandMetadata,
  requestAgentIslandManualCollapse,
  requestAgentIslandManualExpand,
  requestAgentIslandSessionFocus,
  setAgentIslandAppFocused,
  setAgentIslandPluginEngineBrandLookup,
  setAgentIslandStrings,
  setAgentIslandToolWording,
  setAgentIslandSessionScopeDescriber,
  setAgentIslandHovered,
  setAgentIslandLayoutDragActive,
  setAgentIslandPointerZones,
  setAgentIslandSessionBackgroundWork,
  setAgentIslandSessionDisplaySuppressed,
  setAgentIslandSessionSidebarHidden,
  setAgentIslandVisibleSession,
  syncAgentIslandDeviceSessions,
  type AgentIslandCompanionChatProjection,
} from '../state.js';

describe('subtle island reminders', () => {
  it.each(['completed', 'error', 'needs-interaction'] as const)('keeps %s compact, then opens the full list on click', (phase) => {
    const state = createAgentIslandState();
    state.subtleReminders = true;
    applyAgentIslandEvent(state, { sessionId: 'running' }, statusEvent(true, 'Working'), 900);
    const meta = { sessionId: 'new' };
    if (phase === 'needs-interaction') {
      applyAgentIslandInteractionRequest(state, meta, permissionRequest('p'), 1_000);
    } else {
      applyAgentIslandEvent(state, meta, phase === 'completed' ? doneEvent() : terminalErrorEvent('Failed'), 1_000);
    }
    const compact = buildAgentIslandDisplayState(state, 1_100);
    expect(compact).toMatchObject({ mode: 'compact', displaySurface: 'collapsed', compactReminder: { phase, until: 4_000 } });
    expect(compact.pillSnapshot.attentionCount).toBe(1);

    requestAgentIslandManualExpand(state, 7);
    const expanded = buildAgentIslandDisplayState(state, 1_200);
    expect(expanded).toMatchObject({ mode: 'expanded', displaySurface: 'sessionList', expandedDisplayId: 7 });
    expect(expanded.sessions.map(session => session.sessionId).sort()).toEqual(['new', 'running']);
    expect(expanded.compactReminder).toBeUndefined();
    requestAgentIslandManualCollapse(state, 2_500);

    const settled = buildAgentIslandDisplayState(state, 4_100);
    expect(settled.mode).toBe('compact');
    expect(settled.compactReminder).toBeUndefined();
    expect(settled.pillSnapshot.attentionCount).toBe(1);

  });

  it('continues showing new completion hints while another task awaits input', () => {
    const state = createAgentIslandState();
    state.subtleReminders = true;
    applyAgentIslandInteractionRequest(state, { sessionId: 'waiting' }, permissionRequest('p'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'one' }, doneEvent(), 5_000);
    applyAgentIslandEvent(state, { sessionId: 'two' }, doneEvent(), 5_100);
    expect(buildAgentIslandDisplayState(state, 5_200).compactReminder?.phase).toBe('completed');
    const next = buildAgentIslandDisplayState(state, 8_100);
    expect(next).toMatchObject({ mode: 'compact', compactReminder: { phase: 'completed', until: 11_100 } });
    expect(next.pillSnapshot.attentionCount).toBe(3);
  });

  it.each([
    { phase: 'completed', delay: 100 },
    { phase: 'completed', delay: 0 },
    { phase: 'error', delay: 100 },
    { phase: 'error', delay: 0 },
  ] as const)('shows the overlapping $phase reminder immediately (delay=$delay)', ({ phase, delay }) => {
    const state = createAgentIslandState();
    state.subtleReminders = true;
    applyAgentIslandInteractionRequest(state, { sessionId: 'waiting' }, permissionRequest('p'), 1_000);
    expect(buildAgentIslandDisplayState(state, 1_000).compactReminder?.phase).toBe('needs-interaction');

    const eventAt = 1_000 + delay;
    const until = eventAt + 3_000;
    applyAgentIslandEvent(state, { sessionId: 'new' }, phase === 'completed' ? doneEvent() : terminalErrorEvent('Failed'), eventAt);
    for (const now of [eventAt, 3_999, until - 1]) {
      expect(buildAgentIslandDisplayState(state, now)).toMatchObject({
        mode: 'compact', displaySurface: 'collapsed', compactReminder: { phase, until },
      });
    }
    const settled = buildAgentIslandDisplayState(state, until);
    expect(settled.compactReminder).toBeUndefined();
    expect(settled.pillSnapshot.attentionCount).toBe(2);
  });

  it('lets a newer interaction hint replace an older completion hint', () => {
    const state = createAgentIslandState();
    state.subtleReminders = true;
    applyAgentIslandEvent(state, { sessionId: 'done' }, doneEvent(), 1_000);
    expect(buildAgentIslandDisplayState(state, 1_000).compactReminder?.phase).toBe('completed');
    applyAgentIslandInteractionRequest(state, { sessionId: 'waiting' }, permissionRequest('p'), 1_100);
    expect(buildAgentIslandDisplayState(state, 1_100).compactReminder).toEqual({ phase: 'needs-interaction', until: 4_100 });
    expect(buildAgentIslandDisplayState(state, 4_099).compactReminder?.phase).toBe('needs-interaction');
    expect(buildAgentIslandDisplayState(state, 4_100).compactReminder).toBeUndefined();
  });

  it('does not let an older card duration win after enabling subtle reminders', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(state, { sessionId: 'waiting' }, permissionRequest('p'), 1_000);
    state.subtleReminders = true;
    applyAgentIslandEvent(state, { sessionId: 'done' }, doneEvent(), 1_100);
    expect(buildAgentIslandDisplayState(state, 1_100).compactReminder).toEqual({ phase: 'completed', until: 4_100 });
    expect(buildAgentIslandDisplayState(state, 4_099).compactReminder?.phase).toBe('completed');
  });

  it('gives a newly promoted hint its compact interval after the mode changes', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'first' }, doneEvent(), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'queued' }, doneEvent(), 1_050);
    applyAgentIslandInteractionRequest(state, { sessionId: 'waiting' }, permissionRequest('p'), 1_100);
    state.subtleReminders = true;
    expect(buildAgentIslandDisplayState(state, 1_100).compactReminder?.phase).toBe('needs-interaction');
    expect(buildAgentIslandDisplayState(state, 4_100).compactReminder).toEqual({ phase: 'completed', until: 7_100 });
    expect(buildAgentIslandDisplayState(state, 7_099).compactReminder?.phase).toBe('completed');
    expect(buildAgentIslandDisplayState(state, 7_100).compactReminder).toBeUndefined();
  });

  it.each([
    { phase: 'needs-interaction', hoverAt: 4_100 },
    { phase: 'completed', hoverAt: 1_100 },
  ] as const)('opens the list on hover for $phase in subtle mode', ({ phase, hoverAt }) => {
    const state = createAgentIslandState();
    state.subtleReminders = true;
    if (phase === 'needs-interaction') {
      applyAgentIslandInteractionRequest(state, { sessionId: 'task' }, permissionRequest('p'), 1_000);
    } else {
      applyAgentIslandEvent(state, { sessionId: 'task' }, doneEvent(), 1_000);
    }

    setAgentIslandHovered(state, true, hoverAt);
    expect(buildAgentIslandDisplayState(state, hoverAt + 400).mode).toBe('compact');
    const expanded = buildAgentIslandDisplayState(state, hoverAt + 510);
    expect(expanded).toMatchObject({ mode: 'expanded', displaySurface: 'sessionList' });
    expect(expanded.sessions.map(session => session.sessionId)).toEqual(['task']);
    expect(expanded.compactReminder).toBeUndefined();
  });

  it.each(['visible', 'muted'] as const)('does not pulse for a %s task', (suppression) => {
    const state = createAgentIslandState();
    state.subtleReminders = true;
    if (suppression === 'visible') {
      setAgentIslandAppFocused(state, true, 900);
      setAgentIslandVisibleSession(state, 'task', 900);
    } else {
      setAgentIslandSessionDisplaySuppressed(state, 'task', true);
    }
    applyAgentIslandEvent(state, { sessionId: 'task' }, doneEvent(), 1_000);
    expect(buildAgentIslandDisplayState(state, 1_100).compactReminder).toBeUndefined();
  });
});

describe('menu bar activity rows', () => {
  const { rawMainString } = createMainI18n(() => ['zh-CN']);
  const translate = createMenubarTranslate('zh-CN', key => rawMainString(key, 'zh-CN'));

  it.each([
    ['acp', '插件引擎'], ['claude-code', 'Claude Code'], ['codex', 'Codex'], ['pi', 'Pi'],
  ] as const)('preserves the %s identity and redacts the running task in privacy mode', (agentKind, name) => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'task', title: 'New Maker', agentKind };
    applyAgentIslandUserPrompt(state, meta, 'Private request', 1_000);
    const rows = (privacy: boolean) => buildMenubarActivities(buildAgentIslandTaskOverview(state, 2_000), privacy, translate);
    expect(rows(false)[0].title).toBe('未命名任务');

    applyAgentIslandMetadata(state, { ...meta, title: 'Private title' }, 1_100);
    const identity = { sessionId: 'task', phase: 'running', startedAtMs: 1_000, logoSvg: MENUBAR_HARNESS_LOGOS[agentKind] };
    expect(rows(true)).toMatchObject([{ ...identity, title: `${name} 任务`, preview: '运行中' }]);
    expect(rows(false)).toMatchObject([{ ...identity, title: 'Private title', preview: 'Private request' }]);
  });

  it.each(SUPPORTED_LOCALES)('labels only marked group cards as group chats in private %s rows', (locale) => {
    const { rawMainString: raw } = createMainI18n(() => [locale]);
    const t = createMenubarTranslate(locale, key => raw(key, locale));
    const label = raw('bots.groupChat.mask.catchup.main', locale)!;
    const state = createAgentIslandState();
    syncAgentIslandGroupChat(state, 'group', { groupId: 'group', name: 'Private group', messageId: 'message',
      mentioned: true, preview: 'Private message', lastMessageAt: 1, members: [] }, [], '@you', 1_000);
    applyAgentIslandUserPrompt(state, { sessionId: 'unknown', title: 'Private task' }, 'Private request', 1_000);
    applyAgentIslandUserPrompt(state, { sessionId: 'plugin', title: 'Private plugin', agentKind: 'acp' }, 'Private request', 1_000);
    const rows = (privacy: boolean) => new Map(buildMenubarActivities(
      buildAgentIslandTaskOverview(state, 1_001), privacy, t, label,
    ).map(row => [row.sessionId, row]));

    const hidden = rows(true);
    expect(label).toBeTruthy();
    expect(label).not.toContain('bots.');
    expect(hidden.get('chat-group:group')).toMatchObject({ title: label, logoSvg: MENUBAR_CINDY_LOGO,
      preview: t('ui.activityCompleted'), companion: false, attention: true });
    expect(JSON.stringify([...hidden.values()])).not.toMatch(/Private|@you/);
    expect(hidden.get('unknown')).toMatchObject({ title: t('tasks.private', { harness: 'Claude Code' }),
      logoSvg: MENUBAR_HARNESS_LOGOS['claude-code'] });
    expect(hidden.get('plugin')).toMatchObject({ title: t('tasks.private', { harness: t('harness.acp') }),
      logoSvg: MENUBAR_HARNESS_LOGOS.acp });
    expect(rows(false).get('chat-group:group')).toMatchObject({ title: 'Private group', preview: 'Private message',
      logoSvg: MENUBAR_HARNESS_LOGOS['claude-code'] });
  });

  it('updates previews without reordering output, but promotes new prompts and waiting tasks', () => {
    const state = createAgentIslandState();
    const a = { sessionId: 'a', title: 'A' };
    const b = { sessionId: 'b', title: 'B' };
    const rows = (now: number) => buildMenubarActivities(
      buildAgentIslandTaskOverview(state, now), false, key => key,
    );
    applyAgentIslandUserPrompt(state, a, 'First task', 1_000);
    applyAgentIslandUserPrompt(state, b, 'Second task', 2_000);
    expect(rows(3_000).map(row => row.sessionId)).toEqual(['b', 'a']);

    applyAgentIslandEvent(state, a, { type: 'text', data: { text: 'Progress from A' } }, 10_000);
    const updated = rows(10_001);
    expect(updated.map(row => row.sessionId)).toEqual(['b', 'a']);
    expect(updated.find(row => row.sessionId === 'a')?.preview).toBe('Progress from A');

    applyAgentIslandUserPrompt(state, a, 'Continue A', 20_000);
    expect(rows(20_001).map(row => row.sessionId)).toEqual(['a', 'b']);
    applyAgentIslandInteractionRequest(state, b, {
      kind: 'ask_user_question', requestId: 'question', questions: [],
    }, 21_000);
    expect(rows(21_001).map(row => row.sessionId)).toEqual(['b', 'a']);
  });
});

describe('companion chat unread projection', () => {
  const chat: AgentIslandCompanionChatProjection = {
    sessionId: 'companion-chat', deviceId: null, visible: true, unread: true,
    lastMessageAt: 1, preview: 'Reply waiting to be read', token: 'chat-token',
    companion: { name: 'Cindy', hue: 'blue', glyph: 'C', glyphIsInitial: true },
  };
  it('keeps the full counted overview while an interaction card occupies the island', () => {
    const state = createAgentIslandState();
    applyAgentIslandUserPrompt(state, { sessionId: 'waiting' }, 'question', 100);
    applyAgentIslandInteractionRequest(state, { sessionId: 'waiting' }, { kind: 'ask_user_question', requestId: 'q', questions: [] }, 101);
    applyAgentIslandUserPrompt(state, { sessionId: 'working' }, 'work', 102);
    const display = buildAgentIslandDisplayState(state, 103, [chat]);
    const overview = buildAgentIslandTaskOverview(state, 103, [chat]);
    expect(overview.map(row => row.sessionId).sort()).toEqual(['companion-chat', 'waiting', 'working']);
    expect(overview.filter(row => row.attention)).toHaveLength(display.pillSnapshot.attentionCount);
    expect(overview.find(row => row.sessionId === chat.sessionId)).toMatchObject({ companion: { name: 'Cindy' }, attention: true });
    expect(buildAgentIslandTaskOverview(state, 104, [{ ...chat, unread: false }]).some(row => row.sessionId === chat.sessionId)).toBe(false);
  });
  it.each([null, 'offline-home'])('restores old unread without runtime activity or notifications (%s)', deviceId => {
    const state = createAgentIslandState();
    const now = AGENT_ISLAND_UNREAD_TRANSIENT_TTL_MS * 2;
    const display = buildAgentIslandDisplayState(state, now, [{ ...chat, deviceId }]);
    expect(display.pillSnapshot.attentionCount).toBe(1);
    expect(display.mode).toBe('compact');
    expect(display.sessions[0]).toMatchObject({ phase: 'completed', attention: true,
      completionToken: 'chat-token', completionNotification: 'silent', companion: { name: 'Cindy' } });
    expect(buildAllSessionActivitySnapshots(state)).toEqual([]);
    expect(buildAgentIslandDisplayState(state, now, [{ ...chat, unread: false }]).sessions).toEqual([]);
    expect(buildAgentIslandDisplayState(state, now, [{ ...chat, visible: false }]).sessions).toEqual([]);
  });

  it('deduplicates live activity, retains running and waiting, and removes a read completion immediately', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: chat.sessionId };
    applyAgentIslandUserPrompt(state, meta, 'continue', 100);
    let display = buildAgentIslandDisplayState(state, 101, [chat]);
    expect(display.sessions).toHaveLength(1);
    expect(display.sessions[0].phase).toBe('running');
    expect(display.pillSnapshot).toMatchObject({ attentionCount: 1, runningSessionCount: 0 });
    const hidden = { ...chat, visible: false };
    expect(buildAgentIslandDisplayState(state, 101, [hidden]).pillSnapshot)
      .toMatchObject({ attentionCount: 0, runningSessionCount: 1 });
    display = buildAgentIslandDisplayState(state, 102, [{ ...chat, unread: false }]);
    expect(display.pillSnapshot).toMatchObject({ attentionCount: 0, runningSessionCount: 1 });
    applyAgentIslandInteractionRequest(state, meta, { kind: 'ask_user_question', requestId: 'question', questions: [] }, 103);
    display = buildAgentIslandDisplayState(state, 104, [{ ...chat, unread: false }]);
    expect(display.sessions[0]).toMatchObject({ phase: 'needs-interaction', attention: true });
    expect(buildAgentIslandDisplayState(state, 104, [hidden]).sessions[0])
      .toMatchObject({ phase: 'needs-interaction', attention: true });
    applyAgentIslandInteractionDismissed(state, chat.sessionId, 'question', 105);
    applyAgentIslandEvent(state, meta, doneEvent(), 106);
    display = buildAgentIslandDisplayState(state, 107, [chat]);
    expect(display.sessions[0].completionToken).toBe('chat-token');
    expect(buildAgentIslandDisplayState(state, 108, [{ ...chat, unread: false }]).sessions).toEqual([]);
    expect(buildAgentIslandDisplayState(state, 108, [hidden]).sessions).toEqual([]);
    applyAgentIslandEvent(state, meta, terminalErrorEvent('failed'), 109);
    expect(buildAgentIslandDisplayState(state, 110, [{ ...chat, unread: false }]).sessions[0])
      .toMatchObject({ phase: 'error', attention: true });
    expect(buildAgentIslandDisplayState(state, 110, [hidden]).sessions[0])
      .toMatchObject({ phase: 'error', attention: true });
  });
});

const REMOTE_DAEMON_CLOSED_REASON = 'remote_daemon_closed';

describe('group message cards', () => {
  const input = { groupId: 'group', name: 'Product', messageId: 'message', mentioned: false,
    preview: 'Chris: hello', lastMessageAt: 1, members: [] };
  const sync = (state: ReturnType<typeof createAgentIslandState>, extra = {}, now = 100) =>
    syncAgentIslandGroupChat(state, input.groupId, { ...input, ...extra }, [], '@you', now);

  it('restores one persistent unread card silently, without task actions or relay activity', () => {
    const state = createAgentIslandState();
    const now = AGENT_ISLAND_UNREAD_TRANSIENT_TTL_MS * 2;
    sync(state, {}, now);
    const display = buildAgentIslandDisplayState(state, now);
    expect(display.mode).toBe('compact');
    expect(display.pillSnapshot.attentionCount).toBe(1);
    expect(display.sessions[0]).toMatchObject({ title: 'Product', compactDetail: 'Chris: hello', attention: true, groupChat: { avatars: [] } });
    expect(display.sessions[0].completionToken).toBeUndefined();
    expect(buildAllSessionActivitySnapshots(state)).toEqual([]);
    expect(state.remoteUnreadTerminals.size).toBe(0);
    syncAgentIslandGroupChat(state, input.groupId, null, [], '@you', now + 1);
    expect(buildAgentIslandDisplayState(state, now + 1).pillSnapshot.attentionCount).toBe(0);
  });

  it.each([false, true])('coalesces a burst without extending its dwell (mention during dwell: %s)', mentionDuringDwell => {
    const state = createAgentIslandState();
    sync(state);
    revealAgentIslandGroupChat(state, input.groupId, 100);
    expect(buildAgentIslandDisplayState(state, 100).displayPolicy).toBe('transient');
    const until = state.sessions.get('chat-group:group')!.revealUntil!;
    sync(state, { messageId: 'next', preview: 'Sam: next', mentioned: mentionDuringDwell }, 200);
    revealAgentIslandGroupChat(state, input.groupId, 200);
    expect(state.sessions.get('chat-group:group')!.revealUntil).toBe(until);
    expect(buildAgentIslandDisplayState(state, 200).sessions).toHaveLength(1);
    expect(buildAgentIslandDisplayState(state, until + 1).mode).toBe('compact');
    sync(state, { mentioned: true }, until + 2);
    revealAgentIslandGroupChat(state, input.groupId, until + 2);
    expect(buildAgentIslandDisplayState(state, until + 2).sessions[0].groupChat?.mentionLabel).toBe('@you');
    expect(buildAgentIslandDisplayState(state, until + 2).mode).toBe(mentionDuringDwell ? 'compact' : 'expanded');
  });

  it('keeps a pending approval above mentions, and pins existing rows under the pointer', () => {
    const state = createAgentIslandState();
    sync(state);
    revealAgentIslandGroupChat(state, input.groupId, 100);
    syncAgentIslandGroupChat(state, 'other', { ...input, groupId: 'other', mentioned: true }, [], '@you', 100);
    requestAgentIslandManualExpand(state, 101);
    const order = buildAgentIslandDisplayState(state, 101).sessions.map(s => s.sessionId);
    expect(order[0]).toBe('chat-group:other');
    sync(state, { mentioned: true, lastMessageAt: 200 }, 200);
    expect(buildAgentIslandDisplayState(state, 200).sessions.map(s => s.sessionId)).toEqual(order);
    applyAgentIslandInteractionRequest(state, { sessionId: 'approval' }, { kind: 'ask_user_question', requestId: 'q', questions: [] }, 201);
    expect(buildAgentIslandDisplayState(state, 201).sessions[0].sessionId).toBe('approval');
  });
});

type PermissionInteractionRequest = Extract<InteractionRequest, { kind: 'permission' }>;

function statusEvent(isRunning: boolean, status: string, turnContinuationId?: number): AgentEvent {
  return {
    type: 'status',
    source: 'codex',
    data: { isRunning, status },
    ...(turnContinuationId !== undefined ? { turnContinuationId } : {}),
  };
}

function doneEvent(turnContinuationId?: number): AgentEvent {
  return {
    type: 'done',
    source: 'codex',
    data: { result: 'done' },
    ...(turnContinuationId !== undefined ? { turnContinuationId } : {}),
  };
}

function terminalErrorEvent(message: string, reason?: string): AgentEvent {
  return {
    type: 'error',
    source: 'claude-code',
    data: { message, isTerminal: true, ...(reason ? { reason } : {}) },
  };
}

function finalTextEvent(text: string): AgentEvent {
  return {
    type: 'text',
    source: 'codex',
    data: { text, isFinal: true },
  };
}

function textDeltaEvent(text: string): AgentEvent {
  return {
    type: 'text',
    source: 'codex',
    data: { text, isFinal: false },
  };
}

function toolResultEvent(toolUseId: string): AgentEvent {
  return {
    type: 'tool_result',
    source: 'codex',
    data: { summary: 'Exit 0', toolUseIds: [toolUseId] },
  };
}

function toolUseEvent(toolUseId: string): AgentEvent {
  return {
    type: 'tool_use',
    source: 'codex',
    data: { toolUseId, toolName: 'exec', input: { command: 'pnpm test' } },
  };
}

function permissionRequest(requestId: string): PermissionInteractionRequest {
  return {
    kind: 'permission',
    requestId,
    toolName: 'Bash',
    input: {},
    displayName: 'Run command',
  };
}

function askUserQuestionRequest(requestId: string): InteractionRequest {
  return {
    kind: 'ask_user_question',
    requestId,
    questions: [{ question: 'Continue?', header: 'Question' }],
  };
}

describe('Agent Island display state', () => {
  it('「消息免打扰」只把任务从岛面拿掉，侧栏活动快照照旧保留', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'muted-task', title: 'Muted', agentKind: 'codex' };
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Working'), 1_000);
    applyAgentIslandEvent(state, meta, toolUseEvent('tool-1'), 1_100);
    expect(buildAgentIslandDisplayState(state, 1_200).sessions.map((s) => s.sessionId)).toEqual([
      'muted-task',
    ]);

    expect(setAgentIslandSessionDisplaySuppressed(state, 'muted-task', true)).toBe(true);
    expect(buildAgentIslandDisplayState(state, 1_300).sessions).toEqual([]);
    expect(state.sessions.has('muted-task')).toBe(true);
    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'muted-task', phase: 'running' }),
    ]);

    expect(setAgentIslandSessionDisplaySuppressed(state, 'muted-task', false)).toBe(true);
    expect(buildAgentIslandDisplayState(state, 1_400).sessions.map((s) => s.sessionId)).toEqual([
      'muted-task',
    ]);
  });

  it('a muted task stays off the island even after its entry is recreated', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'muted-task', title: 'Muted', agentKind: 'codex' };
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Working'), 1_000);
    setAgentIslandSessionDisplaySuppressed(state, 'muted-task', true);
    state.sessions.delete('muted-task');

    applyAgentIslandEvent(state, meta, statusEvent(true, 'Working again'), 2_000);

    expect(buildAgentIslandDisplayState(state, 2_100).sessions).toEqual([]);
    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'muted-task', phase: 'running' }),
    ]);
  });

  it('静音任务的完成卡不回到岛面，也不占 active transient / 揭示队列', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'muted-done', title: 'Muted', agentKind: 'codex' };
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Working'), 1_000);
    setAgentIslandSessionDisplaySuppressed(state, 'muted-done', true);

    applyAgentIslandEvent(state, meta, doneEvent(), 2_000);

    const display = buildAgentIslandDisplayState(state, 2_100);
    expect(display.sessions).toEqual([]);
    expect(display.currentSessionId).toBeNull();
    expect(state.activeTransientSessionId).toBeNull();
    expect(state.transientRevealQueue).toEqual([]);
    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'muted-done', phase: 'completed' }),
    ]);
  });

  it('完成卡已经在岛上时再静音，下一次展示面就不再包含它', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'muted-live', title: 'Muted', agentKind: 'codex' };
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Working'), 1_000);
    applyAgentIslandEvent(state, meta, doneEvent(), 1_100);
    expect(buildAgentIslandDisplayState(state, 1_200).sessions.map((s) => s.sessionId)).toEqual([
      'muted-live',
    ]);

    setAgentIslandSessionDisplaySuppressed(state, 'muted-live', true);

    expect(buildAgentIslandDisplayState(state, 1_300).sessions).toEqual([]);
    expect(buildAgentIslandDisplayState(state, 1_300).currentSessionId).toBeNull();
  });

  it('静音任务的待交互态不参与阻塞态仲裁，不再挡住其它任务的完成卡', () => {
    const state = createAgentIslandState();

    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_100);
    setAgentIslandSessionDisplaySuppressed(state, 'ask', true);

    const display = buildAgentIslandDisplayState(state, 1_200);

    expect(display.sessions.map((session) => session.sessionId)).toEqual(['done']);
    expect(display.displayPolicy).toBe('transient');
    expect(display.displaySurface).toBe('completionCard');
    expect(display.currentSessionId).toBe('done');
    expect(display.pillSnapshot.deferredRevealCount).toBe(0);
  });

  it('静音任务的待交互态不再禁用灵动岛的悬停展开', () => {
    const state = createAgentIslandState();

    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_100);
    setAgentIslandSessionDisplaySuppressed(state, 'ask', true);

    setAgentIslandHovered(state, true, 1_200);

    expect(buildAgentIslandDisplayState(state, 1_750).mode).toBe('expanded');
  });

  it('does not complete the island on claimed SDK boundary events', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'continuing', title: 'Continuing', agentKind: 'codex' };

    applyAgentIslandEvent(state, meta, statusEvent(true, 'Working'), 1_000);
    expect(buildAgentIslandDisplayState(state, 1_001).sessions[0]?.phase).toBe('running');

    expect(applyAgentIslandEvent(state, meta, statusEvent(false, 'Done', 7), 1_100)).toBe(false);
    expect(applyAgentIslandEvent(state, meta, doneEvent(7), 1_101)).toBe(false);
    expect(buildAgentIslandDisplayState(state, 1_102).sessions[0]?.phase).toBe('running');

    applyAgentIslandEvent(state, meta, doneEvent(), 1_200);
    expect(buildAgentIslandDisplayState(state, 1_201).sessions[0]?.phase).toBe('completed');
  });

  it('does not start or complete a product turn from background compact status', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'idle-compact', title: 'Idle compact', agentKind: 'pi' as const };

    applyAgentIslandEvent(
      state,
      meta,
      {
        type: 'status',
        source: 'pi',
        turnScope: 'background',
        data: { isRunning: true, status: 'Compacting context…' },
      },
      1_000,
    );
    const display = buildAgentIslandDisplayState(state, 1_001);
    expect(display.sessions).toHaveLength(0);

    applyAgentIslandEvent(
      state,
      meta,
      {
        type: 'status',
        source: 'pi',
        turnScope: 'background',
        data: { isRunning: false, status: 'Done' },
      },
      1_100,
    );
    expect(buildAgentIslandDisplayState(state, 1_101).sessions).toHaveLength(0);
  });

  it('keeps the notch visible even when there are no active sessions', () => {
    const state = createAgentIslandState();

    const display = buildAgentIslandDisplayState(state, 1_000);

    expect(display.visible).toBe(true);
    expect(display.mode).toBe('compact');
    expect(display.notchStatus).toBe('closed');
    expect(display.displayPolicy).toBe('closed');
    expect(display.displaySurface).toBe('collapsed');
    expect(display.layoutMode).toBe('compact');
    expect(display.shadowVisible).toBe(false);
    expect(display.currentSessionId).toBeNull();
    expect(display.totalCount).toBe(0);
    expect(display.pillSnapshot).toEqual({
      priorityId: null,
      priorityStatus: 'idle',
      priorityMicroTitle: '',
      priorityCompactTitle: '',
      sessionCount: 0,
      runningSessionCount: 0,
      pendingInteractionCount: 0,
      unreadCompletedCount: 0,
      deferredRevealCount: 0,
      attentionCount: 0,
    });
  });

  it('shows shadow when the pointer enters the idle notch', () => {
    const state = createAgentIslandState();

    setAgentIslandHovered(state, true, 1_010);
    const display = buildAgentIslandDisplayState(state, 1_020);

    expect(display.mode).toBe('compact');
    expect(display.notchStatus).toBe('closed');
    expect(display.shadowVisible).toBe(true);
    expect(display.currentSessionId).toBeNull();
  });

  it('uses the most recently active running session when all tasks have equal priority', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'a', title: 'A', agentKind: 'codex' }, statusEvent(true, 'Thinking'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'b', title: 'B', agentKind: 'codex' }, statusEvent(true, 'Running'), 1_100);

    const display = buildAgentIslandDisplayState(state, 1_200);

    expect(display.currentSessionId).toBe('b');
    expect(display.pillSnapshot.priorityId).toBe('b');
    expect(display.pillSnapshot.priorityCompactTitle).toBe('B');
    expect(display.pillSnapshot.runningSessionCount).toBe(2);
    expect(display.sessions.map((session) => session.sessionId)).toEqual(['b', 'a']);
    expect(display.totalCount).toBe(2);
    expect(display.shadowVisible).toBe(false);
  });

  it('uses sidebar-style prompt recency for the compact running session', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'a', title: 'A', agentKind: 'codex' }, statusEvent(true, 'Thinking'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'b', title: 'B', agentKind: 'codex' }, statusEvent(true, 'Running'), 1_100);

    const firstDisplay = buildAgentIslandDisplayState(state, 1_200);
    expect(firstDisplay.mode).toBe('compact');
    expect(firstDisplay.displaySurface).toBe('collapsed');
    expect(firstDisplay.currentSessionId).toBe('b');
    expect(firstDisplay.pillSnapshot).toMatchObject({
      priorityId: 'b',
      runningSessionCount: 2,
      sessionCount: 2,
    });
    expect(getNextAgentIslandTimerAt(state, 1_200)).toBeNull();

    applyAgentIslandEvent(state, { sessionId: 'a', title: 'A', agentKind: 'codex' }, statusEvent(true, 'Still running'), 4_500);
    const secondDisplay = buildAgentIslandDisplayState(state, 4_550);
    expect(secondDisplay.currentSessionId).toBe('b');
    expect(secondDisplay.pillSnapshot.priorityId).toBe('b');
    expect(secondDisplay.sessions.map((session) => session.sessionId)).toEqual(['b', 'a']);

    applyAgentIslandUserPrompt(state, { sessionId: 'a', title: 'A', agentKind: 'codex' }, 'new task', 6_000);
    const afterUserSend = buildAgentIslandDisplayState(state, 6_050);
    expect(afterUserSend.currentSessionId).toBe('a');
    expect(afterUserSend.pillSnapshot.priorityId).toBe('a');
    expect(afterUserSend.sessions.map((session) => session.sessionId)).toEqual(['a', 'b']);
  });

  it('does not let agent progress reorder same-priority sessions after compact dwell', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'a', title: 'A', agentKind: 'codex' }, statusEvent(true, 'Thinking'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'b', title: 'B', agentKind: 'codex' }, statusEvent(true, 'Running'), 1_100);

    const firstDisplay = buildAgentIslandDisplayState(state, 1_200);
    expect(firstDisplay.currentSessionId).toBe('b');

    applyAgentIslandEvent(state, { sessionId: 'a', title: 'A', agentKind: 'codex' }, finalTextEvent('Still running'), 4_500);
    applyAgentIslandEvent(state, { sessionId: 'a', title: 'A', agentKind: 'codex' }, toolUseEvent('tool-a'), 4_600);
    const stableDisplay = buildAgentIslandDisplayState(state, 4_700);

    expect(stableDisplay.currentSessionId).toBe('b');
    expect(stableDisplay.sessions.map((session) => session.sessionId)).toEqual(['b', 'a']);
  });

  it('keeps active completion reveals ahead of newer running activity', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running', agentKind: 'codex' }, statusEvent(true, 'Thinking'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done', agentKind: 'codex' }, doneEvent(), 1_100);

    const completedDisplay = buildAgentIslandDisplayState(state, 1_150);
    expect(completedDisplay.currentSessionId).toBe('done');
    expect(completedDisplay.displayPolicy).toBe('transient');

    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running', agentKind: 'codex' }, statusEvent(true, 'Still running'), 1_200);
    const afterRunningUpdate = buildAgentIslandDisplayState(state, 1_250);

    expect(afterRunningUpdate.currentSessionId).toBe('done');
    expect(afterRunningUpdate.sessions.map((session) => session.sessionId)).toEqual(['done']);
  });

  it('keeps unread errors in the same waiting tier as needs-interaction, ahead of unread completions', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, terminalErrorEvent('boom'), 1_100);
    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, statusEvent(true, 'Running'), 1_200);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_300);

    const display = buildAgentIslandDisplayState(state, 1_400);
    expect(display.sessions.map((session) => session.sessionId)).toEqual(['ask', 'err', 'done']);
  });

  it('localizes output-limit details and keeps the terminal error projection', () => {
    const state = createAgentIslandState();
    setAgentIslandStrings(state, { ...DEFAULT_AGENT_ISLAND_STRINGS, outputLimit: '回复可能不完整' });
    applyAgentIslandEvent(state, { sessionId: 'limit', agentKind: 'pi' },
      terminalErrorEvent('Pi reached the model output limit.', 'output-limit'), 1_000);
    const session = buildAgentIslandDisplayState(state, 1_001).sessions[0];
    expect(session?.detail).toBe('回复可能不完整');
    expect(session?.activityLines).toContainEqual(
      expect.objectContaining({ kind: 'status', text: '回复可能不完整' }),
    );
  });

  it('localizes tool-loop terminal details in the Agent Island projection', () => {
    const state = createAgentIslandState();
    setAgentIslandStrings(state, {
      ...DEFAULT_AGENT_ISLAND_STRINGS,
      error: 'Localized error',
    });

    applyAgentIslandEvent(
      state,
      { sessionId: 'tool-loop', title: 'Tool loop', agentKind: 'claude-code' },
      terminalErrorEvent(
        '上游模型 claude 连续 3 次 Edit 调用因同类参数错误(missing_required_field)被拒',
        'tool_use_loop_detected',
      ),
      1_000,
    );

    const session = buildAgentIslandDisplayState(state, 1_001).sessions[0];
    expect(session?.detail).toBe('Localized error');
    expect(session?.activityLines).toContainEqual(
      expect.objectContaining({ kind: 'status', text: 'Localized error' }),
    );
  });

  it('builds a CodeIsland-style recent activity preview per session', () => {
    const state = createAgentIslandState();

    applyAgentIslandUserPrompt(
      state,
      { sessionId: 's1', title: 'Draw task', agentKind: 'codex', workingDir: '/repo/xdt-maker' },
      JSON.stringify({ text: '正在执行绘画命令\n请生成一张图', images: [], files: [] }),
      1_000,
    );
    expect(applyAgentIslandEvent(state, { sessionId: 's1' }, textDeltaEvent('partial'), 1_050)).toBe(true);
    applyAgentIslandEvent(state, { sessionId: 's1' }, finalTextEvent('我会开始生成图片。'), 1_100);
    applyAgentIslandEvent(state, {
      sessionId: 's1',
    }, {
      type: 'tool_use',
      source: 'codex',
      data: { toolName: 'imagegen' },
    }, 1_200);

    const display = buildAgentIslandDisplayState(state, 1_250);

    expect(display.sessions[0]).toMatchObject({
      sessionId: 's1',
      projectName: 'xdt-maker',
      detail: '正在调用工具…',
      activityLines: [
        { id: '1', kind: 'user', text: '正在执行绘画命令 请生成一张图' },
        { id: '2', kind: 'assistant', text: '我会开始生成图片。' },
      ],
      startedAt: 1_000,
    });
  });

  it('updates compact detail while assistant text is still streaming', () => {
    const state = createAgentIslandState();
    const start = 1_000;

    applyAgentIslandUserPrompt(state, { sessionId: 's1', title: 'Task', agentKind: 'codex' }, 'run tests', start);
    applyAgentIslandEvent(state, { sessionId: 's1' }, textDeltaEvent('我会先'), start + 100);
    applyAgentIslandEvent(state, { sessionId: 's1' }, textDeltaEvent('检查日志'), start + 200);

    const streamingDisplay = buildAgentIslandDisplayState(
      state,
      start + AGENT_ISLAND_MESSAGE_PREVIEW_MIN_DWELL_MS + 100,
    );
    expect(streamingDisplay.sessions[0]?.messagePreview?.kind).toBe('assistant');
    expect(streamingDisplay.sessions[0]?.compactDetail).toBe('我会先检查日志');
    expect(streamingDisplay.sessions[0]?.activityLines.map((line) => `${line.kind}:${line.text}`)).toEqual([
      'user:run tests',
      'assistant:我会先检查日志',
    ]);

    applyAgentIslandEvent(state, { sessionId: 's1' }, finalTextEvent('我会先检查日志并继续修复。'), start + 300);
    const finalDisplay = buildAgentIslandDisplayState(
      state,
      start + AGENT_ISLAND_MESSAGE_PREVIEW_MIN_DWELL_MS + 200,
    );
    expect(finalDisplay.sessions[0]?.compactDetail).toBe('我会先检查日志并继续修复。');
    expect(finalDisplay.sessions[0]?.activityLines.map((line) => `${line.kind}:${line.text}`)).toEqual([
      'user:run tests',
      'assistant:我会先检查日志并继续修复。',
    ]);
  });

  it('preserves one assistant stream across a recoverable reconnect error', () => {
    const state = createAgentIslandState();
    const start = 1_000;
    setAgentIslandStrings(state, {
      ...DEFAULT_AGENT_ISLAND_STRINGS,
      networkReconnecting: '（{{attempt}}/{{maxAttempts}}）正在重连…',
    });

    applyAgentIslandUserPrompt(state, { sessionId: 's1', title: 'Task', agentKind: 'codex' }, 'run tests', start);
    applyAgentIslandEvent(state, { sessionId: 's1' }, textDeltaEvent('我会先'), start + 100);
    applyAgentIslandEvent(state, { sessionId: 's1' }, {
      type: 'error',
      source: 'codex',
      data: {
        message: 'Reconnecting... 1/5',
        isTerminal: false,
        willRetry: true,
      },
    }, start + 200);
    expect(state.sessions.get('s1')).toMatchObject({
      assistantStream: {
        mode: 'plain',
        rawPreview: '我会先',
      },
      reconnectStatus: '（1/5）正在重连…',
    });
    expect(buildAgentIslandDisplayState(state, start + 200).sessions[0]).toMatchObject({
      detail: '（1/5）正在重连…',
      compactDetail: '（1/5）正在重连…',
    });

    applyAgentIslandEvent(state, { sessionId: 's1' }, {
      type: 'error',
      source: 'codex',
      data: {
        message: 'Reconnecting... 2/5 (401 Missing bearer)',
        errorStatus: 401,
        isTerminal: false,
        willRetry: true,
      },
    }, start + 250);
    expect(buildAgentIslandDisplayState(state, start + 250).sessions[0]).toMatchObject({
      detail: '（2/5）正在重连…',
      compactDetail: '（2/5）正在重连…',
    });

    applyAgentIslandEvent(state, { sessionId: 's1' }, {
      type: 'error',
      source: 'codex',
      data: { message: '401 Missing bearer', errorStatus: 401, willRetry: true, retryAttempt: 3, maxRetries: 5 },
    }, start + 260);
    expect(state.sessions.get('s1')?.reconnectStatus).toBeNull();

    applyAgentIslandEvent(state, { sessionId: 's1' }, {
      type: 'error',
      source: 'codex',
      data: {
        message: 'Waiting before another automatic retry',
        isTerminal: false,
        willRetry: true,
      },
    }, start + 275);
    expect(buildAgentIslandDisplayState(state, start + 275).sessions[0]?.compactDetail)
      .toBe('Retrying automatically');

    applyAgentIslandEvent(state, { sessionId: 's1' }, textDeltaEvent('继续处理'), start + 300);
    expect(state.sessions.get('s1')?.reconnectStatus).toBeNull();
    applyAgentIslandEvent(
      state,
      { sessionId: 's1' },
      finalTextEvent('我会先继续处理并完成。'),
      start + 400,
    );

    const session = state.sessions.get('s1');
    expect(session).toMatchObject({
      running: true,
      phase: 'running',
      assistantStreamLineId: null,
      assistantStream: {
        mode: 'pending',
        rawPreview: '',
      },
    });
    expect(session?.activityLines.map((line) => `${line.kind}:${line.text}`)).toEqual([
      'user:run tests',
      'assistant:我会先继续处理并完成。',
    ]);
  });

  it('shows structured retry progress only for the foreground turn', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 's1', title: 'Task', agentKind: 'claude-code' };
    const retry = {
      type: 'error' as const,
      data: { message: 'Upstream temporarily unavailable', willRetry: true, retryAttempt: 2, maxRetries: 3 },
    };
    expect(applyAgentIslandEvent(state, meta, { ...retry, turnScope: 'background' }, 1_000)).toBe(false);
    expect(state.sessions.size).toBe(0);
    applyAgentIslandUserPrompt(state, meta, 'Run tests', 1_010);
    applyAgentIslandEvent(state, meta, retry, 1_020);
    expect(buildAgentIslandDisplayState(state, 1_020).sessions[0]?.compactDetail)
      .toBe('Retrying automatically · 2/3');
    applyAgentIslandEvent(state, meta, { ...retry, turnScope: 'background' }, 1_021);
    applyAgentIslandEvent(state, meta, { type: 'status', turnScope: 'background', data: { isRunning: true } }, 1_021);
    applyAgentIslandEvent(state, meta, { type: 'status', data: { isRunning: true } }, 1_022);
    expect(buildAgentIslandDisplayState(state, 1_022).sessions[0]?.detail)
      .toBe('Retrying automatically · 2/3');
    applyAgentIslandEvent(state, meta, {
      ...retry, data: { ...retry.data, reason: 'upstream-overload', errorStatus: 529 },
    }, 1_023);
    expect(buildAgentIslandDisplayState(state, 1_023).sessions[0]?.detail)
      .toBe('Model busy — retrying (2/3)…');
    applyAgentIslandEvent(state, meta, {
      ...retry, data: { ...retry.data, reason: 'terminal-rate-limit-retry', errorStatus: 429 },
    }, 1_024);
    expect(buildAgentIslandDisplayState(state, 1_024).sessions[0]?.detail)
      .toBe('Rate limited — retrying (2/3)…');
    applyAgentIslandEvent(state, meta, { type: 'thinking', data: { text: 'Resumed reasoning' } }, 1_025);
    expect(state.sessions.get('s1')?.reconnectStatus).toBeNull();
    applyAgentIslandEvent(state, meta, { type: 'error', data: { message: 'Failed', isTerminal: true } }, 1_026);
    expect(applyAgentIslandEvent(state, meta, retry, 1_027)).toBe(false);
    expect(state.sessions.get('s1')).toMatchObject({ phase: 'error', reconnectStatus: null });
  });

  it('keeps whitespace-only assistant deltas pending for the next visible delta', () => {
    const state = createAgentIslandState();
    const start = 1_000;

    applyAgentIslandUserPrompt(state, { sessionId: 's1', title: 'Task', agentKind: 'codex' }, 'run tests', start);
    applyAgentIslandEvent(state, { sessionId: 's1' }, textDeltaEvent('\n'), start + 100);

    expect(state.sessions.get('s1')?.assistantStream).toMatchObject({
      mode: 'pending',
      rawChunks: ['\n'],
      rawPreview: '',
    });
    expect(state.sessions.get('s1')?.activityLines.map((line) => `${line.kind}:${line.text}`)).toEqual([
      'user:run tests',
    ]);

    applyAgentIslandEvent(state, { sessionId: 's1' }, textDeltaEvent('我会继续处理'), start + 200);

    expect(state.sessions.get('s1')?.assistantStream).toMatchObject({
      mode: 'plain',
      rawChunks: [],
      rawPreview: '我会继续处理',
    });
    expect(state.sessions.get('s1')?.activityLines.map((line) => `${line.kind}:${line.text}`)).toEqual([
      'user:run tests',
      'assistant:我会继续处理',
    ]);
  });

  it('lets assistant streaming text take over from a completed tool detail', () => {
    const state = createAgentIslandState();
    const start = 1_000;

    applyAgentIslandEvent(
      state,
      { sessionId: 's1', title: 'Task', agentKind: 'codex' },
      {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'tool-1',
          toolName: 'exec',
          input: { command: 'pnpm test' },
        },
      },
      start,
    );
    applyAgentIslandEvent(state, { sessionId: 's1' }, toolResultEvent('tool-1'), start + 500);
    applyAgentIslandEvent(state, { sessionId: 's1' }, textDeltaEvent('我会继续看输出'), start + 600);

    const afterPreviewDwell = buildAgentIslandDisplayState(
      state,
      start + 600 + AGENT_ISLAND_MESSAGE_PREVIEW_MIN_DWELL_MS + 100,
    );

    expect(afterPreviewDwell.sessions[0]?.detail).toBe('');
    expect(afterPreviewDwell.sessions[0]?.compactDetail).toBe('我会继续看输出');
  });

  it('humanizes intent-classified shell commands with panel wording', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(
      state,
      { sessionId: 's1', title: 'Task', agentKind: 'codex', workingDir: '/repo/xdt-maker' },
      {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'tool-1',
          toolName: 'exec',
          input: { command: 'pnpm --dir apps/desktop test', cwd: '/repo/xdt-maker' },
        },
      },
      1_000,
    );

    const display = buildAgentIslandDisplayState(state, 1_050);

    expect(display.sessions[0]).toMatchObject({
      detail: '运行测试',
      phase: 'running',
    });
  });

  it('publishes readable tool activity even when input is absent', () => {
    const state = createAgentIslandState();
    setAgentIslandToolWording(state, {
      ...DEFAULT_TOOL_ROW_WORDING,
      toolCallLabel: () => 'Calling a tool…',
    });
    applyAgentIslandEvent(state, { sessionId: 's1', title: 'Task', agentKind: 'codex' }, {
      type: 'tool_use',
      source: 'codex',
      data: { toolUseId: 'tool-1', toolName: 'mcp:server:read_by_url' },
    }, 1_000);

    expect(buildAgentIslandDisplayState(state, 1_050).sessions[0]?.detail).toBe('Calling a tool…');
    expect(buildAllSessionActivitySnapshots(state)[0]?.detail).toBe('Calling a tool…');
  });

  it('keeps the raw shell command when no intent rule classifies it', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(
      state,
      { sessionId: 's1', title: 'Task', agentKind: 'codex', workingDir: '/repo/xdt-maker' },
      {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'tool-1',
          toolName: 'exec',
          input: { command: 'rm -rf dist', cwd: '/repo/xdt-maker' },
        },
      },
      1_000,
    );

    expect(buildAgentIslandDisplayState(state, 1_050).sessions[0]?.detail).toBe('$ rm -rf dist');
  });

  it('uses displayCommand for Codex command summaries when raw command is a wrapper', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(
      state,
      { sessionId: 's1', title: 'Task', agentKind: 'codex', workingDir: 'E:\\xdt-maker' },
      {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'tool-1',
          toolName: 'exec',
          input: {
            command:
              '"C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.6.3.0_x64__8wekyb3d8bbwe\\pwsh.exe" -Command \'pnpm build\'',
            displayCommand: 'pnpm build',
            cwd: 'E:\\xdt-maker',
          },
        },
      },
      1_000,
    );

    const display = buildAgentIslandDisplayState(state, 1_050);

    expect(display.sessions[0]?.detail).toBe('构建');
  });

  it('localizes task update tool detail through the injected wording', () => {
    const state = createAgentIslandState();
    setAgentIslandToolWording(state, {
      ...DEFAULT_TOOL_ROW_WORDING,
      verb: (key) => (key === 'updateTodos' ? '正在更新任务' : DEFAULT_TOOL_ROW_WORDING.verb(key)),
    });

    applyAgentIslandEvent(
      state,
      { sessionId: 's1', title: 'Task', agentKind: 'codex' },
      {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'tool-1',
          toolName: 'update_plan',
          input: {},
        },
      },
      1_000,
    );

    const display = buildAgentIslandDisplayState(state, 1_050);

    expect(display.sessions[0]?.detail).toBe('正在更新任务');
  });

  it('lingers then clears a completed tool command like Code Island compact status', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(
      state,
      { sessionId: 's1', title: 'Task', agentKind: 'claude-code' },
      {
        type: 'tool_use',
        source: 'claude-code',
        data: {
          toolUseId: 'tool-1',
          toolName: 'Bash',
          input: { description: 'Run tests', command: 'pnpm test' },
        },
      },
      1_000,
    );
    applyAgentIslandEvent(state, { sessionId: 's1' }, toolResultEvent('tool-1'), 1_500);

    expect(getNextAgentIslandTimerAt(state, 1_600)).toBe(3_500);
    expect(buildAgentIslandDisplayState(state, 2_000).sessions[0]?.detail).toBe('Run tests · $ pnpm test');
    expect(buildAgentIslandDisplayState(state, 3_600).sessions[0]?.detail).toBe('');
  });

  it('keeps compact tool detail during the linger window even if running status updates arrive', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(
      state,
      { sessionId: 's1', title: 'Task', agentKind: 'claude-code' },
      {
        type: 'tool_use',
        source: 'claude-code',
        data: {
          toolUseId: 'tool-1',
          toolName: 'Bash',
          input: { command: 'pnpm test' },
        },
      },
      1_000,
    );
    applyAgentIslandEvent(state, { sessionId: 's1' }, toolResultEvent('tool-1'), 1_500);
    applyAgentIslandEvent(state, { sessionId: 's1' }, statusEvent(true, 'Thinking'), 1_700);

    expect(buildAgentIslandDisplayState(state, 2_000).sessions[0]?.detail).toBe('运行测试');
    expect(buildAgentIslandDisplayState(state, 3_600).sessions[0]?.detail).toBe('');

    applyAgentIslandEvent(state, { sessionId: 's1' }, statusEvent(true, 'Thinking'), 3_700);
    expect(buildAgentIslandDisplayState(state, 3_800).sessions[0]?.detail).toBe('Thinking');
  });

  it('shows the shell command for permission prompts', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(
      state,
      { sessionId: 'ask', title: 'Ask' },
      {
        kind: 'permission',
        requestId: 'r1',
        toolName: 'Bash',
        input: { command: 'rm -rf dist' },
        displayName: 'Run command',
        suggestions: [{ destination: 'session', type: 'addRules' }, { destination: 'project' }],
      },
      1_000,
    );

    const display = buildAgentIslandDisplayState(state, 1_100);

    expect(display.sessions[0]).toMatchObject({
      phase: 'needs-interaction',
      detail: '$ rm -rf dist',
      permissionAction: {
        requestId: 'r1',
        canAllowForSession: true,
      },
    });
  });

  it('tells the island what a session approval opens', () => {
    const state = createAgentIslandState();
    setAgentIslandSessionScopeDescriber(state, (suggestions) => `scope:${suggestions.length}`);
    for (const requestId of ['r1', 'r2']) {
      applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, {
        kind: 'permission', requestId, toolName: 'Write', input: { file_path: '/repo/a.ts' },
        suggestions: requestId === 'r1' ? [{ destination: 'session' }, { destination: 'project' }] : [{ destination: 'project' }],
      }, 1_000);
    }
    expect(buildAgentIslandDisplayState(state, 1_100).sessions[0]?.permissionAction)
      .toEqual({ requestId: 'r1', canAllowForSession: true, sessionScope: 'scope:1' });
    applyAgentIslandInteractionDismissed(state, 'ask', 'r1', 1_200);
    expect(buildAgentIslandDisplayState(state, 1_300).sessions[0]?.permissionAction)
      .toEqual({ requestId: 'r2', canAllowForSession: false });
  });

  it('omits session approval action when permission suggestions are not session scoped', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(
      state,
      { sessionId: 'ask', title: 'Ask' },
      {
        kind: 'permission',
        requestId: 'r1',
        toolName: 'Bash',
        input: { command: 'pnpm test' },
        suggestions: [{ destination: 'project' }],
      },
      1_000,
    );

    const display = buildAgentIslandDisplayState(state, 1_100);

    expect(display.sessions[0]?.permissionAction).toEqual({
      requestId: 'r1',
      canAllowForSession: false,
    });
  });

  it('keeps a newly sent user prompt collapsed until hover or attention', () => {
    const state = createAgentIslandState();

    applyAgentIslandUserPrompt(state, { sessionId: 's1', title: 'Task', agentKind: 'codex' }, 'run tests', 1_000);
    const display = buildAgentIslandDisplayState(state, 1_050);

    expect(display.mode).toBe('compact');
    expect(display.displayPolicy).toBe('peek');
    expect(display.displaySurface).toBe('collapsed');
    expect(display.shadowVisible).toBe(false);
    expect(display.currentSessionId).toBe('s1');
  });

  it('uses the recent user prompt as compact title when session metadata is missing', () => {
    const state = createAgentIslandState();

    applyAgentIslandUserPrompt(state, { sessionId: 's1', agentKind: 'codex' }, 'run island tests', 1_000);
    const display = buildAgentIslandDisplayState(state, 1_050);

    expect(display.pillSnapshot.priorityCompactTitle).toBe('run island tests');
    expect(display.pillSnapshot.priorityCompactTitle).not.toBe('codex');
  });

  it('哨兵标题不进 pillSnapshot —— meaningfulSessionTitle 先把它过滤掉', () => {
    const state = createAgentIslandState();

    applyAgentIslandEvent(
      state,
      {
        sessionId: 's1',
        title: 'New Maker',
        agentKind: 'codex',
        workingDir: '/repo/cindy',
      },
      statusEvent(true, 'Thinking'),
      1_000,
    );
    const display = buildAgentIslandDisplayState(state, 1_050);

    expect(display.pillSnapshot.priorityCompactTitle).toBe('cindy');
    expect(display.pillSnapshot.priorityCompactTitle).not.toBe('New Maker');
    expect(display.pillSnapshot.priorityMicroTitle).not.toBe('New Maker');
  });

  it('prefers a bounded conversation title over the project name for the compact title', () => {
    const state = createAgentIslandState();

    applyAgentIslandEvent(
      state,
      {
        sessionId: 's1',
        title: 'abcdefghijklmnopqrstuvwxyz1234567890',
        agentKind: 'codex',
        workingDir: '/repo/xdt-maker',
      },
      statusEvent(true, 'Thinking'),
      1_000,
    );
    const display = buildAgentIslandDisplayState(state, 1_050);

    expect(display.pillSnapshot.priorityCompactTitle).toBe('abcdefghijklmnopqrstuvwxy...');
    expect(display.pillSnapshot.priorityCompactTitle).not.toBe('xdt-maker');
  });

  it('uses the latest assistant text as compact detail when no stronger status detail exists', () => {
    const state = createAgentIslandState();

    applyAgentIslandUserPrompt(state, { sessionId: 's1', title: 'Task', agentKind: 'codex' }, 'run tests', 1_000);
    applyAgentIslandEvent(state, { sessionId: 's1' }, finalTextEvent('我已经完成了第一步，并且正在继续处理后续内容。'), 1_100);
    const display = buildAgentIslandDisplayState(state, 1_000 + AGENT_ISLAND_MESSAGE_PREVIEW_MIN_DWELL_MS + 100);

    expect(display.sessions[0]?.detail).toBe('');
    expect(display.sessions[0]?.compactDetail).toBe('我已经完成了第一步，并且正在继续处理后续内容。');
  });

  it('shows readable rich answers in running and completed companion cards', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 's1', companion: { name: '电脑管家', hue: 'blue' as const, glyph: '电', glyphIsInitial: true } };
    const source = '```cindy-ui\n'
      + '{"version":1,"seq":1,"op":"create","id":"answer","kind":"text","props":{"text":"网络检查完成"}}\n```';
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Generating...'), 1_000);
    for (const character of source) {
      applyAgentIslandEvent(state, meta, textDeltaEvent(character), 1_050);
      const preview = buildAgentIslandDisplayState(state, 1_060).sessions[0]?.compactDetail ?? '';
      expect(preview).not.toMatch(/cindy|version|seq|create|props|`/);
    }
    applyAgentIslandEvent(state, meta, finalTextEvent(source), 1_100);
    expect(buildAgentIslandDisplayState(state, 1_200).sessions[0])
      .toMatchObject({ compactDetail: '网络检查完成', phase: 'running' });
    applyAgentIslandEvent(state, meta, doneEvent(), 1_300);
    expect(buildAgentIslandDisplayState(state, 1_400).sessions[0])
      .toMatchObject({ compactDetail: '网络检查完成', phase: 'completed' });
  });

  it('projects Markdown once for both native preview fields and completed cards', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'markdown' };
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Generating...'), 1_000);
    const text = '分两部分：**更新已完成**；`foo_bar **literal**`';
    const expected = '分两部分：更新已完成；foo_bar **literal**';
    applyAgentIslandEvent(state, meta, finalTextEvent(text), 1_100);
    const running = buildAgentIslandDisplayState(state, 1_200).sessions[0];
    expect(running?.messagePreview?.text).toBe(expected);
    expect(running?.activityLines.at(-1)?.text).toBe(expected);
    expect(running?.compactDetail).toBe(expected);
    applyAgentIslandEvent(state, meta, doneEvent(), 1_300);
    const completed = buildAgentIslandDisplayState(state, 4_000).sessions[0];
    expect(completed?.activityLines.at(-1)?.text).toBe(expected);
    expect(completed?.compactDetail).toBe(expected);
    const userState = createAgentIslandState();
    applyAgentIslandUserPrompt(userState, { sessionId: 'user-code' }, '`foo_bar **literal**`', 5_000);
    const user = buildAgentIslandDisplayState(userState, 5_000).sessions[0];
    expect(user?.messagePreview?.text).toBe('foo_bar **literal**');
    expect(user?.compactDetail).toBe('foo_bar **literal**');
  });

  it.each(['done', 'status'] as const)('completes a delta-only long-link reply through %s', terminal => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'delta-link' };
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Generating...'), 1_000);
    for (const delta of ['[文档](', 'https://example.com/' + 'x'.repeat(500), ') 测试已通过']) {
      applyAgentIslandEvent(state, meta, textDeltaEvent(delta), 1_100);
    }
    expect(buildAgentIslandDisplayState(state, 1_200).sessions[0]?.messagePreview?.text)
      .toBe('文档 测试已通过');
    applyAgentIslandEvent(state, meta, terminal === 'done' ? doneEvent() : statusEvent(false, 'Done'), 1_300);
    const completed = buildAgentIslandDisplayState(state, 1_400).sessions[0];
    expect(completed).toMatchObject({ phase: 'completed', compactDetail: '文档 测试已通过' });
    expect(completed?.activityLines.at(-1)?.text).toBe('文档 测试已通过');
  });

  it.each([
    { newline: '\n', terminal: 'done' },
    { newline: '\r\n', terminal: 'status' },
  ])('commits rich lines across standalone newlines (%j)', ({ newline, terminal }) => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'rich-lines' };
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Generating...'), 1_000);
    const create = JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'a', kind: 'text', props: { text: '初步结果' } });
    const patch = JSON.stringify({ seq: 2, op: 'patch', id: 'a', props: { text: '检查完成' } });
    const send = (delta: string) => applyAgentIslandEvent(state, meta, textDeltaEvent(delta), 1_100);
    send('```cindy-ui' + newline + create.slice(0, 40));
    send(create.slice(40));
    send(newline);
    expect(buildAgentIslandDisplayState(state, 1_200).sessions[0]?.activityLines.at(-1)?.text).toBe('初步结果');
    send(patch.slice(0, 20));
    send(patch.slice(20));
    expect(buildAgentIslandDisplayState(state, 1_200).sessions[0]?.activityLines.at(-1)?.text).toBe('检查完成');
    send(newline);
    expect(buildAgentIslandDisplayState(state, 1_200).sessions[0]?.messagePreview?.text).toBe('检查完成');
    send('```');
    send(newline + '后续说明');
    applyAgentIslandEvent(state, meta, terminal === 'done' ? doneEvent() : statusEvent(false, 'Done'), 1_300);
    const completed = buildAgentIslandDisplayState(state, 1_400).sessions[0];
    expect(completed).toMatchObject({ phase: 'completed', compactDetail: '检查完成 后续说明' });
    expect(completed?.activityLines.at(-1)?.text).toBe('检查完成 后续说明');
  });

  it.each([
    { operation: 'remove', queued: false, streamed: true },
    { operation: 'remove', queued: true, streamed: false },
    { operation: 'patch', queued: false, streamed: false },
    { operation: 'patch', queued: true, streamed: true },
  ])('retracts an empty rich preview (%j)', ({ operation, queued, streamed }) => {
    const state = createAgentIslandState();
    const meta = { sessionId: 's1' };
    if (queued) applyAgentIslandUserPrompt(state, meta, '检查网络', 1_000);
    else applyAgentIslandEvent(state, meta, statusEvent(true, 'Generating...'), 1_000);
    const prefix = '```cindy-ui\n'
      + '{"version":1,"seq":1,"op":"create","id":"a","kind":"text","props":{"text":"临时结果"}}\n';
    applyAgentIslandEvent(state, meta, textDeltaEvent(prefix), 1_100);
    expect(buildAgentIslandDisplayState(state, 1_150).sessions[0]?.activityLines)
      .toContainEqual(expect.objectContaining({ text: '临时结果' }));
    const update = JSON.stringify({ seq: 2, op: operation, id: 'a',
      ...(operation === 'patch' ? { props: { text: '' } } : {}) }) + '\n```';
    if (streamed) {
      applyAgentIslandEvent(state, meta, textDeltaEvent(update), 1_200);
      const during = buildAgentIslandDisplayState(state, 1_250).sessions[0];
      expect(JSON.stringify(during)).not.toContain('临时结果');
    }
    applyAgentIslandEvent(state, meta, finalTextEvent(prefix + update), 1_300);
    applyAgentIslandEvent(state, meta, doneEvent(), 1_400);
    for (const time of [1_450, 4_000]) {
      const completed = buildAgentIslandDisplayState(state, time).sessions[0];
      expect(JSON.stringify(completed)).not.toContain('临时结果');
      expect(completed?.activityLines).toContainEqual(expect.objectContaining({
        kind: 'status', text: DEFAULT_AGENT_ISLAND_STRINGS.done,
      }));
    }
  });

  it('keeps generic running status behind assistant text in compact detail', () => {
    const state = createAgentIslandState();

    applyAgentIslandUserPrompt(state, { sessionId: 's1', title: 'Task', agentKind: 'codex' }, 'run tests', 1_000);
    applyAgentIslandEvent(state, { sessionId: 's1' }, finalTextEvent('我会先检查测试失败原因。'), 1_100);
    applyAgentIslandEvent(state, { sessionId: 's1' }, statusEvent(true, 'Generating...'), 1_200);
    const display = buildAgentIslandDisplayState(state, 1_000 + AGENT_ISLAND_MESSAGE_PREVIEW_MIN_DWELL_MS + 100);

    expect(display.sessions[0]?.detail).toBe('Generating...');
    expect(display.sessions[0]?.compactDetail).toBe('我会先检查测试失败原因。');
  });

  it('uses the user prompt before generic running status when no assistant text exists', () => {
    const state = createAgentIslandState();

    applyAgentIslandUserPrompt(state, { sessionId: 's1', title: 'Task', agentKind: 'codex' }, 'run island tests', 1_000);
    applyAgentIslandEvent(state, { sessionId: 's1' }, statusEvent(true, 'Thinking'), 1_100);
    const display = buildAgentIslandDisplayState(state, 1_150);

    expect(display.sessions[0]?.detail).toBe('Thinking');
    expect(display.sessions[0]?.compactDetail).toBe('run island tests');
  });

  it('shows each user and assistant message for a minimum dwell before tool details take over', () => {
    const state = createAgentIslandState();
    const start = 1_000;

    applyAgentIslandUserPrompt(state, { sessionId: 's1', title: 'Task', agentKind: 'codex' }, 'run island tests', start);
    applyAgentIslandEvent(state, { sessionId: 's1' }, finalTextEvent('我会先检查测试失败原因。'), start + 100);
    applyAgentIslandEvent(
      state,
      { sessionId: 's1' },
      {
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'tool-1',
          toolName: 'exec',
          input: { command: 'pnpm test' },
        },
      },
      start + 200,
    );

    const whileUserMessageDwells = buildAgentIslandDisplayState(state, start + 300);
    expect(whileUserMessageDwells.sessions[0]?.messagePreview?.kind).toBe('user');
    expect(whileUserMessageDwells.sessions[0]?.compactDetail).toBe('run island tests');

    const afterUserDwell = buildAgentIslandDisplayState(
      state,
      start + AGENT_ISLAND_MESSAGE_PREVIEW_MIN_DWELL_MS + 100,
    );
    expect(afterUserDwell.sessions[0]?.messagePreview?.kind).toBe('assistant');
    expect(afterUserDwell.sessions[0]?.compactDetail).toBe('我会先检查测试失败原因。');

    const afterAssistantDwell = buildAgentIslandDisplayState(
      state,
      start + AGENT_ISLAND_MESSAGE_PREVIEW_MIN_DWELL_MS * 2 + 200,
    );
    expect(afterAssistantDwell.sessions[0]?.messagePreview).toBeNull();
    expect(afterAssistantDwell.sessions[0]?.compactDetail).toBe('运行测试');
  });

  it('summarizes a completion for other devices with the last reply only', () => {
    const state = createAgentIslandState();
    setAgentIslandStrings(state, { ...DEFAULT_AGENT_ISLAND_STRINGS, done: '完成' });
    const start = 1_000;

    applyAgentIslandUserPrompt(state, { sessionId: 'reply', title: 'Task' }, 'fix the login bug', start);
    applyAgentIslandEvent(state, { sessionId: 'reply' }, finalTextEvent('登录问题已修复。'), start + 100);
    applyAgentIslandEvent(state, { sessionId: 'reply' }, doneEvent(), start + 200);
    applyAgentIslandUserPrompt(state, { sessionId: 'silent', title: 'Task' }, 'first turn', start - 500);
    applyAgentIslandEvent(state, { sessionId: 'silent' }, finalTextEvent('第一轮的回复'), start - 400);
    applyAgentIslandEvent(state, { sessionId: 'silent' }, doneEvent(), start - 300);
    applyAgentIslandUserPrompt(state, { sessionId: 'silent', title: 'Task' }, 'run it', start);
    applyAgentIslandEvent(state, { sessionId: 'silent' }, doneEvent(), start + 200);

    requestAgentIslandManualExpand(state);
    const sessions = buildAgentIslandDisplayState(state, start + 300).sessions;
    const reply = sessions.find((session) => session.sessionId === 'reply');
    const silent = sessions.find((session) => session.sessionId === 'silent');
    expect(reply?.messagePreview?.kind).toBe('user');
    expect(reply?.compactDetail).toBe('fix the login bug');
    expect(reply && completedReplySummary(reply)).toBe('登录问题已修复。');
    expect(silent?.activityLines.at(-1)?.text).toBe('完成');
    expect(silent && completedReplySummary(silent)).toBe('');
  });

  it('uses explicit project membership for initial and updated island metadata', () => {
    const state = createAgentIslandState();
    applyAgentIslandUserPrompt(state, {
      sessionId: 'project-task', workingDir: '/tmp/checkout', projectDir: '/products/Chosen', workspaceKind: 'project',
    }, 'Work', 1000);
    expect(buildAgentIslandDisplayState(state, 1001).sessions[0]?.projectName).toBe('Chosen');
    applyAgentIslandMetadata(state, {
      sessionId: 'project-task', workingDir: '/tmp/checkout', projectDir: '/products/Moved', workspaceKind: 'project',
    }, 1002);
    expect(buildAgentIslandDisplayState(state, 1003).sessions[0]?.projectName).toBe('Moved');
  });

  it('does not display managed dialogue workspace folders as projects', () => {
    const state = createAgentIslandState();

    applyAgentIslandUserPrompt(
      state,
      {
        sessionId: 's1',
        agentKind: 'codex',
        workingDir: '/Users/alice/Library/Application Support/xdt-maker/dialogues/2026-06-16/14ad7035-b7aa-4f5d-bc9f-6e39cffdd9ea',
        workspaceKind: 'dialogue',
      },
      '/goal 测试一下是不是支持目标模式',
      1_000,
    );
    applyAgentIslandMetadata(state, {
      sessionId: 's1',
      title: '目标模式测试',
      workingDir: '/Users/alice/Library/Application Support/xdt-maker/dialogues/2026-06-16/14ad7035-b7aa-4f5d-bc9f-6e39cffdd9ea',
      workspaceKind: 'dialogue',
    }, 1_100);

    const display = buildAgentIslandDisplayState(state, 1_150);

    expect(display.sessions[0]).toMatchObject({
      title: '目标模式测试',
      projectName: null,
    });
    expect(display.pillSnapshot.priorityCompactTitle).toBe('目标模式测试');
  });

  it.each([
    { name: 'own chat', groupName: undefined, projectName: null },
    { name: 'group line', groupName: 'Cindy开发', projectName: 'Cindy开发' },
  ])('shows a companion Session by its companion, not its home folder ($name)', ({ groupName, projectName }) => {
    const state = createAgentIslandState();
    const companion = {
      name: 'Claude',
      ...(groupName ? { groupName } : {}),
      hue: 'teal' as const,
      glyph: 'C',
      glyphIsInitial: true,
    };
    const workingDir = '/Users/alice/Library/Application Support/Cindy/owners/o1/bots/b1/workspace';

    applyAgentIslandUserPrompt(state, { sessionId: 's1', agentKind: 'claude-code', workingDir }, 'hi', 1_000);
    applyAgentIslandMetadata(state, { sessionId: 's1', title: 'Group title', workingDir, companion }, 1_100);
    applyAgentIslandEvent(state, { sessionId: 's1', workingDir }, finalTextEvent('你好'), 1_200);

    const display = buildAgentIslandDisplayState(state, 1_250);

    expect(display.sessions[0]).toMatchObject({ title: 'Claude', projectName, companion });
    expect(display.pillSnapshot.priorityCompactTitle).toBe('Claude');
  });

  it('keeps only the latest three activity preview lines', () => {
    const state = createAgentIslandState();

    applyAgentIslandUserPrompt(state, { sessionId: 's1' }, 'first', 1_000);
    applyAgentIslandEvent(state, { sessionId: 's1' }, finalTextEvent('first answer'), 1_100);
    applyAgentIslandUserPrompt(state, { sessionId: 's1' }, 'second', 1_200);
    applyAgentIslandEvent(state, { sessionId: 's1' }, finalTextEvent('second answer'), 1_300);

    const display = buildAgentIslandDisplayState(state, 1_400);

    expect(display.sessions[0]?.activityLines.map((line) => `${line.kind}:${line.text}`)).toEqual([
      'assistant:first answer',
      'user:second',
      'assistant:second answer',
    ]);
  });

  it('prioritizes waiting (interaction and error), then unread completion, then running', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'error', title: 'Error' }, terminalErrorEvent('failed'), 1_100);
    applyAgentIslandEvent(state, { sessionId: 'completed', title: 'Completed' }, doneEvent(), 1_200);
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Generating'), 1_300);

    const display = buildAgentIslandDisplayState(state, 1_400);

    expect(display.currentSessionId).toBe('ask');
    expect(display.pillSnapshot).toMatchObject({
      priorityId: 'ask',
      priorityStatus: 'needs-interaction',
      runningSessionCount: 1,
      pendingInteractionCount: 1,
      unreadCompletedCount: 2,
      sessionCount: 4,
    });
    expect(display.shadowVisible).toBe(true);
    expect(display.sessions.map((session) => session.sessionId)).toEqual([
      'error',
      'ask',
      'completed',
      'running',
    ]);
  });

  it('keeps visible-session completion compact without creating unread attention', () => {
    const state = createAgentIslandState();
    setAgentIslandVisibleSession(state, 'done', 1_900);
    setAgentIslandAppFocused(state, true, 1_950);

    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);

    const display = buildAgentIslandDisplayState(state, 2_100);

    expect(display.visible).toBe(true);
    expect(display.mode).toBe('compact');
    expect(display.smartSuppressed).toBe(false);
    expect(display.shadowVisible).toBe(false);
    expect(display.currentSessionId).toBe('done');
    expect(display.pillSnapshot.deferredRevealCount).toBe(0);
    expect(display.pillSnapshot.unreadCompletedCount).toBe(0);
  });

  it('localizes completion placeholder activity text', () => {
    const state = createAgentIslandState();
    setAgentIslandStrings(state, {
      ...DEFAULT_AGENT_ISLAND_STRINGS,
      done: '完成',
    });

    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);

    const display = buildAgentIslandDisplayState(state, 2_100);

    expect(display.sessions[0]?.activityLines.at(-1)?.text).toBe('完成');
  });

  it('does not reveal or retain a silenced scheduler completion', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, statusEvent(true, 'Running'), 1_000);

    applyAgentIslandEvent(
      state,
      { sessionId: 'done', title: 'Done' },
      doneEvent(),
      2_000,
      { suppressCompletionAttention: true },
    );

    const display = buildAgentIslandDisplayState(state, 2_100);

    expect(display.mode).toBe('compact');
    expect(display.displayPolicy).toBe('closed');
    expect(display.currentSessionId).toBeNull();
    expect(display.totalCount).toBe(0);
    expect(display.pillSnapshot.unreadCompletedCount).toBe(0);
  });

  it('does not reveal a silenced status Done event', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, statusEvent(true, 'Running'), 1_000);

    applyAgentIslandEvent(
      state,
      { sessionId: 'done', title: 'Done' },
      statusEvent(false, 'Done'),
      2_000,
      { suppressCompletionAttention: true },
    );

    const display = buildAgentIslandDisplayState(state, 2_100);

    expect(display.displayPolicy).toBe('closed');
    expect(display.totalCount).toBe(0);
  });

  it('does not resurrect visible-session completion after the main window leaves the foreground', () => {
    const state = createAgentIslandState();
    setAgentIslandVisibleSession(state, 'done', 1_900);
    setAgentIslandAppFocused(state, true, 2_000);
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_100);

    setAgentIslandAppFocused(state, false, 2_500);
    const display = buildAgentIslandDisplayState(state, 2_600);

    expect(display.mode).toBe('compact');
    expect(display.displayPolicy).toBe('transient');
    expect(display.smartSuppressed).toBe(false);
    expect(display.shadowVisible).toBe(false);
    expect(display.pillSnapshot.deferredRevealCount).toBe(0);
    expect(display.pillSnapshot.unreadCompletedCount).toBe(0);
  });

  it('expands on hover for a visible-session completion without adding unread attention', () => {
    const state = createAgentIslandState();
    setAgentIslandVisibleSession(state, 'done', 1_900);
    setAgentIslandAppFocused(state, true, 1_950);
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);

    setAgentIslandHovered(state, true, 2_100);
    const display = buildAgentIslandDisplayState(state, 2_650);

    expect(display.mode).toBe('expanded');
    expect(display.notchStatus).toBe('expanded');
    expect(display.displayPolicy).toBe('manualExpanded');
    expect(display.displaySurface).toBe('sessionList');
    expect(display.layoutMode).toBe('normal');
    expect(display.pillSnapshot.unreadCompletedCount).toBe(0);
  });

  it('mirrors the app attention dot for completed sessions', () => {
    const state = createAgentIslandState();
    setAgentIslandVisibleSession(state, 'done', 1_900);
    setAgentIslandAppFocused(state, true, 1_950);
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);
    expect(buildAgentIslandDisplayState(state, 2_100).pillSnapshot.unreadCompletedCount).toBe(0);

    expect(markAgentIslandSessionAttention(state, 'done')).toBe(true);
    const unreadDisplay = buildAgentIslandDisplayState(state, 2_150);
    expect(unreadDisplay.pillSnapshot.unreadCompletedCount).toBe(1);
    expect(unreadDisplay.sessions[0]).toMatchObject({
      sessionId: 'done',
      attention: true,
    });

    expect(acknowledgeAgentIslandSessionRead(state, 'done', 8_000)).toBe('cleared');
    const clearedDisplay = buildAgentIslandDisplayState(state, 8_100);
    expect(clearedDisplay.pillSnapshot.unreadCompletedCount).toBe(0);
    expect(clearedDisplay.currentSessionId).toBeNull();
  });

  it('still expands a different session completion while the visible session is focused', () => {
    const state = createAgentIslandState();
    setAgentIslandVisibleSession(state, 'visible', 1_000);
    setAgentIslandAppFocused(state, true, 1_000);

    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 1_100);

    const display = buildAgentIslandDisplayState(state, 1_150);

    expect(display.mode).toBe('expanded');
    expect(display.displayPolicy).toBe('transient');
    expect(display.displaySurface).toBe('completionCard');
    expect(display.smartSuppressed).toBe(false);
    expect(display.currentSessionId).toBe('done');
  });

  it('queues completion reveals instead of letting a newer completion replace the active card', () => {
    const state = createAgentIslandState();

    applyAgentIslandEvent(state, { sessionId: 'first', title: 'First' }, doneEvent(), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'second', title: 'Second' }, doneEvent(), 1_100);

    const firstDisplay = buildAgentIslandDisplayState(state, 1_200);
    expect(firstDisplay.mode).toBe('expanded');
    expect(firstDisplay.displayPolicy).toBe('transient');
    expect(firstDisplay.currentSessionId).toBe('first');
    expect(firstDisplay.displaySurface).toBe('completionCard');
    expect(firstDisplay.sessions.map((session) => session.sessionId)).toEqual(['first']);
    expect(firstDisplay.pillSnapshot.deferredRevealCount).toBe(1);

    const stillFirstDisplay = buildAgentIslandDisplayState(state, 6_100);
    expect(stillFirstDisplay.mode).toBe('expanded');
    expect(stillFirstDisplay.displayPolicy).toBe('transient');
    expect(stillFirstDisplay.currentSessionId).toBe('first');

    const secondDisplay = buildAgentIslandDisplayState(state, 13_100);
    expect(secondDisplay.mode).toBe('expanded');
    expect(secondDisplay.displayPolicy).toBe('transient');
    expect(secondDisplay.currentSessionId).toBe('second');
    expect(secondDisplay.displaySurface).toBe('completionCard');
    expect(secondDisplay.sessions.map((session) => session.sessionId)).toEqual(['second']);
    expect(secondDisplay.pillSnapshot.unreadCompletedCount).toBe(2);
  });

  it('keeps blocking interaction cards ahead of queued completion reveals', () => {
    const state = createAgentIslandState();

    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_100);

    const blocked = buildAgentIslandDisplayState(state, 1_200);
    expect(blocked.mode).toBe('expanded');
    expect(blocked.displayPolicy).toBe('blocking');
    expect(blocked.displaySurface).toBe('interactionCard');
    expect(blocked.currentSessionId).toBe('ask');
    expect(blocked.sessions.map((session) => session.sessionId)).toEqual(['ask', 'done']);
    expect(blocked.pillSnapshot.deferredRevealCount).toBe(1);

    expect(dismissAgentIslandActiveReveal(state, 2_300)).toBe(true);
    const collapsed = buildAgentIslandDisplayState(state, 2_350);
    expect(collapsed.mode).toBe('compact');
    expect(collapsed.displayPolicy).toBe('blocking');

    applyAgentIslandInteractionDismissed(state, 'ask', 'r1', 2_400);
    const resumed = buildAgentIslandDisplayState(state, 2_450);
    expect(resumed.mode).toBe('expanded');
    expect(resumed.displayPolicy).toBe('transient');
    expect(resumed.currentSessionId).toBe('done');
  });

  it('resumes queued completion reveals after a dismissed interaction becomes hidden in the visible session', () => {
    const state = createAgentIslandState();

    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, askUserQuestionRequest('r1'), 1_100);

    const blocked = buildAgentIslandDisplayState(state, 1_200);
    expect(blocked.mode).toBe('expanded');
    expect(blocked.displayPolicy).toBe('blocking');
    expect(blocked.displaySurface).toBe('interactionCard');
    expect(blocked.currentSessionId).toBe('ask');

    expect(dismissAgentIslandActiveReveal(state, 2_300)).toBe(true);
    const collapsed = buildAgentIslandDisplayState(state, 2_350);
    expect(collapsed.mode).toBe('compact');
    expect(collapsed.displayPolicy).toBe('blocking');

    setAgentIslandAppFocused(state, true, 2_400);
    setAgentIslandVisibleSession(state, 'ask', 2_400);

    const stillWaiting = buildAgentIslandDisplayState(state, 2_450);
    expect(stillWaiting.mode).toBe('compact');
    expect(stillWaiting.displayPolicy).toBe('blocking');
    expect(stillWaiting.currentSessionId).toBe('ask');

    const resumed = buildAgentIslandDisplayState(state, 2_400 + AGENT_ISLAND_COMPLETION_DWELL_MS + 100);
    expect(resumed.mode).toBe('expanded');
    expect(resumed.displayPolicy).toBe('transient');
    expect(resumed.displaySurface).toBe('completionCard');
    expect(resumed.currentSessionId).toBe('done');
  });

  it('keeps interaction reminders on their card when the pointer hovers the expanded panel', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_000);

    const reminder = buildAgentIslandDisplayState(state, 1_100);
    expect(reminder.mode).toBe('expanded');
    expect(reminder.displayPolicy).toBe('blocking');
    expect(reminder.displaySurface).toBe('interactionCard');

    setAgentIslandPointerZones(state, { menuBar: false, panel: true }, 1_150);
    const hovered = buildAgentIslandDisplayState(state, 1_800);

    expect(hovered.mode).toBe('expanded');
    expect(hovered.displayPolicy).toBe('blocking');
    expect(hovered.displaySurface).toBe('interactionCard');
    expect(hovered.currentSessionId).toBe('ask');
  });

  it('keeps visible-session ask-user prompts compact and smart-suppressed', () => {
    const state = createAgentIslandState();
    setAgentIslandVisibleSession(state, 'ask', 900);
    setAgentIslandAppFocused(state, true, 950);

    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, askUserQuestionRequest('r1'), 1_000);

    const display = buildAgentIslandDisplayState(state, 1_100);
    expect(display.mode).toBe('compact');
    expect(display.displayPolicy).toBe('blocking');
    expect(display.displaySurface).toBe('collapsed');
    expect(display.smartSuppressed).toBe(true);
    expect(display.currentSessionId).toBe('ask');
    expect(display.sessions[0]).toMatchObject({
      sessionId: 'ask',
      phase: 'needs-interaction',
      attention: true,
    });
  });

  it.each([
    ['ask_user_question', askUserQuestionRequest('r1')],
    ['plan_review', { kind: 'plan_review', requestId: 'r1', plan: '1. Ship feature' }],
    ['input_handoff', { kind: 'input_handoff', requestId: 'r1', detail: 'Sign in' }],
  ] as const)('keeps %s waiting after a successful done instead of completing', (kind, request) => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, request, 1_100);
    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, doneEvent(), 1_200);

    const display = buildAgentIslandDisplayState(state, 1_300);
    expect(display.sessions[0]).toMatchObject({
      sessionId: 'ask',
      phase: 'needs-interaction',
      interactionKind: kind,
    });
    expect(display.pillSnapshot.pendingInteractionCount).toBe(1);
  });

  it('still completes the island on done when only a permission card was pending', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_100);
    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, doneEvent(), 1_200);

    const display = buildAgentIslandDisplayState(state, 1_300);
    expect(display.sessions[0]).toMatchObject({
      sessionId: 'ask',
      phase: 'completed',
    });
    expect(display.pillSnapshot.pendingInteractionCount).toBe(0);
  });

  it('expands visible-session permission prompts so users can approve in the island', () => {
    const state = createAgentIslandState();
    setAgentIslandVisibleSession(state, 'ask', 900);
    setAgentIslandAppFocused(state, true, 950);

    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_000);

    const display = buildAgentIslandDisplayState(state, 1_100);
    expect(display.mode).toBe('expanded');
    expect(display.displayPolicy).toBe('blocking');
    expect(display.displaySurface).toBe('interactionCard');
    expect(display.smartSuppressed).toBe(false);
    expect(display.currentSessionId).toBe('ask');
    expect(display.sessions[0]).toMatchObject({
      sessionId: 'ask',
      phase: 'needs-interaction',
      permissionAction: {
        requestId: 'r1',
        canAllowForSession: false,
      },
    });
  });

  it('keeps pending interactions expanded until the request is dismissed', () => {
    const state = createAgentIslandState();

    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_000);

    const display = buildAgentIslandDisplayState(state, 20_000);

    expect(display.mode).toBe('expanded');
    expect(display.displayPolicy).toBe('blocking');
    expect(display.displaySurface).toBe('interactionCard');
    expect(display.currentSessionId).toBe('ask');
  });

  it('protects interaction reminders briefly before outside click can collapse them', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_000);
    expect(buildAgentIslandDisplayState(state, 1_100).mode).toBe('expanded');

    expect(dismissAgentIslandActiveReveal(state, 1_200)).toBe(false);
    const protectedDisplay = buildAgentIslandDisplayState(state, 1_250);
    expect(protectedDisplay.mode).toBe('expanded');
    expect(protectedDisplay.displaySurface).toBe('interactionCard');

    expect(dismissAgentIslandActiveReveal(state, 1_399)).toBe(false);
    expect(dismissAgentIslandActiveReveal(state, 1_400)).toBe(true);
    const display = buildAgentIslandDisplayState(state, 1_401);

    expect(display.mode).toBe('compact');
    expect(display.displayPolicy).toBe('blocking');
    expect(display.displaySurface).toBe('collapsed');
    expect(display.currentSessionId).toBe('ask');
    expect(display.pillSnapshot.pendingInteractionCount).toBe(1);
    expect(display.sessions[0]).toMatchObject({
      sessionId: 'ask',
      phase: 'needs-interaction',
      attention: true,
    });
  });

  it('refreshes outside-click protection when an interaction replaces an expanded completion card', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 1_000);

    const completion = buildAgentIslandDisplayState(state, 1_100);
    expect(completion.mode).toBe('expanded');
    expect(completion.displayPolicy).toBe('transient');
    expect(completion.displaySurface).toBe('completionCard');
    expect(completion.currentSessionId).toBe('done');

    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 2_200);
    const interaction = buildAgentIslandDisplayState(state, 2_250);
    expect(interaction.mode).toBe('expanded');
    expect(interaction.displayPolicy).toBe('blocking');
    expect(interaction.displaySurface).toBe('interactionCard');
    expect(interaction.currentSessionId).toBe('ask');

    expect(dismissAgentIslandActiveReveal(state, 2_300)).toBe(false);
    const protectedDisplay = buildAgentIslandDisplayState(state, 2_350);
    expect(protectedDisplay.mode).toBe('expanded');
    expect(protectedDisplay.displaySurface).toBe('interactionCard');
    expect(protectedDisplay.currentSessionId).toBe('ask');

    expect(dismissAgentIslandActiveReveal(state, 3_300)).toBe(true);
    const dismissed = buildAgentIslandDisplayState(state, 3_350);
    expect(dismissed.mode).toBe('compact');
    expect(dismissed.displayPolicy).toBe('blocking');
    expect(dismissed.currentSessionId).toBe('ask');
  });

  it('keeps a manually collapsed permission card stable when another permission queues behind it', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_000);
    buildAgentIslandDisplayState(state, 1_100);
    expect(dismissAgentIslandActiveReveal(state, 2_200)).toBe(true);
    expect(buildAgentIslandDisplayState(state, 2_250).mode).toBe('compact');

    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r2'), 2_300);
    const display = buildAgentIslandDisplayState(state, 2_400);

    expect(display.mode).toBe('compact');
    expect(display.displayPolicy).toBe('blocking');
    expect(display.displaySurface).toBe('collapsed');
    expect(display.currentSessionId).toBe('ask');
    expect(display.sessions[0]?.permissionAction).toMatchObject({ requestId: 'r1' });
  });

  it('keeps a manually collapsed pending interaction collapsed across running updates', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_000);
    buildAgentIslandDisplayState(state, 1_100);
    expect(dismissAgentIslandActiveReveal(state, 2_200)).toBe(true);

    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, statusEvent(true, 'Working'), 2_300);
    let display = buildAgentIslandDisplayState(state, 2_350);

    expect(display.mode).toBe('compact');
    expect(display.displayPolicy).toBe('blocking');
    expect(display.displaySurface).toBe('collapsed');
    expect(display.currentSessionId).toBe('ask');

    applyAgentIslandEvent(
      state,
      { sessionId: 'ask', title: 'Ask' },
      {
        type: 'tool_use',
        source: 'codex',
        data: { toolUseId: 'tool-1', toolName: 'exec', input: { command: 'pnpm test' } },
      },
      2_400,
    );
    display = buildAgentIslandDisplayState(state, 2_450);

    expect(display.mode).toBe('compact');
    expect(display.displayPolicy).toBe('blocking');
    expect(display.displaySurface).toBe('collapsed');
    expect(display.currentSessionId).toBe('ask');
  });

  it.each([
    { request: permissionRequest('toolu_claude_123'), name: 'Bash', input: { command: 'pnpm test' } },
    { request: askUserQuestionRequest('toolu_claude_123'), name: 'AskUserQuestion', input: { questions: [{ question: 'Continue?', header: 'Question' }] } },
    { request: { kind: 'plan_review', requestId: 'toolu_claude_123', plan: '1. Ship feature' } as const, name: 'ExitPlanMode', input: { plan: '1. Ship feature' } },
  ])('keeps $request.kind awaiting across either Claude Code tool_use ordering until settled', ({ request, name, input }) => {
    for (const requestFirst of [true, false]) {
      const state = createAgentIslandState();
      const meta = { sessionId: 'ask', title: 'Ask', agentKind: 'claude-code' };
      const toolUse: AgentEvent = {
        type: 'tool_use',
        source: 'claude-code',
        data: { id: request.requestId, name, input },
      };
      if (requestFirst) {
        applyAgentIslandInteractionRequest(state, meta, request, 1_000);
        applyAgentIslandEvent(state, meta, toolUse, 1_100);
      } else {
        applyAgentIslandEvent(state, meta, toolUse, 1_000);
        applyAgentIslandInteractionRequest(state, meta, request, 1_100);
      }

      const phoneStatus = () => {
        const activity = toSessionActivity(buildAllSessionActivitySnapshots(state)[0]);
        return resolveMobileSessionRightStatus({
          livePhase: activity.phase,
          liveAttention: activity.attention,
          pendingInteractionCount: 0,
          running: true,
          scheduleUnreadCount: 0,
        });
      };
      expect(buildAllSessionActivitySnapshots(state)[0]).toMatchObject({
        phase: 'needs-interaction',
        interactionKind: request.kind,
      });
      expect(phoneStatus()).toBe('awaiting');

      if (requestFirst) {
        applyAgentIslandInteractionDismissed(state, meta.sessionId, request.requestId, 1_200);
      } else {
        applyAgentIslandEvent(state, meta, {
          type: 'tool_result',
          source: 'claude-code',
          data: { toolUseIds: [request.requestId] },
        }, 1_200);
      }
      expect(buildAllSessionActivitySnapshots(state)[0].phase).toBe('running');
      expect(phoneStatus()).toBe('running');
    }
  });

  it('dismisses only the visible interaction card when multiple sessions are pending', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(state, { sessionId: 'older', title: 'Older' }, permissionRequest('r1'), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'newer', title: 'Newer' }, permissionRequest('r2'), 1_100);

    const firstDisplay = buildAgentIslandDisplayState(state, 1_200);
    expect(firstDisplay.mode).toBe('expanded');
    expect(firstDisplay.currentSessionId).toBe('newer');

    expect(dismissAgentIslandActiveReveal(state, 2_300)).toBe(true);
    const collapsed = buildAgentIslandDisplayState(state, 2_350);
    expect(collapsed.mode).toBe('compact');
    expect(collapsed.pillSnapshot.pendingInteractionCount).toBe(2);

    expect(dismissAgentIslandActiveReveal(state, 2_360)).toBe(false);
    expect(buildAgentIslandDisplayState(state, 2_370).mode).toBe('compact');

    applyAgentIslandInteractionDismissed(state, 'newer', 'r2', 2_400);
    const restoredOlder = buildAgentIslandDisplayState(state, 2_450);

    expect(restoredOlder.mode).toBe('expanded');
    expect(restoredOlder.displayPolicy).toBe('blocking');
    expect(restoredOlder.displaySurface).toBe('interactionCard');
    expect(restoredOlder.currentSessionId).toBe('older');
  });

  it('keeps a muted pending task out of the blocking-card arbitration so outside clicks still dismiss the visible card', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(state, { sessionId: 'visible', title: 'Visible' }, permissionRequest('r1'), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'muted', title: 'Muted' }, permissionRequest('r2'), 1_100);
    setAgentIslandSessionDisplaySuppressed(state, 'muted', true);

    const display = buildAgentIslandDisplayState(state, 1_200);
    expect(display.mode).toBe('expanded');
    expect(display.displaySurface).toBe('interactionCard');
    expect(display.currentSessionId).toBe('visible');

    expect(dismissAgentIslandActiveReveal(state, 2_300)).toBe(true);
    expect(buildAgentIslandDisplayState(state, 2_350).mode).toBe('compact');
    expect(dismissAgentIslandActiveReveal(state, 2_360)).toBe(false);

    expect(setAgentIslandSessionDisplaySuppressed(state, 'muted', false)).toBe(true);
    const unmuted = buildAgentIslandDisplayState(state, 2_400);
    expect(unmuted.mode).toBe('expanded');
    expect(unmuted.currentSessionId).toBe('muted');
  });

  it('keeps completion reminders on their card when the pointer hovers the expanded panel', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Working'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);

    const reminder = buildAgentIslandDisplayState(state, 2_100);
    expect(reminder.mode).toBe('expanded');
    expect(reminder.displayPolicy).toBe('transient');
    expect(reminder.displaySurface).toBe('completionCard');
    expect(reminder.sessions.map((session) => session.sessionId)).toEqual(['done']);

    setAgentIslandPointerZones(state, { menuBar: false, panel: true }, 2_150);
    const hovered = buildAgentIslandDisplayState(state, 2_800);

    expect(hovered.mode).toBe('expanded');
    expect(hovered.displayPolicy).toBe('transient');
    expect(hovered.displaySurface).toBe('completionCard');
    expect(hovered.sessions.map((session) => session.sessionId)).toEqual(['done']);
  });

  it('does not arm hover expansion while a completion reminder is visible', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);

    setAgentIslandHovered(state, true, 2_100);
    const hovered = buildAgentIslandDisplayState(state, 2_800);

    expect(hovered.mode).toBe('expanded');
    expect(hovered.displayPolicy).toBe('transient');
    expect(hovered.displaySurface).toBe('completionCard');
    expect(getNextAgentIslandTimerAt(state, 2_800)).not.toBe(2_600);
  });

  it('auto-hides an already expanded interaction once the user views its session', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, askUserQuestionRequest('r1'), 1_000);
    expect(buildAgentIslandDisplayState(state, 1_100).mode).toBe('expanded');

    setAgentIslandAppFocused(state, true, 1_200);
    setAgentIslandVisibleSession(state, 'ask', 1_200);
    const suppressed = buildAgentIslandDisplayState(state, 1_300);
    expect(suppressed.mode).toBe('compact');
    expect(suppressed.displayPolicy).toBe('blocking');
    expect(suppressed.smartSuppressed).toBe(true);
    expect(suppressed.totalCount).toBe(1);
    expect(getNextAgentIslandTimerAt(state, 1_300)).toBe(1_200 + AGENT_ISLAND_COMPLETION_DWELL_MS);

    const hidden = buildAgentIslandDisplayState(state, 1_200 + AGENT_ISLAND_COMPLETION_DWELL_MS + 1);
    expect(hidden.displayPolicy).toBe('closed');
    expect(hidden.totalCount).toBe(0);
  });

  it('restores a hidden pending interaction when the user leaves the session before answering', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, askUserQuestionRequest('r1'), 1_000);
    setAgentIslandAppFocused(state, true, 1_200);
    setAgentIslandVisibleSession(state, 'ask', 1_200);
    expect(buildAgentIslandDisplayState(state, 1_200 + AGENT_ISLAND_COMPLETION_DWELL_MS + 1).totalCount).toBe(0);

    setAgentIslandVisibleSession(state, null, 7_000);
    const restored = buildAgentIslandDisplayState(state, 7_100);
    expect(restored.mode).toBe('expanded');
    expect(restored.displayPolicy).toBe('blocking');
    expect(restored.displaySurface).toBe('interactionCard');
    expect(restored.currentSessionId).toBe('ask');
  });

  it('waits for hover intent before expanding', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Running'), 1_000);

    setAgentIslandHovered(state, true, 1_050);

    expect(buildAgentIslandDisplayState(state, 1_400).mode).toBe('compact');
    expect(buildAgentIslandDisplayState(state, 1_400).shadowVisible).toBe(true);
    expect(buildAgentIslandDisplayState(state, 1_560).mode).toBe('expanded');
    expect(buildAgentIslandDisplayState(state, 1_560).shadowVisible).toBe(true);
  });

  it('expands immediately when the compact island is clicked', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Running'), 1_000);

    expect(requestAgentIslandManualExpand(state)).toBe(true);

    const display = buildAgentIslandDisplayState(state, 1_051);
    expect(display.mode).toBe('expanded');
    expect(display.notchStatus).toBe('expanded');
    expect(display.displayPolicy).toBe('manualExpanded');
    expect(display.displaySurface).toBe('sessionList');
  });

  it('collapses immediately when the compact island position is clicked while expanded', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Running'), 1_000);
    expect(requestAgentIslandManualExpand(state)).toBe(true);
    expect(buildAgentIslandDisplayState(state, 1_051).mode).toBe('expanded');

    expect(requestAgentIslandManualCollapse(state, 1_100)).toBe(true);

    const display = buildAgentIslandDisplayState(state, 1_101);
    expect(display.mode).toBe('compact');
    expect(display.notchStatus).toBe('peek');
    expect(display.displayPolicy).toBe('peek');
    expect(display.displaySurface).toBe('collapsed');
  });

  it('does not immediately re-expand from hover after a compact-position collapse', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Running'), 1_000);
    setAgentIslandHovered(state, true, 1_050);
    expect(requestAgentIslandManualExpand(state)).toBe(true);
    expect(buildAgentIslandDisplayState(state, 1_100).mode).toBe('expanded');

    setAgentIslandPointerZones(state, { menuBar: true, panel: false }, 1_100);
    expect(requestAgentIslandManualCollapse(state, 1_110)).toBe(true);
    setAgentIslandPointerZones(state, { menuBar: true, panel: false }, 1_120);

    expect(buildAgentIslandDisplayState(state, 1_200).mode).toBe('compact');
    expect(buildAgentIslandDisplayState(state, 2_000).mode).toBe('compact');

    setAgentIslandHovered(state, false, 2_100);
    setAgentIslandHovered(state, true, 2_500);
    expect(buildAgentIslandDisplayState(state, 3_100).mode).toBe('expanded');
  });

  it('does not collapse from a compact-position click while the island is being dragged', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Running'), 1_000);
    expect(requestAgentIslandManualExpand(state)).toBe(true);
    expect(setAgentIslandLayoutDragActive(state, true)).toBe(true);

    expect(requestAgentIslandManualCollapse(state, 1_200)).toBe(false);
    expect(buildAgentIslandDisplayState(state, 1_201).mode).toBe('expanded');
  });

  it('does not expand from pending hover while the island is being dragged', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Running'), 1_000);
    setAgentIslandHovered(state, true, 1_050);
    expect(setAgentIslandLayoutDragActive(state, true)).toBe(true);

    const display = buildAgentIslandDisplayState(state, 1_800);

    expect(display.mode).toBe('compact');
    expect(display.displaySurface).toBe('collapsed');
  });

  it('does not collapse an expanded island while the island is being dragged', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Running'), 1_000);
    setAgentIslandHovered(state, true, 1_050);
    expect(buildAgentIslandDisplayState(state, 1_560).mode).toBe('expanded');

    expect(setAgentIslandLayoutDragActive(state, true)).toBe(true);
    setAgentIslandHovered(state, false, 1_570);
    const display = buildAgentIslandDisplayState(state, 2_000);

    expect(display.mode).toBe('expanded');
    expect(display.displaySurface).toBe('sessionList');
  });

  it('defers mouse-leave collapse briefly after hover expansion', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Running'), 1_000);
    setAgentIslandHovered(state, true, 1_050);
    expect(buildAgentIslandDisplayState(state, 1_560).mode).toBe('expanded');

    setAgentIslandHovered(state, false, 1_570);

    expect(buildAgentIslandDisplayState(state, 1_640).mode).toBe('expanded');
    expect(buildAgentIslandDisplayState(state, 1_740).mode).toBe('expanded');
    expect(buildAgentIslandDisplayState(state, 2_560).mode).toBe('compact');
  });

  it('collapses a manual session list only after the clicked session becomes visible', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'a', title: 'A', agentKind: 'codex' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'b', title: 'B', agentKind: 'codex' }, statusEvent(true, 'Running'), 1_100);
    setAgentIslandHovered(state, true, 1_200);
    expect(buildAgentIslandDisplayState(state, 1_800).displaySurface).toBe('sessionList');

    expect(requestAgentIslandSessionFocus(state, 'b', 1_850)).toBe(true);
    expect(buildAgentIslandDisplayState(state, 1_900).displaySurface).toBe('sessionList');

    expect(setAgentIslandVisibleSession(state, 'a', 1_950)).toBe(true);
    expect(buildAgentIslandDisplayState(state, 2_000).displaySurface).toBe('sessionList');

    expect(setAgentIslandVisibleSession(state, 'b', 2_050)).toBe(true);
    const collapsed = buildAgentIslandDisplayState(state, 2_100);
    expect(collapsed.mode).toBe('compact');
    expect(collapsed.displaySurface).toBe('collapsed');
    expect(collapsed.currentSessionId).toBe('b');
  });

  it('collapses a manual session list when the clicked split-pane session is already visible', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'a', title: 'A', agentKind: 'codex' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'b', title: 'B', agentKind: 'codex' }, statusEvent(true, 'Running'), 1_100);
    setAgentIslandVisibleSession(state, ['a', 'b'], 1_150);
    setAgentIslandHovered(state, true, 1_200);
    expect(buildAgentIslandDisplayState(state, 1_800).displaySurface).toBe('sessionList');

    expect(requestAgentIslandSessionFocus(state, 'b', 1_850)).toBe(true);

    const collapsed = buildAgentIslandDisplayState(state, 1_900);
    expect(collapsed.mode).toBe('compact');
    expect(collapsed.displaySurface).toBe('collapsed');
    expect(getNextAgentIslandTimerAt(state, 1_900)).toBeNull();
  });

  it.each([false, true])('collapses a completion immediately without extending the background-window ack grace (manual: %s)', (manual) => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done' }, doneEvent(), 1_000);
    if (manual) requestAgentIslandManualExpand(state);
    expect(buildAgentIslandDisplayState(state, 1_100).mode).toBe('expanded');
    requestAgentIslandSessionFocus(state, 'done', 1_200);
    expect(buildAgentIslandDisplayState(state, 1_201).mode).toBe('compact');
    expect(state.sessions.get('done')?.unread).toBe(true);
    expect(isAgentIslandPendingFocusAck(state, 'done', 1_250)).toBe(true);

    expect(buildAgentIslandDisplayState(state, 3_200).mode).toBe('compact');
    expect(isAgentIslandPendingFocusAck(state, 'done', 3_200)).toBe(false);
    setAgentIslandAppFocused(state, true, 3_250);
    setAgentIslandVisibleSession(state, 'done', 3_300);
    acknowledgeAgentIslandSessionRead(state, 'done', 3_300);
    expect(buildAgentIslandDisplayState(state, 3_350).mode).toBe('compact');
  });

  it('keeps a clicked manual completion list collapsed and unread when navigation never arrives', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'first' }, doneEvent(), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'second' }, doneEvent(), 1_050);
    requestAgentIslandManualExpand(state);
    expect(buildAgentIslandDisplayState(state, 1_100).displaySurface).toBe('sessionList');
    setAgentIslandPointerZones(state, { menuBar: false, panel: true }, 1_110);

    requestAgentIslandSessionFocus(state, 'second', 1_120);
    expect(buildAgentIslandDisplayState(state, 1_121).mode).toBe('compact');
    setAgentIslandPointerZones(state, { menuBar: true, panel: false }, 1_130);
    for (const now of [2_000, 10_000, 62_000]) {
      const display = buildAgentIslandDisplayState(state, now);
      expect(display.mode).toBe('compact');
      expect(display.pillSnapshot.unreadCompletedCount).toBe(2);
    }
    expect(state.pendingFocusSessionId).toBeNull();
  });

  it.each(['manual', 'new-error'] as const)('does not close a newer %s surface on a late completion navigation', (surface) => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done' }, doneEvent(), 1_000);
    buildAgentIslandDisplayState(state, 1_100);
    requestAgentIslandSessionFocus(state, 'done', 1_200);
    expect(buildAgentIslandDisplayState(state, 1_201).mode).toBe('compact');

    if (surface === 'manual') {
      requestAgentIslandManualExpand(state);
    } else {
      applyAgentIslandEvent(state, { sessionId: 'done' }, statusEvent(true, 'Running'), 2_000);
      applyAgentIslandEvent(state, { sessionId: 'done' }, terminalErrorEvent('new failure'), 2_100);
    }
    expect(buildAgentIslandDisplayState(state, 2_200).mode).toBe('expanded');
    setAgentIslandVisibleSession(state, 'done', 3_200);
    expect(buildAgentIslandDisplayState(state, 3_201).mode).toBe('expanded');
    expect(state.pendingFocusSessionId).toBeNull();
  });

  it('keeps the newest click when an earlier navigation finishes late', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'a' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'b' }, statusEvent(true, 'Running'), 1_000);
    requestAgentIslandManualExpand(state);
    requestAgentIslandSessionFocus(state, 'a', 1_200);
    requestAgentIslandSessionFocus(state, 'b', 1_300);
    buildAgentIslandDisplayState(state, 3_200);

    setAgentIslandVisibleSession(state, 'a', 3_250);
    expect(buildAgentIslandDisplayState(state, 3_250).mode).toBe('expanded');
    setAgentIslandVisibleSession(state, 'b', 3_300);
    expect(buildAgentIslandDisplayState(state, 3_350).mode).toBe('compact');
  });

  it.each([false, true])('expires abandoned navigation before an ordinary visit (timer ran: %s)', (timerRan) => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'a' }, statusEvent(true, 'Running'), 1_000);
    requestAgentIslandManualExpand(state);
    buildAgentIslandDisplayState(state, 1_100);
    requestAgentIslandSessionFocus(state, 'a', 1_200);
    buildAgentIslandDisplayState(state, 3_200);

    expect(isAgentIslandPendingFocusAck(state, 'a', 3_200)).toBe(false);
    expect(getNextAgentIslandTimerAt(state, 3_200)).toBe(61_200);
    if (timerRan) buildAgentIslandDisplayState(state, 61_200);
    setAgentIslandAppFocused(state, true, 61_200);
    setAgentIslandVisibleSession(state, 'a', 61_200);

    expect(buildAgentIslandDisplayState(state, 61_200).mode).toBe('expanded');
    expect(state.pendingFocusSessionId).toBeNull();
    expect(state.pendingFocusUntil).toBeNull();
    expect(getNextAgentIslandTimerAt(state, 61_200)).toBeNull();
  });

  it('dismisses the first permission approval card after the clicked session becomes visible', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask', agentKind: 'codex' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask', agentKind: 'codex' }, permissionRequest('r1'), 1_100);
    const initial = buildAgentIslandDisplayState(state, 1_150);
    expect(initial.mode).toBe('expanded');
    expect(initial.displaySurface).toBe('interactionCard');
    expect(initial.sessions[0]?.permissionAction).toMatchObject({ requestId: 'r1' });

    expect(requestAgentIslandSessionFocus(state, 'ask', 1_200)).toBe(true);
    expect(setAgentIslandVisibleSession(state, 'ask', 1_250)).toBe(true);

    const collapsed = buildAgentIslandDisplayState(state, 1_300);
    expect(collapsed.mode).toBe('compact');
    expect(collapsed.displaySurface).toBe('collapsed');
    expect(collapsed.currentSessionId).toBe('ask');
    expect(collapsed.sessions[0]?.permissionAction).toMatchObject({ requestId: 'r1' });
  });

  it('dismisses the first permission approval card when the clicked session is already visible', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask', agentKind: 'codex' }, statusEvent(true, 'Running'), 1_000);
    setAgentIslandAppFocused(state, true, 1_050);
    setAgentIslandVisibleSession(state, 'ask', 1_075);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask', agentKind: 'codex' }, permissionRequest('r1'), 1_100);
    const initial = buildAgentIslandDisplayState(state, 1_150);
    expect(initial.mode).toBe('expanded');
    expect(initial.displaySurface).toBe('interactionCard');
    expect(initial.sessions[0]?.permissionAction).toMatchObject({ requestId: 'r1' });

    expect(requestAgentIslandSessionFocus(state, 'ask', 1_200)).toBe(true);

    const collapsed = buildAgentIslandDisplayState(state, 1_250);
    expect(collapsed.mode).toBe('compact');
    expect(collapsed.displaySurface).toBe('collapsed');
    expect(collapsed.currentSessionId).toBe('ask');
    expect(collapsed.sessions[0]?.permissionAction).toMatchObject({ requestId: 'r1' });
  });

  it('reports hover and collapse deadlines as display timers', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Running'), 1_000);

    setAgentIslandHovered(state, true, 1_050);

    expect(getNextAgentIslandTimerAt(state, 1_060)).toBe(1_550);
  });

  it('defers transient completion removal while the pointer is hovering the island', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);
    setAgentIslandHovered(state, true, 2_500);

    const display = buildAgentIslandDisplayState(state, 20_000);

    expect(display.visible).toBe(true);
    expect(display.currentSessionId).toBe('done');
    expect(display.mode).toBe('compact');
    expect(display.displayPolicy).toBe('transient');
    expect(display.pillSnapshot.unreadCompletedCount).toBe(1);
  });

  it('keeps unread completion visible after dwell until it is manually viewed', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);

    const display = buildAgentIslandDisplayState(state, 20_000);

    expect(display.visible).toBe(true);
    expect(display.currentSessionId).toBe('done');
    expect(display.totalCount).toBe(1);
    expect(display.mode).toBe('compact');
    expect(display.shadowVisible).toBe(false);
    expect(display.pillSnapshot.unreadCompletedCount).toBe(1);
  });

  it('keeps completion reveal expanded long enough to read before compacting', () => {
    const state = createAgentIslandState();
    applyAgentIslandUserPrompt(state, { sessionId: 'done', title: 'Done' }, 'draw an image', 1_000);
    applyAgentIslandEvent(state, { sessionId: 'done' }, finalTextEvent('图片已经生成好了，可以查看结果。'), 1_200);
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);

    const stillExpanded = buildAgentIslandDisplayState(state, 8_500);
    expect(stillExpanded.mode).toBe('expanded');
    expect(stillExpanded.displaySurface).toBe('completionCard');

    const compactUnread = buildAgentIslandDisplayState(state, 14_200);
    expect(compactUnread.mode).toBe('compact');
    expect(compactUnread.pillSnapshot.unreadCompletedCount).toBe(1);
  });

  it('keeps unread completion ahead of running activity after reveal dwell expires', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Generating'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);
    expect(buildAgentIslandDisplayState(state, 2_100).currentSessionId).toBe('done');

    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Still running'), 3_000);
    const stillCompletion = buildAgentIslandDisplayState(state, 8_000);
    expect(stillCompletion.mode).toBe('expanded');
    expect(stillCompletion.displaySurface).toBe('completionCard');
    expect(stillCompletion.currentSessionId).toBe('done');
    expect(stillCompletion.sessions.map((session) => session.sessionId)).toEqual(['done']);
    expect(stillCompletion.pillSnapshot.runningSessionCount).toBe(1);

    const display = buildAgentIslandDisplayState(state, 14_200);

    expect(display.mode).toBe('compact');
    expect(display.currentSessionId).toBe('done');
    expect(display.sessions.map((session) => session.sessionId)).toEqual(['done', 'running']);
    expect(display.pillSnapshot.unreadCompletedCount).toBe(1);
  });

  it('keeps active completion reveal through a newly started task', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);
    expect(buildAgentIslandDisplayState(state, 2_100).currentSessionId).toBe('done');

    applyAgentIslandUserPrompt(state, { sessionId: 'new', title: 'New task' }, 'start another task', 2_300);
    const stillCompletion = buildAgentIslandDisplayState(state, 3_000);

    expect(stillCompletion.mode).toBe('expanded');
    expect(stillCompletion.displaySurface).toBe('completionCard');
    expect(stillCompletion.currentSessionId).toBe('done');
    expect(stillCompletion.sessions.map((session) => session.sessionId)).toEqual(['done']);
    expect(stillCompletion.pillSnapshot.runningSessionCount).toBe(1);
  });

  it('shows running sessions only for manual hover expansion, not completion auto expansion', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Working'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);

    const autoExpanded = buildAgentIslandDisplayState(state, 2_100);
    expect(autoExpanded.mode).toBe('expanded');
    expect(autoExpanded.displayPolicy).toBe('transient');
    expect(autoExpanded.displaySurface).toBe('completionCard');
    expect(autoExpanded.sessions.map((session) => session.sessionId)).toEqual(['done']);
    expect(autoExpanded.pillSnapshot.runningSessionCount).toBe(1);

    setAgentIslandHovered(state, true, 14_100);
    const manualExpanded = buildAgentIslandDisplayState(state, 14_700);
    expect(manualExpanded.mode).toBe('expanded');
    expect(manualExpanded.displayPolicy).toBe('manualExpanded');
    expect(manualExpanded.displaySurface).toBe('sessionList');
    expect(manualExpanded.sessions.map((session) => session.sessionId)).toEqual(['done', 'running']);
  });

  it.each(['completed', 'error'] as const)('keeps an old unread %s out of a new completion reveal but in the manual list', (phase) => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'old' }, phase === 'completed' ? doneEvent() : terminalErrorEvent('Failed'), 1_000);
    expect(buildAgentIslandDisplayState(state, 1_100).currentSessionId).toBe('old');
    expect(buildAgentIslandDisplayState(state, 20_000).mode).toBe('compact');

    applyAgentIslandEvent(state, { sessionId: 'new' }, doneEvent(), 21_000);
    const automatic = buildAgentIslandDisplayState(state, 21_100);

    expect(automatic.mode).toBe('expanded');
    expect(automatic.displayPolicy).toBe('transient');
    expect(automatic.displaySurface).toBe('completionCard');
    expect(automatic.currentSessionId).toBe('new');
    expect(automatic.sessions.map((session) => session.sessionId)).toEqual(['new']);
    expect(automatic.totalCount).toBe(1);
    expect(state.sessions.get('old')?.unread).toBe(true);
    expect(buildAllSessionActivitySnapshots(state).map((session) => session.sessionId)).toEqual(['old', 'new']);

    requestAgentIslandManualExpand(state);
    const manual = buildAgentIslandDisplayState(state, 21_200);
    expect(manual.displaySurface).toBe('sessionList');
    expect(manual.sessions.map((session) => session.sessionId).sort()).toEqual(['new', 'old']);
  });

  it('orders completed sessions first in the expanded session list', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Generating'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);
    applyAgentIslandEvent(state, { sessionId: 'running', title: 'Running' }, statusEvent(true, 'Still running'), 3_000);

    setAgentIslandHovered(state, true, 14_100);
    const display = buildAgentIslandDisplayState(state, 14_700);

    expect(display.mode).toBe('expanded');
    expect(display.displaySurface).toBe('sessionList');
    expect(display.currentSessionId).toBe('done');
    expect(display.sessions.map((session) => session.sessionId)).toEqual(['done', 'running']);
    expect(display.pillSnapshot.unreadCompletedCount).toBe(1);
  });

  it('promotes completed sessions while preserving same-phase expanded order', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'a', title: 'A' }, statusEvent(true, 'First'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'b', title: 'B' }, statusEvent(true, 'Second'), 1_100);
    setAgentIslandHovered(state, true, 1_200);

    const expanded = buildAgentIslandDisplayState(state, 1_800);
    expect(expanded.mode).toBe('expanded');
    expect(expanded.sessions.map((session) => session.sessionId)).toEqual(['b', 'a']);

    applyAgentIslandEvent(state, { sessionId: 'a', title: 'A' }, doneEvent(), 1_900);
    const completedPromoted = buildAgentIslandDisplayState(state, 2_000);

    expect(completedPromoted.mode).toBe('expanded');
    expect(completedPromoted.sessions.map((session) => session.sessionId)).toEqual(['a', 'b']);
    expect(completedPromoted.currentSessionId).toBe('a');
  });

  it('freezes session order while the island is expanded and resumes sorting after collapse', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'a', title: 'A' }, statusEvent(true, 'First'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'b', title: 'B' }, statusEvent(true, 'Second'), 1_100);
    setAgentIslandHovered(state, true, 1_200);

    const expanded = buildAgentIslandDisplayState(state, 1_800);
    expect(expanded.mode).toBe('expanded');
    expect(expanded.sessions.map((session) => session.sessionId)).toEqual(['b', 'a']);

    applyAgentIslandUserPrompt(state, { sessionId: 'a', title: 'A' }, 'Now latest', 1_900);
    const stillExpanded = buildAgentIslandDisplayState(state, 2_000);
    expect(stillExpanded.mode).toBe('expanded');
    expect(stillExpanded.sessions.map((session) => session.sessionId)).toEqual(['b', 'a']);
    expect(stillExpanded.currentSessionId).toBe('b');

    setAgentIslandHovered(state, false, 2_010);
    expect(buildAgentIslandDisplayState(state, 2_200).mode).toBe('expanded');

    const collapsed = buildAgentIslandDisplayState(state, 2_850);
    expect(collapsed.mode).toBe('compact');
    expect(collapsed.sessions.map((session) => session.sessionId)).toEqual(['a', 'b']);
    expect(collapsed.currentSessionId).toBe('a');
  });

  it('keeps unread completion after hover preview and mouse leave', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);
    setAgentIslandHovered(state, true, 2_100);
    expect(buildAgentIslandDisplayState(state, 2_650).mode).toBe('expanded');
    setAgentIslandHovered(state, false, 2_700);

    const display = buildAgentIslandDisplayState(state, 20_000);

    expect(display.visible).toBe(true);
    expect(display.currentSessionId).toBe('done');
    expect(display.totalCount).toBe(1);
    expect(display.mode).toBe('compact');
    expect(display.pillSnapshot.unreadCompletedCount).toBe(1);
  });

  it('removes completed sessions only after app attention is cleared', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);

    expect(acknowledgeAgentIslandSessionRead(state, 'done', 2_500)).toBe('cleared');
    const display = buildAgentIslandDisplayState(state, 20_000);

    expect(display.visible).toBe(true);
    expect(display.currentSessionId).toBeNull();
    expect(display.totalCount).toBe(0);
    expect(display.pillSnapshot.unreadCompletedCount).toBe(0);
  });

  it('protects active completion reveal briefly before outside click can collapse it', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);
    expect(buildAgentIslandDisplayState(state, 2_100).mode).toBe('expanded');

    expect(dismissAgentIslandActiveReveal(state, 2_200)).toBe(false);
    const protectedDisplay = buildAgentIslandDisplayState(state, 2_250);
    expect(protectedDisplay.mode).toBe('expanded');
    expect(protectedDisplay.displaySurface).toBe('completionCard');

    expect(dismissAgentIslandActiveReveal(state, 2_399)).toBe(false);
    expect(dismissAgentIslandActiveReveal(state, 2_400)).toBe(true);
    const display = buildAgentIslandDisplayState(state, 2_401);

    expect(display.mode).toBe('compact');
    expect(display.displayPolicy).toBe('transient');
    expect(display.currentSessionId).toBe('done');
    expect(display.pillSnapshot.unreadCompletedCount).toBe(1);
  });

  it('protects the active completion before outside click advances to the queued reminder', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'first', title: 'First' }, doneEvent(), 2_000);
    applyAgentIslandEvent(state, { sessionId: 'second', title: 'Second' }, doneEvent(), 2_100);
    expect(buildAgentIslandDisplayState(state, 2_200).currentSessionId).toBe('first');

    expect(dismissAgentIslandActiveReveal(state, 2_250)).toBe(false);
    const protectedDisplay = buildAgentIslandDisplayState(state, 2_300);
    expect(protectedDisplay.mode).toBe('expanded');
    expect(protectedDisplay.displaySurface).toBe('completionCard');

    expect(dismissAgentIslandActiveReveal(state, 3_300)).toBe(true);
    const display = buildAgentIslandDisplayState(state, 3_350);

    expect(display.mode).toBe('expanded');
    expect(display.displayPolicy).toBe('transient');
    expect(display.displaySurface).toBe('completionCard');
    expect(display.sessions.map((session) => session.sessionId)).toEqual(['second']);
    expect(display.pillSnapshot.unreadCompletedCount).toBe(2);
  });

  it.each(['completed', 'error'] as const)('keeps queued reminders after opening the current %s card', (phase) => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'first' }, phase === 'completed' ? doneEvent() : terminalErrorEvent('Failed'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'second' }, doneEvent(), 1_050);
    expect(buildAgentIslandDisplayState(state, 1_100).sessions.map((session) => session.sessionId)).toEqual(['first']);

    requestAgentIslandSessionFocus(state, 'first', 1_200);
    if (phase === 'error') setAgentIslandVisibleSession(state, 'first', 1_250);
    const next = buildAgentIslandDisplayState(state, 1_300);
    expect(next.displaySurface).toBe('completionCard');
    expect(next.sessions.map((session) => session.sessionId)).toEqual(['second']);
    expect(state.sessions.get('first')?.unread).toBe(true);

    setAgentIslandVisibleSession(state, 'first', 1_400);
    expect(buildAgentIslandDisplayState(state, 1_450).sessions.map((session) => session.sessionId)).toEqual(['second']);
    expect(buildAgentIslandDisplayState(state, 20_000).mode).toBe('compact');
  });

  it('collapses hover-expanded unread completion lists without clearing automatic reveals', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);
    setAgentIslandHovered(state, true, 20_000);
    buildAgentIslandDisplayState(state, 20_600);

    expect(dismissAgentIslandActiveReveal(state, 20_700)).toBe(true);
    const protectedDisplay = buildAgentIslandDisplayState(state, 20_800);
    expect(protectedDisplay.mode).toBe('expanded');

    const display = buildAgentIslandDisplayState(state, 21_700);

    expect(display.mode).toBe('compact');
    expect(display.displayPolicy).toBe('transient');
    expect(display.currentSessionId).toBe('done');
    expect(display.pillSnapshot.unreadCompletedCount).toBe(1);
  });

  it('returns to running when the last pending interaction is dismissed', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_100);
    applyAgentIslandInteractionDismissed(state, 'ask', 'r1', 1_200);

    const display = buildAgentIslandDisplayState(state, 1_300);

    expect(display.currentSessionId).toBe('ask');
    expect(display.sessions[0]?.phase).toBe('running');
  });

  it('keeps a pending permission when the matching tool_use arrives', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_100);

    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, toolUseEvent('r1'), 1_200);
    const display = buildAgentIslandDisplayState(state, 1_250);

    expect(display.pillSnapshot.pendingInteractionCount).toBe(1);
    expect(display.sessions[0]).toMatchObject({
      phase: 'needs-interaction',
      interactionKind: 'permission',
      permissionAction: { requestId: 'r1' },
    });
  });

  it('clears a pending permission when the matching tool result arrives', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_100);

    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, toolResultEvent('r1'), 1_200);
    const display = buildAgentIslandDisplayState(state, 1_250);

    expect(display.pillSnapshot.pendingInteractionCount).toBe(0);
    expect(display.sessions[0]).toMatchObject({
      phase: 'running',
      interactionKind: undefined,
      permissionAction: null,
    });
  });

  it('keeps both pending permissions when a queued matching tool_use arrives', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_100);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r2'), 1_200);

    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, toolUseEvent('r2'), 1_300);
    const display = buildAgentIslandDisplayState(state, 1_350);

    expect(display.sessions[0]).toMatchObject({
      phase: 'needs-interaction',
      interactionKind: 'permission',
      permissionAction: {
        requestId: 'r1',
      },
    });
    applyAgentIslandInteractionDismissed(state, 'ask', 'r1', 1_400);
    expect(buildAgentIslandDisplayState(state, 1_450).sessions[0]).toMatchObject({
      phase: 'needs-interaction',
      permissionAction: { requestId: 'r2' },
    });
  });

  it('keeps the first pending permission action until it is dismissed', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_100);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r2'), 1_200);

    expect(buildAgentIslandDisplayState(state, 1_250).sessions[0]?.permissionAction).toMatchObject({
      requestId: 'r1',
    });

    applyAgentIslandInteractionDismissed(state, 'ask', 'r1', 1_300);
    const display = buildAgentIslandDisplayState(state, 1_350);

    expect(display.sessions[0]).toMatchObject({
      phase: 'needs-interaction',
      interactionKind: 'permission',
      permissionAction: {
        requestId: 'r2',
      },
    });
  });

  it('restores the queued permission detail when the first permission is dismissed', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, {
      ...permissionRequest('r1'),
      input: { command: 'pnpm test' },
    }, 1_100);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, {
      ...permissionRequest('r2'),
      input: { command: 'pnpm lint' },
    }, 1_200);

    expect(buildAgentIslandDisplayState(state, 1_250).sessions[0]?.detail).toBe('$ pnpm test · 运行测试');

    applyAgentIslandInteractionDismissed(state, 'ask', 'r1', 1_300);
    const display = buildAgentIslandDisplayState(state, 1_350);

    expect(display.sessions[0]).toMatchObject({
      permissionAction: { requestId: 'r2' },
      detail: '$ pnpm lint · 代码检查',
    });
  });

  it('keeps the current permission detail when its tool_use arrives', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, {
      ...permissionRequest('r1'),
      input: { command: 'pnpm test' },
    }, 1_100);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, {
      ...permissionRequest('r2'),
      input: { command: 'pnpm lint' },
    }, 1_200);

    applyAgentIslandEvent(state, { sessionId: 'ask', title: 'Ask' }, toolUseEvent('r1'), 1_300);
    const display = buildAgentIslandDisplayState(state, 1_350);

    expect(display.sessions[0]).toMatchObject({
      permissionAction: { requestId: 'r1' },
      detail: '$ pnpm test · 运行测试',
    });
  });

  it('shows Codex tool-side permission questions in the permission detail', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, {
      kind: 'permission',
      requestId: 'r1',
      toolName: 'mcp:third_party:block_contacts',
      input: {
        itemId: 'mcp-call-1',
        questions: [
          { id: 'confirm', header: 'Confirm', question: 'Continue?' },
          { id: 'scope', header: 'Scope', question: 'Apply to all contacts?' },
        ],
      },
    }, 1_000);

    const display = buildAgentIslandDisplayState(state, 1_100);

    expect(display.sessions[0]?.detail).toBe('Continue? (+1)');
  });

  it.each([
    { questions: [{ question: 'Continue?' }] },
    { description: 'Clean the build output before packaging. '.repeat(5) },
  ])('always shows the command first on the permission card', (extra) => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, {
      ...permissionRequest('r1'),
      input: { command: 'rm -rf dist', ...extra },
    }, 1_000);
    const session = buildAgentIslandDisplayState(state, 1_100).sessions[0];
    expect(session?.permissionAction).toMatchObject({ requestId: 'r1' });
    expect(session?.detail).toMatch(/^\$ rm -rf dist/);
    expect(session?.compactDetail).toMatch(/^\$ rm -rf dist/);
  });

  it('keeps the current permission action when an older pending permission is dismissed', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 1_000);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r2'), 1_100);

    applyAgentIslandInteractionDismissed(state, 'ask', 'r1', 1_200);
    const display = buildAgentIslandDisplayState(state, 1_250);

    expect(display.sessions[0]).toMatchObject({
      phase: 'needs-interaction',
      interactionKind: 'permission',
      permissionAction: {
        requestId: 'r2',
      },
    });
  });
});

describe('Agent Island error read semantics (已读以 App 内真实展示为准)', () => {
  it('keeps an unread error entry even when the session is visible and app focused (smart suppress must not eat unread)', () => {
    const state = createAgentIslandState();
    setAgentIslandVisibleSession(state, 'err', 1_900);
    setAgentIslandAppFocused(state, true, 1_950);
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, statusEvent(true, 'Running'), 1_980);

    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, terminalErrorEvent('boom'), 2_000);

    const display = buildAgentIslandDisplayState(state, 2_000 + 60_000);
    expect(display.totalCount).toBe(1);
    expect(display.sessions[0]).toMatchObject({ sessionId: 'err', phase: 'error', attention: true });
  });

  it('ignores passive read acks for unread error sessions but honors explicit acks', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, terminalErrorEvent('boom'), 2_000);

    expect(acknowledgeAgentIslandSessionRead(state, 'err', 20_000, { source: 'passive' })).toBe('error-immune');
    let display = buildAgentIslandDisplayState(state, 21_000);
    expect(display.totalCount).toBe(1);
    expect(display.sessions[0]?.attention).toBe(true);

    expect(acknowledgeAgentIslandSessionRead(state, 'err', 22_000)).toBe('cleared');
    display = buildAgentIslandDisplayState(state, 23_000);
    expect(display.totalCount).toBe(0);
  });

  it('still lets passive acks clear unread completed sessions (unchanged behavior)', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);

    expect(acknowledgeAgentIslandSessionRead(state, 'done', 20_000, { source: 'passive' })).toBe('cleared');
    const display = buildAgentIslandDisplayState(state, 21_000);
    expect(display.totalCount).toBe(0);
  });

  it('keeps a prior unread error immune to passive ack after a new running turn starts', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, terminalErrorEvent('boom'), 2_000);
    applyAgentIslandUserPrompt(state, { sessionId: 'err', title: 'Err' }, 'retry', 3_000);

    expect(state.remoteUnreadTerminals.get('err')).toMatchObject({ phase: 'error' });
    expect(acknowledgeAgentIslandSessionRead(state, 'err', 3_100, { source: 'passive' })).toBe('error-immune');
    expect(state.remoteUnreadTerminals.get('err')).toMatchObject({ phase: 'error' });
    expect(state.sessions.get('err')?.phase).toBe('running');
    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'err', phase: 'running' }),
    ]);

    expect(acknowledgeAgentIslandSessionRead(state, 'err', 3_200, { source: 'explicit' })).toBe('cleared');
    expect(state.remoteUnreadTerminals.has('err')).toBe(false);
    expect(state.sessions.get('err')?.unread).toBe(false);
  });

  it('reads requested sidebar flags and retained unread terminals without inspecting chat previews', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'earlier' }, doneEvent(), 2_000);
    applyAgentIslandEvent(state, { sessionId: 'expired-err' }, terminalErrorEvent('failure'), 2_000);
    buildAgentIslandDisplayState(state, 2_000 + AGENT_ISLAND_COMPLETED_RETENTION_MS + 1);
    applyAgentIslandUserPrompt(state, { sessionId: 'live' }, 'prompt', 3_000);
    Object.defineProperty(state.sessions.get('live')!, 'messagePreview', { get() { throw new Error('preview read'); } });
    expect(readSessionActivityFlags(state, ['live', 'earlier', 'expired-err', 'absent'])).toEqual(new Map([
      ['live', { phase: 'running', attention: false }], ['earlier', { phase: 'completed', attention: true }],
    ]));
  });

  it('keeps an unexpired ledger-only unread error through a fresh running turn and App badge mirror', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, terminalErrorEvent('boom'), 2_000);
    applyAgentIslandUserPrompt(state, { sessionId: 'err', title: 'Err' }, 'retry', 2_500);
    applyAgentIslandInteractionRequest(state, { sessionId: 'err', title: 'Err' }, permissionRequest('p1'), 2_600);
    closeAgentIslandSessionPreservingUnread(state, 'err', 2_700);
    expect(state.sessions.has('err')).toBe(false);
    expect(state.remoteUnreadTerminals.get('err')).toMatchObject({ phase: 'error' });

    applyAgentIslandUserPrompt(state, { sessionId: 'err', title: 'Err' }, 'retry', 2_800);
    expect(markAgentIslandSessionAttention(state, 'err')).toBe(true);
    expect(state.sessions.get('err')?.phase).toBe('running');
    expect(state.sessions.get('err')?.unread).toBe(true);
    expect(state.remoteUnreadTerminals.get('err')).toMatchObject({ phase: 'error' });
    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'err', phase: 'running' }),
    ]);
    expect(acknowledgeAgentIslandSessionRead(state, 'err', 2_900, { source: 'passive' })).toBe('error-immune');
    expect(state.remoteUnreadTerminals.get('err')).toMatchObject({ phase: 'error' });

    expect(acknowledgeAgentIslandSessionRead(state, 'err', 3_000, { source: 'explicit' })).toBe('cleared');
    expect(state.remoteUnreadTerminals.has('err')).toBe(false);
    expect(state.sessions.get('err')?.unread).toBe(false);
  });

  it('disposes only the clicked error card; replayed marks cannot revive it, a new failure still alerts', () => {
    const state = createAgentIslandState();
    const lane = { sessionId: 'lane', title: 'Cindy开发' };
    applyAgentIslandEvent(state, lane, terminalErrorEvent('400 invalid_request_error'), 2_000);
    applyAgentIslandEvent(state, { sessionId: 'other-err', title: 'Other' }, terminalErrorEvent('boom'), 2_100);
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_200);
    applyAgentIslandInteractionRequest(state, { sessionId: 'ask', title: 'Ask' }, permissionRequest('r1'), 2_300);

    expect(acknowledgeAgentIslandSessionRead(state, 'lane', 3_000, { source: 'explicit' })).toBe('cleared');
    expect(state.sessions.has('lane')).toBe(false);
    expect(state.remoteUnreadTerminals.has('lane')).toBe(false);
    expect(acknowledgeAgentIslandSessionRead(state, 'lane', 3_100, { source: 'explicit' })).toBe('not-found');
    expect(markAgentIslandSessionAttention(state, 'lane')).toBe(false);
    const afterAck = buildAgentIslandDisplayState(state, 3_200).sessions.map((session) => session.sessionId);
    expect(afterAck).not.toContain('lane');
    expect(afterAck).toEqual(expect.arrayContaining(['other-err', 'done', 'ask']));
    expect(state.sessions.get('other-err')).toMatchObject({ phase: 'error', unread: true });
    expect(state.sessions.get('ask')?.pendingInteractionIds.has('r1')).toBe(true);

    applyAgentIslandUserPrompt(state, lane, 'try again', 4_000);
    applyAgentIslandEvent(state, lane, terminalErrorEvent('400 again'), 5_000);
    expect(state.sessions.get('lane')).toMatchObject({ phase: 'error', unread: true });
    expect(buildAgentIslandDisplayState(state, 5_100).sessions.map((session) => session.sessionId)).toContain('lane');
  });

  it('preserves error unread when a pending interaction is dismissed after the terminal error', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(state, { sessionId: 'err', title: 'Err' }, permissionRequest('r1'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, terminalErrorEvent('boom'), 2_000);

    applyAgentIslandInteractionDismissed(state, 'err', 'r1', 2_100);

    const during = buildAgentIslandDisplayState(state, 2_000 + 11_000);
    expect(during.mode).toBe('expanded');

    const display = buildAgentIslandDisplayState(state, 2_000 + 60_000);
    expect(display.totalCount).toBe(1);
    expect(display.sessions[0]).toMatchObject({ sessionId: 'err', phase: 'error', attention: true });
  });

  it('ignores a delayed repeated setup dismissal after completion attention is recorded', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(
      state,
      { sessionId: 'done', title: 'Done' },
      { kind: 'plugin_setup', requestId: 'setup-1', detail: '连接账号' },
      1_000,
    );
    applyAgentIslandInteractionDismissed(state, 'done', 'setup-1', 1_500);
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Done' }, doneEvent(), 2_000);
    expect(buildAgentIslandDisplayState(state, 2_100).sessions[0]).toMatchObject({
      phase: 'completed',
      attention: true,
    });

    applyAgentIslandInteractionDismissed(state, 'done', 'setup-1', 2_200);
    expect(buildAgentIslandDisplayState(state, 2_300).sessions[0]).toMatchObject({
      phase: 'completed',
      attention: true,
    });
  });

  it('returns a finished task to its unread result when its leftover setup card times out', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'done', title: 'Done' };
    const card = { kind: 'plugin_setup', requestId: 'setup-1', detail: '连接账号' } as const;
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandInteractionRequest(state, meta, card, 1_100);
    applyAgentIslandEvent(state, meta, doneEvent(), 2_000);

    applyAgentIslandInteractionRequest(state, meta, card, 600_000);
    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'done', phase: 'needs-interaction' }),
    ]);
    applyAgentIslandInteractionDismissed(state, 'done', 'setup-1', 600_001);

    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'done', phase: 'completed', attention: true }),
    ]);
    expect(acknowledgeAgentIslandSessionRead(state, 'done', 600_100, {
      expectedCompletionToken: getAgentIslandCompletionToken(state, 'done'),
    })).toBe('cleared');
    expect(buildAllSessionActivitySnapshots(state)).toEqual([]);
  });

  it('does not leave a read or unknown task running after a card without a turn closes', () => {
    const state = createAgentIslandState();
    const card = { kind: 'plugin_setup', requestId: 'setup-1', detail: '连接账号' } as const;
    applyAgentIslandEvent(state, { sessionId: 'read' }, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandEvent(state, { sessionId: 'read' }, doneEvent(), 2_000);
    acknowledgeAgentIslandSessionRead(state, 'read', 2_100);
    for (const sessionId of ['read', 'unknown']) {
      applyAgentIslandInteractionRequest(state, { sessionId }, card, 3_000);
      applyAgentIslandInteractionDismissed(state, sessionId, 'setup-1', 3_001);
    }
    expect(buildAllSessionActivitySnapshots(state)).toEqual([]);
  });

  it('keeps the same completion token when a leftover card closes', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'done', title: 'Done' };
    const card = { kind: 'plugin_setup', requestId: 'setup-1', detail: '连接账号' } as const;
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandEvent(state, meta, doneEvent(), 2_000);
    const shown = getAgentIslandCompletionToken(state, 'done');
    applyAgentIslandInteractionRequest(state, meta, card, 3_000);
    applyAgentIslandInteractionDismissed(state, 'done', 'setup-1', 3_001);
    expect(getAgentIslandCompletionToken(state, 'done')).toBe(shown);
    expect(acknowledgeAgentIslandSessionRead(state, 'done', 3_100, { expectedCompletionToken: shown })).toBe('cleared');
  });

  it('still restores the unread result when a status update ends the turn while the card is open', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'done', title: 'Done' };
    const card = { kind: 'plugin_setup', requestId: 'setup-1', detail: '连接账号' } as const;
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandEvent(state, meta, doneEvent(), 2_000);
    applyAgentIslandInteractionRequest(state, meta, card, 3_000);
    applyAgentIslandEvent(state, meta, statusEvent(false, 'Done'), 3_100);
    applyAgentIslandInteractionDismissed(state, 'done', 'setup-1', 3_200);
    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'done', phase: 'completed', attention: true }),
    ]);
  });

  it('does not leave a retained read task waiting for input after its card closes', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'kept', title: 'Kept' };
    const card = { kind: 'plugin_setup', requestId: 'setup-1', detail: '连接账号' } as const;
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Running'), 1_000);
    applyAgentIslandEvent(state, meta, doneEvent(), 2_000);
    acknowledgeAgentIslandSessionRead(state, 'kept', 2_100);
    setAgentIslandSessionBackgroundWork(state, meta, true, 2_200);
    applyAgentIslandInteractionRequest(state, meta, card, 3_000);
    applyAgentIslandInteractionDismissed(state, 'kept', 'setup-1', 3_001);
    expect(buildAllSessionActivitySnapshots(state)).not.toContainEqual(
      expect.objectContaining({ sessionId: 'kept', phase: 'needs-interaction' }),
    );
  });

  it('keeps a task running when a turn starts while its card is still open', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'live' };
    applyAgentIslandInteractionRequest(state, meta, { kind: 'plugin_setup', requestId: 'setup-1', detail: '连接账号' }, 1_000);
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Running'), 1_100);
    applyAgentIslandInteractionDismissed(state, 'live', 'setup-1', 1_200);
    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'live', phase: 'running' }),
    ]);
  });

  it('keeps a failed turn in error through its accounting status Done and done events', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, statusEvent(true, 'Running'), 1_900);
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, terminalErrorEvent('upstream unreachable'), 2_000);
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, statusEvent(false, 'Done'), 2_001);
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, doneEvent(), 2_002);

    const display = buildAgentIslandDisplayState(state, 2_100);
    expect(display.sessions[0]).toMatchObject({
      sessionId: 'err',
      phase: 'error',
      attention: true,
      detail: 'upstream unreachable',
    });
  });

  it('keeps an unplanned remote daemon close in error when its paired done arrives', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(
      state,
      { sessionId: 'remote', title: 'Remote' },
      terminalErrorEvent('[REMOTE_DAEMON_CLOSED] ...', REMOTE_DAEMON_CLOSED_REASON),
      2_000,
    );
    applyAgentIslandEvent(state, { sessionId: 'remote', title: 'Remote' }, doneEvent(), 2_001);

    expect(buildAgentIslandDisplayState(state, 2_100).sessions[0]).toMatchObject({
      sessionId: 'remote',
      phase: 'error',
      attention: true,
    });
  });

  it('converges to completed when a paired done follows a planned remote daemon close', () => {
    const state = createAgentIslandState();
    setAgentIslandVisibleSession(state, 'up', 1_900);
    setAgentIslandAppFocused(state, true, 1_950);
    applyAgentIslandEvent(
      state,
      { sessionId: 'up', title: 'Upgrade' },
      terminalErrorEvent('[REMOTE_DAEMON_CLOSED] ...', REMOTE_DAEMON_CLOSED_REASON),
      2_000,
      { allowCompletionAfterTerminalError: true },
    );
    applyAgentIslandEvent(state, { sessionId: 'up', title: 'Upgrade' }, doneEvent(), 2_001);

    const display = buildAgentIslandDisplayState(state, 2_100);
    expect(display.sessions[0]?.phase).toBe('completed');

    expect(acknowledgeAgentIslandSessionRead(state, 'up', 2_200, { source: 'passive' })).toBe('cleared');
    expect(buildAgentIslandDisplayState(state, 2_300).totalCount).toBe(0);
  });

  it('keeps the error transient reveal open for the extended error dwell (12s, not the generic 5s)', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, terminalErrorEvent('boom'), 2_000);

    const during = buildAgentIslandDisplayState(state, 2_000 + 11_000);
    expect(during.mode).toBe('expanded');

    const after = buildAgentIslandDisplayState(state, 2_000 + 13_000);
    expect(after.mode).toBe('compact');
    expect(after.totalCount).toBe(1);
  });
});

describe('Agent Island 终态驻留 TTL(完成最多保留一天,报错沿用短 TTL)', () => {
  it('preserves silent completion policy in the unread ledger after expiry and clears it on the next turn', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'silent', title: 'Schedule' };
    applyAgentIslandEvent(state, meta, doneEvent(), 2_000);
    applyAgentIslandUserPrompt(state, meta, 'Scheduled check', 3_000);
    applyAgentIslandEvent(state, meta, doneEvent(), 4_000, { suppressCompletionAttention: true, preserveCompletionAttention: true });
    const afterExpiryAt = 4_000 + AGENT_ISLAND_COMPLETED_RETENTION_MS + 1_000;
    buildAgentIslandDisplayState(state, afterExpiryAt);
    expect(state.sessions.has('silent')).toBe(false);
    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'silent', phase: 'completed', attention: true, completionNotification: 'silent' }),
    ]);
    applyAgentIslandUserPrompt(state, meta, 'Manual follow-up', afterExpiryAt + 1);
    expect(buildAllSessionActivitySnapshots(state)[0].completionNotification).toBeUndefined();
    applyAgentIslandEvent(state, meta, doneEvent(), afterExpiryAt + 2);
    expect(buildAllSessionActivitySnapshots(state)[0]).toMatchObject({ phase: 'completed', attention: true });
    expect(buildAllSessionActivitySnapshots(state)[0].completionNotification).toBeUndefined();
  });

  it('unread completed 条目在一天内仍然可见', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Schedule' }, doneEvent(), 2_000);

    const beforeExpiry = buildAgentIslandDisplayState(state, 2_000 + AGENT_ISLAND_COMPLETED_RETENTION_MS - 1_000);
    expect(beforeExpiry.totalCount).toBe(1);
    expect(beforeExpiry.sessions[0]).toMatchObject({ sessionId: 'done', phase: 'completed' });
    const afterDwell = 2_000 + AGENT_ISLAND_COMPLETION_REVEAL_DWELL_MS + 1;
    expect(getNextAgentIslandTimerAt(state, afterDwell)).toBe(2_000 + AGENT_ISLAND_COMPLETED_RETENTION_MS);
  });

  it('已读完成条目也会排到一天后的截止刷新,不会靠后续事件才消失', () => {
    const state = createAgentIslandState();
    setAgentIslandVisibleSession(state, 'done', 1_900);
    setAgentIslandAppFocused(state, true, 1_950);
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Schedule' }, doneEvent(), 2_000);

    const afterDwell = 2_000 + AGENT_ISLAND_COMPLETION_DWELL_MS + 1;
    expect(getNextAgentIslandTimerAt(state, afterDwell)).toBe(2_000 + AGENT_ISLAND_COMPLETED_RETENTION_MS);
  });

  it('unread completed 超过一天后离开岛面,独立账本仍在,远程快照继续带 attention', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Schedule' }, doneEvent(), 2_000);

    const afterExpiryAt = 2_000 + AGENT_ISLAND_COMPLETED_RETENTION_MS + 1_000;
    const afterExpiry = buildAgentIslandDisplayState(state, afterExpiryAt);
    expect(afterExpiry.totalCount).toBe(0);
    expect(state.sessions.has('done')).toBe(false);
    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'done', phase: 'completed', attention: true, activityLines: [] }),
    ]);
    expect(acknowledgeAgentIslandSessionRead(state, 'done', afterExpiryAt, { source: 'passive' })).toBe('cleared');
    expect(buildAllSessionActivitySnapshots(state)).toEqual([]);
  });

  it('完成后的迟到活动事件不会把保留期往后顺延', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Schedule' }, doneEvent(), 2_000);
    applyAgentIslandEvent(
      state,
      { sessionId: 'done', title: 'Schedule' },
      { type: 'text', source: 'codex', data: { text: 'late tail' } } as AgentEvent,
      2_000 + 60 * 60 * 1_000,
    );

    const afterExpiryAt = 2_000 + AGENT_ISLAND_COMPLETED_RETENTION_MS + 1_000;
    expect(buildAgentIslandDisplayState(state, afterExpiryAt).totalCount).toBe(0);
    expect(state.sessions.has('done')).toBe(false);
  });

  it('unread error 超过 TTL 后同时离开岛面与未读账本,不再继续挂红', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, terminalErrorEvent('boom'), 2_000);

    const afterExpiryAt = 2_000 + AGENT_ISLAND_UNREAD_TRANSIENT_TTL_MS + 1_000;
    const afterExpiry = buildAgentIslandDisplayState(state, afterExpiryAt);
    expect(afterExpiry.totalCount).toBe(0);
    expect(state.sessions.has('err')).toBe(false);
    expect(state.remoteUnreadTerminals.has('err')).toBe(false);
    expect(acknowledgeAgentIslandSessionRead(state, 'err', afterExpiryAt, { source: 'passive' })).toBe('not-found');
    expect(buildAllSessionActivitySnapshots(state)).toEqual([]);
  });

  it('TTL 过期后悬停展开也不应复活 unread completed 条目(preserveExpiredTransient 不绕过 TTL)', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Schedule' }, doneEvent(), 2_000);

    const afterExpiry = 2_000 + AGENT_ISLAND_COMPLETED_RETENTION_MS + 5_000;
    setAgentIslandHovered(state, true, afterExpiry);

    const display = buildAgentIslandDisplayState(state, afterExpiry);
    expect(display.totalCount).toBe(0);
    expect(state.sessions.has('done')).toBe(false);
    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'done', phase: 'completed', attention: true, activityLines: [] }),
    ]);
  });

  it('TTL 过期后悬停展开也不应复活 unread error 条目', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, terminalErrorEvent('boom'), 2_000);

    const afterExpiry = 2_000 + AGENT_ISLAND_UNREAD_TRANSIENT_TTL_MS + 5_000;
    setAgentIslandHovered(state, true, afterExpiry);

    const display = buildAgentIslandDisplayState(state, afterExpiry);
    expect(display.totalCount).toBe(0);
    expect(state.sessions.has('err')).toBe(false);
    expect(state.remoteUnreadTerminals.has('err')).toBe(false);
    expect(buildAllSessionActivitySnapshots(state)).toEqual([]);
  });

  it('TTL prune 后再 process-close 不得清掉独立未读账本', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'done', title: 'Schedule' }, doneEvent(), 2_000);
    const afterExpiryAt = 2_000 + AGENT_ISLAND_COMPLETED_RETENTION_MS + 1_000;
    buildAgentIslandDisplayState(state, afterExpiryAt);
    expect(state.sessions.has('done')).toBe(false);

    closeAgentIslandSessionPreservingUnread(state, 'done', afterExpiryAt + 10);

    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'done', phase: 'completed', attention: true, activityLines: [] }),
    ]);
  });

  it('未过期的 ledger-only error 保留未读并安排 4 小时到期清理', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, terminalErrorEvent('boom'), 2_000);
    applyAgentIslandUserPrompt(state, { sessionId: 'err', title: 'Err' }, 'retry', 2_500);
    applyAgentIslandInteractionRequest(state, { sessionId: 'err', title: 'Err' }, permissionRequest('p1'), 2_600);
    closeAgentIslandSessionPreservingUnread(state, 'err', 2_700);
    expect(state.sessions.has('err')).toBe(false);
    expect(acknowledgeAgentIslandSessionRead(state, 'err', 2_800, { source: 'passive' })).toBe('error-immune');
    expect(buildAllSessionActivitySnapshots(state, 2_800)).toEqual([
      expect.objectContaining({ sessionId: 'err', phase: 'error', attention: true, activityLines: [] }),
    ]);
    expect(getNextAgentIslandTimerAt(state, 2_800)).toBe(2_000 + AGENT_ISLAND_UNREAD_TRANSIENT_TTL_MS);

    const afterExpiryAt = 2_000 + AGENT_ISLAND_UNREAD_TRANSIENT_TTL_MS;
    buildAgentIslandDisplayState(state, afterExpiryAt);
    expect(state.remoteUnreadTerminals.has('err')).toBe(false);
    expect(buildAllSessionActivitySnapshots(state, afterExpiryAt)).toEqual([]);
  });
});

describe('会话进程关闭不该抹掉正在展示的通知', () => {
  it('临时会话 run 收尾 closeSession 后,完成卡片仍能走完 dwell', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'ephemeral', title: '每周巡检' }, doneEvent(), 2_000);
    closeAgentIslandSessionPreservingUnread(state, 'ephemeral', 2_050);

    const justAfterClose = buildAgentIslandDisplayState(state, 2_100);
    expect(justAfterClose.totalCount).toBe(1);
    expect(justAfterClose.mode).toBe('expanded');
    expect(justAfterClose.displaySurface).toBe('completionCard');

    const afterDwell = buildAgentIslandDisplayState(state, 2_000 + AGENT_ISLAND_COMPLETION_REVEAL_DWELL_MS + 500);
    expect(afterDwell.mode).toBe('compact');
    expect(afterDwell.pillSnapshot.unreadCompletedCount).toBe(1);
  });

  it('进程关闭会落下运行态,不让 pill 一直转', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'running', title: '跑着' }, statusEvent(true, '思考中'), 1_000);
    expect(buildAgentIslandDisplayState(state, 1_100).totalCount).toBe(1);

    closeAgentIslandSessionPreservingUnread(state, 'running', 1_200);

    expect(buildAgentIslandDisplayState(state, 1_300).totalCount).toBe(0);
  });

  it('进程关闭时还挂着 pending 交互 → 整条删掉,不留一张点不动的审批卡片', () => {
    const state = createAgentIslandState();
    applyAgentIslandInteractionRequest(
      state,
      { sessionId: 'perm', title: '等审批' },
      {
        kind: 'permission',
        requestId: 'r1',
        toolName: 'Bash',
        input: { command: 'rm -rf dist' },
      },
      1_000,
    );
    expect(buildAgentIslandDisplayState(state, 1_100).totalCount).toBe(1);

    closeAgentIslandSessionPreservingUnread(state, 'perm', 1_200);

    expect(buildAgentIslandDisplayState(state, 1_300).totalCount).toBe(0);
  });

  it('进程关闭丢掉失效审批卡时,仍保留尚未看过的旧 error 账本', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'err', title: 'Err' }, terminalErrorEvent('boom'), 1_000);
    applyAgentIslandUserPrompt(state, { sessionId: 'err', title: 'Err' }, 'retry', 2_000);
    applyAgentIslandInteractionRequest(
      state,
      { sessionId: 'err', title: 'Err' },
      {
        kind: 'permission',
        requestId: 'r1',
        toolName: 'Bash',
        input: { command: 'rm -rf dist' },
      },
      2_100,
    );
    expect(state.remoteUnreadTerminals.get('err')).toMatchObject({ phase: 'error' });

    closeAgentIslandSessionPreservingUnread(state, 'err', 2_200);

    expect(state.sessions.has('err')).toBe(false);
    expect(state.remoteUnreadTerminals.get('err')).toMatchObject({ phase: 'error' });
    expect(acknowledgeAgentIslandSessionRead(state, 'err', 2_300, { source: 'passive' })).toBe('error-immune');
    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'err', phase: 'error', attention: true, activityLines: [] }),
    ]);
  });

  it('已经没有展示需求的会话,进程关闭时照常删除', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, { sessionId: 'read', title: '已读' }, doneEvent(), 2_000);
    acknowledgeAgentIslandSessionRead(state, 'read', 3_000, { source: 'explicit' });

    closeAgentIslandSessionPreservingUnread(state, 'read', 3_100);

    expect(buildAgentIslandDisplayState(state, 3_200).totalCount).toBe(0);
  });
});

describe('public generation phase independent of island prose', () => {
  it('is available without an open chat and closes at stop/error/done', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'teammate' };
    const phase = () => buildAllSessionActivitySnapshots(state)[0]?.workingPhase;
    applyAgentIslandUserPrompt(state, meta, 'Help', 100);
    expect(phase()).toBe('thinking');
    applyAgentIslandEvent(state, meta, { type: 'tool_use', data: { toolName: 'bot_memory', toolUseId: 't', input: { action: 'read', path: 'private' } } }, 101);
    expect(phase()).toBe('reading-memory');
    applyAgentIslandEvent(state, meta, { type: 'tool_result', data: { toolUseId: 't' } }, 102);
    expect(phase()).toBe('reviewing-memory');
    applyAgentIslandEvent(state, meta, { type: 'thinking', data: {} }, 103);
    expect(phase()).toBe('reviewing-memory');
    applyAgentIslandEvent(state, meta, textDeltaEvent('Public progress'), 104);
    expect(phase()).toBe('replying');
    applyAgentIslandEvent(state, meta, statusEvent(false, 'Stopped'), 105);
    expect(phase()).toBeUndefined();
    applyAgentIslandUserPrompt(state, meta, 'Retry', 106);
    applyAgentIslandEvent(state, meta, terminalErrorEvent('Model unavailable'), 107);
    expect(phase()).toBeUndefined();
    applyAgentIslandUserPrompt(state, meta, 'Again', 108);
    applyAgentIslandEvent(state, meta, doneEvent(), 109);
    expect(phase()).toBeUndefined();
  });
});


describe('teammate conversation compaction status', () => {
  it.each(['Compacting...', 'Compacting context…'])('projects %s above preceding activity and resumes on the real boundary', (status) => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'compact-chat', title: 'Chat', agentKind: 'pi' as const };
    const phase = () => buildAgentIslandDisplayState(state, 2000).sessions[0]?.workingPhase;
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Working'), 1000);
    applyAgentIslandEvent(state, meta, { type: 'text', data: { text: 'Public preamble' } }, 1100);
    expect(phase()).toBe('replying');
    applyAgentIslandEvent(state, meta, statusEvent(true, status), 1200);
    expect(phase()).toBe('compacting');
    applyAgentIslandEvent(state, meta, { type: 'tool_result', data: { toolUseId: 'earlier' } }, 1250);
    expect(phase()).toBe('compacting');
    applyAgentIslandEvent(state, meta, { type: 'compact_boundary', data: { trigger: 'auto' } }, 1300);
    expect(phase()).toBe('thinking');
    applyAgentIslandEvent(state, meta, { type: 'text', data: { text: 'Resumed' } }, 1400);
    expect(phase()).toBe('replying');
    applyAgentIslandEvent(state, meta, doneEvent(), 1500);
    expect(phase()).toBeUndefined();
  });
  it.each(['stop', 'failure', 'resume'])('clears compaction after %s without leaving the old phase in the next turn', (end) => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'compact-tail', title: 'Chat', agentKind: 'codex' as const };
    const phase = () => buildAgentIslandDisplayState(state, 2000).sessions[0]?.workingPhase;
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Compacting...'), 1000);
    if (end === 'stop') applyAgentIslandEvent(state, meta, statusEvent(false, 'Done'), 1100);
    else if (end === 'failure') applyAgentIslandEvent(state, meta, { type: 'error', data: { message: 'Compaction failed' } }, 1100);
    else applyAgentIslandEvent(state, meta, statusEvent(true, 'Thinking...'), 1100);
    expect(phase()).not.toBe('compacting');
    applyAgentIslandEvent(state, meta, doneEvent(), 1200);
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Working'), 1300);
    expect(phase()).toBe('thinking');
  });
});


it.each([['read', 'test'], ['test', 'read']])('keeps the remaining parallel tool active when %s finishes before %s', (first, last) => {
  const state = createAgentIslandState();
  const meta = { sessionId: 'parallel-tools' };
  const phase = () => buildAllSessionActivitySnapshots(state)[0]?.workingPhase;
  applyAgentIslandUserPrompt(state, meta, 'Check', 100);
  applyAgentIslandEvent(state, meta, { type: 'tool_use', data: { toolName: 'Read', toolUseId: 'read', input: { file_path: 'sample.txt' } } }, 101);
  applyAgentIslandEvent(state, meta, { type: 'tool_use', data: { toolName: 'Bash', toolUseId: 'test', input: { command: 'pnpm test' } } }, 102);
  expect(phase()).toBe('testing');
  applyAgentIslandEvent(state, meta, { type: 'tool_result', data: { toolUseId: first } }, 103);
  expect(phase()).toBe(last === 'test' ? 'testing' : 'reading-file');
  applyAgentIslandEvent(state, meta, { type: 'tool_result', data: { toolUseId: last } }, 104);
  expect(phase()).toBe(last === 'test' ? 'reviewing-checks' : 'reviewing-files');
});

describe('plugin engine work after its turn', () => {
  const meta = { sessionId: 'agy', title: 'Delete provider', agentKind: 'acp' };
  const background = (event: AgentEvent): AgentEvent => ({ ...event, turnScope: 'background' });
  const snapshot = (state: ReturnType<typeof createAgentIslandState>) =>
    buildAllSessionActivitySnapshots(state).find((entry) => entry.sessionId === 'agy');

  it('shows running only while the background-work signal holds it, then settles without a new reminder', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Working'), 1_000);
    applyAgentIslandEvent(state, meta, doneEvent(), 2_000);
    expect(snapshot(state)).toMatchObject({ phase: 'completed', attention: true });

    applyAgentIslandEvent(state, meta, background(toolUseEvent('push')), 2_100);
    expect(snapshot(state)?.phase).toBe('completed');

    expect(setAgentIslandSessionBackgroundWork(state, meta, true, 2_200)).toBe(true);
    applyAgentIslandEvent(state, meta, background(toolUseEvent('push')), 2_300);
    expect(snapshot(state)).toMatchObject({ phase: 'running', detail: expect.stringMatching(/\S/) });

    expect(setAgentIslandSessionBackgroundWork(state, meta, false, 60_000)).toBe(true);
    expect(snapshot(state)).toMatchObject({ phase: 'completed', attention: true, completionNotification: 'silent' });
  });

  it('hands the run to a turn that starts while the engine is still working', () => {
    const state = createAgentIslandState();
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Working'), 1_000);
    applyAgentIslandEvent(state, meta, doneEvent(), 2_000);
    setAgentIslandSessionBackgroundWork(state, meta, true, 2_100);
    expect(setAgentIslandSessionBackgroundWork(state, meta, false, 5_000, { turnStarting: true })).toBe(true);
    applyAgentIslandEvent(state, meta, statusEvent(true, 'Working'), 5_000);
    expect(snapshot(state)).toMatchObject({ phase: 'running', startedAt: 5_000 });
    applyAgentIslandEvent(state, meta, doneEvent(), 6_000);
    expect(setAgentIslandSessionBackgroundWork(state, meta, false, 6_100)).toBe(false);
    expect(snapshot(state)?.phase).toBe('completed');
  });

  it('ignores synthetic trigger prompts instead of showing hidden instructions in previews', () => {
    const state = createAgentIslandState();
    const changed = applyAgentIslandUserPrompt(
      state,
      { sessionId: 'group-lane', agentKind: 'claude-code' },
      '[UI_ACTION_TRIGGER]You are participating as yourself in a Cindy group chat.',
      1_000,
    );
    expect(changed).toBe(false);
    expect(state.sessions.size).toBe(0);
  });
});

describe('sidebar-hidden tasks on Agent Island', () => {
  const questionRequest = (requestId: string): InteractionRequest => ({
    kind: 'ask_user_question',
    requestId,
    questions: [{ question: 'Pick an option?', header: 'Choice', options: [], multiSelect: false }],
  });

  const planReviewRequest = (requestId: string): InteractionRequest => ({
    kind: 'plan_review',
    requestId,
    plan: '1. Ship feature',
  });

  it('shows running and ask_user_question for sidebar-hidden local tasks, but hides completed, error, and non-question interactions', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'auto-1', title: 'Daily Digest', agentKind: 'claude-code' };
    expect(setAgentIslandSessionSidebarHidden(state, 'auto-1', true)).toBe(true);

    applyAgentIslandEvent(state, meta, statusEvent(true, 'Working'), 1_000);
    expect(buildAgentIslandDisplayState(state, 1_100).sessions.map((s) => s.sessionId)).toEqual(['auto-1']);
    expect(buildAgentIslandTaskOverview(state, 1_100).map((s) => s.sessionId)).toEqual(['auto-1']);

    applyAgentIslandInteractionRequest(state, meta, questionRequest('q-1'), 1_200);
    const questionDisplay = buildAgentIslandDisplayState(state, 1_300);
    expect(questionDisplay.sessions.map((s) => s.sessionId)).toEqual(['auto-1']);
    expect(questionDisplay.displayPolicy).toBe('blocking');
    expect(questionDisplay.pillSnapshot.pendingInteractionCount).toBe(1);
    applyAgentIslandInteractionDismissed(state, 'auto-1', 'q-1', 1_400);

    for (const [idx, req] of ([
      permissionRequest('p-1'),
      planReviewRequest('pl-1'),
      { kind: 'plugin_setup', requestId: 'ps-1', detail: 'Setup plugin' } as const,
      { kind: 'input_handoff', requestId: 'ih-1', detail: 'Need login' } as const,
    ]).entries()) {
      const t = 2_000 + idx * 200;
      applyAgentIslandInteractionRequest(state, meta, req, t);
      expect(buildAgentIslandDisplayState(state, t + 50).sessions).toEqual([]);
      expect(buildAgentIslandTaskOverview(state, t + 50)).toEqual([]);
      expect(buildAllSessionActivitySnapshots(state)).toEqual([
        expect.objectContaining({ sessionId: 'auto-1', phase: 'needs-interaction', interactionKind: req.kind }),
      ]);
      expect(buildLocalAgentIslandTaskOverview(state, t + 50).map((s) => s.sessionId)).toEqual(['auto-1']);
      applyAgentIslandInteractionDismissed(state, 'auto-1', req.requestId, t + 100);
    }

    applyAgentIslandEvent(state, meta, doneEvent(), 3_000);
    expect(buildAgentIslandDisplayState(state, 3_100).sessions).toEqual([]);
    expect(buildAgentIslandDisplayState(state, 3_100).pillSnapshot.attentionCount).toBe(0);
    expect(buildAgentIslandTaskOverview(state, 3_100)).toEqual([]);
    expect(buildLocalAgentIslandTaskOverview(state, 3_100).map((s) => s.sessionId)).toEqual(['auto-1']);
    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'auto-1', phase: 'completed', attention: true }),
    ]);

    applyAgentIslandEvent(state, meta, statusEvent(true, 'Retrying'), 4_000);
    applyAgentIslandEvent(state, meta, terminalErrorEvent('Boom'), 4_100);
    expect(buildAgentIslandDisplayState(state, 4_200).sessions).toEqual([]);
    expect(buildAgentIslandTaskOverview(state, 4_200)).toEqual([]);
    expect(buildLocalAgentIslandTaskOverview(state, 4_200).map((s) => s.sessionId)).toEqual(['auto-1']);
    expect(buildAllSessionActivitySnapshots(state)).toEqual([
      expect.objectContaining({ sessionId: 'auto-1', phase: 'error', attention: true }),
    ]);

    expect(setAgentIslandSessionSidebarHidden(state, 'auto-1', false)).toBe(true);
    expect(buildAgentIslandDisplayState(state, 4_300).sessions).toEqual([
      expect.objectContaining({ sessionId: 'auto-1', phase: 'error', attention: true }),
    ]);
  });

  it('keeps a hidden non-question interaction from blocking another visible completion or hover expand', () => {
    const state = createAgentIslandState();
    setAgentIslandSessionSidebarHidden(state, 'hidden-perm', true);
    applyAgentIslandEvent(state, { sessionId: 'visible-done', title: 'Visible' }, doneEvent(), 1_000);
    applyAgentIslandInteractionRequest(
      state,
      { sessionId: 'hidden-perm', title: 'Hidden' },
      permissionRequest('p-hidden'),
      1_100,
    );

    const display = buildAgentIslandDisplayState(state, 1_200);
    expect(display.sessions.map((s) => s.sessionId)).toEqual(['visible-done']);
    expect(display.displayPolicy).toBe('transient');
    expect(display.currentSessionId).toBe('visible-done');

    setAgentIslandHovered(state, true, 12_000);
    expect(buildAgentIslandDisplayState(state, 12_600).mode).toBe('expanded');
  });

  it('never suppresses companion chats or group chats even if their id is marked sidebar-hidden', () => {
    const state = createAgentIslandState();
    const companion = { name: 'Lizi', hue: 'teal' as const, glyph: 'L', glyphIsInitial: true };
    const companionProjection: AgentIslandCompanionChatProjection = {
      sessionId: 'bot-main',
      deviceId: null,
      companion,
      visible: true,
      unread: true,
      lastMessageAt: 1_000,
      preview: 'Hi there',
      token: 'tok-1',
    };
    setAgentIslandSessionSidebarHidden(state, 'bot-main', true);
    syncAgentIslandGroupChat(
      state,
      'g-1',
      { groupId: 'g-1', name: 'Team', messageId: 'm-1', preview: 'Hello', mentioned: false, lastMessageAt: 1_100, members: [] },
      [companion],
      'Mentioned you',
      1_100,
    );
    setAgentIslandSessionSidebarHidden(state, 'chat-group:g-1', true);

    const display = buildAgentIslandDisplayState(state, 1_200, [companionProjection]);
    expect(display.sessions.map((s) => s.sessionId).sort()).toEqual(['bot-main', 'chat-group:g-1']);
  });

  it('applies the same running/question allowance and un-hide silent baseline to remote sidebar-hidden tasks', () => {
    const state = createAgentIslandState();
    const base = {
      sessionId: 'remote-auto',
      deviceId: 'dev-1',
      deviceName: 'Mac Mini',
      title: 'Nightly',
      workingDir: '/repo',
      workspaceKind: 'project',
      agentKind: 'cc',
      detail: '',
      sidebarHidden: true,
    } as const;

    syncAgentIslandDeviceSessions(state, [{ ...base, phase: 'running', detail: 'Running' }], 1_000);
    expect(buildAgentIslandDisplayState(state, 1_100).sessions.map((s) => s.sessionId)).toEqual(['remote-auto']);

    syncAgentIslandDeviceSessions(
      state,
      [{ ...base, phase: 'needs-interaction', interactionKind: 'permission', detail: 'Allow bash' }],
      1_200,
    );
    expect(buildAgentIslandDisplayState(state, 1_300).sessions).toEqual([]);

    syncAgentIslandDeviceSessions(
      state,
      [{ ...base, phase: 'needs-interaction', interactionKind: 'ask_user_question', detail: 'Which branch?' }],
      1_400,
    );
    expect(buildAgentIslandDisplayState(state, 1_500).sessions.map((s) => s.sessionId)).toEqual(['remote-auto']);

    syncAgentIslandDeviceSessions(state, [{ ...base, phase: 'completed', detail: 'Done' }], 1_600);
    expect(buildAgentIslandDisplayState(state, 1_700).sessions).toEqual([]);

    const unhide = syncAgentIslandDeviceSessions(
      state,
      [{ ...base, sidebarHidden: undefined, phase: 'completed', detail: 'Done' }],
      1_800,
    );
    expect(unhide.changed).toBe(true);
    expect(unhide.baselineSessionIds).toContain('remote-auto');
    expect(buildAgentIslandDisplayState(state, 1_900).sessions.map((s) => s.sessionId)).toEqual(['remote-auto']);
  });

  it('advances lastActivityAt on contentful thinking deltas without churning sub-second or overwriting reviewing phases', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'thinker', agentKind: 'pi' as const };
    const snapshot = () => buildAllSessionActivitySnapshots(state).find((s) => s.sessionId === 'thinker');

    applyAgentIslandUserPrompt(state, meta, 'Analyze architecture', 1_000);
    expect(snapshot()?.workingPhase).toBe('thinking');
    expect(snapshot()?.lastActivityAt).toBe(1_000);

    expect(
      applyAgentIslandEvent(state, meta, { type: 'thinking', data: { stage: 'delta', text: '   ' } }, 2_500),
    ).toBe(false);
    expect(snapshot()?.lastActivityAt).toBe(1_000);

    expect(
      applyAgentIslandEvent(state, meta, { type: 'thinking', data: { stage: 'delta', text: 'early delta' } }, 1_500),
    ).toBe(false);
    expect(snapshot()?.lastActivityAt).toBe(1_000);

    expect(
      applyAgentIslandEvent(state, meta, { type: 'thinking', data: { stage: 'delta', text: 'step 2' } }, 2_200),
    ).toBe(true);
    expect(snapshot()?.workingPhase).toBe('thinking');
    expect(snapshot()?.lastActivityAt).toBe(2_200);

    applyAgentIslandEvent(
      state,
      meta,
      { type: 'tool_use', data: { toolName: 'bot_memory', toolUseId: 't1', input: { action: 'read', path: 'x' } } },
      3_000,
    );
    applyAgentIslandEvent(state, meta, { type: 'tool_result', data: { toolUseId: 't1' } }, 3_100);
    expect(snapshot()?.workingPhase).toBe('reviewing-memory');
    expect(snapshot()?.lastActivityAt).toBe(3_100);

    expect(
      applyAgentIslandEvent(state, meta, { type: 'thinking', data: { stage: 'delta', text: 'reviewing notes' } }, 4_500),
    ).toBe(true);
    expect(snapshot()?.workingPhase).toBe('reviewing-memory');
    expect(snapshot()?.lastActivityAt).toBe(4_500);
  });

  it('does not leave a completed session stuck in needs-interaction when two interaction cards open and close after done', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'done-two-cards', agentKind: 'claude-code' as const };
    const snap = () => buildAllSessionActivitySnapshots(state).find((s) => s.sessionId === 'done-two-cards');
    const shown = (now: number) => buildAgentIslandDisplayState(state, now).sessions.find((s) => s.sessionId === 'done-two-cards');

    applyAgentIslandUserPrompt(state, meta, 'Run task', 1_000);
    applyAgentIslandEvent(state, meta, { type: 'done', data: {} }, 5_000);
    expect(snap()?.phase).toBe('completed');
    expect(shown(5_000)?.startedAt).toBe(1_000);

    applyAgentIslandInteractionRequest(state, meta, {
      requestId: 'req-1',
      kind: 'ask_user_question',
      questions: [{ question: 'Q1', header: 'Q1' }],
    }, 8_000);
    applyAgentIslandEvent(state, meta, { type: 'done', data: {} }, 8_500);
    applyAgentIslandInteractionRequest(state, meta, { requestId: 'req-2', kind: 'issue_confirm', detail: 'Confirm issue' }, 9_000);
    expect(snap()?.phase).toBe('needs-interaction');

    applyAgentIslandInteractionDismissed(state, 'done-two-cards', 'req-1', 9_500);
    expect(snap()?.phase).toBe('needs-interaction');

    applyAgentIslandInteractionDismissed(state, 'done-two-cards', 'req-2', 10_000);
    expect(snap()?.phase).not.toBe('needs-interaction');
    expect(snap()?.phase).toBe('completed');
    expect(shown(10_000)?.startedAt).toBe(1_000);
  });

  it('restores original startedAt when dismissing an interaction card on a completed session', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'done-duration', agentKind: 'claude-code' as const };
    const shown = (now: number) => buildAgentIslandDisplayState(state, now).sessions.find((s) => s.sessionId === 'done-duration');

    applyAgentIslandUserPrompt(state, meta, 'Build release', 1_000);
    applyAgentIslandEvent(state, meta, { type: 'done', data: {} }, 5_000);
    expect(shown(5_000)?.startedAt).toBe(1_000);

    applyAgentIslandInteractionRequest(state, meta, { requestId: 'req-a', kind: 'issue_confirm', detail: 'Confirm issue' }, 20_000);
    applyAgentIslandInteractionDismissed(state, 'done-duration', 'req-a', 21_000);

    expect(shown(21_000)?.phase).toBe('completed');
    expect(shown(21_000)?.startedAt).toBe(1_000);
  });

  it('initializes completedAt when done arrives while a permission interaction is pending', () => {
    const state = createAgentIslandState();
    const meta = { sessionId: 'done-during-perm', agentKind: 'claude-code' as const };

    applyAgentIslandUserPrompt(state, meta, 'Deploy', 1_000);
    applyAgentIslandInteractionRequest(state, meta, {
      requestId: 'perm-1',
      kind: 'permission',
      toolName: 'Bash',
      input: {},
    }, 4_000);
    applyAgentIslandEvent(state, meta, { type: 'done', data: {} }, 8_500);

    const record = state.sessions.get('done-during-perm');
    expect(record?.phase).toBe('completed');
    expect(record?.completedAt).toBe(8_500);
  });

  it('resolves Antigravity vendorIcon for direct, account-scoped, and registry-matched ACP sessions', () => {
    const state = createAgentIslandState();
    setAgentIslandPluginEngineBrandLookup(state, (key) => {
      if (key === 'custom-org:gemini-bridge') {
        return { ghostId: '_root__cindy-antigravity-acp', name: 'Antigravity', harnessBrand: 'antigravity' };
      }
      if (key === 'other-plugin:runner') {
        return { ghostId: 'other-plugin', name: 'Other Runner' };
      }
      return undefined;
    });

    applyAgentIslandUserPrompt(
      state,
      { sessionId: 'direct-agy', agentKind: 'acp', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy' },
      'Run AGY',
      1_000,
    );
    applyAgentIslandUserPrompt(
      state,
      { sessionId: 'account-agy', agentKind: 'acp', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy~a1b2c3d4' },
      'Run account AGY',
      1_100,
    );
    applyAgentIslandUserPrompt(
      state,
      { sessionId: 'scoped-agy', agentKind: 'acp', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy:account:acc-1' },
      'Run scoped AGY',
      1_200,
    );
    applyAgentIslandUserPrompt(
      state,
      { sessionId: 'registry-agy', agentKind: 'acp', providerId: 'acp-plugin:custom-org:gemini-bridge~z9y8x7w6' },
      'Run registry AGY',
      1_300,
    );
    applyAgentIslandUserPrompt(
      state,
      { sessionId: 'unknown-acp', agentKind: 'acp', providerId: 'acp-plugin:other-plugin:runner' },
      'Run unknown ACP',
      1_400,
    );
    applyAgentIslandUserPrompt(state, { sessionId: 'cc-task', agentKind: 'claude-code' }, 'Run CC', 1_500);
    applyAgentIslandUserPrompt(state, { sessionId: 'codex-task', agentKind: 'codex' }, 'Run Codex', 1_600);
    applyAgentIslandUserPrompt(state, { sessionId: 'pi-task', agentKind: 'pi' }, 'Run Pi', 1_700);

    const sessions = buildAgentIslandDisplayState(state, 1_800).sessions;
    const byId = (id: string) => sessions.find((s) => s.sessionId === id);

    expect(byId('direct-agy')).toMatchObject({ agentKind: 'acp', vendorIcon: 'antigravity' });
    expect(byId('account-agy')).toMatchObject({ agentKind: 'acp', vendorIcon: 'antigravity' });
    expect(byId('scoped-agy')).toMatchObject({ agentKind: 'acp', vendorIcon: 'antigravity' });
    expect(byId('registry-agy')).toMatchObject({ agentKind: 'acp', vendorIcon: 'antigravity' });
    expect(byId('unknown-acp')?.agentKind).toBe('acp');
    expect(byId('unknown-acp')?.vendorIcon).toBeUndefined();
    expect(byId('cc-task')?.vendorIcon).toBeUndefined();
    expect(byId('codex-task')?.vendorIcon).toBeUndefined();
    expect(byId('pi-task')?.vendorIcon).toBeUndefined();
  });

  it('updates and clears vendorIcon when switching between ACP providers and built-in engines', () => {
    const state = createAgentIslandState();
    const byId = (now: number) =>
      buildAgentIslandDisplayState(state, now).sessions.find((s) => s.sessionId === 'switch-task');

    applyAgentIslandUserPrompt(state, { sessionId: 'switch-task', agentKind: 'claude-code', providerId: 'anthropic' }, 'Start CC', 1_000);
    expect(byId(1_000)?.agentKind).toBe('claude-code');
    expect(byId(1_000)?.vendorIcon).toBeUndefined();

    expect(patchAgentIslandMetadata(state, {
      sessionId: 'switch-task',
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
    })).toBe(true);
    expect(byId(1_100)).toMatchObject({ agentKind: 'acp', vendorIcon: 'antigravity' });

    expect(patchAgentIslandMetadata(state, {
      sessionId: 'switch-task',
      agentKind: 'acp',
      providerId: 'acp-plugin:other:harness',
    })).toBe(true);
    expect(byId(1_200)?.agentKind).toBe('acp');
    expect(byId(1_200)?.vendorIcon).toBeUndefined();

    expect(patchAgentIslandMetadata(state, {
      sessionId: 'switch-task',
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
    })).toBe(true);
    expect(byId(1_300)).toMatchObject({ agentKind: 'acp', vendorIcon: 'antigravity' });

    expect(patchAgentIslandMetadata(state, {
      sessionId: 'switch-task',
      agentKind: 'codex',
    })).toBe(true);
    expect(byId(1_400)?.agentKind).toBe('codex');
    expect(byId(1_400)?.vendorIcon).toBeUndefined();
    expect(state.sessions.get('switch-task')?.providerId).toBeUndefined();
  });
});
