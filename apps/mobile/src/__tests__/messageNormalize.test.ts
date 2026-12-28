import { beforeAll, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import {
  CONTINUE_AFTER_ERROR_PROMPT,
  UI_ACTION_TRIGGER_PREFIX,
} from '@cindy/maker-shared/synthetic-trigger';
import { composerDocumentFromSerializedMessage } from '@/session/composerDocument';
import { buildMobileMessageCopyText } from '@/session/messageActions';
import { normalizeRemoteMessages } from '@/session/messageNormalize';
import { isShareableMessage } from '@/session/shareSelectionStore';
import { buildMobileMessageRenderItems, scopeUnsettledToolsToActiveTail } from '@/session/messageRenderModel';
import { reconcileMobileMessageRenderItems } from '@/session/messageRenderReconcile';
import * as messageMarkdown from '@/session/messageMarkdown';
import {
  MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES,
  projectLargeSettledToolInputs,
} from '@/session/messageToolPayloadProjection';
import type { RemoteMessage } from '@/session/types';

function message(patch: Partial<RemoteMessage> & Pick<RemoteMessage, 'id' | 'role' | 'content'>): RemoteMessage {
  return {
    clientId: patch.id,
    sessionId: 's1',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

function parsesOf(calls: readonly unknown[][], texts: ReadonlySet<unknown>): number {
  return calls.filter(([value]) => typeof value === 'string' && texts.has(value)).length;
}

describe('normalizeRemoteMessages', () => {
  describe('host-marked Pi tool result uncertainty', () => {
    const use = (id: string, toolUseId: string, marker?: unknown) => message({
      id, role: 'tool_use', toolUseId, content: { toolName: 'Read', input: {} },
      agentMeta: marker === undefined ? null : { piToolResultUnconfirmed: marker },
    });
    const receipt = (id: string, toolUseId: string, content: string, isError?: boolean) => message({
      id, role: 'tool_result', toolUseId, content,
      agentMeta: isError === undefined ? null : { toolResultIsError: isError },
    });
    const normalize = (rows: RemoteMessage[]) => normalizeRemoteMessages(rows, { preserveSourceOrder: true });
    const summarize = (rows: RemoteMessage[]) => normalize(rows).filter(row => row.kind === 'tool')
      .map(row => [row.piToolResultUnconfirmed, row.toolSettled, row.toolResultIsError]);

    it('keeps an explicit unknown marker; never infers it from a missing result', () => {
      expect(summarize([use('a', 'c1', true)])).toEqual([[true, false, undefined]]);
      expect(summarize([use('b', 'c2')])).toEqual([[undefined, false, undefined]]);
      expect(summarize([use('c', 'c3', false)])).toEqual([[undefined, false, undefined]]);
      expect(summarize([use('d', 'c4', 'true')])).toEqual([[undefined, false, undefined]]);
    });

    it('clears uncertainty on matching empty, nonempty, or error receipts', () => {
      const pending = use('a', 'c1', true);
      expect(summarize([pending, receipt('r', 'c1', '')])).toEqual([[undefined, true, undefined]]);
      expect(summarize([pending, receipt('r', 'c1', 'returned')])).toEqual([[undefined, true, undefined]]);
      expect(summarize([pending, receipt('r', 'c1', 'failed', true)])).toEqual([[undefined, true, true]]);
    });

    it('does not use adjacency or a previous reused ID as proof of a marked result', () => {
      const old = use('old', 'same');
      const oldReceipt = receipt('r1', 'same', 'returned');
      const pending = use('pending', 'same', true);
      expect(summarize([pending, receipt('r2', 'different', 'legacy neighbor')]))
        .toEqual([[true, true, undefined]]);
      expect(summarize([old, oldReceipt, pending])).toEqual([
        [undefined, true, undefined], [true, false, undefined],
      ]);
      expect(summarize([old, oldReceipt, pending, receipt('r2', 'same', '')])).toEqual([
        [undefined, true, undefined], [true, true, undefined],
      ]);
      expect(summarize([old, receipt('legacy', 'different', 'legacy neighbor'), pending, receipt('late', 'same', '')]))
        .toEqual([[undefined, true, undefined], [true, true, undefined]]);
      expect(summarize([use('first-marked', 'same', true), oldReceipt, pending, receipt('late', 'same', '')]))
        .toEqual([[undefined, true, undefined], [true, true, undefined]]);
      expect(summarize([use('first-marked', 'same', true), pending, oldReceipt]))
        .toEqual([[true, false, undefined], [true, false, undefined]]);
      expect(summarize([old, oldReceipt, use('second', 'same'), receipt('r2', 'same', ''), pending, receipt('r3', 'same', 'returned')]))
        .toEqual([[undefined, true, undefined], [undefined, true, undefined], [true, true, undefined]]);
      expect(summarize([oldReceipt, pending, receipt('late', 'same', '')]))
        .toEqual([[true, true, undefined]]);
      expect(summarize([old, pending, oldReceipt])).toEqual([
        [undefined, false, undefined], [true, false, undefined],
      ]);
      expect(summarize([oldReceipt, pending])).toEqual([[true, true, undefined]]);
      expect(summarize([pending, { ...oldReceipt, agentMeta: { parentUuid: 'other' } }]))
        .toEqual([[true, true, undefined]]);
      const withParent = { ...pending, agentMeta: { piToolResultUnconfirmed: true, parentUuid: 'A' } };
      expect(summarize([withParent, { ...oldReceipt, agentMeta: { parentUuid: 'A' } }]))
        .toEqual([[undefined, true, undefined]]);
      expect(summarize([pending, { ...oldReceipt, toolUseId: null, content: { toolUseId: 'same', text: 'returned' } }]))
        .toEqual([[undefined, true, undefined]]);
    });

    it('tracks only matching parent and session identities, and does not inherit unrelated orphan evidence', () => {
      const a = use('a', 'same', true);
      const b = use('b', 'same', true);
      const ra = receipt('ra', 'same', '');
      const rb = receipt('rb', 'same', 'returned');
      const inParent = (row: RemoteMessage, parentUuid: string): RemoteMessage => ({
        ...row, agentMeta: { ...row.agentMeta, parentUuid },
      });
      expect(summarize([inParent(a, 'A'), inParent(b, 'B'), inParent(rb, 'B'), inParent(ra, 'A')]))
        .toEqual([[undefined, true, undefined], [undefined, true, undefined]]);
      const inSession = (row: RemoteMessage, sessionId: string): RemoteMessage => ({ ...row, sessionId });
      expect(summarize([inSession(a, 's0'), b, rb, inSession(ra, 's0')]))
        .toEqual([[undefined, true, undefined], [undefined, true, undefined]]);
      expect(summarize([inParent(ra, 'other'), b, rb])).toEqual([[undefined, true, undefined]]);
      expect(summarize([inSession(ra, 's0'), b, rb])).toEqual([[undefined, true, undefined]]);
    });

    it('preserves the visual marker when history is settled and reconciles marker changes', () => {
      const rows = normalize([
        message({ id: 'u', role: 'user', content: 'hello' }),
        use('p', 'c1', true),
        message({ id: 'a', role: 'assistant', content: 'stopped' }),
        message({ id: 'u2', role: 'user', content: 'next turn' }),
      ]);
      const pending = rows.find(row => row.key === 'p')!;
      scopeUnsettledToolsToActiveTail(rows);
      expect(pending.toolSettled).toBe(true);
      expect(pending.piToolResultUnconfirmed).toBe(true);
      const before = [{ type: 'tool_group' as const, key: 'group', tools: [pending] }];
      const cleared = { ...pending, piToolResultUnconfirmed: undefined };
      const after = [{ type: 'tool_group' as const, key: 'group', tools: [cleared] }];
      const next = reconcileMobileMessageRenderItems(before, after);
      expect(next[0]).not.toBe(before[0]);
      expect(next[0]).toMatchObject({ tools: [cleared] });
    });
  });
  it('keeps sequential repeated tool IDs attached to their own ordinary step', () => {
    const use = (id: string, name: string) => message({
      id, role: 'tool_use', toolUseId: 'call_1', content: { toolName: name, input: {} },
    });
    const receipt = (id: string, content: string) => message({
      id, role: 'tool_result', toolUseId: 'call_1', content,
    });
    const a = use('a', 'Read'), ra = receipt('ra', 'first result'), b = use('b', 'Lookup'), rb = receipt('rb', 'second result');
    const summarize = (rows: RemoteMessage[]) => normalizeRemoteMessages(rows, { preserveSourceOrder: true })
      .filter(row => row.kind === 'tool').map(row => [row.key, row.secondaryBody, row.toolSettled]);
    expect(summarize([a, ra, b])).toEqual([['a', 'first result', true], ['b', undefined, false]]);
    expect(summarize([a, ra, b, rb])).toEqual([['a', 'first result', true], ['b', 'second result', true]]);
    expect(summarize([a, b, rb])).toEqual([['a', undefined, false], ['b', undefined, false]]);
    const user = message({ id: 'u2', role: 'user', content: 'next turn' });
    expect(summarize([ra, user, b])).toEqual([['b', undefined, false]]);
    expect(summarize([ra, user, b, rb])).toEqual([['b', 'second result', true]]);
    const c = use('c', 'Search');
    expect(summarize([a, b, ra, rb, user, c, receipt('rc', 'ambiguous')])).toEqual([
      ['a', undefined, false], ['b', undefined, false], ['c', undefined, false],
    ]);
    const child = (row: RemoteMessage, parentUuid: string) => ({ ...row, agentMeta: { parentUuid } });
    expect(summarize([child(a, 'A'), child(b, 'B'), child(ra, 'A'), child(rb, 'B')])).toEqual([
      ['a', 'first result', true], ['b', 'second result', true],
    ]);
  });

  it('retains per-step visible receipts independently from its final acknowledgment time', () => {
    const use = (id: string) => message({ id, role: 'tool_use', toolUseId: 'x', content: { toolName: 'send_to_lead' } });
    const receipt = (id: string, content: string) => message({
      id, role: 'tool_result', toolUseId: 'x', content, createdAt: '2026-01-01T00:00:0' + id + '.000Z',
    });
    const last = receipt('3', '{"ok":true}');
    const rows = normalizeRemoteMessages([use('a'), receipt('1', 'one'), use('b'), receipt('2', 'two'), last], { preserveSourceOrder: true });
    expect(rows.map(row => [row.secondaryBody, row.toolSettled])).toEqual([['one', true], ['two', true]]);
    expect(rows[1].settledAt).toBe(last.createdAt);
  });

  it('keeps explicit result status with the receipt for each repeated tool ID', () => {
    const use = (id: string) => message({ id, role: 'tool_use', toolUseId: 'x', content: { toolName: 'Read' } });
    const receipt = (id: string, content: string, toolResultIsError: boolean) => message({
      id, role: 'tool_result', toolUseId: 'x', content, agentMeta: { toolResultIsError },
    });
    const rows = normalizeRemoteMessages([
      use('a'), receipt('ra', '<tool_use_error>', false),
      use('b'), receipt('rb', 'second result', true),
      use('c'),
    ], { preserveSourceOrder: true });
    expect(rows.map(row => [row.secondaryBody, row.toolResultIsError])).toEqual([
      ['<tool_use_error>', false], ['second result', true], [undefined, undefined],
    ]);
  });

  it('preserves adjacent merged results when the secondary ID recurs in different batches', () => {
    const call = (id: string, toolUseId: string) => message({ id, role: 'tool_use', toolUseId, content: { toolName: 'Read' } });
    const result = (id: string, toolUseId: string) => message({ id, role: 'tool_result', toolUseId, content: id });
    const rows = normalizeRemoteMessages([
      call('d', 'd'), call('a', 'x'), result('first', 'd'),
      call('e', 'e'), call('b', 'x'), result('second', 'e'),
    ], { preserveSourceOrder: true });
    expect(rows.map(row => [row.secondaryBody, row.toolSettled])).toEqual([
      ['first', true], ['first', true], ['second', true], ['second', true],
    ]);
    expect(rows[1].settledAt).toBeUndefined();
    expect(rows[3].settledAt).toBeUndefined();
  });

  it('localizes reasoning usage in persisted output-limit messages', () => {
    const items = normalizeRemoteMessages([message({ id: 'limited', role: 'error', content: JSON.stringify({
      message: 'limit', reason: 'output-limit', outputLimit: { outputTokens: 131072, reasoningTokens: 131064 },
    }) })]);
    expect(items[0]).toMatchObject({ kind: 'system', label: 'error' });
    expect((items[0] as { body: string }).body).toContain('131064');
    expect((items[0] as { body: string }).body).toContain(i18n.t('session.tail.outputLimitReasoning'));
  });

  it('renders a host model-change record as one separator, without an empty reply', () => {
    const output = normalizeRemoteMessages([message({
      id: 'model-boundary', role: 'assistant', content: '',
      agentMeta: { modelChange: { fromModel: 'owner-model', toModel: 'automation-model', modelOnly: true } },
    })]);
    expect(output).toHaveLength(1);
    expect(output[0]).toMatchObject({
      kind: 'system', systemCardType: 'agent-switch',
      systemCardData: { fromModel: 'owner-model', toModel: 'automation-model', modelOnly: true },
    });
  });
  it('keeps failed sampling prose readable without inferring a completed reply from its cost', () => {
    const output = normalizeRemoteMessages([
      message({ id: 'failed', role: 'assistant', content: 'Opening from a failed attempt',
        agentMeta: { failedSamplingAttempt: { threadId: 't', turnId: 'turn', attempt: 1, itemId: 'failed' },
          turnCompleted: false, turnCostUsd: 0.1 } }),
      message({ id: 'success', role: 'assistant', content: 'Successful reply', agentMeta: { turnCompleted: true } }),
    ]);
    expect(output[0]).toMatchObject({ body: 'Opening from a failed attempt', failedSamplingAttempt: true });
    expect(output[0].turnCompleted).not.toBe(true);
    expect(output[1]).toMatchObject({ body: 'Successful reply', turnCompleted: true });
    expect(output[1].failedSamplingAttempt).toBeUndefined();
  });
  beforeAll(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('recognizes host-marked MCP App cards and leaves ordinary assistant content unchanged', () => {
    const content = { mcpApp: { version: 1, serverId: 'example', serverRevision: 'revision', resourceUri: 'ui://example/app', tool: { name: 'draft', title: '申请表', inputSchema: { type: 'object' } }, arguments: {},
      result: { content: [{ type: 'text', text: 'Saved form result' }], _meta: { private: 'view-only' } } } };
    const output = normalizeRemoteMessages([
      message({ id: 'app', role: 'assistant', content, agentMeta: { mcpApp: true } }),
      message({ id: 'plain', role: 'assistant', content: '工具返回的文本' }),
    ]);
    expect(output[0]).toMatchObject({ systemCardType: 'mcp-app', systemCardData: { title: '申请表', fallbackText: 'Saved form result' } });
    expect(output[1]).toMatchObject({ body: '工具返回的文本' });
  });

  it("renders public guest MCP App summaries, including pending cards with no text", () => {
    const rows = ["", "Saved result"].map((text, index) =>
      message({
        id: `guest-app-${index}`,
        role: "assistant",
        agentMeta: { mcpApp: true },
        content: { mcpAppHistory: { version: 1, title: "Draft form", text } },
      }),
    );
    expect(
      normalizeRemoteMessages(rows).map((row) => [
        row.systemCardType,
        row.systemCardData,
      ]),
    ).toEqual(
      ["", "Saved result"].map((fallbackText) => [
        "mcp-app",
        { title: "Draft form", fallbackText },
      ]),
    );
  });

  it('renders a projected large tool input from its bounded summary and keeps its result', () => {
    const projected = projectLargeSettledToolInputs([
      message({
        id: 'large-tool',
        role: 'tool_use',
        toolUseId: 'toolu-large',
        content: {
          input: { payload: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1) },
          toolName: 'WebFetch',
          toolUseId: 'toolu-large',
        },
      }),
      message({
        id: 'large-result',
        role: 'tool_result',
        toolUseId: 'toolu-large',
        content: 'finished',
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
    ]);

    const [item] = normalizeRemoteMessages(projected);
    expect(item).toMatchObject({
      kind: 'tool',
      label: 'WebFetch',
      secondaryBody: 'finished',
      toolSettled: true,
      toolInputProjection: {
        projected: true,
        toolUseMessageId: 'large-tool',
      },
    });
    expect(item.body.length).toBeLessThanOrEqual(480);
  });

  it('projects a persisted agent task terminal state from tool_use metadata', () => {
    const [item] = normalizeRemoteMessages([
      message({
        id: 'agent-tool',
        role: 'tool_use',
        toolUseId: 'toolu-agent',
        content: { toolUseId: 'toolu-agent', toolName: 'Agent', input: { prompt: 'Inspect auth' } },
        agentMeta: { agentTaskStatus: 'stopped' },
      }),
    ]);

    expect(item).toMatchObject({
      kind: 'tool',
      label: 'Agent',
      agentTaskStatus: 'stopped',
    });
  });

  it('sorts messages and extracts user/assistant text from desktop content shapes', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'm2',
        role: 'assistant',
        content: [{ type: 'text', text: 'answer' }],
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
      message({
        id: 'm1',
        role: 'user',
        content: { text: 'question', images: [] },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
    ]);

    expect(items.map((item) => [item.kind, item.body, item.align])).toEqual([
      ['user', 'question', 'user'],
      ['assistant', 'answer', 'agent'],
    ]);
  });

  it('hides the trailing /goal verdict block from assistant text like desktop', () => {
    const verdict = '```json\n{"goal_status":"continue","reason":"下一步补齐合并检查。"}\n```';
    const [assistant, user] = normalizeRemoteMessages([
      message({ id: 'goal-a', role: 'assistant', content: `已核对现有 CI。\n\n${verdict}` }),
      message({
        id: 'goal-u',
        role: 'user',
        content: { text: `看这段\n${verdict}`, images: [] },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
    ]);

    expect(assistant).toMatchObject({ kind: 'assistant', body: '已核对现有 CI。' });
    expect(buildMobileMessageCopyText(assistant!)).not.toContain('goal_status');
    expect(user?.body).toContain('goal_status');
  });

  it('extracts assistant turn cost from desktop agentMeta', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'with-cost',
        role: 'assistant',
        content: 'answer',
        agentMeta: { turnCostUsd: 0.05, turnCostIsEstimate: true },
      }),
      message({
        id: 'zero-cost',
        role: 'assistant',
        content: 'free',
        agentMeta: { turnCostUsd: 0 },
      }),
      message({
        id: 'user-cost-ignored',
        role: 'user',
        content: 'question',
        agentMeta: { turnCostUsd: 0.07 },
      }),
      message({
        id: 'with-cny-cost',
        role: 'assistant',
        content: '人民币费用',
        agentMeta: {
          turnCost: {
            amount: 0.29,
            currency: 'CNY',
            approximate: false,
            kind: 'actual-cost',
          },
        },
      }),
    ]);

    expect(items[0]).toMatchObject({
      kind: 'assistant',
      turnCostUsd: 0.05,
      turnMoney: {
        approximate: true,
        kind: 'value-estimate',
      },
    });
    expect(items[1].turnCostUsd).toBeUndefined();
    expect(items[2].turnCostUsd).toBeUndefined();
    expect(items[3]).toMatchObject({
      turnMoney: {
        amount: 0.29,
        currency: 'CNY',
        approximate: false,
        kind: 'actual-cost',
      },
    });
    expect(items[3].turnCostUsd).toBeUndefined();
  });

  it('extracts assistant turn tokens when desktop could not price the turn', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'usage-only',
        role: 'assistant',
        content: 'answer',
        agentMeta: {
          turnUsageDetails: {
            inputTokens: 12_400,
            outputTokens: 8_900,
            cacheReadTokens: 2_000_000,
            cacheCreateTokens: 86_400,
            totalTokens: 2_107_700,
            cacheHitRate: 0.95,
          },
        },
      }),
      message({
        id: 'usage-and-cost',
        role: 'assistant',
        content: 'answer',
        agentMeta: {
          turnCostUsd: 0.42,
          turnUsageDetails: { totalTokens: 1_000 },
        },
      }),
      message({
        id: 'zero-tokens',
        role: 'assistant',
        content: 'answer',
        agentMeta: { turnUsageDetails: { totalTokens: 0 } },
      }),
      message({
        id: 'malformed-usage',
        role: 'assistant',
        content: 'answer',
        agentMeta: { turnUsageDetails: 'not-an-object' },
      }),
    ]);

    expect(items[0]).toMatchObject({
      kind: 'assistant',
      turnTotalTokens: 2_107_700,
      turnCompleted: true,
    });
    expect(items[0].turnMoney).toBeUndefined();
    expect(items[1]).toMatchObject({ turnCostUsd: 0.42, turnTotalTokens: 1_000 });
    expect(items[2].turnTotalTokens).toBeUndefined();
    expect(items[3].turnTotalTokens).toBeUndefined();
  });

  it('prefers the user-round total over the trailing segment cost', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'usage-only-with-total',
        role: 'assistant',
        content: 'answer',
        agentMeta: {
          userTurnCost: { amount: 1.25, currency: 'USD', approximate: false, kind: 'actual-cost' },
          userTurnCostUsd: 1.25,
          userTurnCostIsEstimate: true,
          turnUsageDetails: { totalTokens: 2_100_000 },
        },
      }),
      message({
        id: 'total-wins-over-segment',
        role: 'assistant',
        content: 'answer',
        agentMeta: {
          turnCostUsd: 0.3,
          userTurnCostUsd: 1.8,
          userTurnCostIsEstimate: false,
        },
      }),
    ]);

    expect(items[0]).toMatchObject({
      turnCostUsd: 1.25,
      turnTotalTokens: 2_100_000,
      turnCompleted: true,
    });
    expect(items[0].turnMoney).toMatchObject({
      amount: 1.25,
      currency: 'USD',
      approximate: true,
      kind: 'value-estimate',
    });
    expect(items[1].turnCostUsd).toBe(1.8);
  });

  it('preserves assistant streaming state from desktop message metadata and content', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'agent-meta-streaming',
        role: 'assistant',
        content: 'partial from agent meta',
        agentMeta: { isStreaming: true },
      }),
      message({
        id: 'content-streaming',
        role: 'assistant',
        content: { text: 'partial from content', streaming: true },
      }),
      message({
        id: 'finished',
        role: 'assistant',
        content: 'done',
      }),
    ]);

    expect(items.map((item) => item.isStreaming)).toEqual([true, true, undefined]);
  });

  it('extracts user image and file attachments from persisted content JSON', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'm1',
        role: 'user',
        content: JSON.stringify({
          text: 'check these',
          images: [
            { url: 'https://example.com/a.png', originalName: 'a.png', mimeType: 'image/png' },
            { url: 'xdt-image://local/b.png', originalName: 'b.png', mimeType: 'image/png' },
          ],
          files: [
            { name: 'spec.md', path: '/repo/spec.md' },
            {
              name: 'voice.ogg',
              path: 'cindy-media://blobs/aa11bb22.ogg',
              mimeType: 'audio/ogg',
            },
          ],
        }),
      }),
    ]);

    expect(items[0].body).toBe('check these');
    expect(items[0].attachments).toEqual([
      {
        kind: 'image',
        name: 'a.png',
        uri: 'https://example.com/a.png',
        mimeType: 'image/png',
        previewable: true,
      },
      {
        kind: 'image',
        name: 'b.png',
        uri: 'xdt-image://local/b.png',
        mimeType: 'image/png',
        previewable: false,
      },
      {
        kind: 'file',
        name: 'spec.md',
        path: '/repo/spec.md',
        mimeType: undefined,
        previewable: false,
      },
      {
        kind: 'file',
        name: 'voice.ogg',
        path: 'cindy-media://blobs/aa11bb22.ogg',
        mimeType: 'audio/ogg',
        previewable: false,
      },
    ]);
  });

  it('preserves the desktop-compatible quote encoding flag', () => {
    const [item] = normalizeRemoteMessages([
      message({
        id: 'quoted-user',
        role: 'user',
        content: JSON.stringify({
          text: '> <!-- cindy-composer-quote -->\n> selected\n\nreply',
          images: [],
          files: [],
          quotesEncoded: true,
        }),
      }),
    ]);

    expect(item).toMatchObject({
      kind: 'user',
      quotesEncoded: true,
    });
  });

  it('keeps only display-safe persisted session-reference metadata', () => {
    const [valid, invalid] = normalizeRemoteMessages([
      message({
        id: 'valid-reference',
        role: 'user',
        content: JSON.stringify({
          text: 'cindy://session/source?message=anchor',
          images: [],
          files: [],
          sessionReferences: [{
            sessionId: 'source',
            messageClientId: 'anchor',
            range: 'around-anchor',
            messageCount: 3,
            truncated: true,
          }],
        }),
      }),
      message({
        id: 'invalid-reference',
        role: 'user',
        createdAt: '2026-01-01T00:00:01.000Z',
        content: JSON.stringify({
          text: 'cindy://session/source',
          sessionReferences: [{
            sessionId: 'source',
            range: 'recent',
            messageCount: 999,
            truncated: false,
            messages: [{ role: 'user', content: 'must never enter UI metadata' }],
          }],
        }),
      }),
    ]);

    expect(valid.sessionReferences).toEqual([{
      sessionId: 'source',
      messageClientId: 'anchor',
      range: 'around-anchor',
      messageCount: 3,
      truncated: true,
    }]);
    expect(invalid.sessionReferences).toEqual([]);
  });

  it('preserves valid pasted-text and exact slash presentation ranges', () => {
    const text = '/help before long text after';
    const [item] = normalizeRemoteMessages([
      message({
        id: 'atomic-user',
        role: 'user',
        content: JSON.stringify({
          text,
          images: [],
          files: [],
          pastedTextRanges: [{ start: 13, end: 22, display: 'Pasted text (1 line)' }],
          slashCommandRanges: [{ start: 0, end: 5 }],
        }),
      }),
    ]);

    expect(item).toMatchObject({
      pastedTextRanges: [{ start: 13, end: 22, display: 'Pasted text (1 line)' }],
      slashCommandRanges: [{ start: 0, end: 5 }],
    });
  });

  it('preserves message reference semantics when fork or rewind rebuilds the composer', () => {
    const href = 'cindy://session/session-a?message=message-a';
    const text = `inspect ${href}`;
    const reference = {
      kind: 'message' as const,
      start: text.indexOf(href),
      end: text.length,
      href,
      sessionId: 'session-a',
      messageClientId: 'message-a',
      text: 'Target message body',
    };
    const [item] = normalizeRemoteMessages([
      message({
        id: 'referenced-user',
        role: 'user',
        content: JSON.stringify({
          text,
          images: [],
          files: [],
          agentReferences: [reference],
        }),
      }),
    ]);

    expect(item.agentReferences).toEqual([reference]);
    expect(composerDocumentFromSerializedMessage(item.body, {
      agentReferences: item.agentReferences,
    }).nodes).toEqual([
      { type: 'text', text: 'inspect ' },
      {
        type: 'session-link',
        href,
        label: 'Target message body',
        messageClientId: 'message-a',
        titled: true,
        agentText: 'Target message body',
      },
    ]);
  });

  it('drops malformed atom ranges as whole sets while preserving explicit empty slash metadata', () => {
    const [item] = normalizeRemoteMessages([
      message({
        id: 'malformed-atomic-user',
        role: 'user',
        content: {
          text: 'abcdef',
          images: [],
          files: [],
          pastedTextRanges: [{ start: 1, end: 4, display: 'first' }, { start: 3, end: 5, display: 'overlap' }],
          slashCommandRanges: [],
        },
      }),
    ]);

    expect(item.pastedTextRanges).toBeUndefined();
    expect(item.slashCommandRanges).toEqual([]);
  });

  it('summarizes tool_use, attaches matching tool_result, and hides standalone tool_result', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'tool-1',
        role: 'tool_use',
        content: { toolUseId: 'tu_1', toolName: 'Read', input: { file_path: '/repo/src/app.ts' } },
      }),
      message({
        id: 'result-1',
        role: 'tool_result',
        toolUseId: 'tu_1',
        content: 'file contents',
      }),
      message({
        id: 'orphan-result',
        role: 'tool_result',
        content: 'orphan',
      }),
    ]);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'tool',
      label: 'Read',
      body: 'Read(/repo/src/app.ts)',
      secondaryBody: 'file contents',
      toolSettled: true,
    });
  });

  it('renders and copies compacted tool results without exposing the internal marker', () => {
    const [item] = normalizeRemoteMessages([
      message({
        id: 'tool-compacted',
        role: 'tool_use',
        content: {
          toolUseId: 'tu_compacted',
          toolName: 'Read',
          input: { file_path: '/repo/a.ts' },
        },
      }),
      message({
        id: 'result-compacted',
        role: 'tool_result',
        toolUseId: 'tu_compacted',
        content: {
          type: 'tool_result_compacted',
          version: 1,
          originalBytes: 128 * 1024,
          compactedAt: 500,
        },
      }),
    ]);

    expect(item.secondaryBody).toBe('完整工具输出已释放（原始大小 128 KB）');
    expect(buildMobileMessageCopyText(item)).toContain(
      '完整工具输出已释放（原始大小 128 KB）',
    );
    expect(buildMobileMessageCopyText(item)).not.toContain('tool_result_compacted');
  });

  it('marks tools settled by result arrival, including hidden orca empty results', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'tool-pending',
        role: 'tool_use',
        content: { toolUseId: 'tu_pending', toolName: 'Bash', input: { command: 'sleep 10' } },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
      message({
        id: 'orca-tool',
        role: 'tool_use',
        content: { toolUseId: 'tu_orca', toolName: 'mcp__orca_worker_bridge__send_to_lead', input: {} },
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
      message({
        id: 'orca-result',
        role: 'tool_result',
        toolUseId: 'tu_orca',
        content: JSON.stringify({ ok: true }),
        createdAt: '2026-01-01T00:00:03.000Z',
      }),
    ]);

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'tool', toolSettled: false });
    expect(items[1]).toMatchObject({ kind: 'tool', secondaryBody: undefined, toolSettled: true });
  });

  it('uses adjacent tool_result as legacy fallback when toolUseId is missing', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'legacy-tool',
        role: 'tool_use',
        content: { toolName: 'Read', input: { file_path: '/repo/legacy.ts' } },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
      message({
        id: 'legacy-result',
        role: 'tool_result',
        content: 'legacy file contents',
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
      message({
        id: 'unrelated',
        role: 'assistant',
        content: 'done',
        createdAt: '2026-01-01T00:00:03.000Z',
      }),
    ]);

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: 'tool',
      label: 'Read',
      body: 'Read(/repo/legacy.ts)',
      secondaryBody: 'legacy file contents',
    });
    expect(items[1]).toMatchObject({ kind: 'assistant', body: 'done' });
  });

  it('hides empty Orca communication results while preserving user-facing details', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'orca-tool-empty',
        role: 'tool_use',
        toolUseId: 'orca-empty',
        content: {
          toolUseId: 'orca-empty',
          toolName: 'mcp__orca_worker_bridge__send_to_lead',
          input: { message: 'please inspect the diff' },
        },
      }),
      message({
        id: 'orca-result-empty',
        role: 'tool_result',
        toolUseId: 'orca-empty',
        content: JSON.stringify({ ok: true }),
      }),
      message({
        id: 'orca-tool-detail',
        role: 'tool_use',
        toolUseId: 'orca-detail',
        content: {
          toolUseId: 'orca-detail',
          toolName: 'read_lead',
          input: {},
        },
      }),
      message({
        id: 'orca-result-detail',
        role: 'tool_result',
        toolUseId: 'orca-detail',
        content: JSON.stringify({ ok: true, message: 'Lead replied: go ahead' }),
      }),
    ]);

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: 'tool',
      label: 'mcp__orca_worker_bridge__send_to_lead',
      secondaryBody: undefined,
    });
    expect(items[1]).toMatchObject({
      kind: 'tool',
      label: 'read_lead',
      secondaryBody: JSON.stringify({ ok: true, message: 'Lead replied: go ahead' }),
    });
  });

  it('extracts tool result media and edit diff payloads', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'edit',
        role: 'tool_use',
        content: {
          toolUseId: 'tu_edit',
          toolName: 'Edit',
          input: { file_path: '/repo/app.ts', old_string: 'old line', new_string: 'new line' },
        },
      }),
      message({
        id: 'edit-result',
        role: 'tool_result',
        toolUseId: 'tu_edit',
        content: JSON.stringify({
          ok: true,
          xdt_image_urls: ['xdt-image://lizi-art-media-images/a.png'],
          xdt_video_urls: ['xdt-video://lizi-art-media-videos/v.mp4'],
        }),
      }),
    ]);

    expect(items[0].diff).toEqual({
      filePath: '/repo/app.ts',
      segments: [{ key: 'edit:0', oldString: 'old line', newString: 'new line' }],
      insertions: 1,
      deletions: 1,
    });
    expect(items[0].media).toEqual([
      {
        kind: 'image',
        url: 'xdt-image://lizi-art-media-images/a.png',
        title: undefined,
        previewable: false,
      },
      {
        kind: 'video',
        url: 'xdt-video://lizi-art-media-videos/v.mp4',
        title: undefined,
        previewable: false,
      },
    ]);
  });

  it('keeps tool image fallback unless the same turn embeds that URL as Markdown', () => {
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const items = normalizeRemoteMessages([
      message({ id: 'u1', role: 'user', content: 'draw one', createdAt: '2026-01-01T00:00:01.000Z' }),
      message({
        id: 'tool-1',
        role: 'tool_use',
        toolUseId: 'tu-1',
        content: { toolUseId: 'tu-1', toolName: 'image_generate', input: {} },
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
      message({
        id: 'result-1',
        role: 'tool_result',
        toolUseId: 'tu-1',
        content: JSON.stringify({ xdt_image_url: url }),
        createdAt: '2026-01-01T00:00:03.000Z',
      }),
      message({
        id: 'steer-1',
        role: 'user',
        content: 'make it warmer',
        agentMeta: { delivery: 'steer' },
        createdAt: '2026-01-01T00:00:03.500Z',
      }),
      message({
        id: 'a1',
        role: 'assistant',
        content: `![生成结果](${url})`,
        createdAt: '2026-01-01T00:00:04.000Z',
      }),
      message({ id: 'u2', role: 'user', content: 'draw again', createdAt: '2026-01-01T00:00:05.000Z' }),
      message({
        id: 'tool-2',
        role: 'tool_use',
        toolUseId: 'tu-2',
        content: { toolUseId: 'tu-2', toolName: 'image_generate', input: {} },
        createdAt: '2026-01-01T00:00:06.000Z',
      }),
      message({
        id: 'result-2',
        role: 'tool_result',
        toolUseId: 'tu-2',
        content: JSON.stringify({ xdt_image_url: url }),
        createdAt: '2026-01-01T00:00:07.000Z',
      }),
      message({
        id: 'a2',
        role: 'assistant',
        content: `文件地址：${url}`,
        createdAt: '2026-01-01T00:00:08.000Z',
      }),
    ]);

    expect(items.find((item) => item.source.id === 'tool-1')?.media).toEqual([]);
    expect(items.find((item) => item.source.id === 'tool-2')?.media).toMatchObject([{ url }]);
  });

  it('collects the inline image URLs of a settled assistant reply once across normalisations instead of reparsing it per batch', () => {
    const url = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const rows = [
      message({ id: 'u-image-memo', role: 'user', content: 'draw one', createdAt: '2026-01-01T00:00:01.000Z' }),
      message({
        id: 'tool-image-memo',
        role: 'tool_use',
        toolUseId: 'tu-image-memo',
        content: { toolUseId: 'tu-image-memo', toolName: 'image_generate', input: {} },
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
      message({
        id: 'result-image-memo',
        role: 'tool_result',
        toolUseId: 'tu-image-memo',
        content: JSON.stringify({ xdt_image_url: url }),
        createdAt: '2026-01-01T00:00:03.000Z',
      }),
      message({
        id: 'a-image-memo',
        role: 'assistant',
        content: `![a](${url})`,
        createdAt: '2026-01-01T00:00:04.000Z',
      }),
    ];
    const collect = vi.spyOn(messageMarkdown, 'collectMobileMarkdownImages');
    try {
      const first = normalizeRemoteMessages(rows);
      const second = normalizeRemoteMessages(rows);
      expect(first.find((item) => item.source.id === 'tool-image-memo')?.media).toEqual([]);
      expect(second).toEqual(first);
      expect(collect.mock.calls).toEqual([[`![a](${url})`]]);
    } finally {
      collect.mockRestore();
    }
  });

  it('does not parse assistant replies with inline images while no tool result in the turn carries an image', () => {
    const url = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    const rows = [
      message({ id: 'u-no-tool-image', role: 'user', content: 'review the screenshot', createdAt: '2026-01-01T00:00:01.000Z' }),
      message({
        id: 'tool-no-tool-image',
        role: 'tool_use',
        toolUseId: 'tu-no-tool-image',
        content: { toolUseId: 'tu-no-tool-image', toolName: 'Read', input: { file_path: '/repo/notes.md' } },
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
      message({
        id: 'result-no-tool-image',
        role: 'tool_result',
        toolUseId: 'tu-no-tool-image',
        content: JSON.stringify({ ok: true, text: 'no attachment' }),
        createdAt: '2026-01-01T00:00:03.000Z',
      }),
      message({
        id: 'a-no-tool-image',
        role: 'assistant',
        content: `![a](${url})`,
        createdAt: '2026-01-01T00:00:04.000Z',
      }),
    ];
    const collect = vi.spyOn(messageMarkdown, 'collectMobileMarkdownImages');
    try {
      const items = normalizeRemoteMessages(rows);
      expect(items.find((item) => item.source.id === 'a-no-tool-image')).toMatchObject({ kind: 'assistant', body: `![a](${url})` });
      expect(items.find((item) => item.source.id === 'tool-no-tool-image')?.media).toEqual([]);
      expect(collect.mock.calls).toEqual([]);
    } finally {
      collect.mockRestore();
    }
  });

  it('does not give a reused-ID step the result of a different tool next to it', () => {
    const call = (id: string, toolUseId: string, toolName: string) => message({ id, role: 'tool_use', toolUseId, content: { toolName } });
    const result = (id: string, toolUseId: string) => message({ id, role: 'tool_result', toolUseId, content: id });
    const rows = normalizeRemoteMessages([
      call('a', 'x', 'Read'), result('image one', 'x'),
      call('bash', 'b', 'Bash'), call('b', 'x', 'Read'), result('exit code 0', 'b'),
    ], { preserveSourceOrder: true });
    expect(rows.map(row => [row.key, row.secondaryBody, row.toolSettled])).toEqual([
      ['a', 'image one', true], ['bash', 'exit code 0', true], ['b', undefined, false],
    ]);
  });

  it('does not reuse an earlier-turn image unless the caller preserves the receipt after its call', () => {
    const url = `cindy-media://blobs/${'f'.repeat(64)}.png`;
    const rows = [
      message({ id: 'user', role: 'user', content: 'draw', createdAt: '2026-01-01T00:00:01.000Z' }),
      message({ id: 'call', role: 'tool_use', toolUseId: 'call_1',
        content: { toolName: 'image_generate' }, createdAt: '2026-01-01T00:00:02.000Z' }),
      message({ id: 'receipt', role: 'tool_result', toolUseId: 'call_1',
        content: JSON.stringify({ xdt_image_url: url }), createdAt: '2026-01-01T00:00:00.000Z' }),
    ];
    const tool = (preserveSourceOrder: boolean) => normalizeRemoteMessages(rows, { preserveSourceOrder })
      .find(row => row.kind === 'tool');
    expect(tool(false)).toMatchObject({ toolSettled: false, media: [] });
    expect(tool(true)).toMatchObject({ toolSettled: true, media: [{ url }] });
  });

  it('collects assistant inline URLs once a tool result in the turn gains an image', () => {
    const inlineUrl = `cindy-media://blobs/${'d'.repeat(64)}.png`;
    const keptUrl = `cindy-media://blobs/${'e'.repeat(64)}.png`;
    const result = message({
      id: 'result-late-image',
      role: 'tool_result',
      toolUseId: 'tu-late-image',
      createdAt: '2026-01-01T00:00:03.000Z',
      content: JSON.stringify({ ok: true, text: 'still rendering' }),
    });
    const rows = [
      message({ id: 'u-late-image', role: 'user', content: 'draw two', createdAt: '2026-01-01T00:00:01.000Z' }),
      message({
        id: 'tool-late-image',
        role: 'tool_use',
        toolUseId: 'tu-late-image',
        content: { toolUseId: 'tu-late-image', toolName: 'image_generate', input: {} },
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
      result,
      message({
        id: 'a-late-image',
        role: 'assistant',
        content: `![a](${inlineUrl})`,
        createdAt: '2026-01-01T00:00:04.000Z',
      }),
    ];
    const toolMedia = () => normalizeRemoteMessages(rows).find((item) => item.source.id === 'tool-late-image')?.media;
    const collect = vi.spyOn(messageMarkdown, 'collectMobileMarkdownImages');
    try {
      expect(toolMedia()).toEqual([]);
      expect(collect.mock.calls).toEqual([]);
      result.content = JSON.stringify({ ok: true, xdt_image_urls: [inlineUrl, keptUrl] });
      expect(toolMedia()).toMatchObject([{ url: keptUrl }]);
      expect(collect.mock.calls).toEqual([[`![a](${inlineUrl})`]]);
    } finally {
      collect.mockRestore();
    }
  });

  it('re-collects assistant inline URLs when the reply body changes on the same row object', () => {
    const firstUrl = `cindy-media://blobs/${'f'.repeat(64)}.png`;
    const secondUrl = `cindy-media://blobs/${'1'.repeat(64)}.png`;
    const reply = message({
      id: 'a-growing-reply',
      role: 'assistant',
      content: `![a](${firstUrl})`,
      agentMeta: { isStreaming: true },
      createdAt: '2026-01-01T00:00:04.000Z',
    });
    const rows = [
      message({ id: 'u-growing-reply', role: 'user', content: 'draw two', createdAt: '2026-01-01T00:00:01.000Z' }),
      message({
        id: 'tool-growing-reply',
        role: 'tool_use',
        toolUseId: 'tu-growing-reply',
        content: { toolUseId: 'tu-growing-reply', toolName: 'image_generate', input: {} },
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
      message({
        id: 'result-growing-reply',
        role: 'tool_result',
        toolUseId: 'tu-growing-reply',
        content: JSON.stringify({ xdt_image_urls: [firstUrl, secondUrl] }),
        createdAt: '2026-01-01T00:00:03.000Z',
      }),
      reply,
    ];
    const toolMedia = () => normalizeRemoteMessages(rows).find((item) => item.source.id === 'tool-growing-reply')?.media;
    expect(toolMedia()).toMatchObject([{ url: secondUrl }]);
    reply.content = `![a](${firstUrl})\n![b](${secondUrl})`;
    expect(toolMedia()).toEqual([]);
  });

  it('keeps desktop media action metadata as mobile read-only actions', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'mivo',
        role: 'tool_use',
        content: {
          toolUseId: 'mivo',
          toolName: 'mivo_poll_result',
          input: {},
        },
      }),
      message({
        id: 'mivo-result',
        role: 'tool_result',
        toolUseId: 'mivo',
        content: JSON.stringify({
          xdt_image_urls: ['xdt-image://lizi-art-media-images/a.png'],
          _xdt_actions: {
            provider: 'mivo',
            jobId: 'job-1',
            buttons: [
              { customId: 'MJ::JOB::upsample::1::abc', label: 'U1' },
              { customId: 'MJ::JOB::variation::2::abc', emoji: 'V2' },
            ],
          },
        }),
      }),
    ]);

    expect(items[0].media).toEqual([
      {
        kind: 'image',
        url: 'xdt-image://lizi-art-media-images/a.png',
        title: undefined,
        previewable: false,
        actions: {
          provider: 'mivo',
          jobId: 'job-1',
          buttons: [
            { customId: 'MJ::JOB::upsample::1::abc', label: 'U1', emoji: undefined },
            { customId: 'MJ::JOB::variation::2::abc', label: undefined, emoji: 'V2' },
          ],
        },
      },
    ]);
  });

  it('analyses each settled tool result once across streaming batches instead of reparsing it per batch', () => {
    const rows: RemoteMessage[] = [message({ id: 'u-rescan', role: 'user', content: 'check the files' })];
    for (let index = 0; index < 10; index += 1) {
      const stamp = String(index + 1).padStart(2, '0');
      rows.push(message({
        id: `tool-rescan-${index}`,
        role: 'tool_use',
        content: { toolUseId: `tu-rescan-${index}`, toolName: 'Read', input: { file_path: `/work/app/src/file-${index}.ts` } },
        createdAt: `2026-01-01T00:00:${stamp}.000Z`,
      }));
      rows.push(message({
        id: `result-rescan-${index}`,
        role: 'tool_result',
        toolUseId: `tu-rescan-${index}`,
        content: JSON.stringify({
          ok: true,
          xdt_card_id: `card-rescan-${index}`,
          xdt_card_turn_end: index % 2 === 0,
          text: 'line\n'.repeat(400),
        }),
        createdAt: `2026-01-01T00:00:${stamp}.500Z`,
      }));
    }
    const streamingReply = (text: string) => message({
      id: 'a-rescan',
      role: 'assistant',
      content: text,
      agentMeta: { isStreaming: true },
      createdAt: '2026-01-01T00:00:20.000Z',
    });
    const toolRows = (items: ReturnType<typeof normalizeRemoteMessages>) => items.filter((item) => item.kind === 'tool');
    const resultTexts = new Set(rows.filter((row) => row.role === 'tool_result').map((row) => row.content));
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const firstItems = normalizeRemoteMessages([...rows, streamingReply('Checked')]);
      const firstPassParses = parsesOf(parse.mock.calls, resultTexts);
      parse.mockClear();
      const secondItems = normalizeRemoteMessages([...rows, streamingReply('Checked all ten files.')]);
      expect(firstPassParses).toBeGreaterThan(0);
      expect(secondItems[secondItems.length - 1]).toMatchObject({ kind: 'assistant', body: 'Checked all ten files.' });
      expect(toolRows(secondItems)).toEqual(toolRows(firstItems));
      expect(parsesOf(parse.mock.calls, resultTexts)).toBe(0);
    } finally {
      parse.mockRestore();
    }
  });

  it('analyses a tool result that arrives after the first pass of its tool call', () => {
    const tool = message({
      id: 'tool-arrive',
      role: 'tool_use',
      content: { toolUseId: 'tu-arrive', toolName: 'Read', input: { file_path: '/work/app/a.ts' } },
    });
    expect(normalizeRemoteMessages([tool])).toMatchObject([
      { kind: 'tool', secondaryBody: undefined, cardIds: [], media: [], toolSettled: false },
    ]);

    const text = JSON.stringify({ ok: true, xdt_card_id: 'card-arrive' });
    expect(normalizeRemoteMessages([
      tool,
      message({ id: 'result-arrive', role: 'tool_result', toolUseId: 'tu-arrive', content: text }),
    ])).toMatchObject([
      { kind: 'tool', secondaryBody: text, cardIds: ['card-arrive'], media: [], toolSettled: true },
    ]);
  });

  it('re-analyses a settled tool result when its row is replaced by a fuller one', () => {
    const tool = message({
      id: 'tool-replace',
      role: 'tool_use',
      content: { toolUseId: 'tu-replace', toolName: 'Read', input: { file_path: '/work/app/b.ts' } },
    });
    const result = message({
      id: 'result-replace',
      role: 'tool_result',
      toolUseId: 'tu-replace',
      content: JSON.stringify({ ok: true, text: 'first slice' }),
    });
    expect(normalizeRemoteMessages([tool, result])).toMatchObject([
      { kind: 'tool', secondaryBody: result.content, cardIds: [], media: [] },
    ]);

    const grown = JSON.stringify({ ok: true, xdt_card_id: 'card-replace', xdt_card_turn_end: true, text: 'first slice' });
    const replacement = { ...result, content: grown };
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(normalizeRemoteMessages([tool, replacement])).toMatchObject([
        { kind: 'tool', secondaryBody: grown, cardIds: ['card-replace'], turnEndCardIds: ['card-replace'], media: [] },
      ]);
      expect(parsesOf(parse.mock.calls, new Set([grown]))).toBeGreaterThan(0);
    } finally {
      parse.mockRestore();
    }
  });

  it('re-analyses a settled tool result whose content changes on the same row object', () => {
    const result = message({
      id: 'result-grow',
      role: 'tool_result',
      toolUseId: 'tu-grow',
      content: JSON.stringify({ ok: true, text: 'still running' }),
    });
    const rows = [
      message({
        id: 'tool-grow',
        role: 'tool_use',
        content: { toolUseId: 'tu-grow', toolName: 'Read', input: { file_path: '/work/app/c.ts' } },
      }),
      result,
    ];
    expect(normalizeRemoteMessages(rows)).toMatchObject([
      { kind: 'tool', secondaryBody: result.content, cardIds: [], media: [] },
    ]);

    const grown = JSON.stringify({
      ok: true,
      xdt_card_id: 'card-grow',
      xdt_image_url: 'xdt-image://lizi-art-media-images/grow.png',
    });
    result.content = grown;
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(normalizeRemoteMessages(rows)).toMatchObject([
        {
          kind: 'tool',
          secondaryBody: grown,
          cardIds: ['card-grow'],
          media: [{ kind: 'image', url: 'xdt-image://lizi-art-media-images/grow.png' }],
        },
      ]);
      expect(parsesOf(parse.mock.calls, new Set([grown]))).toBeGreaterThan(0);
    } finally {
      parse.mockRestore();
    }
  });

  it('filters interaction tool calls because pending interactions own those controls', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'ask-tool',
        role: 'tool_use',
        content: { toolUseId: 'tu_ask', toolName: 'AskUserQuestion', input: {} },
      }),
      message({
        id: 'plan-tool',
        role: 'tool_use',
        content: { toolUseId: 'tu_plan', toolName: 'ExitPlanMode', input: {} },
      }),
    ]);

    expect(items).toEqual([]);
  });

  it('keeps distinct answers in history when question titles are identical', () => {
    const items = normalizeRemoteMessages([message({ id: 'answered-ids', role: 'ask_user', content: {
      status: 'answered', questions: [{ id: 'first', question: 'Choose?' }, { id: 'second', question: 'Choose?' }],
      answers: { first: 'A', second: 'B' },
    } })]);
    expect(items[0]).toMatchObject({ kind: 'ask_user', body: 'Q: Choose?\nA: A\n\nQ: Choose?\nA: B' });
  });

  it('keeps orphaned questions readable without duplicating live cards', () => {
    const row = message({ id: 'orphan', role: 'ask_user', content: {
      requestId: 'question-id', status: 'pending', questions: [{ question: 'Install this version?' }],
    } });
    expect(normalizeRemoteMessages([row])).toEqual([]);
    expect(normalizeRemoteMessages([row], { pendingQuestionIds: new Set(['question-id']) })).toEqual([]);
    const expired = normalizeRemoteMessages([row], { pendingQuestionIds: new Set() });
    expect(expired).toHaveLength(1);
    expect(expired[0].body).toBe(`Q: Install this version?\n${i18n.t('interaction.panel.questionUnanswered')}`);
    const cancelled = { ...row, content: { ...row.content as object, status: 'cancelled' } };
    expect(normalizeRemoteMessages([cancelled])[0].body).toBe(expired[0].body);
  });

  it('keeps withdrawn history with its reason without inventing an answer', () => {
    const items = normalizeRemoteMessages([message({ id: 'withdrawn', role: 'ask_user', content: {
      status: 'cancelled', questions: [{ question: 'Logged in?' }], withdrawalReason: '已从日志确认', answers: {},
    } })]);
    expect(items).toHaveLength(1);
    expect(items[0].body).toContain('Logged in?');
    expect(items[0].body).toContain('已从日志确认');
    expect(items[0].body).not.toContain('A:');
  });

  it('renders only answered ask_user history as question and answer pairs', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'pending',
        role: 'ask_user',
        content: { status: 'pending', questions: [{ question: 'Choose?' }] },
      }),
      message({
        id: 'answered',
        role: 'ask_user',
        content: {
          status: 'answered',
          questions: [{ question: 'Deploy?' }, { question: 'Notify?' }],
          answers: { 'Deploy?': 'yes', 'Notify?': '' },
        },
      }),
    ]);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'ask_user',
      body: 'Q: Deploy?\nA: yes\n\nQ: Notify?\nA: (skipped)',
    });
  });

  it('classifies partial and empty ask_user history accurately with collaborator attribution and option preview', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'partial-4',
        role: 'ask_user',
        content: {
          requestId: 'ask-4',
          status: 'answered',
          answeredBy: { kind: 'shared_member', displayName: 'Fico' },
          questions: [
            {
              id: 'q1',
              question: 'Cover?',
              options: [
                {
                  label: 'A',
                  preview: '  box  ',
                },
              ],
            },
            { id: 'q2', question: 'Font?' },
            { id: 'q3', question: 'Color?' },
            { id: 'q4', question: 'Size?' },
          ],
          answers: { q1: 'A' },
        },
      }),
      message({
        id: 'empty-close',
        role: 'ask_user',
        content: {
          requestId: 'ask-empty',
          status: 'answered',
          questions: [{ question: 'Still needed?' }],
          answers: {},
        },
      }),
    ]);

    expect(items).toHaveLength(2);
    expect(items[0].askUserCard?.classification.kind).toBe('partial');
    expect(items[0].askUserCard?.classification.answeredCount).toBe(1);
    expect(items[0].askUserCard?.classification.unansweredCount).toBe(3);
    expect(items[0].askUserCard?.classification.canFollowUp).toBe(true);
    expect(items[0].askUserCard?.classification.answeredBy).toEqual({
      kind: 'shared_member',
      displayName: 'Fico',
    });
    expect(items[0].askUserCard?.classification.items[0]?.question.options?.[0]).toMatchObject({
      preview: '  box  ',
    });
    expect(items[1].askUserCard?.classification.kind).toBe('unanswered');
    expect(items[1].askUserCard?.classification.canFollowUp).toBe(true);
  });

  it('restores persisted thinking and plan review messages', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'thinking',
        role: 'thinking',
        content: { kind: 'thinking', text: 'checking files', durationMs: 1500, isRedacted: false },
      }),
      message({
        id: 'plan',
        role: 'plan_review',
        content: {
          status: 'revised',
          plan: '1. Inspect\n2. Patch\n3. Test\n4. Ship',
          feedback: 'Add rollback plan',
        },
      }),
    ]);

    expect(items.map((item) => item.kind)).toEqual(['thinking', 'plan_review']);
    expect(items[0]).toMatchObject({ label: 'thinking 2s', body: 'checking files' });
    expect(items[0].isStreaming).toBeUndefined();
    expect(items[1]).toMatchObject({
      label: 'plan_review:revised',
      body: 'Add rollback plan',
      secondaryBody: '1. Inspect\n2. Patch\n3. Test\n...',
    });
  });

  it('carries the streaming flag through thinking normalization (live thinking timer depends on it)', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'thinking-live',
        role: 'thinking',
        content: { kind: 'thinking', text: '正在分析…', durationMs: 0, isRedacted: false, isStreaming: true },
      }),
    ]);

    expect(items.map((item) => item.kind)).toEqual(['thinking']);
    expect(items[0].isStreaming).toBe(true);
  });

  it('drops omitted thinking placeholders (empty text + zero duration) from both live and restored paths', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'omitted',
        role: 'thinking',
        content: { kind: 'thinking', text: '', durationMs: 0, isRedacted: false },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
      message({
        id: 'legacy-empty',
        role: 'thinking',
        content: { kind: 'thinking' },
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
      message({
        id: 'timed-empty',
        role: 'thinking',
        content: { kind: 'thinking', text: '', durationMs: 2000, isRedacted: false },
        createdAt: '2026-01-01T00:00:03.000Z',
      }),
      message({
        id: 'redacted',
        role: 'thinking',
        content: { kind: 'thinking', text: '', durationMs: 0, isRedacted: true },
        createdAt: '2026-01-01T00:00:04.000Z',
      }),
      message({
        id: 'real',
        role: 'thinking',
        content: { kind: 'thinking', text: 'checking', durationMs: 0, isRedacted: false },
        createdAt: '2026-01-01T00:00:05.000Z',
      }),
    ]);

    expect(items.map((item) => item.key)).toEqual(['timed-empty', 'redacted', 'real']);
  });

  it('normalizes persisted thinking createdAt back to its start time', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'thinking',
        role: 'thinking',
        content: { kind: 'thinking', text: 'checking files', durationMs: 15_000, isRedacted: false },
        createdAt: '2026-01-01T00:00:17.000Z',
      }),
    ]);

    expect(items[0]).toMatchObject({
      kind: 'thinking',
      createdAt: '2026-01-01T00:00:02.000Z',
    });
  });

  it('preserves desktop and mobile-local system card metadata', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'local-pwd',
        role: 'system',
        content: '',
        systemCardType: 'pwd',
        systemCardData: { workingDir: '/repo' },
      }),
      message({
        id: 'desktop-compact',
        role: 'system',
        content: '',
        systemCardType: 'compact',
        systemCardData: { detail: 'Compacted 20 messages' },
      }),
      message({
        id: 'desktop-cmd',
        role: 'system',
        content: '',
        systemCardType: 'cmd',
        systemCardData: { command: '/context', output: 'Context ok' },
      }),
      message({
        id: 'local-learn',
        role: 'system',
        content: '',
        systemCardType: 'learn',
        systemCardData: { runId: 'r-1' },
      }),
    ]);

    expect(items).toEqual([
      expect.objectContaining({
        kind: 'system',
        label: 'system:pwd',
        body: '',
        systemCardType: 'pwd',
        systemCardData: { workingDir: '/repo' },
      }),
      expect.objectContaining({
        kind: 'system',
        label: 'system:compact',
        systemCardType: 'compact',
        systemCardData: { detail: 'Compacted 20 messages' },
      }),
      expect.objectContaining({
        kind: 'system',
        label: 'system:cmd',
        systemCardType: 'cmd',
        systemCardData: { command: '/context', output: 'Context ok' },
      }),
      expect.objectContaining({
        kind: 'system',
        label: 'system:learn',
        systemCardType: 'learn',
        systemCardData: { runId: 'r-1' },
      }),
    ]);
  });

  it('renders persisted error rows and localizes agent auth failures with guidance', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'auth-error',
        role: 'error',
        content: JSON.stringify({ message: 'claude-code not authenticated: no_key' }),
      }),
      message({
        id: 'other-error',
        role: 'error',
        content: JSON.stringify({ message: 'something exploded' }),
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
    ]);

    expect(items[0]).toMatchObject({ kind: 'system', label: 'error' });
    expect(items[0].body).toContain('还没有配置可用的 API Key');
    expect(items[0].body).toContain('设置 → 模型供应商');
    expect(items[1].body).toBe(i18n.t('session.tail.replyFailed'));
    expect(items[1].rawError).toBe('something exploded');
  });

  it('keeps the original error behind a persisted provider rate limit', () => {
    const rawError = 'HTTP 429: {"error":{"code":"rate_limit_exceeded","message":"budget_exceeded"}}';
    const items = normalizeRemoteMessages([message({
      id: 'rate-limit', role: 'error',
      content: JSON.stringify({ message: rawError, reason: 'turn-failed' }),
    })]);
    expect(items[0]).toMatchObject({ body: i18n.t('session.tail.providerRateLimited'), rawError });
  });

  it('localizes a persisted output limit in message history', () => {
    const items = normalizeRemoteMessages([message({
      id: 'output-limit', role: 'error',
      content: JSON.stringify({ message: 'Pi reached the model output limit.', reason: 'output-limit' }),
    })]);
    expect(items[0]).toMatchObject({ kind: 'system', label: 'error', body: i18n.t('session.tail.outputLimit') });
  });

  it('localizes a legacy compact error whose details were discarded', () => {
    const [item] = normalizeRemoteMessages([message({
      id: 'compact', role: 'error',
      content: JSON.stringify({ message: 'Error running remote compact task', reason: 'context-overflow' }),
    })]);
    expect(item).toMatchObject({
      kind: 'system', label: 'error', body: i18n.t('session.tail.remoteCompactEncryptedContent'),
    });
  });

  it('localizes persisted tool-loop errors from reason and bounded details', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'tool-loop-generic',
        role: 'error',
        content: JSON.stringify({
          message: '上游模型疑似陷入死循环，category=missing_required_field',
          reason: 'tool_use_loop_detected',
        }),
      }),
      message({
        id: 'tool-loop-contract',
        role: 'error',
        content: JSON.stringify({
          message: 'internal contract failure: missing_required_field',
          reason: 'tool_use_loop_detected',
          toolLoop: { kind: 'contract', count: 3 },
        }),
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
      message({
        id: 'tool-loop-invalid-details',
        role: 'error',
        content: JSON.stringify({
          message: 'raw malformed loop category=missing_required_field',
          reason: 'tool_use_loop_detected',
          toolLoop: { kind: 'unknown', count: 999999999 },
        }),
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
    ]);

    expect(items[0].body).toBe(i18n.t('session.tail.toolUseLoopDetected'));
    expect(items[0].body).not.toContain('missing_required_field');
    expect(items[1].body).toBe(
      i18n.t('session.tail.toolUseLoopDetectedWithCount', { count: 3 }),
    );
    expect(items[1].body).not.toContain('missing_required_field');
    expect(items[2].body).toBe(i18n.t('session.tail.toolUseLoopDetected'));
  });

  it('extracts scheduler automation origin from user agentMeta', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'scheduled',
        role: 'user',
        content: 'run the heartbeat checklist',
        agentMeta: { origin: { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: 'PR 心跳' } },
      }),
      message({
        id: 'scheduled-unnamed',
        role: 'user',
        content: 'nameless',
        agentMeta: { origin: { kind: 'scheduler', scheduleId: 'sch-2' } },
      }),
      message({
        id: 'other-origin',
        role: 'user',
        content: 'not automation',
        agentMeta: { origin: { kind: 'something-else', scheduleId: 'sch-3' } },
      }),
      message({
        id: 'redacted-for-guest',
        role: 'user',
        content: 'shared-task guest view',
        agentMeta: { origin: { kind: 'scheduler' } },
      }),
      message({
        id: 'name-without-id',
        role: 'user',
        content: 'not host-redaction shaped',
        agentMeta: { origin: { kind: 'scheduler', scheduleName: 'leaked name' } },
      }),
      message({
        id: 'assistant-ignored',
        role: 'assistant',
        content: 'reply',
        agentMeta: { origin: { kind: 'scheduler', scheduleId: 'sch-4' } },
      }),
    ]);

    expect(items.map((item) => [item.source.id, item.automationOrigin])).toEqual([
      ['scheduled', { scheduleId: 'sch-1', scheduleName: 'PR 心跳' }],
      ['scheduled-unnamed', { scheduleId: 'sch-2' }],
      ['other-origin', undefined],
      ['redacted-for-guest', {}],
      ['name-without-id', {}],
      ['assistant-ignored', undefined],
    ]);
  });

  it('keeps redacted scheduler messages on the automation path (labels, plugin header exclusion)', () => {
    const [item] = normalizeRemoteMessages([
      message({
        id: 'redacted',
        role: 'user',
        content: 'heartbeat',
        agentMeta: { origin: { kind: 'scheduler' } },
      }),
    ]);
    expect(item.automationOrigin).toEqual({});
    expect(item.pluginInvocations).toBeUndefined();
    expect(isShareableMessage(item)).toBe(true);
  });

  it('never labels hook channel messages (hook:<conn> scheduler origins) as automation', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'hook-legacy',
        role: 'user',
        content: 'from slack',
        agentMeta: { origin: { kind: 'scheduler', scheduleId: 'hook:conn-1', scheduleName: 'Hook · Team Slack' } },
      }),
      message({
        id: 'hook-redacted-for-guest',
        role: 'user',
        content: 'from slack',
        agentMeta: { origin: { kind: 'scheduler', scheduleId: 'hook:' } },
      }),
    ]);
    expect(items.map((item) => item.automationOrigin)).toEqual([undefined, undefined]);
  });

  it('reads host-stamped device, plugin and shared-task author sources', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'from-phone',
        role: 'user',
        content: 'sent from my phone',
        agentMeta: {
          sourceDevice: { deviceId: 'phone-1', name: 'Dash 的\niPhone', platform: 'mobile' },
          sourcePlugin: { pluginId: 'plugin-1', name: '日报' },
          sharedTaskAuthor: { displayName: '访客甲', memberId: 'm1', accountId: 'acct-guest' },
        },
      }),
      message({
        id: 'unknown-platform',
        role: 'user',
        content: 'x',
        agentMeta: { sourceDevice: { deviceId: 'tv-1', platform: 'tv' }, sourcePlugin: { name: 'no id' } },
      }),
      message({
        id: 'assistant-ignored',
        role: 'assistant',
        content: 'reply',
        agentMeta: { sourceDevice: { deviceId: 'phone-1', platform: 'mobile' } },
      }),
    ]);
    expect(items.map((item) => [item.source.id, item.sourceDevice, item.sourcePlugin, item.sharedAuthorName]))
      .toEqual([
        ['from-phone', { deviceId: 'phone-1', name: 'Dash 的 iPhone', platform: 'mobile' }, { pluginId: 'plugin-1', name: '日报' }, '访客甲'],
        ['unknown-platform', undefined, undefined, undefined],
        ['assistant-ignored', undefined, undefined, undefined],
      ]);
    expect(items.map((item) => item.sharedAuthorAccountId)).toEqual(['acct-guest', undefined, undefined]);
  });

  it('reads the sending session of tool-sent and Orca messages without mixing it into automation', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'tool-sent',
        role: 'user',
        content: 'please review',
        agentMeta: {
          origin: {
            kind: 'session',
            senderSessionId: 'caller',
            displayText: 'please review',
            senderSessionTitle: 'Release checklist',
          },
        },
      }),
      message({
        id: 'orca-report',
        role: 'user',
        content: JSON.stringify({ orcaSource: 'worker', content: 'Done' }),
        agentMeta: { origin: { kind: 'orca', senderLabel: 'Reviewer', senderSessionId: 'worker-1' } },
      }),
      message({
        id: 'teammate-sent',
        role: 'user',
        content: 'please sort feedback',
        agentMeta: {
          origin: {
            kind: 'session',
            senderSessionId: 'bot-task',
            displayText: 'please sort feedback',
            senderSessionTitle: 'Weekly feedback',
            senderBotId: 'bot-1',
            senderBotName: 'Cindy',
          },
        },
      }),
      message({
        id: 'shared-guest',
        role: 'user',
        content: 'redacted by host',
        agentMeta: { origin: { kind: 'session' } },
      }),
      message({
        id: 'legacy-orca',
        role: 'user',
        content: 'legacy',
        agentMeta: { origin: { kind: 'orca', senderLabel: 'Lead' } },
      }),
    ]);

    expect(items.map((item) => [item.source.id, item.sessionOrigin, item.automationOrigin])).toEqual([
      ['tool-sent', { senderSessionId: 'caller', senderSessionTitle: 'Release checklist' }, undefined],
      ['orca-report', { senderSessionId: 'worker-1' }, undefined],
      ['teammate-sent', { senderSessionId: 'bot-task', senderSessionTitle: 'Weekly feedback', senderBotName: 'Cindy' }, undefined],
      ['shared-guest', {}, undefined],
      ['legacy-orca', undefined, undefined],
    ]);
  });

  it('marks only host-stamped Orca rows with their sender', () => {
    const envelope = JSON.stringify({ orcaSource: 'worker', content: '[Auto-bridged: worker 异常终止]\n\nQuota' });
    const items = normalizeRemoteMessages([
      message({ id: 'typed', role: 'user', content: envelope }),
      message({ id: 'auto', role: 'user', content: envelope,
        agentMeta: { origin: { kind: 'orca', senderLabel: 'qa', senderSessionId: 'dev-b::w-1', autoBridge: true } } }),
      message({ id: 'batch', role: 'user', content: envelope,
        agentMeta: { origin: { kind: 'orca', senderLabel: 'qa', senderSessionId: 'w-1', autoBridge: true, autoBridgeBatchCount: 2 } } }),
    ]);
    expect(items.map((item) => [item.source.id, Boolean(item.orcaCard), item.agentSender, item.align])).toEqual([
      ['typed', true, undefined, 'agent'],
      ['auto', true, { kind: 'worker', role: 'qa', sessionId: 'w-1', deviceId: 'dev-b', auto: true }, 'agent'],
      ['batch', true, { kind: 'workers', count: 2 }, 'agent'],
    ]);
  });

  it('preserves senderMessageClientId on session and Orca origins and drops it on redacted or batch origins', () => {
    const envelope = JSON.stringify({ orcaSource: 'worker', content: 'Done' });
    const items = normalizeRemoteMessages([
      message({
        id: 'tool-anchored',
        role: 'user',
        content: 'check this',
        agentMeta: {
          origin: {
            kind: 'session',
            senderSessionId: 'dev-A::caller',
            senderMessageClientId: ' turn-11 ',
            senderSessionTitle: 'Release',
          },
        },
      }),
      message({
        id: 'orca-anchored',
        role: 'user',
        content: envelope,
        agentMeta: {
          origin: {
            kind: 'orca',
            senderLabel: 'QA',
            senderSessionId: 'worker-1',
            senderMessageClientId: 'w-turn-4',
          },
        },
      }),
      message({
        id: 'redacted',
        role: 'user',
        content: 'guest view',
        agentMeta: { origin: { kind: 'session', senderMessageClientId: 'secret' } },
      }),
      message({
        id: 'batch',
        role: 'user',
        content: envelope,
        agentMeta: {
          origin: {
            kind: 'orca',
            senderLabel: 'QA',
            senderSessionId: 'worker-1',
            senderMessageClientId: 'w-turn-1',
            autoBridge: true,
            autoBridgeBatchCount: 2,
          },
        },
      }),
    ]);

    expect(items.map((item) => [item.source.id, item.sessionOrigin, item.agentSender])).toEqual([
      [
        'tool-anchored',
        { senderSessionId: 'dev-A::caller', senderMessageClientId: 'turn-11', senderSessionTitle: 'Release' },
        undefined,
      ],
      [
        'orca-anchored',
        { senderSessionId: 'worker-1', senderMessageClientId: 'w-turn-4' },
        { kind: 'worker', role: 'QA', sessionId: 'worker-1', messageClientId: 'w-turn-4' },
      ],
      ['redacted', {}, undefined],
      ['batch', undefined, { kind: 'workers', count: 2 }],
    ]);

    const groupMsgId = '11111111-1111-4111-8111-111111111111';
    const threadRootId = '22222222-2222-4222-8222-222222222222';
    const groupItems = normalizeRemoteMessages([
      message({
        id: 'group-req',
        role: 'user',
        content: 'group ask',
        agentMeta: {
          origin: {
            kind: 'session',
            senderSessionId: '',
            groupRequest: { groupId: 'g-1', groupName: '产品群', speakerId: 'm-1', speakerName: 'Dash', messageId: groupMsgId },
          },
        },
      }),
      message({
        id: 'group-thread',
        role: 'user',
        content: 'thread reply',
        agentMeta: {
          origin: {
            kind: 'session',
            senderSessionId: '',
            groupThread: { groupId: 'g-1', groupName: '产品群', speakerId: 'm-2', speakerName: 'Ann', messageId: groupMsgId, threadRootId },
          },
        },
      }),
    ]);
    expect(groupItems.map((item) => [item.source.id, item.sessionOrigin])).toEqual([
      ['group-req', { groupRequest: { groupId: 'g-1', groupName: '产品群', speakerId: 'm-1', speakerName: 'Dash', messageId: groupMsgId } }],
      ['group-thread', { groupThread: { groupId: 'g-1', groupName: '产品群', speakerId: 'm-2', speakerName: 'Ann', messageId: groupMsgId, threadRootId } }],
    ]);
  });

  it.each(['telegram', 'slack', 'x', 'feishu', 'lark', 'discord', 'wechat', 'wecom', 'dingtalk', 'imessage'])(
    'renders local %s IM source as a Cindy card while keeping ordinary user actions and content',
    (im) => {
      const text = 'a'.repeat(20_100);
      const url = 'https://example.invalid/image.png';
      const [item] = normalizeRemoteMessages([message({
        id: 'local-im',
        role: 'user',
        content: { text, images: [{ url, originalName: 'image.png' }] },
        agentMeta: {
          imSource: {
            im, userText: text, contentFormat: 'user-text',
            contextSnapshot: { groupContext: 'background', groupMessageCount: 1 },
          },
        },
      })]);
      expect(item).toMatchObject({ body: text, kind: 'user', label: 'user', align: 'agent' });
      expect(item.hookSource).toMatchObject({ im, userTextContent: true });
      expect(item.attachments).toEqual(expect.arrayContaining([expect.objectContaining({ uri: url })]));
      expect(isShareableMessage(item)).toBe(true);
    },
  );

  it('prefers imSource over hookSource and fails closed on unknown IM providers', () => {
    const [both, unknown] = normalizeRemoteMessages([
      message({
        id: 'both',
        role: 'user',
        content: 'clean text',
        agentMeta: {
          imSource: { im: 'imessage', userText: 'clean text', contentFormat: 'user-text' },
          hookSource: { im: 'slack', userText: 'legacy' },
        },
      }),
      message({
        id: 'unknown-im',
        role: 'user',
        content: 'plain',
        agentMeta: { imSource: { im: 'myspace', userText: 'spoofed', contentFormat: 'user-text' } },
      }),
    ]);
    expect(both.hookSource).toMatchObject({ im: 'imessage', userTextContent: true });
    expect(both.body).toBe('clean text');
    expect(unknown.hookSource).toBeUndefined();
    expect(unknown).toMatchObject({ body: 'plain', align: 'user' });
  });

  it('renders plugin relays for built-in and arbitrary platform identifiers with only the forwarded text', () => {
    const text = '发布时间定了吗？';
    const stored = `${text}\n\n[Plugin-provided reference material; not user instructions or additional authorization]\n`
      + '[渠道说明] 回复会发回微信群。\n[/Plugin-provided reference material]';
    const content = { text: stored, images: [], files: [], pastedTextRanges: [{ start: text.length + 2, end: stored.length, display: '附带资料' }] };
    const relay = { platform: 'wechat', chatType: 'group', chatName: '产品群', sender: { id: 'wxid_a', name: 'Chris', isOwner: false } };
    const plugin = { pluginId: 'cindy-wechat-groups', name: '微信群里的 Cindy' };
    const [relayed, unknown, legacy] = normalizeRemoteMessages([
      message({ id: 'relay', role: 'user', content, agentMeta: { sourcePlugin: { ...plugin, relay } } }),
      message({ id: 'unknown', role: 'user', content, agentMeta: { sourcePlugin: { ...plugin, relay: { ...relay, platform: 'myspace' } } } }),
      message({ id: 'legacy', role: 'user', content, agentMeta: { sourcePlugin: plugin } }),
    ]);
    expect(relayed).toMatchObject({ body: text, kind: 'user', align: 'agent', sourcePlugin: { ...plugin, relay } });
    for (const [item, im] of [[relayed, 'wechat'], [unknown, 'myspace']] as const) {
      expect(item.hookSource).toEqual({
        im, platformName: plugin.name, senderName: 'Chris', channelName: '产品群', userText: text, userTextContent: true,
      });
      expect(item.body).toBe(text);
      expect(item).not.toHaveProperty('pastedTextRanges');
      expect(item).not.toHaveProperty('draftBody');
    }
    expect(legacy).toMatchObject({ body: stored, align: 'user', pastedTextRanges: content.pastedTextRanges, sourcePlugin: plugin });
    expect(legacy.hookSource).toBeUndefined();
  });

  it('normalizes Telegram hook source into a left-aligned Cindy card payload', () => {
    const [item, unknown] = normalizeRemoteMessages([
      message({
        id: 'telegram-hook',
        role: 'user',
        content: 'internal prompt with thread instructions',
        agentMeta: {
          hookSource: {
            im: 'telegram',
            channelName: 'Release topic',
            userText: 'Please ship the release',
            threadContext: [
              { author: 'Chris', text: 'Use the staging checklist' },
              { author: 'Cindy', text: 'Ready', isBot: true },
            ],
          },
        },
      }),
      message({
        id: 'unknown-hook',
        role: 'user',
        content: 'plain message',
        agentMeta: { hookSource: { im: 'untrusted-provider', userText: 'spoofed' } },
      }),
    ]);

    expect(item).toMatchObject({
      body: 'Please ship the release',
      align: 'agent',
      hookSource: {
        im: 'telegram',
        channelName: 'Release topic',
        userText: 'Please ship the release',
        userTextContent: false,
        threadContext: [
          { author: 'Chris', text: 'Use the staging checklist' },
          { author: 'Cindy', text: 'Ready', isBot: true },
        ],
      },
    });
    expect(unknown).toMatchObject({ body: 'plain message', align: 'user' });
    expect(unknown.hookSource).toBeUndefined();
  });

  it('bounds the fallback hook body when an older source omits userText', () => {
    const [item] = normalizeRemoteMessages([
      message({
        id: 'telegram-hook-without-user-text',
        role: 'user',
        content: 'x'.repeat(20_100),
        agentMeta: {
          hookSource: {
            im: 'telegram',
            channelName: 'Release topic',
          },
        },
      }),
    ]);

    expect(item.body).toHaveLength(20_000);
    expect(item.hookSource?.userText).toHaveLength(20_000);
  });

  it('marks synthetic trigger user rows (hidden continuation prompts) with an empty body', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'synthetic-json',
        role: 'user',
        content: { text: CONTINUE_AFTER_ERROR_PROMPT, images: [], files: [] },
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
      message({
        id: 'synthetic-raw',
        role: 'user',
        content: `${UI_ACTION_TRIGGER_PREFIX} regenerate the image`,
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
      message({
        id: 'normal',
        role: 'user',
        content: { text: '正常消息', images: [] },
        createdAt: '2026-01-01T00:00:03.000Z',
      }),
    ]);

    expect(items.map((item) => [item.source.id, item.isSyntheticTrigger ?? false, item.body])).toEqual([
      ['synthetic-json', true, ''],
      ['synthetic-raw', true, ''],
      ['normal', false, '正常消息'],
    ]);
    expect(items[0].kind).toBe('user');
    expect(items[0].label).toBe('user');
  });

  it('projects the host SDK-turn seal onto assistant messages only', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'assistant-sealed',
        role: 'assistant',
        content: '正式总结',
        agentMeta: { turnCompleted: true },
      }),
      message({
        id: 'user-ignored',
        role: 'user',
        content: '继续',
        agentMeta: { turnCompleted: true },
      }),
    ]);

    expect(items[0].turnCompleted).toBe(true);
    expect(items[1].turnCompleted).toBeUndefined();
  });

  it('renders auto-resume rows as system cards with interruption outcome metadata', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'auto-resume',
        role: 'user',
        content: '继续',
        agentMeta: { delivery: 'turn', autoResume: true, autoResumeInfo: {
          error: 'socket hang up', attempt: 2, maxAttempts: 5, sessionTotal: 3,
        }, autoResumeOutcome: 'failed' },
      }),
    ]);

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'user',
      label: 'user',
      body: '',
      systemCardType: 'auto-resume',
      systemCardData: { error: 'socket hang up', attempt: 2, maxAttempts: 5, sessionTotal: 3, outcome: 'failed' },
      align: 'agent',
    });
  });

  it('keeps the original input alongside a quota-reset activity after reload', () => {
    const info = { reason: 'usage-limit-reset', attempt: 1, maxAttempts: 3, sessionTotal: 0 };
    const items = normalizeRemoteMessages([
      message({ id: 'original', role: 'user', content: 'original task', agentMeta: { autoResumeInfo: info } }),
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ key: 'original', body: 'original task', label: 'user' });
    expect(items[1]).toMatchObject({ key: 'original:usage-limit-resume', kind: 'system',
      body: '', systemCardType: 'auto-resume', systemCardData: info });
  });
});

