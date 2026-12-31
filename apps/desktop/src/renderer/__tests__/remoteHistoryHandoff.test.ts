import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  HistoryViewController, HistoryViewHandoff, projectHistoryView, renderHistoryView, historyViewLeaves, nextHistoryCacheReceipt,
} from '@cindy/maker-shared/message-window';
import { buildMessageStreamRenderProjection, buildCachedRenderItems, buildRenderItems, groupWorkRuns, selectVisibleMessages, collectTurnFinalAssistantClientIds,
  findLastUserMessageClientId, planSessionBelongsToLatestUserTurn } from '../components/chat/MessageStream';
import { createStreamingMessageProjection } from '../components/chat/streamingMessageProjection';
import { deriveNavRailEntries } from '../components/chat/messageNavRailModel';
import { collectAssistantTurnUsageDetails } from '../lib/userTurnUsage';
import { buildTurnUsageDetails } from '../../shared/turnUsageDetails';
import type { HistoryChatMessage } from '../lib/makerChatStore';
import type { VoiceCallRecord } from '@cindy/maker-core';
import { BOT_MESSAGE_TIME_GROUP_MS, collectBotMessageTimeGroups } from '../features/bots/botConversationTimeline';
import { confirmRemoteUsers, projectRemoteUsers, reserveRemoteUser } from '../lib/remoteUserHandoff';
import { mergeCloudPrependMessages, resolveCompanionCloudScrollbackBotId } from '../features/bots/useCompanionCloudScrollback';

const row = (clientId: string, isStreaming = false): HistoryChatMessage => ({
  id: clientId, clientId, role: clientId === 'user' ? 'user' : 'assistant',
  content: clientId === 'user' ? 'question' : 'visible answer', isStreaming,
  createdAt: clientId === 'user' ? '2026-09-08T00:00:01Z' : '2026-09-08T00:00:00Z',
});

