/**
 * ghostCardRenderItems.test.ts — 卡槽③在 buildRenderItems 里的配对/锚定/抑制。
 * 纯函数直测(与 buildRenderItemsKeyStability 同 pattern):
 * - settled:tool_result 顶层 xdt_card_id + store ready → ghost_card item +
 *   该调用的媒体贡献被抑制(同段其它工具不受影响);missing → 不抑制走 generic;
 *   loading/未知 → 抑制但不出卡(等取件落定);
 * - in-flight:claude 精确 toolUseId 锚 / codex 同 ghostId 启发式按序认领;
 *   已 settled 的卡不被活卡锚定重复认领;
 * - key 稳定性:`ghostcard-${clientId}`。
 */

import { describe, it, expect, vi } from 'vitest';
import { buildRenderItems, buildCachedRenderItems, type RenderItem } from '../components/chat/MessageStream';
import type { ChatMessage } from '@/lib/makerChatStore';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { makerChatStore, mapServerMessages } from '@/lib/makerChatStore';
import type { Session } from '@cindy/maker-core';
import { createMessagePersistence, type MessagePersistencePorts } from '../../main/messagePersistBroadcaster';
import { persistSessionStreamEventCore } from '../../main/maker-ipc/sessionEventStreamCore';
import type { GhostCardSnapshot, GhostCardEntry, GhostLiveCard } from '@/cindy-brain/ghostCardStore';
import { __resetGhostCardStoreForTest, getGhostCardSnapshot, ingestCardPush } from '@/cindy-brain/ghostCardStore';
import type { TurnChangeSetSummary } from '../../shared/turnChangeSet';
import { AcpUpdateTranslator } from '../../../../../packages/maker-core/src/agents/acp/translator.js';

const GHOST_TOOL = 'mcp__cindy__ghost_call';
const HASH = 'a'.repeat(64);
const IMG = `cindy-media://blobs/${HASH}.png`;

const mkGhostCall = (id: string, ghostId = 'cindy-art', tool = 'gen_image'): ChatMessage => ({
  clientId: id,
  role: 'tool_use',
  content: '',
  toolUseId: `tu-${id}`,
  toolName: GHOST_TOOL,
  toolInput: { ghost_id: ghostId, tool },
});

const mkResult = (id: string, toolUseId: string, body: Record<string, unknown>): ChatMessage => ({
  clientId: id,
  role: 'tool_result',
  content: JSON.stringify(body),
  toolUseId,
});

function snapshot(
  cards: Record<string, GhostCardEntry>,
  liveCards: GhostLiveCard[] = [],
): GhostCardSnapshot {
  return { version: 1, byCallId: new Map(Object.entries(cards)), liveCards };
}

const readyEntry = (ghostId = 'cindy-art'): Extract<GhostCardEntry, { status: 'ready' }> => ({
  status: 'ready',
  ghostId,
  html: '<p>card</p>',
  height: 240,
});

function itemsOf(messages: ChatMessage[], snap?: GhostCardSnapshot, sessionId = 'session-a'): RenderItem[] {
  return buildRenderItems(messages, undefined, snap, { sessionId }).items;
}

type ToolRow = Parameters<typeof mapServerMessages>[0][number];

function cardPersistence(id: string, onCreated?: (payload: unknown) => void) {
  const rows = new Map<string, ToolRow>();
  const persistence = createMessagePersistence({
    broadcastTap: { captureDataOwnerBroadcastScope: () => null },
    createDbMessage: async (_id: string, body: { clientId: string; createdAt: number }) => {
      const row = JSON.parse(JSON.stringify({ ...body, sessionId: id, createdAt: new Date(body.createdAt).toISOString() }));
      rows.set(body.clientId, row);
      onCreated?.({ sessionId: id, message: row });
      return row;
    },
    updateDbMessageContent: async (_id: string, clientId: string, content: unknown) => {
      const row = rows.get(clientId);
      if (row) row.content = JSON.parse(JSON.stringify(content));
      return row;
    },
    broadcastMessageRow: (sessionId: string, message: ToolRow) => onCreated?.({ sessionId, message }),
    commitMessageMediaRefs: async () => {},
    findVisibleToolUseMessageByAliases: async () => null,
  } as unknown as MessagePersistencePorts);
  return {
    rows,
    persist(events: ReturnType<AcpUpdateTranslator['handleUpdate']>) {
      for (const event of events) {
        persistSessionStreamEventCore({ persistence, orcaTeamServiceForEvents: null,
          log: { warn: () => {} }, broadcastSubagentRunsChanged: () => {},
        }, { id, agentKind: 'acp' } as Session, { event, eventAgentMeta: null });
      }
    },
    drain: persistence.drainPersistQueue,
  };
}