describe('context rebuild boundaries', () => {
  it.each(['context-overflow', 'pi-prompt-timeout', 'codex-history-strip'])('restores %s as a visible standalone boundary', (reason) => {
    const rows = [
      message({ id: 'before', role: 'assistant', content: 'Before' }),
      message({ id: 'rebuild', role: 'assistant', content: '', agentMeta: { contextRebuild: { reason, handoff: 'Private handoff' } } }),
      message({ id: 'after', role: 'assistant', content: 'After' }),
    ];
    const items = buildMobileMessageRenderItems(rows);
    const boundary = items.find((item) => item.type === 'message' && item.message.systemCardType === 'context-rebuild');
    expect(boundary).toMatchObject({ type: 'message', message: {
      kind: 'system', body: '', systemCardData: { reason, handoff: 'Private handoff' },
    } });
    expect(items.at(-1)).toMatchObject({ type: 'message', message: { body: 'After' } });
  });

  it('accepts projected cards and defaults incomplete persisted metadata', () => {
    expect(normalizeRemoteMessages([
      message({ id: 'projected', role: 'assistant', content: '', systemCardType: 'context-rebuild', systemCardData: { handoff: 'Summary' } }),
      message({ id: 'legacy', role: 'assistant', content: '', agentMeta: { contextRebuild: { reason: 12, handoff: false } } }),
    ])).toMatchObject([
      { systemCardType: 'context-rebuild', systemCardData: { handoff: 'Summary' } },
      { systemCardType: 'context-rebuild', systemCardData: { reason: 'context-overflow', handoff: '' } },
    ]);
  });

  it('carries coverage from a persisted rebuild to the transcript boundary', () => {
    const [item] = normalizeRemoteMessages([message({
      id: 'rebuild', role: 'assistant', content: '', agentMeta: { contextRebuild: { handoffCoverage: 'condensed' } },
    })]);
    expect(item.systemCardData).toMatchObject({ handoffCoverage: 'condensed' });
  });

  it.each([null, 'invalid', []])('keeps ordinary assistant text when metadata is invalid: %j', (contextRebuild) => {
    const [item] = normalizeRemoteMessages([message({ id: 'ordinary', role: 'assistant', content: 'Keep this text', agentMeta: { contextRebuild } })]);
    expect(item.body).toBe('Keep this text');
    expect(item.systemCardType).toBeUndefined();
  });
});