it.each(['raw', 'render-cache', 'history', 'cache', 'older-page'] as const)(
  'omits empty/live call cards from %s without removing saved content or handoffs',
  async (source) => {
    const call = (
      id: string,
      turns: VoiceCallRecord['turns'] = [],
      handoffs: VoiceCallRecord['handoffs'] = [],
    ): HistoryChatMessage => ({
      ...row(id),
      content: '',
      systemCardType: 'voice-call',
      systemCardData: { record: {
        version: 1, callId: id, startedAt: 1000, endedAt: 8241, turns, handoffs,
      } satisfies VoiceCallRecord },
    });
    const turn = (text: string, failed = false): VoiceCallRecord['turns'] => [
      { id: 'turn', role: 'user', text, complete: true, failed, createdAt: 1100 },
    ];
    const rows = [
      call('empty'), call('whitespace', turn(' \n\t')),
      call('spoken', turn('你好')),
      call('failed', turn('请保留原句', true)),
      call('interrupted', [{ id: 'reply', role: 'assistant', text: '还没说完', complete: false, createdAt: 1200 }]),
      call('handoff', [], [{ id: 'task', inputId: 'request', text: '后台继续', state: 'accepted' }]),
      call('live', turn('这通电话还在继续')),
    ].map((message, index) => ({
      ...message,
      createdAt: new Date(Date.UTC(2026, 9, 20) + index * BOT_MESSAGE_TIME_GROUP_MS * 2).toISOString(),
    }));
    const saved = structuredClone(rows);
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async (before) => ({
        version: 1,
        items: [{ type: 'messages', key: before ? 'older' : 'latest',
          messages: source === 'older-page' ? (before ? rows.slice(0, -1) : rows.slice(-1)) : rows }],
        hasMore: source === 'older-page' && !before,
        nextCursor: source === 'older-page' && !before ? 'older' : null,
      }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    try {
      if (source === 'cache') {
        view.setActive(false);
        await view.restoreCachedView(async () => ({ ...view.getSnapshot(), ready: true,
          items: [{ type: 'messages', key: 'cached', messages: rows }] }));
      } else if (source !== 'raw' && source !== 'render-cache') {
        await view.refresh();
        if (source === 'older-page') await view.refresh(true);
      }
      const render = (activeVoiceCallId: string | null) => {
        const renderOptions = { botSessionId: 'voice-owner', activeVoiceCallId };
        return buildMessageStreamRenderProjection({
          historyView: view, historySnapshot: view.getSnapshot(), historyLiveMessages: [],
          isSessionStreaming: false, generatedFilesItemCache: new Map(), renderOptions,
          buildRaw: () => (source === 'render-cache' ? buildCachedRenderItems : buildRenderItems)(
            rows, undefined, undefined, renderOptions,
          ),
        }).items.flatMap(item => item.type === 'message' ? [item.message] : []);
      };
      const visible = render('live');
      expect(visible.map(message => message.clientId)).toEqual(['spoken', 'failed', 'interrupted', 'handoff']);
      expect([...collectBotMessageTimeGroups(visible).keys()]).toEqual(['spoken', 'failed', 'interrupted', 'handoff']);
      expect(render(null).map(message => message.clientId)).toEqual(['spoken', 'failed', 'interrupted', 'handoff', 'live']);
      expect(rows).toEqual(saved);
    } finally {
      view.setActive(false);
    }
  },
);

function fixture() {
  let source = [row('user')];
  const view = new HistoryViewController<HistoryChatMessage>({
    page: async () => ({ version: 1, items: projectHistoryView(source, false), hasMore: false, nextCursor: null }),
    details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => undefined,
  });
  const handoff = new HistoryViewHandoff<HistoryChatMessage>((message) => message.isStreaming === true);
  const render = (raw: HistoryChatMessage[]) => {
    const snapshot = view.getSnapshot();
    const historyIds = new Set(historyViewLeaves(snapshot.items).flatMap((item) =>
      item.type === 'messages' ? item.messages.map((row) => row.clientId) : []));
    for (const detail of snapshot.details.values()) for (const row of detail.messages) historyIds.add(row.clientId);
    raw = projectRemoteUsers(raw, historyIds);
    const state = handoff.reconcile(snapshot, raw);
    const build = (rows: readonly HistoryChatMessage[]) => groupWorkRuns(buildRenderItems([...rows]).items, false);
    const items = snapshot.ready ? renderHistoryView({
      view, snapshot, liveMessages: raw, streaming: false,
      isLive: (message) => message.isStreaming === true,
      pendingHandoff: state.pending,
      staleTail: state.tail,
      isLocalUser: (message) => message.role === 'user' && (message.isPendingPersist === true || !!message.blockedByGhost || !!message.localSendPrecedingClientIds),
      build,
      structure: {
        placeholder: () => { throw new Error('This fixture contains prose only'); },
        children: () => undefined,
        sourceIds: () => [],
        rebuild: (item) => item,
      },
    }) : build(raw);
    return { state, text: JSON.stringify(items), items };
  };
  return { view, handoff, render, setSource: (rows: HistoryChatMessage[]) => { source = rows; } };
}

describe('desktop remote history uses the shared live-to-history handoff', () => {
  it('keeps active work streaming after mid-turn auto-compaction across folded, expanded, and clock-skewed updates', async () => {
    const question = row('user');
    const preThink: HistoryChatMessage = {
      ...row('pre-think'), role: 'thinking', content: 'Before compaction',
      createdAt: '2026-09-08T00:00:02Z',
    };
    const postThink: HistoryChatMessage = {
      ...row('post-think'), role: 'thinking', content: 'After compaction',
      createdAt: '2026-09-08T00:00:04Z',
    };
    const postTool: HistoryChatMessage = {
      ...row('post-tool'), role: 'tool_use', toolName: 'Read', toolUseId: 'call-after',
      toolInput: { file_path: 'a.ts' },
      content: { toolName: 'Read', input: { file_path: 'a.ts' }, toolUseId: 'call-after' } as unknown as string,
      createdAt: '2026-09-08T00:00:05Z',
    };
    const postResult: HistoryChatMessage = {
      ...row('post-result'), role: 'tool_result', toolUseId: 'call-after',
      content: 'file body', createdAt: '2026-09-08T00:00:06Z',
    };
    let source: HistoryChatMessage[] = [question, preThink];
    let detailsRows: HistoryChatMessage[] = [preThink];
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items: projectHistoryView(source, true), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: detailsRows, hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const compactAt = (id: string, createdAt: string): HistoryChatMessage => ({
      ...row(id), createdAt, content: '', isLocalSystemCard: true,
      systemCardType: 'compact', systemCardData: { trigger: 'auto', preTokens: 160_000, postTokens: 32_000 },
    });
    const project = (historyLiveMessages: HistoryChatMessage[], isSessionStreaming = true) =>
      buildMessageStreamRenderProjection({
        historyView: view, historySnapshot: view.getSnapshot(), historyLiveMessages,
        isSessionStreaming, generatedFilesItemCache: new Map(),
        buildRaw: () => { throw new Error('Expected a ready history view'); },
      }).items;
    try {
      await view.refresh();
      const divider = compactAt('auto-compact', '2026-09-08T00:00:03Z');
      const liveThinking: HistoryChatMessage = { ...postThink, isStreaming: true };
      const duringLiveThinking = project([preThink, divider, liveThinking]);
      expect(duringLiveThinking.map(item => item.type === 'message' ? item.message.clientId : `${item.type}:${item.type === 'work_group' ? item.isStreaming : ''}`))
        .toEqual(['user', 'work_group:false', 'auto-compact', 'work_group:true']);

      source = [question, preThink, postThink, postTool, postResult];
      detailsRows = [preThink, postThink, postTool, postResult];
      await view.refresh();
      expect(historyViewLeaves(view.getSnapshot().items).map(item => item.type)).toEqual(['messages', 'work']);

      const afterFolded = project([preThink, divider, { ...postThink, isStreaming: false }, postTool, postResult]);
      expect(afterFolded.map(item => item.type === 'message' ? item.message.clientId : `${item.type}:${item.type === 'work_group' ? item.isStreaming : ''}`))
        .toEqual(['user', 'auto-compact', 'work_group:true']);

      const skewedDivider = compactAt('auto-compact-skewed', '2026-09-08T00:01:30Z');
      const afterSkewedFolded = project([preThink, skewedDivider, { ...postThink, isStreaming: false }, postTool, postResult]);
      expect(afterSkewedFolded.map(item => item.type === 'message' ? item.message.clientId : `${item.type}:${item.type === 'work_group' ? item.isStreaming : ''}`))
        .toEqual(['user', 'auto-compact-skewed', 'work_group:true']);

      const summary = historyViewLeaves(view.getSnapshot().items).find(item => item.type === 'work');
      if (summary?.type !== 'work') throw new Error('Missing work summary');
      view.setExpanded(summary.summary.key, true);
      await view.loadDetails(summary.summary);

      const expandedWithLive = project([preThink, divider, { ...postThink, isStreaming: false }, postTool, postResult]);
      expect(expandedWithLive.map(item => item.type === 'message' ? item.message.clientId : `${item.type}:${item.type === 'work_group' ? item.isStreaming : ''}`))
        .toEqual(['user', 'work_group:false', 'auto-compact', 'work_group:true']);

      const expandedWithoutPostLive = project([preThink, divider]);
      expect(expandedWithoutPostLive.map(item => item.type === 'message' ? item.message.clientId : `${item.type}:${item.type === 'work_group' ? item.isStreaming : ''}`))
        .toEqual(['user', 'work_group:false', 'auto-compact', 'work_group:true']);

      view.setExpanded(summary.summary.key, false);
      const collapsedWithCachedDetails = project([preThink, divider, { ...postThink, isStreaming: false }, postTool, postResult]);
      expect(collapsedWithCachedDetails.map(item => item.type === 'message' ? item.message.clientId : `${item.type}:${item.type === 'work_group' ? item.isStreaming : ''}`))
        .toEqual(['user', 'work_group:false', 'auto-compact', 'work_group:true']);
    } finally {
      view.setActive(false);
    }
  });

  it('keeps an older compaction divider before later folded work while leaving a newer divider after the answer', async () => {
    const { view, setSource } = fixture();
    const divider = (id: string, createdAt: string): HistoryChatMessage => ({
      ...row(id), createdAt, content: '', isLocalSystemCard: true,
      systemCardType: 'compact', systemCardData: { trigger: 'auto', preTokens: 1000, postTokens: 200 },
    });
    const older = divider('old-compact', '2026-09-08T00:00:02Z');
    const newer = divider('new-compact', '2026-09-08T00:00:06Z');
    const question = row('user');
    const work: HistoryChatMessage = {
      ...row('thinking'), role: 'thinking', content: 'Reviewing the request',
      createdAt: '2026-09-08T00:00:03Z',
    };
    const answer = { ...row('answer'), agentMeta: { turnCompleted: true }, createdAt: '2026-09-08T00:00:05Z' };
    const project = (historyLiveMessages: HistoryChatMessage[]) => buildMessageStreamRenderProjection({
      historyView: view, historySnapshot: view.getSnapshot(), historyLiveMessages,
      isSessionStreaming: false, generatedFilesItemCache: new Map(),
      buildRaw: () => { throw new Error('Expected a ready history view'); },
    }).items.map(item => item.type === 'message' ? item.message.clientId : item.type);
    try {
      await view.refresh();
      expect(project([older])).toEqual(['user', 'old-compact']);
      setSource([question, work, answer]);
      await view.refresh();
      expect(historyViewLeaves(view.getSnapshot().items).map(item => item.type)).toEqual(['messages', 'work', 'messages']);
      expect(project([older, newer])).toEqual(['user', 'old-compact', 'work_group', 'answer', 'new-compact']);
      const laggingNewer = divider('lagging-compact', '2026-09-08T00:00:02.500Z');
      expect(project([question, answer, laggingNewer])).toEqual(['user', 'work_group', 'answer', 'lagging-compact']);

      const work1: HistoryChatMessage = {
        ...row('work-1'), role: 'thinking', content: 'First step',
        createdAt: '2026-09-08T00:00:01Z',
      };
      const work2: HistoryChatMessage = {
        ...row('work-2'), role: 'thinking', content: 'Second step',
        createdAt: '2026-09-08T00:00:03Z',
      };
      const teamCard: HistoryChatMessage = {
        ...row('team-card'), createdAt: '2026-09-08T00:00:02Z', content: '',
        isLocalSystemCard: true, systemCardType: 'orca-team-enable', systemCardData: { runId: 'run-1' },
      };
      setSource([question, work1, work2, answer]);
      await view.refresh();
      const historyIds = new Set(
        historyViewLeaves(view.getSnapshot().items).flatMap((item) =>
          item.type === 'messages' ? item.messages.map((message) => message.clientId) : [],
        ),
      );
      expect(project(projectRemoteUsers([question, work1, teamCard, work2, answer], historyIds)))
        .toEqual(['user', 'team-card', 'work_group', 'answer']);
      expect(project(projectRemoteUsers([question, work1, older, work2, answer], historyIds)))
        .toEqual(['user', 'old-compact', 'work_group', 'answer']);
    } finally {
      view.setActive(false);
    }
  });

  it('shows a remote tool before the next history read, then hands it off without replaying it', async () => {
    const { view } = fixture();
    await view.refresh();
    const tool: HistoryChatMessage = {
      ...row('current'), createdAt: '2026-09-08T00:00:02Z', role: 'tool_use',
      toolName: 'exec', toolInput: null, toolUseId: 'call', remoteToolReceipt: nextHistoryCacheReceipt(),
    };
    const project = (streaming = true, tail = [tool]) => buildMessageStreamRenderProjection({
      historyView: view, historySnapshot: view.getSnapshot(), historyLiveMessages: tail,
      isSessionStreaming: streaming, generatedFilesItemCache: new Map(), buildRaw: () => { throw new Error(); },
    }).items.filter(item => item.type === 'work_group');
    try {
      expect(project()).toMatchObject([{ isStreaming: true, children: [
        { type: 'tool_segment', toolCalls: [{ clientId: 'current' }] },
      ] }]);
      expect(project(false)).toEqual([]);
      expect(project(true, [tool, { ...row('result'), role: 'tool_result', toolUseId: 'call' }])).toEqual([]);
      await view.refresh();
      expect(project()).toEqual([]);
    } finally {
      view.setActive(false);
    }
  });

  it('keeps the latest remote tool visible over older preview lines until a work patch takes over', async () => {
    const items = projectHistoryView([row('user'), {
      ...row('previous'), role: 'thinking' as const, content: 'previous step', createdAt: '2026-09-08T00:00:02Z',
    }], true);
    const work = items.at(-1);
    if (work?.type !== 'work') throw new Error('Missing work group');
    work.summary.lines = [{ kind: 'thinking', key: 'previous', text: 'previous step' }];
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: async () => { throw new Error('Unexpected details read'); },
      expanded: async () => undefined,
    });
    await view.refresh();
    const tool: HistoryChatMessage = {
      ...row('next'), role: 'tool_use', toolName: 'exec', toolUseId: 'call', toolInput: null,
      remoteToolReceipt: {
        ...nextHistoryCacheReceipt(), workRevision: work.summary.revision, readReceipt: view.getSnapshot().readReceipt,
      },
    };
    const preview = () => buildMessageStreamRenderProjection({
      historyView: view, historySnapshot: view.getSnapshot(), historyLiveMessages: [tool],
      isSessionStreaming: true, generatedFilesItemCache: new Map(), buildRaw: () => { throw new Error(); },
    }).items.flatMap(item => item.type === 'work_group' ? item.deferred?.lines ?? [] : []);
    try {
      expect(preview()).toMatchObject([{ key: 'previous' }, { key: 'next', kind: 'tool', status: 'running' }]);
      view.applyWorkPatch({
        version: 1, sessionId: 'session', baseRevision: work.summary.revision,
        item: { ...work, summary: { ...work.summary, revision: 'updated',
          lines: [{ kind: 'thinking', key: 'after', text: 'next step' }] } },
      });
      expect(preview()).toEqual([{ kind: 'thinking', key: 'after', text: 'next step' }]);
    } finally {
      view.setActive(false);
    }
  });

  it.each([
    ['without the tool lines', []],
    ['with split command lines for the tool', [
      { kind: 'tool' as const, key: 'next:action:0', toolName: 'exec', descriptor: { kind: 'command' } as never, status: 'running' as const },
    ]],
  ])('keeps a remote tool visible exactly once when a read started before it finishes %s', async (_name, extraLines) => {
    const items = projectHistoryView([row('user'), {
      ...row('previous'), role: 'thinking' as const, content: 'previous step', createdAt: '2026-09-08T00:00:02Z',
    }], true);
    const work = items.at(-1);
    if (work?.type !== 'work') throw new Error('Missing work group');
    work.summary.lines = [{ kind: 'thinking', key: 'previous', text: 'previous step' }];
    let release: (() => void) | undefined;
    let served = items;
    let gate: Promise<void> | undefined;
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => {
        await gate;
        return { version: 1, items: served, hasMore: false, nextCursor: null };
      },
      details: async () => { throw new Error('Unexpected details read'); },
      expanded: async () => undefined,
    });
    await view.refresh();
    gate = new Promise<void>(resolve => { release = resolve; });
    const inFlight = view.refresh();
    const tool: HistoryChatMessage = {
      ...row('next'), role: 'tool_use', toolName: 'exec', toolUseId: 'call', toolInput: null,
      remoteToolReceipt: {
        ...nextHistoryCacheReceipt(), workRevision: work.summary.revision, readReceipt: view.getSnapshot().readReceipt,
      },
    };
    const preview = () => buildMessageStreamRenderProjection({
      historyView: view, historySnapshot: view.getSnapshot(), historyLiveMessages: [tool],
      isSessionStreaming: true, generatedFilesItemCache: new Map(), buildRaw: () => { throw new Error(); },
    }).items.flatMap(item => item.type === 'work_group' ? item.deferred?.lines ?? [] : []);
    try {
      served = [...items.slice(0, -1), {
        ...work, summary: { ...work.summary, revision: 'older-read', lines: [...(work.summary.lines ?? []), ...extraLines] },
      }];
      release?.();
      await inFlight;
      expect(view.getSnapshot().items.at(-1)).toMatchObject({ summary: { revision: 'older-read' } });
      expect(preview().filter(line => line.key === 'next' || line.key.startsWith('next:'))).toHaveLength(1);
      expect(preview()[0]).toMatchObject({ key: 'previous' });
    } finally {
      view.setActive(false);
    }
  });

  it.each([false, true])('lets a newer empty page retire a receipt before the raw deletion push arrives (streamed=%s)', async (streamed) => {
    const { view, render, setSource } = fixture();
    const readReceipt = nextHistoryCacheReceipt();
    let received = { ...row('reply', streamed), cacheReceipt: nextHistoryCacheReceipt() };
    view.setActive(false);
    await view.restoreCachedView(async () => ({ ...view.getSnapshot(), ready: true, readReceipt }));
    expect(render([received]).text).toContain('visible answer');
    received = { ...received, isStreaming: false };
    setSource([]);
    view.setActive(true);
    await view.refresh();
    expect(render([received]).items).toEqual([]);
    view.setActive(false);
    expect(render([received]).items).toEqual([]);
    expect(render([received]).state.tail.size).toBe(0);
    expect(render([received]).state.pending.size).toBe(0);
  });

  it('keeps a received answer whose timestamp is earlier than the cached page tail', async () => {
    const { view, render, setSource } = fixture();
    const later = row('user');
    const readReceipt = nextHistoryCacheReceipt();
    const received = { ...row('reply'), cacheReceipt: nextHistoryCacheReceipt() };
    view.setActive(false);
    await view.restoreCachedView(async () => ({ items: projectHistoryView([later], false), details: new Map(),
      expanded: new Set(), nextCursor: null, hasMore: false, loading: false, ready: true, error: null, readReceipt }));
    expect(render([received]).text).toContain('visible answer');
    setSource([received, later]);
    view.setActive(true);
    await view.refresh();
    const result = render([received]);
    expect(result.items.filter(item => item.type === 'message').map(item => item.message.clientId))
      .toEqual(['reply', 'user']);
    expect(result.state.tail.size).toBe(0);
    view.setActive(false);
  });

  it('renders a later list receipt instead of the old cached body', async () => {
    const { view, render, setSource } = fixture();
    const old = { ...row('reply'), content: 'old cached body' };
    const readReceipt = nextHistoryCacheReceipt();
    const received = { ...old, content: 'updated received body', cacheReceipt: nextHistoryCacheReceipt() };
    view.setActive(false);
    await view.restoreCachedView(async () => ({ items: projectHistoryView([old], false), details: new Map(),
      expanded: new Set(), nextCursor: null, hasMore: false, loading: false, ready: true, error: null,
      readReceipt }));
    expect(render([received]).text).toContain('updated received body');
    expect(render([received]).text).not.toContain('old cached body');
    setSource([{ ...old, content: 'authoritative body' }]);
    view.setActive(true);
    await view.refresh();
    expect(render([received]).text).toContain('authoritative body');
    expect(render([received]).text).not.toContain('updated received body');
    view.setActive(false);
  });

  it.each([false, true])('places a late harness boundary before the reserved send (history ready=%s)', async (ready) => {
    const { view, render, setSource } = fixture();
    if (ready) await view.refresh();
    const previous = row('user');
    const sent = reserveRemoteUser({ ...row('sent'), role: 'user' as const, isPendingPersist: true }, [previous]);
    const boundary: HistoryChatMessage = { ...row('switch'), systemCardType: 'agent-switch',
      createdAt: '2026-09-08T00:00:02Z' };
    const raw = [previous, sent, boundary];
    const ids = () => render(raw).items.filter((item) => item.type === 'message').map((item) => item.message.clientId);
    const { localSendPrecedingClientIds: _reservation, ...localPending } = sent;
    expect(projectRemoteUsers([previous, localPending, boundary]).map((message) => message.clientId))
      .toEqual(['user', 'switch', 'sent']);
    expect(projectRemoteUsers(raw).map((message) => message.clientId)).toEqual(['user', 'switch', 'sent']);
    if (!ready) expect(ids()).toEqual(['user', 'switch', 'sent']);
    setSource([previous, boundary]);
    await view.refresh();
    expect(ids()).toEqual(['user', 'switch', 'sent']);
    raw[1] = { ...sent, id: 'db-sent', isPendingPersist: undefined };
    expect(ids()).toEqual(['user', 'switch', 'sent']);
    setSource([previous, boundary, raw[1]]);
    await view.refresh();
    expect(ids()).toEqual(['user', 'switch', 'sent']);
    view.setActive(false);
  });

  it('does not pull a later harness switch across a reply into an earlier send', () => {
    const previous = row('user');
    const sent = reserveRemoteUser({ ...row('sent'), role: 'user' as const }, [previous]);
    const reply = row('reply');
    const boundary = { ...row('switch'), systemCardType: 'agent-switch' as const };
    const next = reserveRemoteUser({ ...row('next'), role: 'user' as const }, [previous, sent, reply]);
    expect(projectRemoteUsers([previous, sent, reply, next, boundary]).map((message) => message.clientId))
      .toEqual(['user', 'sent', 'reply', 'switch', 'next']);
  });

  it.each([false, true])('keeps consecutive switches with their sends without a reply (next echoed=%s)', (echoed) => {
    const previous = row('user');
    const firstSwitch = { ...row('switch-first'), systemCardType: 'agent-switch' as const };
    const secondSwitch = { ...row('switch-next'), systemCardType: 'agent-switch' as const };
    const first = reserveRemoteUser({ ...row('first'), role: 'user' as const }, [previous]);
    const next = reserveRemoteUser({ ...row('next'), role: 'user' as const,
      isPendingPersist: !echoed }, [previous, firstSwitch, first]);
    const raw = [previous, firstSwitch, first, secondSwitch, next];
    const expected = ['user', 'switch-first', 'first', 'switch-next', 'next'];
    expect(projectRemoteUsers(raw).map((message) => message.clientId)).toEqual(expected);
    expect(projectRemoteUsers(raw, new Set(['user', 'switch-first'])).map((message) => message.clientId)).toEqual(expected);
    const confirmedIds = new Set(expected);
    expect(projectRemoteUsers(confirmRemoteUsers(raw, confirmedIds), confirmedIds).map((message) => message.clientId)).toEqual(expected);
  });

  it('shows a list-pushed reply after a restored snapshot until the page read covers it', async () => {
    const { view, render, setSource } = fixture();
    const reply = { ...row('reply'), content: 'prefetched reply', createdAt: '2026-09-08T00:00:09Z' };
    const pendingUser = { ...row('typing'), role: 'user' as const, content: 'local draft send',
      isPendingPersist: true, createdAt: '2026-09-08T00:00:10Z' };
    view.setActive(false);
    await view.restoreCachedView(async () => ({ items: projectHistoryView([row('user')], false), details: new Map(),
      expanded: new Set(), nextCursor: null, hasMore: false, loading: false, ready: true, error: null }));
    const restored = render([row('user'), reply, pendingUser]);
    expect(restored.state.tail).toEqual(new Set(['reply', 'typing']));
    expect(restored.text).toContain('prefetched reply');
    expect(restored.text.split('local draft send')).toHaveLength(2);
    setSource([row('user'), reply]);
    view.setActive(true);
    await view.refresh();
    const fresh = render([row('user'), reply]);
    expect(fresh.state.tail.size).toBe(0);
    expect(fresh.text.split('prefetched reply')).toHaveLength(2);
    view.setActive(false);
  });

  it('keeps the live tail after history when the last send reservation retires', async () => {
    const { view, render, setSource } = fixture();
    await view.refresh();
    const sent = reserveRemoteUser({ ...row('sent'), role: 'user' as const }, [row('user')]);
    const reply = { ...row('reply', true), content: 'current answer',
      turnUsageDetails: buildTurnUsageDetails({ inputTokens: 3, outputTokens: 1 })! };
    const raw = [row('user'), reply, sent];
    render(raw);
    const { localSendPrecedingClientIds: _reservation, ...hostUser } = sent;
    setSource([row('user'), hostUser]);
    await view.refresh();
    const historyIds = new Set(['user', 'sent']);
    const confirmed = confirmRemoteUsers(raw, historyIds);
    expect(confirmed.every((message) => !message.localSendPrecedingClientIds)).toBe(true);
    const display = projectRemoteUsers(confirmed, historyIds);
    expect(display.map((message) => message.clientId)).toEqual(['user', 'sent', 'reply']);
    expect(render(confirmed).items.filter((item) => item.type === 'message')
      .map((item) => item.message.clientId)).toEqual(['user', 'sent', 'reply']);
    const visible = selectVisibleMessages(display);
    const finals = collectTurnFinalAssistantClientIds(visible);
    expect(finals).toEqual(new Set(['reply']));
    expect(findLastUserMessageClientId(visible)).toBe('sent');
    expect(planSessionBelongsToLatestUserTurn(display, ['reply'])).toBe(true);
    expect(deriveNavRailEntries(visible).at(-1)?.answerExcerpt).toBe('current answer');
    expect(collectAssistantTurnUsageDetails(display, finals).get('reply')?.totalTokens).toBe(4);
    const second = reserveRemoteUser({ ...row('second'), role: 'user' as const }, display);
    const secondReply = row('second-reply', true);
    expect(projectRemoteUsers([...confirmed, secondReply, second], historyIds)
      .map((message) => message.clientId)).toEqual(['user', 'sent', 'reply', 'second', 'second-reply']);
    expect(projectRemoteUsers(confirmed)).toEqual(confirmed);
    setSource([]);
    await view.refresh();
    expect(render(confirmed).items.filter((item) => item.type === 'message' && item.message.clientId === 'sent')).toEqual([]);
    view.setActive(false);
  });

  it('keeps turn actions, navigation, plans and usage aligned through skewed consecutive sends', () => {
    const oldAnswer = { ...row('old-answer'), content: 'old answer',
      turnUsageDetails: buildTurnUsageDetails({ inputTokens: 100, outputTokens: 1 })! };
    const history = [row('user'), oldAnswer];
    const sent = reserveRemoteUser({ ...row('sent'), role: 'user' as const }, history);
    const internal = { ...row('internal'), parentToolUseId: 'toolu_subagent',
      turnUsageDetails: buildTurnUsageDetails({ inputTokens: 5, outputTokens: 2 })! };
    const reply = { ...row('reply'), content: 'current answer',
      turnUsageDetails: buildTurnUsageDetails({ inputTokens: 3, outputTokens: 1 })! };
    const second = reserveRemoteUser({ ...row('second'), role: 'user' as const }, [...history, sent, internal, reply]);
    const secondReply = { ...row('second-reply'), content: 'second answer' };
    const display = projectRemoteUsers([...history, internal, reply, secondReply, second, sent]);
    const visible = selectVisibleMessages(display);
    expect(visible.map((message) => message.clientId)).toEqual(['user', 'old-answer', 'sent', 'reply', 'second', 'second-reply']);
    const finals = collectTurnFinalAssistantClientIds(visible);
    expect(finals).toEqual(new Set(['old-answer', 'reply', 'second-reply']));
    expect(findLastUserMessageClientId(visible)).toBe('second');
    expect(planSessionBelongsToLatestUserTurn(display, ['second-reply'])).toBe(true);
    expect(planSessionBelongsToLatestUserTurn(display, ['reply'])).toBe(false);
    expect(deriveNavRailEntries(visible).map((entry) => entry.answerExcerpt)).toEqual(['old answer', 'current answer', 'second answer']);
    expect(collectAssistantTurnUsageDetails(display, finals).get('reply')?.totalTokens).toBe(11);
    const source = readFileSync(new URL('../components/chat/MessageStream.tsx', import.meta.url), 'utf8');
    expect(source).toContain('visibleMessagesProjection(displayMessages)');
    expect(source).toContain('selectVisibleMessages(metadataMessages)');
    expect(source).toContain('const metadataMessages = metadataProjection(displayMessages)');
    expect(source).toContain('planSessionBelongsToLatestUserTurn(metadataMessages,');
    expect(source).toContain('findFirstUserMessageClientId(metadataMessages,');
    expect(source).toContain('collectAssistantTurnUsageDetails(metadataMessages,');
  });

  it.each([{ predecessors: [] as string[] }, { predecessors: ['removed'] }, { predecessors: ['user'] }])('anchors a send after late history with $predecessors', async ({ predecessors }) => {
    const { view, render, setSource } = fixture();
    const sent = reserveRemoteUser({ ...row('sent'), role: 'user' as const }, predecessors.map((id) => row(id)));
    const reply = { ...row('reply', true), content: 'first reply' };
    expect(render([reply, sent]).items.filter((item) => item.type === 'message').map((item) => item.message.clientId)).toEqual(['sent', 'reply']);
    const late = { ...row('late'), role: 'user' as const, content: 'newer historical question' };
    setSource([row('user'), late]);
    await view.refresh();
    expect(render([reply, row('user'), late, sent]).items.filter((item) => item.type === 'message').map((item) => item.message.clientId)).toEqual(['user', 'late', 'sent', 'reply']);
    const second = reserveRemoteUser({ ...row('second'), role: 'user' as const }, [sent, reply]);
    const secondReply = { ...row('second-reply', true), content: 'second reply' };
    expect(render([reply, secondReply, row('user'), late, second, sent]).items.filter((item) => item.type === 'message').map((item) => item.message.clientId)).toEqual(['user', 'late', 'sent', 'reply', 'second', 'second-reply']);
    view.setActive(false);
  });

  it.each([false, true])('keeps a sent user through DB echo and stale history, ready=%s', async (ready) => {
    const { view, render, setSource } = fixture();
    if (ready) await view.refresh();
    const pending = reserveRemoteUser({ ...row('sent'), role: 'user' as const, content: 'sent text', isPendingPersist: true }, [row('user')]);
    expect(render([row('user'), pending]).text).toContain('sent text');
    const echo = { ...pending, isPendingPersist: undefined, id: 'db-sent' };
    await view.refresh();
    expect(render([row('user'), echo]).items.filter((item) => item.type === 'message' && item.message.clientId === 'sent')).toHaveLength(1);
    const authoritative = { ...row('sent'), role: 'user' as const, content: 'authoritative sent' };
    setSource([row('user'), authoritative]);
    await view.refresh();
    const confirmed = confirmRemoteUsers([echo], new Set(['sent']));
    expect(confirmed[0].localSendPrecedingClientIds).toBeUndefined();
    expect(render(confirmed).text).toContain('authoritative sent');
    setSource([]);
    await view.refresh();
    expect(render(confirmed).text).not.toContain('sent text');
    expect(render([]).items).toEqual([]);
    view.setActive(false);
  });

  it.each(['2000-01-01', '2040-01-01'])('keeps user before its reply regardless of controller clock %s', async (createdAt) => {
    const { view, render } = fixture();
    await view.refresh();
    const pending = reserveRemoteUser({ ...row('sent'), role: 'user' as const, createdAt }, [row('user')]);
    const answer = row('answer', true);
    const result = render([row('user'), answer, pending]);
    expect(result.items.filter((item) => item.type === 'message').map((item) => item.message.clientId)).toEqual(['user', 'sent', 'answer']);
    const second = reserveRemoteUser({ ...row('second'), role: 'user' as const }, [row('user'), pending, answer]);
    expect(projectRemoteUsers([row('user'), second, answer, pending]).map((item) => item.clientId)).toEqual(['user', 'sent', 'answer', 'second']);
    view.setActive(false);
  });

  it('keeps finalized prose through the first stale page and takes over once by clientId', async () => {
    const { view, render, setSource } = fixture();
    expect(render([row('answer', true)]).text).toContain('visible answer');
    expect(render([row('answer')]).text).toContain('visible answer');
    await view.refresh();
    expect(render([row('answer')]).text).toContain('visible answer');
    expect(render([{ ...row('answer'), id: 'persisted-id', rowid: 42 }]).text).toContain('visible answer');
    await view.refresh();
    expect(render([row('answer')]).text).toContain('visible answer');
    setSource([row('user'), { ...row('answer'), id: 'persisted-id', content: 'authoritative answer' }]);
    await view.refresh();
    const final = render([row('answer')]);
    expect(final.state.pending.size).toBe(0);
    expect(final.text).not.toContain('visible answer');
    expect(final.items.filter((item) => item.type === 'message' && item.message.clientId === 'answer')).toHaveLength(1);
    expect(final.text).toContain('authoritative answer');
    view.setActive(false);
  });

  it('retains local pending user bubbles while the assistant awaits history', async () => {
    const { view, render } = fixture();
    await view.refresh();
    render([row('answer', true)]);
    const pending: HistoryChatMessage = { ...row('pending'), role: 'user', content: 'queued follow-up', isPendingPersist: true };
    const final = render([row('answer'), pending]);
    expect(final.text).toContain('visible answer');
    expect(final.text).toContain('queued follow-up');
    expect(final.items.filter((item) => item.type === 'message').map((item) => item.message.clientId)).toEqual(['user', 'answer', 'pending']);
    view.setActive(false);
  });

  it('does not resurrect finalized raw rows after removal, reset or a source switch', async () => {
    const { view, render } = fixture();
    await view.refresh();
    expect(render([row('old')]).text).not.toContain('visible answer');
    render([row('answer', true)]);
    render([]);
    expect(render([row('answer')]).text).not.toContain('visible answer');
    render([row('answer', true)]);
    view.reset();
    render([row('answer')]);
    await view.refresh();
    expect(render([row('answer')]).text).not.toContain('visible answer');
    const replacement = fixture();
    await replacement.view.refresh();
    expect(replacement.render([row('answer')]).text).not.toContain('visible answer');
    replacement.view.setActive(false);
    view.setActive(false);
  });
});