describe('ghost_card · live persisted tool identity', () => {
  it('pairs a cached ACP row with the MCP name from a truncated echo', () => {
    const cached = { ...mkGhostCall('g1'), toolName: 'Generate', acp: { kind: 'edit' } };
    const echo = { ...cached, acp: undefined, toolInput: {}, mcpToolName: 'mcp:cindy:ghost_call', remoteContentTruncated: true };
    const merged = makerChatStore.__hydratePersistedMessageForTest(cached, echo);
    expect(merged.toolInput).toBe(cached.toolInput);
    const items = itemsOf([merged, mkResult('r1', 'tu-g1', { xdt_card_id: 'card' })], snapshot({ card: readyEntry() }));
    expect(items.filter(item => item.type === 'ghost_card')).toHaveLength(1);
    expect(merged.acp).toBeUndefined();
    expect(makerChatStore.__hydratePersistedMessageForTest(merged, { ...echo, mcpToolName: 'mcp:cindy:stale' }).mcpToolName)
      .toBe(echo.mcpToolName);
  });

  // ACP harness §4, unit: reloading a corrected row used to work, but merging
  // its messages:created echo kept the old card. A truncated remote echo is
  // not authoritative and must not hide the card with the same missing key.
  it.each(['complete local row', 'truncated remote row'] as const)('hydrates a corrected ACP tool name from a %s', async (source) => {
    const id = 'card-identity-live';
    const deviceId = 'card-identity-device';
    const owner = getDataOwnerGeneration();
    setDataOwnerGeneration('card-test-owner');
    let onCreated!: (payload: unknown) => void;
    let onRemotePush!: (payload: unknown) => void;
    const subscribe = () => () => {};
    vi.stubGlobal('window', { electronAPI: {
      maker: { onEvent: subscribe, onStatusChanged: subscribe, onInputProjection: subscribe,
        onInteractionRequest: subscribe, onInteractionDismissed: subscribe },
      localDb: { messages: { onCreated: (cb: typeof onCreated) => { onCreated = cb; return () => {}; } } },
      deviceLink: { onRemotePush: (cb: typeof onRemotePush) => { onRemotePush = cb; return () => {}; } },
      onUsageMessageTurnCost: subscribe,
    } });
    makerChatStore.initGlobalListeners();
    try {
      const translator = new AcpUpdateTranslator({ blockIdPrefix: id, mcpServerNames: ['cindy'] });
      let truncate = false;
      const { rows, persist, drain } = cardPersistence(id, payload => {
        if (source === 'complete local row') {
          onCreated(payload);
        } else {
          const { sessionId, message } = payload as { sessionId: string; message: ToolRow };
          onRemotePush({ deviceId, channel: 'local-db:messages:created', payload: {
            sessionId,
            message: truncate ? {
              ...message,
              content: { toolUseId: 'read', toolName: 'Read project', input: '[remote content truncated: payload too large]' },
              agentMeta: { ...message.agentMeta, remoteContentTruncated: true },
            } : message,
          } });
        }
      });
      const snap = snapshot({ progress: readyEntry('demo') },
        [{ callId: 'progress', ghostId: 'demo', sessionId: id, toolUseId: 'read', receivedAt: 1 }]);
      const visible = () => itemsOf(makerChatStore.getSnapshot(id).messages, snap, id);
      persist(translator.handleUpdate({
        sessionUpdate: 'tool_call', toolCallId: 'read', title: 'Read project', name: GHOST_TOOL,
        rawInput: { ghost_id: 'demo', tool: 'make_card' },
      }));
      await drain();
      expect(visible().filter(item => item.type === 'ghost_card')).toHaveLength(1);

      truncate = source === 'truncated remote row';
      persist(translator.handleUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'read', name: 'Read' }));
      await drain();
      expect(rows.size).toBe(1);
      expect([...rows.values()][0]?.content).not.toHaveProperty('mcpToolName');
      const [current] = makerChatStore.getSnapshot(id).messages;
      expect(current).toMatchObject({ role: 'tool_use', toolName: 'Read project', toolUseId: 'read',
        toolInput: { ghost_id: 'demo', tool: 'make_card' } });
      const rendered = visible();
      expect(rendered.filter(item => item.type === 'ghost_card')).toHaveLength(truncate ? 1 : 0);
      if (!truncate) expect(rendered.some(item => item.type === 'tool_segment')).toBe(true);
      expect(current?.mcpToolName).toBe(truncate ? 'mcp:cindy:ghost_call' : undefined);
      expect(current?.remoteContentTruncated).toBeUndefined();
    } finally {
      makerChatStore.purgeSession(id);
      makerChatStore.__teardownGlobalListeners();
      setDataOwnerGeneration(owner.dataOwnerId, owner.generation);
      vi.unstubAllGlobals();
    }
  });
});