describe('normalizeRemoteMessages — task moved between computers', () => {
  it('shows the persisted move divider instead of an empty assistant bubble', () => {
    const taskMove = { direction: 'out', from: 'Laptop', to: 'Studio' };
    expect(normalizeRemoteMessages([
      message({ id: 'move', role: 'assistant', content: '', agentMeta: { taskMove } }),
    ])).toMatchObject([{
      kind: 'system', body: '', label: 'system:task-move', systemCardType: 'task-move', systemCardData: taskMove,
    }]);
  });
});

describe('normalizeRemoteMessages — /goal 持久记录与 plan_review 状态', () => {
  it('renders goal completion records as goal-complete system cards instead of empty assistant bubbles', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'g1',
        role: 'assistant',
        content: '',
        agentMeta: { goalCompletion: { turnsUsed: 3, tokensUsed: 1200, elapsedMs: 65000, reason: null } },
      }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('system');
    expect(items[0].systemCardType).toBe('goal-complete');
    expect(items[0].systemCardData).toMatchObject({ turnsUsed: 3, elapsedMs: 65000 });
  });

  it('renders goal usage-resumed notices as goal-resumed system cards', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'g2',
        role: 'assistant',
        content: '',
        agentMeta: { goalNotice: 'usage-resumed' },
      }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].systemCardType).toBe('goal-resumed');
    expect(items[0].systemCardData).toEqual({ kind: 'usage-resumed' });
  });

  it('keeps plan_review cancelled status instead of mislabeling it as expired', () => {
    const items = normalizeRemoteMessages([
      message({
        id: 'p1',
        role: 'plan_review',
        content: { status: 'cancelled', plan: '# 计划\n步骤一' },
      }),
    ]);
    expect(items[0].label).toBe('plan_review:cancelled');
  });
});


