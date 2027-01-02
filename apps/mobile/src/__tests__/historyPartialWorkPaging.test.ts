import { describe, expect, it, vi } from 'vitest';
import { HistoryViewController, projectHistoryView } from '@cindy/maker-shared/message-window';
import { buildMobileHistoryRenderItems } from '../session/mobileHistoryRender';
import type { RemoteMessage } from '../session/types';

describe('completed lazy work history on mobile', () => {
  it('refreshes cached work duration when only the outline changes during streaming', async () => {
    const row = (minute: number, role: RemoteMessage['role'], content: unknown, extra: Partial<RemoteMessage> = {}): RemoteMessage => ({
      id: `id-${minute}`, clientId: `history-${minute}`, sessionId: 'session', role, content, toolUseId: null, agentMeta: null,
      createdAt: new Date(Date.UTC(2026, 9, 30) + minute * 60_000).toISOString(), ...extra,
    });
    const thought = (minute: number) => row(minute, 'thinking', { text: 'Planning', durationMs: 0 });
    const messages = [
      thought(3),
      row(6, 'tool_use', { toolName: 'Read', toolUseId: 'read', input: {} }, { toolUseId: 'read' }),
      row(9, 'tool_result', 'a'.repeat(220_000), { toolUseId: 'read' }),
    ];
    const rows = [row(0, 'user', 'Check the build'), ...messages];
    const items = projectHistoryView(rows, false, true);
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages, hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const live = [row(80, 'user', 'Continue'), row(81, 'assistant', 'Checking', { agentMeta: { isStreaming: true } })];
    const key = 'work-history-3';
    try {
      await view.refresh();
      view.setExpanded(key, true);
      await vi.waitFor(() => expect(view.getSnapshot().details.get(key)?.complete).toBe(true));
      const snapshot = view.getSnapshot();
      const durations = (...extra: RemoteMessage[]) => buildMobileHistoryRenderItems({
        view, snapshot: { ...snapshot, items: projectHistoryView([...rows, ...extra], false, true) },
        messages: live, streaming: true, sessionId: 'session', localUserClientIds: new Set([live[0].clientId]),
      }).flatMap(item => item.type === 'work_group' ? [item.durationMs] : []);
      expect(durations()).toEqual([9 * 60_000]);
      expect(durations(thought(20))).toEqual([20 * 60_000]);
      expect(durations(thought(20), thought(35))).toEqual([35 * 60_000]);
      expect(durations()).toEqual([9 * 60_000]);
    } finally {
      view.setActive(false);
    }
  });

  it.each([
    { idleGap: false, withoutReply: false },
    { idleGap: true, withoutReply: false },
    { idleGap: false, withoutReply: true },
  ])('keeps completed work stable during paging ($idleGap, $withoutReply)', async ({ idleGap, withoutReply }) => {
    const row = (index: number, role: RemoteMessage['role'], content: unknown, extra: Partial<RemoteMessage> = {}): RemoteMessage => ({
      id: `id-${index}`, clientId: `history-${index}`, sessionId: 'session', role, content, toolUseId: null, agentMeta: null,
      createdAt: new Date(Date.UTC(2026, 9, 30) + (index * 3 + (idleGap && index >= 20 ? 40 : 0)) * 60_000).toISOString(),
      ...extra,
    });
    const call = (index: number, toolName: string, input: Record<string, unknown>): RemoteMessage => row(index, 'tool_use',
      { toolName, toolUseId: `tool-${index}`, input }, { toolUseId: `tool-${index}` });
    const start = row(1, 'thinking', { text: 'Planning', durationMs: 0 });
    const pages: RemoteMessage[][] = [[start], ...Array.from({ length: 6 }, (_, index) => {
      const step = index * 3 + 2;
      return [call(step, 'Read', { file_path: '/project/sample' }),
        row(step + 1, 'tool_result', 'a'.repeat(220_000), { toolUseId: `tool-${step}` }),
        row(step + 2, 'thinking', { text: `Thought ${step}`, durationMs: 0 })];
    })];
    const helper = call(20, 'mcp__cindy_helper__call_tool', { name: 'send_to_session' });
    const redacted = (index: number) => row(index, 'thinking', { text: '', isRedacted: true, durationMs: 0 });
    const rows: RemoteMessage[] = [row(0, 'user', 'Check the build'), ...pages.flat(),
      ...(withoutReply ? [] : [helper, redacted(21),
        row(22, 'tool_result', JSON.stringify({ ok: true, target_session_id: 'fixture', wake_kind: 'queued' }), { toolUseId: helper.toolUseId }),
        row(23, 'assistant', 'Build checked.', { agentMeta: { turnCompleted: true } }), redacted(24)])];
    const items = projectHistoryView(rows, false, true);
    const requests: { key: string; after?: string; finish: () => void }[] = [];
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items, hasMore: false, nextCursor: null }),
      details: (ref, after) => new Promise(resolve => {
        const index = after ? pages.findIndex(page => page.at(-1)?.id === after) + 1 : 0;
        const messages = ref.firstMessageId === start.id ? pages[index] : [];
        const hasMore = messages.length > 0 && index < pages.length - 1;
        requests.push({ key: ref.key, after, finish: () => resolve({
          version: 1, messages, hasMore, nextCursor: hasMore ? messages.at(-1)!.id : null,
        }) });
      }),
      expanded: async () => undefined,
    });
    const flush = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
      for (let i = 0; i < 4; i++) await new Promise(resolve => setTimeout(resolve, 0));
    };
    const project = (snapshot = view.getSnapshot()) => buildMobileHistoryRenderItems({
      view, snapshot, messages: [], streaming: false, sessionId: 'session',
    });
    const workKey = `work-${start.clientId}`;
    const workGroups = (snapshot = view.getSnapshot()) => project(snapshot)
      .flatMap(item => item.type === 'work_group' ? [item] : []);
    const observed = () => workGroups().map(item => ({ key: item.key, durationMs: item.durationMs }));
    try {
      await view.refresh();
      const initial = observed();
      expect(initial).toEqual(idleGap
        ? [{ key: workKey, durationMs: 57 * 60_000 }, { key: `work-${helper.clientId}`, durationMs: 9 * 60_000 }]
        : [{ key: workKey, durationMs: (withoutReply ? 57 : 69) * 60_000 }]);
      view.setExpanded(workKey, true);
      await flush();
      for (let index = 0; index < requests.length && index < 10; index++) {
        requests[index].finish();
        await flush();
        expect(observed()).toEqual(initial);
      }
      expect(requests.filter(request => request.key === workKey).map(request => request.after)).toEqual([
        undefined, ...pages.slice(0, -1).map(page => page.at(-1)!.id),
      ]);
      expect(view.getSnapshot().details.get(workKey)?.complete).toBe(true);
    } finally {
      view.setActive(false);
    }
  });
});