describe('ghost_card · settled 配对', () => {
  // ACP harness §4, unit: feed real ACP translations with friendly titles
  // and mixed results through the stream persister and history renderer.
  // #13597: the foreground case missed the separate background insert, which
  // dropped mcpToolName when a titled ghost_call began between turns.
  it.each(['turn', 'background'] as const)('reopens %s ACP tool history with the original title and two correctly paired cards', async (scope) => {
    const translator = new AcpUpdateTranslator({
      blockIdPrefix: 'acp-card-fixture',
      mcpServerNames: ['cindy'],
      takeMcpToolResult: ({ input }) => {
        const plugin = (input as { ghost_id: string }).ghost_id;
        return { fullText: JSON.stringify({ xdt_card_id: 'receipt-' + plugin }), isError: false };
      },
    });
    const events = [
      ...translator.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'first', name: 'mcp_cindy_ghost_call', title: 'First card', rawInput: { ghost_id: 'first', tool: 'make_card' } }),
      ...translator.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'second', name: 'mcp__cindy__ghost_call', title: 'Second card', rawInput: { ghost_id: 'second', tool: 'make_card' } }),
      ...translator.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'normal', name: 'mcp__cindy__example', title: '读取项目状态', rawInput: {} }),
      ...translator.handleUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'first', status: 'completed' }),
      ...translator.handleUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'second', status: 'completed', rawOutput: { xdt_card_id: 'native-second' } }),
    ];
    const { rows, persist, drain } = cardPersistence('session-a');
    persist(scope === 'background' ? events.map(event => ({ ...event, turnScope: scope })) : events);
    await drain();
    const messages = mapServerMessages([...rows.values()]);
    expect(messages.find(message => message.toolUseId === 'normal')).toMatchObject({
      toolName: '读取项目状态', mcpToolName: 'mcp:cindy:example', toolInput: {},
    });
    const items = itemsOf(messages, snapshot({ 'receipt-first': readyEntry('first'), 'native-second': readyEntry('second') }));
    expect(items.filter(item => item.type === 'ghost_card').map(item => [item.callId, item.toolCall.toolUseId])).toEqual([
      ['receipt-first', 'first'], ['native-second', 'second'],
    ]);
  });
  // Unit: the result uses the ordinary Host card id, while the named MCP call
  // carries only args. Progressive ghost_call fixtures do not cover this route.
  it('renders the Host card returned by a named startup plugin tool', () => {
    const call: ChatMessage = {
      ...mkGhostCall('startup'),
      toolName: 'mcp__cindy__ghost_start_library_find_529157ba331ac99bbeaa',
      toolInput: { args: { query: 'atlas' } },
    };
    const items = itemsOf([call, mkResult('result', 'tu-startup', { xdt_card_id: 'library-card' })],
      snapshot({ 'library-card': readyEntry('library') }));
    expect(items.find(item => item.type === 'ghost_card')).toMatchObject({
      callId: 'library-card', ghostId: 'library', settled: true,
    });
  });

  it('matches a live Codex startup card to its host-recorded alias', () => {
    const alias = 'ghost_start_library_find_529157ba331ac99bbeaa';
    const named: ChatMessage = {
      ...mkGhostCall('named'),
      toolName: `mcp:cindy:${alias}`,
      toolInput: { args: { query: 'atlas' } },
    };
    __resetGhostCardStoreForTest();
    try {
      ingestCardPush({
        callId: 'progress', ghostId: 'library', sessionId: 'session-a',
        toolUseId: null, startupToolName: alias, html: '<p>Progress</p>', height: 240,
      });
      const items = itemsOf([mkGhostCall('progressive', 'library'), named], getGhostCardSnapshot());
      expect(items.find(item => item.type === 'ghost_card')).toMatchObject({
        callId: 'progress', toolCall: { clientId: 'named' }, settled: false,
      });
    } finally {
      __resetGhostCardStoreForTest();
    }
  });
  // Unit regression: tool media and cindy-ui independently displayed the same
  // generated video. The existing Markdown image cases do not cover components.
  it('prefers a completed rich video over its tool fallback within the same turn', () => {
    const url = `cindy-media://blobs/${HASH}.mp4`;
    const body = '```cindy-ui\n' + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'v', kind: 'video', props: { src: url } }) + '\n```';
    const tool = [mkGhostCall('video'), mkResult('result', 'tu-video', { xdt_video_urls: [url], xdt_image_urls: [IMG] })];
    const answer: ChatMessage = { clientId: 'answer', role: 'assistant', content: body };
    const media = (rows: ChatMessage[]) => itemsOf(rows).flatMap(item => item.type === 'tool_media' ? item.items : []);
    expect(media([...tool, answer]).map(item => item.url)).toEqual([IMG]);
    expect(media([...tool, { ...answer, isStreaming: true }])).toHaveLength(2);
    expect(media([...tool, { clientId: 'next', role: 'user', content: 'again' }, answer])).toHaveLength(2);
  });

  // An unanchored mail push used to flash under an unrelated Gmail schema/read
  // call. Mail waits for its exact tool identity/result, unlike progress cards.
  it('does not guess which in-flight mailbox call owns a mail card', () => {
    const entry = { ...readyEntry('gmail'), html: `<div data-cindy-mail="${JSON.stringify({
      accountId: 'a', draftId: 'd', key: '12345678-1234-1234-1234-123456789abc', from: '',
      fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: '' })),
      attachments: [], state: 'draft', status: 'Saved', sendLabel: 'Send', fromLabel: 'From',
    }).replace(/"/g, '&quot;')}"></div>` };
    const call = mkGhostCall('schema', 'gmail', 'gmail_schema');
    const snap = snapshot({ mail: entry }, [{ callId: 'mail', ghostId: 'gmail', sessionId: 'session-a', toolUseId: null, receivedAt: 1 }]);
    expect(itemsOf([call], snap).some(i => i.type === 'ghost_card')).toBe(false);
    expect(itemsOf([call, mkResult('result', 'tu-schema', { xdt_card_id: 'mail' })], snap)
      .filter(i => i.type === 'ghost_card')).toHaveLength(1);
    expect(itemsOf([call], { ...snap, liveCards: [{ ...snap.liveCards[0], toolUseId: 'tu-schema' }] })
      .filter(i => i.type === 'ghost_card')).toHaveLength(1);
  });
  // Same-draft reads used to accumulate "draft updated" rows. Only the latest
  // view belongs in the transcript; unrelated mail and ordinary cards remain.
  it('omits superseded mail cards and their tool/media fallback in live and persisted history', () => {
    const mailEntry = (supersededBy?: string): GhostCardEntry => ({ ...readyEntry('gmail'), html:
      `<div data-cindy-mail="${JSON.stringify({ accountId: 'a', draftId: 'd', key: '12345678-1234-1234-1234-123456789abc',
        from: '', fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: '' })),
        attachments: [], state: 'draft', status: 'Saved', sendLabel: 'Send', fromLabel: 'From', supersededBy,
      }).replace(/"/g, '&quot;')}"></div>` });
    const messages = [mkGhostCall('old', 'gmail'), mkResult('r-old', 'tu-old', { xdt_card_id: 'old', xdt_image_urls: [IMG] }),
      mkGhostCall('new', 'gmail'), mkResult('r-new', 'tu-new', { xdt_card_id: 'new' }),
      mkGhostCall('other'), mkResult('r-other', 'tu-other', { xdt_card_id: 'other' })];
    const cards = { old: mailEntry('new'), new: mailEntry(), other: readyEntry() };
    const items = itemsOf(messages, snapshot(cards));
    expect(items.filter(i => i.type === 'ghost_card').map(i => i.callId)).toEqual(['new', 'other']);
    expect(items.some(i => i.type === 'tool_media' || i.type === 'tool_segment')).toBe(false);
    const live = itemsOf([mkGhostCall('old', 'gmail')], snapshot(cards, [
      { callId: 'old', ghostId: 'gmail', sessionId: 'session-a', toolUseId: 'tu-old', receivedAt: 1 },
    ]));
    expect(live.some(i => i.type === 'ghost_card' || i.type === 'tool_segment')).toBe(false);
  });
  // A plugin card moved to the latest reply (pr_card to_latest) used to leave its old frame in place.
  it('hides a plugin card the Host marked superseded, and never lets it claim the call it moved to', () => {
    const moved: GhostCardEntry = { ...readyEntry('cindy-github'), html: '<div data-cindy-superseded-by="new" hidden></div><div>octo/repo</div>' };
    const cards = { old: moved, new: readyEntry('cindy-github') };
    const settled = itemsOf([mkGhostCall('old', 'cindy-github', 'pr_card'), mkResult('r-old', 'tu-old', { xdt_card_id: 'old' })], snapshot(cards));
    expect(settled.some(i => i.type === 'ghost_card' || i.type === 'tool_segment')).toBe(false);
    // The old card's update arrives first; the in-flight call without a tool ID still gets the new card.
    const live = itemsOf([mkGhostCall('cur', 'cindy-github', 'pr_card')], snapshot(cards, [
      { callId: 'old', ghostId: 'cindy-github', sessionId: 'session-a', toolUseId: null, receivedAt: 1 },
      { callId: 'new', ghostId: 'cindy-github', sessionId: 'session-a', toolUseId: null, receivedAt: 2 },
    ]));
    expect(live.filter(i => i.type === 'ghost_card').map(i => i.callId)).toEqual(['new']);
  });
  it('keeps the card store physical id for a namespaced settled call', () => {
    const call = { ...mkGhostCall('org', 'helper'), toolInput: { ghost_id: 'helper', namespace: 'acme', tool: 'run' } };
    const cards = itemsOf([call, mkResult('result-org', 'tu-org', { xdt_card_id: 'org-card' })],
      snapshot({ 'org-card': readyEntry('_ns__acme__helper') }));
    expect(cards.find((item) => item.type === 'ghost_card')).toMatchObject({
      ghostId: '_ns__acme__helper', callId: 'org-card', settled: true,
    });
  });
  it('xdt_card_id + ready → ghost_card item,自身媒体被抑制', () => {
    const items = itemsOf(
      [
        mkGhostCall('g1'),
        mkResult('r1', 'tu-g1', { ok: true, xdt_card_id: 'call-1', xdt_image_urls: [IMG] }),
      ],
      snapshot({ 'call-1': readyEntry() }),
    );
    const card = items.find((it) => it.type === 'ghost_card');
    expect(card).toMatchObject({
      key: 'ghostcard-g1',
      callId: 'call-1',
      ghostId: 'cindy-art',
      tool: 'gen_image',
      settled: true,
    });
    expect(items.some((it) => it.type === 'tool_media')).toBe(false);
  });

  it('missing → 不出卡不抑制,走今日 generic 图卡', () => {
    const items = itemsOf(
      [
        mkGhostCall('g1'),
        mkResult('r1', 'tu-g1', { ok: true, xdt_card_id: 'call-1', xdt_image_urls: [IMG] }),
      ],
      snapshot({ 'call-1': { status: 'missing' } }),
    );
    expect(items.some((it) => it.type === 'ghost_card')).toBe(false);
    expect(items.some((it) => it.type === 'tool_media')).toBe(true);
  });

  it('loading/未知 → 抑制媒体但不出卡(等取件落定,无跳变)', () => {
    for (const snap of [snapshot({ 'call-1': { status: 'loading' } }), snapshot({})]) {
      const items = itemsOf(
        [
          mkGhostCall('g1'),
          mkResult('r1', 'tu-g1', { ok: true, xdt_card_id: 'call-1', xdt_image_urls: [IMG] }),
        ],
        snap,
      );
      expect(items.some((it) => it.type === 'ghost_card')).toBe(false);
      expect(items.some((it) => it.type === 'tool_media')).toBe(false);
    }
  });

  it('无 xdt_card_id → 逐像素今日行为(有媒体出 tool_media)', () => {
    const items = itemsOf(
      [mkGhostCall('g1'), mkResult('r1', 'tu-g1', { ok: true, xdt_image_urls: [IMG] })],
      snapshot({}),
    );
    expect(items.some((it) => it.type === 'ghost_card')).toBe(false);
    expect(items.some((it) => it.type === 'tool_media')).toBe(true);
  });

  it('同段其它工具的媒体不受供卡调用抑制影响', () => {
    const other: ChatMessage = {
      clientId: 'o1',
      role: 'tool_use',
      content: '',
      toolUseId: 'tu-o1',
      toolName: 'mcp__lizi_art__call_tool',
      toolInput: {},
    };
    const otherImg = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const items = itemsOf(
      [
        mkGhostCall('g1'),
        mkResult('r1', 'tu-g1', { ok: true, xdt_card_id: 'call-1', xdt_image_urls: [IMG] }),
        other,
        mkResult('r2', 'tu-o1', { ok: true, xdt_image_urls: [otherImg] }),
      ],
      snapshot({ 'call-1': readyEntry() }),
    );
    const media = items.find((it) => it.type === 'tool_media');
    expect(media && media.type === 'tool_media' ? media.items.map((m) => m.url) : []).toEqual([
      otherImg,
    ]);
    expect(items.some((it) => it.type === 'ghost_card')).toBe(true);
  });
});