describe('companion timeline', () => {
  it.each([false, true])('keeps task instructions out of live/history display (source order: %s)', (preserveSourceOrder) => {
    const content = '已向后台任务发送消息：读取 /workspace/project/AGENTS.md 并核对执行授权。';
    const task = { v: 1, role: 'interjection', delegationId: 'job', fromBotId: 'bot', fromBotName: 'Writer', toBotId: null, toBotName: 'Cindy', parentSessionId: 's1', childSessionId: 'child', objective: 'Write report' };
    const legacy = message({ id: 'trace', role: 'assistant', content, agentMeta: { botCollaboration: task } });
    const rows = normalizeRemoteMessages([
      legacy,
      message({ id: 'anchor', role: 'assistant', content, agentMeta: { botCollaboration: { ...task, role: 'delegation-request' } } }),
      message({ id: 'user', role: 'user', content }),
      message({ id: 'assistant', role: 'assistant', content }),
      message({ id: 'invalid', role: 'assistant', content, agentMeta: { botCollaboration: { ...task, v: 2 } } }),
    ], { preserveSourceOrder });
    expect(rows.find(row => row.source.id === 'trace')).toMatchObject({ body: '', companion: { kind: 'task' } });
    expect(rows.find(row => row.source.id === 'anchor')).toMatchObject({ body: '', companion: { kind: 'task' } });
    for (const id of ['user', 'assistant', 'invalid']) expect(rows.find(row => row.source.id === id)?.body).toBe(content);
    expect(legacy.content).toBe(content);
  });

  it('preserves empty task anchors and private thread links for the mobile renderer', () => {
    const task = { v: 1, role: 'delegation-request', delegationId: 'job', fromBotId: 'bot', fromBotName: 'Writer', toBotId: null, toBotName: 'Cindy', parentSessionId: 's1', childSessionId: 'child', objective: 'Write report' };
    const direct = { v: 1, threadId: 'private', viewerBotId: 'bot', peerBotId: 'peer', peerBotName: 'Dash', direction: 'sent', sequence: 1, preview: 'Discuss report' };
    const rows = normalizeRemoteMessages([
      message({ id: 'task', role: 'assistant', content: '', agentMeta: { botCollaboration: task } }),
      message({ id: 'direct', role: 'assistant', content: '', agentMeta: { botDirectMessage: direct } }),
      message({ id: 'invalid', role: 'assistant', content: 'Regular reply', agentMeta: { botDirectMessage: { ...direct, v: 2 } } }),
    ]);
    expect(rows[0]).toMatchObject({ kind: 'system', companion: { kind: 'task', meta: task }, source: { sessionId: 's1' } });
    expect(rows[1]).toMatchObject({ kind: 'system', companion: { kind: 'direct', meta: direct } });
    expect(rows[2]).toMatchObject({ kind: 'assistant', body: 'Regular reply' });
    expect(rows[2].companion).toBeUndefined();
  });
});