it.each(['paused', 'error'])('shows a %s companion cloud search hit in the regular session history', async companionStatus => {
  const botId = resolveCompanionCloudScrollbackBotId({
    botChatIdentity: null, companionStatus, remoteDeviceId: null, readOnly: false, sideChatCreatedAt: null,
    session: { status: 'active', companion: { role: 'canonical', id: 'companion' } },
  });
  const { view, setSource } = fixture();
  const local = [row('user')];
  const prependMessages = botId ? [{ ...row('cloud-history:old'), id: 'cloud:old' }] : [];
  setSource(local);
  try {
    await view.refresh();
    const historyLiveMessages = mergeCloudPrependMessages(prependMessages, local, null)
      .map(message => ({ ...message, id: message.id ?? message.clientId, createdAt: message.createdAt ?? '' }));
    const { items } = buildMessageStreamRenderProjection({
      historyView: view, historySnapshot: view.getSnapshot(), historyLiveMessages,
      includeCloudScrollback: prependMessages.length > 0,
      isSessionStreaming: false, generatedFilesItemCache: new Map(),
      buildRaw: () => { throw new Error('Expected a ready history view'); },
    });
    expect(items.flatMap(item => item.type === 'message' ? [item.message.id] : [])).toEqual(['cloud:old', 'user']);
  } finally {
    view.setActive(false);
  }
});