describe('ghost_card · in-flight 锚定', () => {
  const live = (callId: string, over: Partial<GhostLiveCard> = {}): GhostLiveCard => ({
    callId,
    sessionId: 'session-a',
    ghostId: 'cindy-art',
    toolUseId: null,
    receivedAt: 1,
    ...over,
  });

  // Regression: the global live pool let a second conversation borrow the first
  // conversation's mail before its own result arrived. Existing tests had one
  // session only. Exercise real render projection with interleaved pushes (unit).
  it.each([null, 'tu-mail'])('isolates concurrent conversations before tool results (%s)', (toolUseId) => {
    const call = mkGhostCall('mail');
    const first = live('card-a', { toolUseId });
    const second = live('card-b', { sessionId: 'session-b', toolUseId });
    const ready = { 'card-a': readyEntry(), 'card-b': readyEntry() };
    expect(itemsOf([call], snapshot(ready, [first]), 'session-b').some(i => i.type === 'ghost_card')).toBe(false);
    const both = snapshot(ready, [first, second]);
    const messages = [call];
    for (const [sessionId, callId] of [['session-a', 'card-a'], ['session-b', 'card-b']]) {
      expect(buildCachedRenderItems(messages, undefined, both, { sessionId }).items
        .filter(i => i.type === 'ghost_card').map(i => i.callId)).toEqual([callId]);
    }
  });

  it('waits for an explicit result when a live card has no trusted session', () => {
    const call = mkGhostCall('mail');
    const snap = snapshot({ legacy: readyEntry() }, [live('legacy', { sessionId: undefined })]);
    expect(itemsOf([call], snap).some(i => i.type === 'ghost_card')).toBe(false);
    expect(itemsOf([call, mkResult('result', 'tu-mail', { xdt_card_id: 'legacy' })], snap)
      .find(i => i.type === 'ghost_card')).toMatchObject({ callId: 'legacy', settled: true });
  });

  it('does not claim a root card for an enterprise call sharing its ghost id', () => {
    const call = { ...mkGhostCall('org', 'helper'), toolInput: { ghost_id: 'helper', namespace: 'acme', tool: 'run' } };
    const cards = itemsOf([call], snapshot({ 'root-card': readyEntry('helper') }, [
      live('root-card', { ghostId: 'helper' }),
    ]));
    expect(cards.some((item) => item.type === 'ghost_card')).toBe(false);
  });

  it('claims an enterprise card by physical id and retains its identity', () => {
    const call = { ...mkGhostCall('org', 'helper'), toolInput: { ghost_id: 'helper', namespace: 'acme', tool: 'run' } };
    const cards = itemsOf([call], snapshot({ 'org-card': readyEntry('_ns__acme__helper') }, [
      live('org-card', { ghostId: '_ns__acme__helper' }),
    ]));
    expect(cards.find((item) => item.type === 'ghost_card')).toMatchObject({
      ghostId: '_ns__acme__helper', callId: 'org-card', settled: false,
    });
  });

  it('claims an encoded enterprise call without a toolUseId only for its matching live card', () => {
    const call = { ...mkGhostCall('org', '_ns__acme__helper'), toolUseId: undefined };
    const cards = itemsOf([call], snapshot({ 'org-card': readyEntry('_ns__acme__helper') }, [
      live('org-card', { ghostId: '_ns__acme__helper' }),
    ]));
    expect(cards).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'ghost_card', ghostId: '_ns__acme__helper', callId: 'org-card' }),
    ]));
  });

  it('uses exact tool-use correlation for an in-place namespace stamp', () => {
    const call = { ...mkGhostCall('org', 'helper'), toolInput: { ghost_id: 'helper', namespace: 'acme', tool: 'run' } };
    const cards = itemsOf([call], snapshot({ 'org-card': readyEntry('helper') }, [
      live('org-card', { ghostId: 'helper', toolUseId: 'tu-org' }),
    ]));
    expect(cards.find((item) => item.type === 'ghost_card')).toMatchObject({
      ghostId: 'helper', callId: 'org-card', settled: false,
    });
  });

  it('matches an in-place organization card without a tool-use id but never anchors it to root', () => {
    const card = live('org-card', { ghostId: 'helper', logicalGhostId: '_ns__acme__helper' });
    const cards = snapshot({ 'org-card': readyEntry('helper') }, [card]);
    const organization = { ...mkGhostCall('org', 'helper'), toolUseId: undefined,
      toolInput: { ghost_id: 'helper', namespace: 'acme', tool: 'run' } };
    const root = { ...mkGhostCall('root', 'helper'), toolUseId: undefined,
      toolInput: { ghost_id: 'helper', namespace: null, tool: 'run' } };
    expect(itemsOf([organization], cards).find((item) => item.type === 'ghost_card'))
      .toMatchObject({ callId: 'org-card', settled: false });
    expect(itemsOf([root], cards).some((item) => item.type === 'ghost_card')).toBe(false);
    const implicitRoot = { ...root, toolInput: { ghost_id: 'helper', tool: 'run' } };
    expect(itemsOf([implicitRoot], cards).some((item) => item.type === 'ghost_card')).toBe(false);
  });

  it('ignores malformed plugin ids instead of crashing the message stream', () => {
    const call = { ...mkGhostCall('invalid'), toolInput: { ghost_id: 'invalid id', namespace: 'acme', tool: 'run' } };
    const cards = itemsOf([call], snapshot({ 'org-card': readyEntry('_ns__acme__helper') }, [
      live('org-card', { ghostId: '_ns__acme__helper' }),
    ]));
    expect(cards.some((item) => item.type === 'ghost_card')).toBe(false);
  });

  it('renders a Pi card before its tool returns and restores the settled card from old history', () => {
    const sessionId = 'pi-card-regression';
    const content = { toolUseId: 'tu-pi', toolName: 'cindy_mcp_call_tool', input: {
      server: 'cindy', tool: 'ghost_call', args: { ghost_id: 'cindy-art', tool: 'show_card' },
    } };
    try {
      makerChatStore.__applyStreamEventForTest(sessionId, { sessionId, type: 'tool_use', data: content });
      const messages = makerChatStore.getSnapshot(sessionId).messages;
      const snap = snapshot({ 'call-pi': readyEntry() }, [live('call-pi')]);
      expect(itemsOf(messages, snap).find(item => item.type === 'ghost_card')).toMatchObject({
        callId: 'call-pi', tool: 'show_card', settled: false,
      });
      const history = makerChatStore.__mapServerMessagesForTest([{
        id: 'persisted-pi', clientId: 'persisted-pi', sessionId, role: 'tool_use', content,
        toolUseId: null, agentMeta: null,
        createdAt: '2026-09-08T00:00:00.000Z',
      }]);
      expect(itemsOf([...history, mkResult('result-pi', 'tu-pi', { xdt_card_id: 'call-pi' })], snap)
        .find(item => item.type === 'ghost_card')).toMatchObject({ callId: 'call-pi', settled: true });
    } finally { makerChatStore.purgeSession(sessionId); }
  });

  it('claude:活卡带 toolUseId 时精确锚到对应行', () => {
    const items = itemsOf(
      [mkGhostCall('g1'), mkGhostCall('g2')],
      snapshot(
        { 'call-2': readyEntry() },
        [live('call-2', { toolUseId: 'tu-g2' })],
      ),
    );
    const card = items.find((it) => it.type === 'ghost_card');
    expect(card).toMatchObject({ key: 'ghostcard-g2', callId: 'call-2', settled: false });
  });

  it('codex:无 toolUseId 的活卡按同 ghostId 最早未认领行按序认领', () => {
    const items = itemsOf(
      [mkGhostCall('g1'), mkGhostCall('g2')],
      snapshot(
        { 'call-1': readyEntry(), 'call-2': readyEntry() },
        [live('call-1'), live('call-2')],
      ),
    );
    const cards = items.filter((it) => it.type === 'ghost_card');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ key: 'ghostcard-g1', callId: 'call-1' });
    expect(cards[1]).toMatchObject({ key: 'ghostcard-g2', callId: 'call-2' });
  });

  it('ghostId 不同的活卡不被启发式误领', () => {
    const items = itemsOf(
      [mkGhostCall('g1', 'other-ghost')],
      snapshot({ 'call-1': readyEntry() }, [live('call-1')]),
    );
    expect(items.some((it) => it.type === 'ghost_card')).toBe(false);
  });

  it('does not attach a new live card to an unfinished call from an older user turn', () => {
    const items = itemsOf([
      mkGhostCall('old'),
      { clientId: 'new-user', role: 'user', content: 'Create another draft' },
      mkGhostCall('new'),
    ], snapshot({ 'new-card': readyEntry() }, [live('new-card')]));
    expect(items.filter(item => item.type === 'ghost_card')).toEqual([
      expect.objectContaining({ key: 'ghostcard-new', callId: 'new-card' }),
    ]);
  });

  it('已被 tool_result 认领(settled)的卡不再被活卡锚定', () => {
    const items = itemsOf(
      [
        mkGhostCall('g1'),
        mkResult('r1', 'tu-g1', { ok: true, xdt_card_id: 'call-1' }),
        mkGhostCall('g2'),
      ],
      snapshot({ 'call-1': readyEntry() }, [live('call-1')]),
    );
    const cards = items.filter((it) => it.type === 'ghost_card');
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ key: 'ghostcard-g1', settled: true });
  });

  it('无快照(store 未初始化)零影响', () => {
    const items = itemsOf([
      mkGhostCall('g1'),
      mkResult('r1', 'tu-g1', { ok: true, xdt_card_id: 'call-1', xdt_image_urls: [IMG] }),
    ]);
    expect(items.some((it) => it.type === 'ghost_card')).toBe(false);
    expect(items.some((it) => it.type === 'tool_media')).toBe(true);
  });
});