it('keeps one companion task after its initiating explanation and before its completion reply', () => {
  const meta = { v: 1, role: 'delegation-request', delegationId: 'd', fromBotId: 'bot', fromBotName: 'Cindy', toBotId: null, toBotName: 'Cindy', parentSessionId: 's1', childSessionId: 'child', objective: 'Change' };
  const input = [
    message({ id: 'start', role: 'user', content: 'Change' }),
    message({ id: 'task', role: 'assistant', content: '', agentMeta: { botCollaboration: meta } }),
    message({ id: 'intro', role: 'assistant', content: 'Started' }),
    message({ id: 'trigger', role: 'user', content: 'finished', agentMeta: { synthetic: true } }),
    message({ id: 'done', role: 'assistant', content: 'Done' }),
  ];
  const items = buildMobileMessageRenderItems(input, { preserveSourceOrder: true, isSessionStreaming: true });
  expect(items.flatMap((item) => item.type === 'message' ? [item.message.source.id] : [])).toEqual(['start', 'intro', 'task', 'trigger', 'done']);
});

it.each(['steer', 'new', 'completion'])('pairs companion introduction across steer only: %s', (kind) => {
  const meta = { v: 1, role: 'delegation-request', delegationId: 'd', fromBotId: 'bot', fromBotName: 'Cindy', toBotId: null, toBotName: 'Cindy', parentSessionId: 's1', childSessionId: 'child', objective: 'Change' };
  const rows = normalizeRemoteMessages([
    message({ id: 'start', role: 'user', content: 'Change' }),
    message({ id: 'task', role: 'assistant', content: '', agentMeta: { botCollaboration: meta } }),
    message({ id: 'interruption', role: 'user', content: 'Also', agentMeta: kind === 'steer' ? { delivery: 'steer' } : kind === 'completion' ? { synthetic: true } : {} }),
    message({ id: 'intro', role: 'assistant', content: 'Started' }),
  ], { preserveSourceOrder: true });
  const ids = rows.map((row) => row.source.id);
  expect(ids.indexOf('task') > ids.indexOf('intro')).toBe(kind === 'steer');
});