it('keeps older companion questions and replies before the local outline without reviving raw history', async () => {
  const { view, setSource } = fixture();
  const cloud = (key: string, role: 'user' | 'assistant', at: number): HistoryChatMessage => ({
    id: 'cloud:' + key, clientId: 'cloud-history:' + key, role, content: key, createdAt: new Date(at).toISOString(),
  });
  const first = cloud('early', 'user', 1000);
  const reply = cloud('answer', 'assistant', 2000);
  const recent = { ...row('user'), createdAt: new Date(3500).toISOString() };
  const mirrored = cloud('mirror', 'user', Date.parse(recent.createdAt));
  const direct = { ...row('chat-direct:device:direct'), createdAt: new Date(4000).toISOString() };
  const local = [recent, direct];
  const loaded = [first, reply, mirrored, cloud('direct', 'assistant', 3000)];
  setSource(local);
  try {
    await view.refresh();
    const snapshot = view.getSnapshot();
    const stored = structuredClone(snapshot.items);
    const raw = [...loaded, ...local, row('unrelated')];
    const render = (historyLiveMessages: HistoryChatMessage[], botSessionId?: string) =>
      buildMessageStreamRenderProjection({
        historyView: view, historySnapshot: snapshot, historyLiveMessages,
        isSessionStreaming: false, generatedFilesItemCache: new Map(), renderOptions: { botSessionId },
        buildRaw: () => { throw new Error('Expected a ready history view'); },
      }).items.flatMap(item => item.type === 'message' ? [item.message.clientId] : []);
    const localIds = local.map(message => message.clientId);
    expect(render(raw, 'companion')).toEqual([first.clientId, reply.clientId, ...localIds]);
    expect(render([cloud('previous', 'user', 500), ...raw], 'companion'))
      .toEqual(['cloud-history:previous', first.clientId, reply.clientId, ...localIds]);
    expect(render(local, 'companion')).toEqual(localIds);
    expect(render(raw)).toEqual(localIds);
    expect(view.getSnapshot().items).toEqual(stored);
  } finally {
    view.setActive(false);
  }
});