describe('ghost_card · 媒体回锚(xdt_anchor_card_id)', () => {
  it.each([[undefined, null, 'helper'], [null, undefined, '_root__helper'],
    ['acme', 'acme', '_ns__archive__helper'], [null, null, '_archive_helper'],
    [undefined, undefined, '_root__helper']] as const)(
    'rejects ambiguous or archived owners (%s → %s, %s)', (openedNamespace, polledNamespace, physicalKey) => {
      const call = (id: string, namespace: string | null | undefined) => ({ ...mkGhostCall(id, 'helper'),
        toolInput: { ghost_id: 'helper', ...(namespace === undefined ? {} : { namespace }), tool: id } });
      const items = itemsOf([call('submit', openedNamespace), mkResult('submitted', 'tu-submit', { xdt_card_id: 'card' }),
        call('poll', polledNamespace), mkResult('polled', 'tu-poll', { xdt_anchor_card_id: 'card', xdt_image_urls: [IMG] })],
      snapshot({ card: readyEntry(physicalKey) }));
      const card = items.find((item) => item.type === 'ghost_card');
      expect(card && card.type === 'ghost_card' ? card.media : undefined).toBeUndefined();
      expect(items.some((item) => item.type === 'tool_media')).toBe(true);
    },
  );
  it.each([[null, '_root__helper'], ['acme', 'helper'], ['acme', '_ns__acme__helper']] as const)(
    'anchors same-instance media for namespace %s with physical owner %s', (namespace, physicalKey) => {
      const call = (id: string) => ({ ...mkGhostCall(id, 'helper'),
        toolInput: { ghost_id: 'helper', namespace, tool: id } });
      const items = itemsOf([call('submit'), mkResult('submitted', 'tu-submit', { xdt_card_id: 'card' }),
        call('poll'), mkResult('polled', 'tu-poll', { xdt_anchor_card_id: 'card', xdt_image_urls: [IMG] })],
      snapshot({ card: readyEntry(physicalKey) }));
      const card = items.find((item) => item.type === 'ghost_card');
      expect(card && card.type === 'ghost_card' ? card.media?.map((media) => media.url) : []).toEqual([IMG]);
      expect(items.some((item) => item.type === 'tool_media')).toBe(false);
    },
  );
  it('does not attach enterprise media to a root card with the same id', () => {
    const rootCall = { ...mkGhostCall('root', 'helper'), toolInput: { ghost_id: 'helper', namespace: null, tool: 'run' } };
    const orgPoll = { ...mkGhostCall('org', 'helper'), toolInput: { ghost_id: 'helper', namespace: 'acme', tool: 'poll' } };
    const items = itemsOf([rootCall, mkResult('root-result', 'tu-root', { xdt_card_id: 'root-card' }),
      orgPoll, mkResult('org-result', 'tu-org', { xdt_anchor_card_id: 'root-card', xdt_image_urls: [IMG] })],
    snapshot({ 'root-card': readyEntry('helper') }));
    expect(items.some((item) => item.type === 'tool_media')).toBe(true);
    const card = items.find((item) => item.type === 'ghost_card');
    expect(card && card.type === 'ghost_card' ? card.media : undefined).toBeUndefined();
  });
  const VIDEO = `cindy-media://blobs/${'c'.repeat(64)}.mp4`;
  // 提交调用(开卡)+ 轮询调用(出媒体带锚)的标准两段式消息流。
  const submitAndPoll = (pollBody: Record<string, unknown>, pollGhostId = 'xd-mivo') => [
    mkGhostCall('g1', 'xd-mivo', 'submit_gen_video'),
    mkResult('r1', 'tu-g1', { ok: true, xdt_card_id: 'call-1' }),
    mkGhostCall('g2', pollGhostId, 'poll_result'),
    mkResult('r2', 'tu-g2', pollBody),
  ];

  // Unit / render items: two tool calls with readable titles still anchor media
  // to the first card. Untitled calls alone missed the machine-name fallback.
  it.each([false, true])('anchors same-plugin media (readable titles=%s)', (readableTitles) => {
    const items = itemsOf(
      submitAndPoll({ ok: true, xdt_anchor_card_id: 'call-1', xdt_video_urls: [VIDEO] }).map(message =>
        readableTitles && message.role === 'tool_use'
          ? { ...message, mcpToolName: message.toolName, toolName: '读取生成进度' }
          : message,
      ),
      snapshot({ 'call-1': readyEntry('xd-mivo') }),
    );
    const card = items.find((it) => it.type === 'ghost_card');
    expect(card && card.type === 'ghost_card' ? card.media?.map((m) => m.url) : []).toEqual([
      VIDEO,
    ]);
    expect(items.some((it) => it.type === 'tool_media')).toBe(false);
  });

  it('锚指向未上屏的卡 → 回退轮询位置 tool_media', () => {
    const items = itemsOf(
      submitAndPoll({ ok: true, xdt_anchor_card_id: 'call-unknown', xdt_video_urls: [VIDEO] }),
      snapshot({ 'call-1': readyEntry('xd-mivo') }),
    );
    const card = items.find((it) => it.type === 'ghost_card');
    expect(card && card.type === 'ghost_card' ? card.media : undefined).toBeUndefined();
    const media = items.find((it) => it.type === 'tool_media');
    expect(media && media.type === 'tool_media' ? media.items.map((m) => m.url) : []).toEqual([
      VIDEO,
    ]);
  });

  it('异 ghost 伪锚(轮询调用 ghost_id 与卡不符)→ 回退 tool_media', () => {
    const items = itemsOf(
      submitAndPoll(
        { ok: true, xdt_anchor_card_id: 'call-1', xdt_video_urls: [VIDEO] },
        'evil-ghost',
      ),
      snapshot({ 'call-1': readyEntry('xd-mivo') }),
    );
    const card = items.find((it) => it.type === 'ghost_card');
    expect(card && card.type === 'ghost_card' ? card.media : undefined).toBeUndefined();
    expect(items.some((it) => it.type === 'tool_media')).toBe(true);
  });

  it('重复轮询同一任务 → 同 URL 去重,卡下只挂一份', () => {
    const items = itemsOf(
      [
        ...submitAndPoll({ ok: true, xdt_anchor_card_id: 'call-1', xdt_video_urls: [VIDEO] }),
        mkGhostCall('g3', 'xd-mivo', 'poll_result'),
        mkResult('r3', 'tu-g3', { ok: true, xdt_anchor_card_id: 'call-1', xdt_video_urls: [VIDEO] }),
      ],
      snapshot({ 'call-1': readyEntry('xd-mivo') }),
    );
    const card = items.find((it) => it.type === 'ghost_card');
    expect(card && card.type === 'ghost_card' ? card.media?.map((m) => m.url) : []).toEqual([
      VIDEO,
    ]);
    expect(items.some((it) => it.type === 'tool_media')).toBe(false);
  });

  it('非 ghost_call 工具带锚字段 → 不采纳,走 generic tool_media', () => {
    const other: ChatMessage = {
      clientId: 'o1',
      role: 'tool_use',
      content: '',
      toolUseId: 'tu-o1',
      toolName: 'mcp__lizi_art__call_tool',
      toolInput: {},
    };
    const items = itemsOf(
      [
        mkGhostCall('g1', 'xd-mivo', 'submit_gen_video'),
        mkResult('r1', 'tu-g1', { ok: true, xdt_card_id: 'call-1' }),
        other,
        mkResult('r2', 'tu-o1', { ok: true, xdt_anchor_card_id: 'call-1', xdt_video_urls: [VIDEO] }),
      ],
      snapshot({ 'call-1': readyEntry('xd-mivo') }),
    );
    const card = items.find((it) => it.type === 'ghost_card');
    expect(card && card.type === 'ghost_card' ? card.media : undefined).toBeUndefined();
    expect(items.some((it) => it.type === 'tool_media')).toBe(true);
  });

  it('活卡(in-flight)同样可被回锚(极端时序:媒体先于 settle 到达)', () => {
    const items = itemsOf(
      [
        mkGhostCall('g1', 'xd-mivo', 'submit_gen_video'),
        mkGhostCall('g2', 'xd-mivo', 'poll_result'),
        mkResult('r2', 'tu-g2', { ok: true, xdt_anchor_card_id: 'call-1', xdt_video_urls: [VIDEO] }),
      ],
      snapshot({ 'call-1': readyEntry('xd-mivo') }, [
        { callId: 'call-1', ghostId: 'xd-mivo', sessionId: 'session-a', toolUseId: 'tu-g1', receivedAt: 1 },
      ]),
    );
    const card = items.find((it) => it.type === 'ghost_card');
    expect(card && card.type === 'ghost_card' ? card.media?.map((m) => m.url) : []).toEqual([
      VIDEO,
    ]);
    expect(items.some((it) => it.type === 'tool_media')).toBe(false);
  });
});