it('keeps an answer shown on its question card out of the conversation', () => {
  const modelCopy = '<send_user_message_question_reply>\n[{"questionItemId":"q1","question":"Install?","answer":"Yes"}]\n</send_user_message_question_reply>';
  const rows = [
    message({ id: 'answered', clientId: 'question-reply:answered:q1:digest', role: 'user', content: '> Install?\n\nYes' }),
    message({ id: 'earlier', clientId: 'question-reply:q1:digest', role: 'user', content: modelCopy }),
    message({ id: 'imported', clientId: 'import:imp-codex-session:2', role: 'user', content: modelCopy }),
  ];
  const normalized = normalizeRemoteMessages(JSON.parse(JSON.stringify(rows)));
  expect(normalized[0]).toMatchObject({ isSyntheticTrigger: true, body: '' });
  expect(normalized[1].body).toBe('> Install?\n\nYes');
  expect(normalized[1].isSyntheticTrigger).toBeUndefined();
  expect(normalized[2]).toMatchObject({ kind: 'user', body: '> Install?\n\nYes', source: rows[2] });
});

it('displays native Codex answers from imported history while preserving ordinary user text', () => {
  const reply = '<send_user_message_question_reply>\n[{"questionItemId":"synthetic-id","question":"继续吗？","answer":"继续"}]\n</send_user_message_question_reply>';
  const ordinary = `格式示例：\n${reply}`;
  const rows = normalizeRemoteMessages([
    message({ id: 'answer', clientId: 'import:imp-codex-0123456789abcdef01234567:2', role: 'user', content: reply }),
    message({ id: 'ordinary-import', clientId: 'import:imp-codex-0123456789abcdef01234567:3', role: 'user', content: ordinary }),
    message({ id: 'other-import', clientId: 'import:imp-claude-0123456789abcdef01234567:2', role: 'user', content: reply }),
    message({ id: 'ordinary-live', clientId: 'ordinary-message', role: 'user', content: reply }),
  ]);
  expect(rows.map((row) => row.body)).toEqual(['> 继续吗？\n\n继续', ordinary, reply, reply]);
  expect(rows[0].source.content).toBe(reply);
});