it.each([false, true])('builds the displayed source and retains tool results (ready=%s)', async ready => {
  const historyRows: HistoryChatMessage[] = [row('user'),
    { ...row('call'), role: 'tool_use', toolName: 'Read', toolUseId: 'tool', toolInput: {} },
    { ...row('result'), role: 'tool_result', toolUseId: 'tool', content: 'Tool output' },
    { ...row('cached'), content: 'Cached answer' }];
  const view = new HistoryViewController<HistoryChatMessage>({
    page: async () => ({ version: 1, items: [{ type: 'messages', key: 'page', messages: historyRows }], hasMore: false, nextCursor: null }),
    details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => undefined,
  });
  if (ready) await view.refresh();
  const buildRaw = vi.fn(() => buildRenderItems([{ ...row('raw'), content: 'Raw answer' }]));
  const result = buildMessageStreamRenderProjection({
    historyView: view, historySnapshot: view.getSnapshot(), historyLiveMessages: [],
    isSessionStreaming: false, generatedFilesItemCache: new Map(), buildRaw,
  });
  expect(result.items.filter(item => item.type === 'message').map(item => item.message.content))
    .toContain(ready ? 'Cached answer' : 'Raw answer');
  expect(JSON.stringify(result.items)).not.toContain(ready ? 'Raw answer' : 'Cached answer');
  expect(buildRaw).toHaveBeenCalledTimes(ready ? 0 : 1);
  if (ready) {
    const work = result.items.find(item => item.type === 'work_group');
    const tool = work?.type === 'work_group' ? work.children.find(item => item.type === 'tool_segment') : undefined;
    expect(tool?.type === 'tool_segment' && tool.resultMap.get('call')).toBe('Tool output');
  } else {
    expect(result.singleResultMap).toBe(buildRaw.mock.results[0].value.singleResultMap);
  }
  view.setActive(false);
});