describe('ghost_card · 音频入卡令牌(xdt_audio_in_card,验证后才压基座)', () => {
  const AUDIO = `cindy-media://blobs/${'d'.repeat(64)}.mp3`;
  const pollWithAudio = (pollGhostId = 'xd-mivo') => [
    mkGhostCall('g1', 'xd-mivo', 'submit_gen_music'),
    mkResult('r1', 'tu-g1', { ok: true, xdt_card_id: 'call-1' }),
    mkGhostCall('g2', pollGhostId, 'poll_result'),
    mkResult('r2', 'tu-g2', {
      ok: true,
      xdt_audio_in_card: true,
      xdt_anchor_card_id: 'call-1',
      xdt_audio_tracks: [{ kind: 'music', xdt_audio_url: AUDIO, title: '歌' }],
    }),
  ];
  const cardWithSlot = (ghostId = 'xd-mivo'): GhostCardEntry => ({
    status: 'ready',
    ghostId,
    html: `<div><div data-ghost-audio="${AUDIO}"></div></div>`,
    height: 240,
  });

  it('锚到的同 ghost 卡真含对应插槽 → 基座音频卡被压(卡内播放器是唯一出口)', () => {
    const items = itemsOf(pollWithAudio(), snapshot({ 'call-1': cardWithSlot() }));
    const card = items.find((it) => it.type === 'ghost_card');
    expect(card && card.type === 'ghost_card' ? card.media : undefined).toBeUndefined();
    expect(items.some((it) => it.type === 'tool_media')).toBe(false);
  });

  it('卡 html 不含对应插槽(card-update 被拒等)→ 音频保留,挂卡下渲染', () => {
    const items = itemsOf(pollWithAudio(), snapshot({ 'call-1': readyEntry('xd-mivo') }));
    const card = items.find((it) => it.type === 'ghost_card');
    expect(card && card.type === 'ghost_card' ? card.media?.map((m) => m.url) : []).toEqual([
      AUDIO,
    ]);
  });

  it('无卡可锚(远程控制端看不到卡)→ 音频保留在轮询位置 tool_media', () => {
    const items = itemsOf(pollWithAudio(), snapshot({}));
    const media = items.find((it) => it.type === 'tool_media');
    expect(media && media.type === 'tool_media' ? media.items.map((m) => m.url) : []).toEqual([
      AUDIO,
    ]);
  });

  it('异 ghost 伪锚 + 令牌 → 不压不挂,回退轮询位置渲染', () => {
    const items = itemsOf(pollWithAudio('evil-ghost'), snapshot({ 'call-1': cardWithSlot() }));
    expect(items.some((it) => it.type === 'tool_media')).toBe(true);
    const card = items.find((it) => it.type === 'ghost_card');
    expect(card && card.type === 'ghost_card' ? card.media : undefined).toBeUndefined();
  });
});