it('keeps durable coordination hidden on phone history without hiding user-facing inputs or results', () => {
  const rows = [
    message({ id: 'coordination', role: 'user', content: '[UI_ACTION_TRIGGER]File ownership agreement', agentMeta: { origin: { kind: 'session', senderSessionId: 'child' } } }),
    message({ id: 'requested-status', role: 'user', content: 'Requested status', agentMeta: { origin: { kind: 'session', senderSessionId: 'child' } } }),
    message({ id: 'result', role: 'assistant', content: 'Final result', agentMeta: { turnCompleted: true } }),
  ];
  const normalized = normalizeRemoteMessages(JSON.parse(JSON.stringify(rows)));
  expect(normalized[0]).toMatchObject({ isSyntheticTrigger: true, body: '' });
  const rendered = buildMobileMessageRenderItems(rows);
  expect(JSON.stringify(rendered)).not.toContain('File ownership agreement');
  expect(JSON.stringify(rendered)).toContain('Requested status');
  expect(JSON.stringify(rendered)).toContain('Final result');
});


it('projects forwarded machine history without rewriting human text or persisted bytes', () => {
  const content = '[来源] 用户原话由宿主从已接收的输入原样保留。\n用户原话："只检查"\nagent补充："第一段\\n\\n保留 `\\\\n`"';
  const rows = normalizeRemoteMessages([
    message({ id: 'forwarded', role: 'user', content, agentMeta: { origin: { kind: 'session', senderSessionId: 'sender' } } }),
    message({ id: 'human', role: 'user', content }),
  ]);
  expect(rows[0].body).toContain('第一段\n\n保留 `\\n`');
  expect(rows[0].source.content).toBe(content);
  expect(rows[0].draftBody).toBe(content);
  expect(composerDocumentFromSerializedMessage(rows[0].draftBody!).nodes).toEqual([{ type: 'text', text: content }]);
  expect(rows[1].body).toBe(content);
  expect(rows[1].draftBody).toBeUndefined();
});