it.each([true, false])('places desktop async ask_user at its reply slot and excludes human wait from post-answer work (ready=%s)', async (ready) => {
  const base = Date.parse('2026-09-08T00:00:00Z');
  const at = (sec: number) => new Date(base + sec * 1000).toISOString();
  const rows: HistoryChatMessage[] = [
    { id: 'u1', clientId: 'u1', role: 'user', content: '出方案并开工', createdAt: at(0) },
    { id: 'th1', clientId: 'th1', role: 'thinking', content: '调研中', thinkingDurationMs: 20_000, createdAt: at(10) },
    {
      id: 'ask1', clientId: 'ask1', role: 'ask_user', content: '照此开工？', createdAt: at(31),
      askUserRequestId: 'async-question:d1', askUserStatus: 'answered',
      askUserQuestions: [{ id: 'async-question:d1', question: '照此开工？' }],
      askUserAnswers: { 'async-question:d1': '照此开工' },
    },
    { id: 'a1', clientId: 'a1', role: 'assistant', content: '方案如下，请确认。', createdAt: at(35), turnCompleted: true },
    {
      id: 'reply1', clientId: 'question-reply:answered:async-question:d1:deadbeef',
      role: 'user', content: '', isSyntheticTrigger: true, createdAt: at(300),
    },
    { id: 'th2', clientId: 'th2', role: 'thinking', content: '实施中', thinkingDurationMs: 20_000, createdAt: at(305) },
    { id: 'a2', clientId: 'a2', role: 'assistant', content: '已完成。', createdAt: at(335), turnCompleted: true },
  ];
  const view = new HistoryViewController<HistoryChatMessage>({
    page: async () => ({ version: 1, items: [{ type: 'messages', key: 'page', messages: rows }], hasMore: false, nextCursor: null }),
    details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => undefined,
  });
  if (ready) await view.refresh();
  try {
    const result = buildMessageStreamRenderProjection({
      historyView: view, historySnapshot: view.getSnapshot(), historyLiveMessages: [],
      isSessionStreaming: false, generatedFilesItemCache: new Map(),
      buildRaw: () => ({
        ...buildRenderItems(rows),
        items: groupWorkRuns(buildRenderItems(rows).items, false),
      }),
    });
    const visibleKinds = result.items
      .filter((item) => !(item.type === 'message' && item.message.isSyntheticTrigger))
      .map((item) => item.type === 'work_group' ? 'work_group' : item.type === 'message' ? `${item.message.role}:${item.message.clientId}` : item.type);
    expect(visibleKinds).toEqual(['user:u1', 'work_group', 'assistant:a1', 'ask_user:ask1', 'work_group', 'assistant:a2']);
    const workGroups = result.items.filter((item) => item.type === 'work_group');
    expect(workGroups[1]?.type === 'work_group' ? workGroups[1].durationMs : undefined).toBe(30_000);
  } finally {
    view.setActive(false);
  }
});