describe('ghost_card · 行合并(卡片是该次调用的唯一呈现)', () => {
  it('settled + ready:该 ghost_call 不进 tool_segment(独占段时段消失)', () => {
    const items = itemsOf(
      [mkGhostCall('g1'), mkResult('r1', 'tu-g1', { ok: true, xdt_card_id: 'call-1' })],
      snapshot({ 'call-1': readyEntry() }),
    );
    expect(items.some((it) => it.type === 'tool_segment')).toBe(false);
    expect(items.some((it) => it.type === 'ghost_card')).toBe(true);
  });

  it('missing:回退今日渲染,工具行照旧', () => {
    const items = itemsOf(
      [mkGhostCall('g1'), mkResult('r1', 'tu-g1', { ok: true, xdt_card_id: 'call-1' })],
      snapshot({ 'call-1': { status: 'missing' } }),
    );
    expect(items.some((it) => it.type === 'tool_segment')).toBe(true);
    expect(items.some((it) => it.type === 'ghost_card')).toBe(false);
  });

  it('同段其它工具行保留,仅供卡的 ghost_call 隐身', () => {
    const other: ChatMessage = {
      clientId: 'o1',
      role: 'tool_use',
      content: '',
      toolUseId: 'tu-o1',
      toolName: 'Read',
      toolInput: {},
    };
    const items = itemsOf(
      [
        mkGhostCall('g1'),
        mkResult('r1', 'tu-g1', { ok: true, xdt_card_id: 'call-1' }),
        other,
        mkResult('r2', 'tu-o1', { ok: true }),
      ],
      snapshot({ 'call-1': readyEntry() }),
    );
    const seg = items.find((it) => it.type === 'tool_segment');
    expect(seg && seg.type === 'tool_segment' ? seg.toolCalls.map((c) => c.clientId) : []).toEqual(
      ['o1'],
    );
    expect(items.some((it) => it.type === 'ghost_card')).toBe(true);
  });

  it('ghost_card item 携带原始 tool_use(头带展开区数据源)', () => {
    const items = itemsOf(
      [mkGhostCall('g1'), mkResult('r1', 'tu-g1', { ok: true, xdt_card_id: 'call-1' })],
      snapshot({ 'call-1': readyEntry() }),
    );
    const card = items.find((it) => it.type === 'ghost_card');
    expect(card && card.type === 'ghost_card' ? card.toolCall.clientId : null).toBe('g1');
  });
});