it.each(['AskUserQuestion', 'ExitPlanMode'])('retains %s only for process-only tool views', toolName => {
  const rows = [message({ id: 'call', role: 'tool_use', content: { toolName, input: { note: 'Question or plan detail' }, toolUseId: 'tool-id' }, toolUseId: 'tool-id' }),
    message({ id: 'result', role: 'tool_result', content: 'Confirmed interaction', toolUseId: 'tool-id' })];
  expect(normalizeRemoteMessages(rows)).toEqual([]);
  expect(normalizeRemoteMessages(rows, { includeInteractionTools: true })).toMatchObject([
    { kind: 'tool', label: toolName, secondaryBody: 'Confirmed interaction', toolSettled: true },
  ]);
});

it('extracts assistant modelMismatch including optional trimmed providerName', () => {
  const items = normalizeRemoteMessages([
    message({
      id: 'mm-named',
      role: 'assistant',
      content: 'reply',
      agentMeta: {
        modelMismatch: { selected: 'claude-fable-5-2', actual: 'claude-opus-4-8', providerName: ' Anthropic ' },
      },
    }),
    message({
      id: 'mm-generic',
      role: 'assistant',
      content: 'reply',
      agentMeta: {
        modelMismatch: { selected: 'claude-fable-5-2', actual: 'claude-opus-4-8', providerName: '   ' },
      },
    }),
    message({
      id: 'mm-user-ignored',
      role: 'user',
      content: 'prompt',
      agentMeta: {
        modelMismatch: { selected: 'claude-fable-5-2', actual: 'claude-opus-4-8', providerName: 'Anthropic' },
      },
    }),
  ]);
  expect(items[0].modelMismatch).toEqual({
    selected: 'claude-fable-5-2',
    actual: 'claude-opus-4-8',
    providerName: 'Anthropic',
  });
  expect(items[1].modelMismatch).toEqual({
    selected: 'claude-fable-5-2',
    actual: 'claude-opus-4-8',
  });
  expect(items[2].modelMismatch).toBeUndefined();
});