it('hides expired-hydrated ask_user rows in historyView while still pending and reveals them once settled', async () => {
  const base = Date.parse('2026-12-10T01:53:00Z');
  const at = (sec: number) => new Date(base + sec * 1000).toISOString();
  const rows: HistoryChatMessage[] = [
    {
      id: 'ask-withdrawn', clientId: 'ask-withdrawn', role: 'ask_user', content: 'Old question?', createdAt: at(0),
      askUserRequestId: 'async-question:old', askUserStatus: 'expired', askUserWithdrawalReason: 'merged',
      askUserQuestions: [{ id: 'async-question:old', question: 'Old question?' }],
    },
    {
      id: 'ask-pending', clientId: 'ask-pending', role: 'ask_user', content: 'Fix 3 issues?', createdAt: at(10),
      askUserRequestId: 'async-question:live-1', askUserStatus: 'expired',
      askUserQuestions: [{ id: 'async-question:live-1', question: 'Fix 3 issues?' }],
    },
    { id: 'a1', clientId: 'a1', role: 'assistant', content: 'Summary text.', createdAt: at(15), turnCompleted: true },
  ];
  const view = new HistoryViewController<HistoryChatMessage>({
    page: async () => ({ version: 1, items: [{ type: 'messages', key: 'page', messages: rows }], hasMore: false, nextCursor: null }),
    details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => undefined,
  });
  await view.refresh();
  const historyProjection = createStreamingMessageProjection();
  try {
    const whilePending = buildMessageStreamRenderProjection({
      historyView: view,
      historySnapshot: view.getSnapshot(),
      historyLiveMessages: [],
      isSessionStreaming: false,
      historyProjection,
      generatedFilesItemCache: new Map(),
      renderOptions: { pendingAskUserRequestIds: new Set(['async-question:live-1']) },
      buildRaw: () => ({ ...buildRenderItems(rows), items: groupWorkRuns(buildRenderItems(rows).items, false) }),
    });
    const pendingAskIds = whilePending.items
      .filter((item) => item.type === 'message' && item.message.role === 'ask_user')
      .map((item) => item.type === 'message' ? item.message.askUserRequestId : '');
    expect(pendingAskIds).toEqual(['async-question:old']);

    const afterDismiss = buildMessageStreamRenderProjection({
      historyView: view,
      historySnapshot: view.getSnapshot(),
      historyLiveMessages: [],
      isSessionStreaming: false,
      historyProjection,
      generatedFilesItemCache: new Map(),
      renderOptions: { pendingAskUserRequestIds: undefined },
      buildRaw: () => ({ ...buildRenderItems(rows), items: groupWorkRuns(buildRenderItems(rows).items, false) }),
    });
    const settledAskIds = afterDismiss.items
      .filter((item) => item.type === 'message' && item.message.role === 'ask_user')
      .map((item) => item.type === 'message' ? item.message.askUserRequestId : '');
    expect(settledAskIds).toEqual(['async-question:old', 'async-question:live-1']);

    const afterAnswerBeforeSnapshotRefresh = buildMessageStreamRenderProjection({
      historyView: view,
      historySnapshot: view.getSnapshot(),
      historyLiveMessages: [
        {
          id: 'ask-pending',
          clientId: 'ask-pending',
          role: 'ask_user',
          content: 'Fix 3 issues?',
          createdAt: at(10),
          askUserRequestId: 'async-question:live-1',
          askUserStatus: 'answered',
          askUserAnswers: { 'async-question:live-1': '先不管' },
          askUserReply: '先不管',
          askUserQuestions: [{ id: 'async-question:live-1', question: 'Fix 3 issues?' }],
        },
      ],
      isSessionStreaming: false,
      historyProjection,
      generatedFilesItemCache: new Map(),
      renderOptions: { pendingAskUserRequestIds: undefined },
      buildRaw: () => ({ ...buildRenderItems(rows), items: groupWorkRuns(buildRenderItems(rows).items, false) }),
    });
    const answeredItem = afterAnswerBeforeSnapshotRefresh.items.find(
      (item) => item.type === 'message' && item.message.askUserRequestId === 'async-question:live-1',
    );
    expect(answeredItem?.type === 'message' ? answeredItem.message : null).toMatchObject({
      askUserStatus: 'answered',
      askUserAnswers: { 'async-question:live-1': '先不管' },
      askUserReply: '先不管',
    });
  } finally {
    view.setActive(false);
  }
});