// Unit: the PR card ("要发 PR 吗") sat above the turn's changed-files card, so the
// decision the user had to make was buried mid-turn. A card that declares
// data-ghost-placement="turn-end" moves after that card, live and settled; others stay put.
describe('ghost_card · data-ghost-placement="turn-end"', () => {
  const turnEnd = { ...readyEntry('cindy-github'), html: '<div data-ghost-placement="turn-end"><p>pr</p></div>' };
  const changeSet: TurnChangeSetSummary = {
    id: 'changes-1', sessionId: 'session-a', anchorClientId: 'user-1', provider: 'codex',
    providerTurnId: 'turn-1', cwd: '/fixture', state: 'complete', workspaceState: 'applied',
    isReversible: true, incompleteReasons: [], createdAt: 1, completedAt: 2,
    files: [{ id: 'f', path: 'README.md', oldPath: null, status: 'modified', additions: 1, deletions: 0 }],
    fileCount: 1, additions: 1, deletions: 0,
  };
  const user = (id: string): ChatMessage => ({ clientId: id, role: 'user', content: id });
  const keys = (messages: ChatMessage[], snap: GhostCardSnapshot) =>
    buildRenderItems(messages, undefined, snap, { sessionId: 'session-a', turnChangeSets: [changeSet] })
      .items.map((item) => item.key);

  it('moves after the changed-files card, before the next turn', () => {
    const rows = [user('user-1'), mkGhostCall('pr', 'cindy-github', 'pr_card'),
      mkResult('r-pr', 'tu-pr', { xdt_card_id: 'pr-card' }), mkGhostCall('art'),
      mkResult('r-art', 'tu-art', { xdt_card_id: 'art-card' }),
      { clientId: 'answer', role: 'assistant', content: 'Done' } as ChatMessage, user('user-2')];
    expect(keys(rows, snapshot({ 'pr-card': turnEnd, 'art-card': readyEntry() }))).toEqual([
      'msg-user-1', 'ghostcard-art', 'msg-answer', 'turnchanges-changes-1', 'ghostcard-pr', 'msg-user-2',
    ]);
  });

  it('stays at the bottom of a running turn', () => {
    const live = snapshot({ 'pr-card': turnEnd }, [
      { callId: 'pr-card', ghostId: 'cindy-github', sessionId: 'session-a', toolUseId: 'tu-pr', receivedAt: 1 },
    ]);
    const rows = [user('user-1'), mkGhostCall('pr', 'cindy-github', 'pr_card'),
      { clientId: 'answer', role: 'assistant', content: 'Writing', isStreaming: true } as ChatMessage];
    expect(keys(rows, live).slice(-1)).toEqual(['ghostcard-pr']);
  });
});

describe('ghost_card · 图片入卡令牌(xdt_images_in_card,验证后才压基座)', () => {
  const IMG = `cindy-media://blobs/${'f'.repeat(64)}.png`;
  const pollWithImage = (pollGhostId = 'xd-mivo') => [
    mkGhostCall('g1', 'xd-mivo', 'submit_gen_image'),
    mkResult('r1', 'tu-g1', { ok: true, xdt_card_id: 'call-1' }),
    mkGhostCall('g2', pollGhostId, 'poll_result'),
    mkResult('r2', 'tu-g2', {
      ok: true,
      xdt_images_in_card: true,
      xdt_anchor_card_id: 'call-1',
      xdt_image_urls: [IMG],
    }),
  ];
  const cardWithImg = (ghostId = 'xd-mivo'): GhostCardEntry => ({
    status: 'ready',
    ghostId,
    html: `<div><img src="${IMG}"></div>`,
    height: 300,
  });

  it('锚到的同 ghost 卡真含对应图片 → 基座图卡被压(卡内图是唯一出口)', () => {
    const items = itemsOf(pollWithImage(), snapshot({ 'call-1': cardWithImg() }));
    const card = items.find((it) => it.type === 'ghost_card');
    expect(card && card.type === 'ghost_card' ? card.media : undefined).toBeUndefined();
    expect(items.some((it) => it.type === 'tool_media')).toBe(false);
  });

  it('卡 html 不含对应图片(card-update 被拒等)→ 图片保留,挂卡下渲染', () => {
    const items = itemsOf(pollWithImage(), snapshot({ 'call-1': readyEntry('xd-mivo') }));
    const card = items.find((it) => it.type === 'ghost_card');
    expect(card && card.type === 'ghost_card' ? card.media?.map((m) => m.url) : []).toEqual([
      IMG,
    ]);
  });

  it('无卡可锚(远程控制端看不到卡)→ 图片保留在轮询位置 tool_media', () => {
    const items = itemsOf(pollWithImage(), snapshot({}));
    const media = items.find((it) => it.type === 'tool_media');
    expect(media && media.type === 'tool_media' ? media.items.map((m) => m.url) : []).toEqual([
      IMG,
    ]);
  });

  it('异 ghost 伪锚(别的意识拿到 callId)→ 不压,图片照常渲染', () => {
    const items = itemsOf(pollWithImage('cindy-art'), snapshot({ 'call-1': cardWithImg() }));
    const hasImage =
      items.some((it) => it.type === 'tool_media' && it.items.some((m) => m.url === IMG)) ||
      items.some(
        (it) => it.type === 'ghost_card' && (it.media ?? []).some((m) => m.url === IMG),
      );
    expect(hasImage).toBe(true);
  });
});
