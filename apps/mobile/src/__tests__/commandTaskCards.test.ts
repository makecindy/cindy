// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyAgentTaskUpdateEvent, type AgentTaskUpdate } from '@cindy/maker-shared/agent-task';
import { HistoryViewController, historyWorkSummaries, projectHistoryView } from '@cindy/maker-shared/message-window';
import { i18n } from '@/i18n';
import { __test_internals as expansion } from '@/session/expandedBlockMemory';
import type { MobileMessageRenderItem } from '@/session/messageRenderModel';
import { buildMobileSessionRenderWindow } from '@/session/mobileHistoryRender';
import type { RemoteMessage } from '@/session/types';
import { collaborationRenderer } from './fixtures/messageRendererComponents';

const renderer = collaborationRenderer();
const onOpenSubagent = vi.fn();
let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage('en');
  expansion.reset();
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); expansion.reset(); });

function row(index: number, role: RemoteMessage['role'], content: unknown, toolUseId: string | null = null): RemoteMessage {
  return { id: `id-${index}`, clientId: `client-${index}`, sessionId: 'session', role, content, toolUseId,
    createdAt: new Date(1_700_000_000_000 + index * 1000).toISOString(), agentMeta: null };
}
const call = (toolName: string, input: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  row(1, 'tool_use', { toolUseId: 'call', toolName, input, ...extra }, 'call');
const bash = call('Bash', { command: 'cd "/repo" && pnpm test', description: 'Run the tests' });
const prompt = row(0, 'user', 'Go');

function updatesOf(...events: Partial<AgentTaskUpdate>[]) {
  let updates: Map<string, AgentTaskUpdate> | undefined;
  for (const event of events) {
    updates = applyAgentTaskUpdateEvent(updates, { taskId: 'task', parentToolUseId: 'call', status: 'running', ...event },
      'claude-code', '2026-01-01T00:00:00.000Z') ?? updates;
  }
  return updates!;
}

function liveView() {
  return new HistoryViewController<RemoteMessage>({
    page: async () => ({ version: 1, items: [], hasMore: false, nextCursor: null }),
    details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => undefined,
  });
}

function taskCards(items: readonly MobileMessageRenderItem[]): MobileMessageRenderItem[] {
  return items.flatMap((item) => item.type === 'agent_task' ? [item]
    : item.type === 'work_group' ? taskCards(item.children) : []);
}

function windowOf(messages: RemoteMessage[], taskUpdates: ReadonlyMap<string, AgentTaskUpdate>, view = liveView()) {
  return buildMobileSessionRenderWindow({
    history: { view, snapshot: view.getSnapshot(), messages, streaming: true, sessionId: 'session', taskUpdates },
    raw: { cacheKey: 'test', messages, taskUpdates,
      options: { sessionId: 'session', isSessionStreaming: true, renderOrphanTaskUpdates: true } },
  });
}

function show(items: readonly MobileMessageRenderItem[]) {
  const cards = taskCards(items);
  expect(cards).toHaveLength(1);
  act(() => root.render(createElement(renderer.RenderItemView, { item: cards[0], actions: { screenWidth: 320, onOpenSubagent } })));
}
const header = () => host.querySelector<HTMLButtonElement>('[data-testid="message.agentTaskToggle"]')!;
const details = () => host.querySelector('[data-testid="message.subagentDetailOpen"]');
const icon = () => header().querySelector('i')?.getAttribute('data-icon');

function expectCommandCard(status: string) {
  expect(icon()).toBe('command');
  expect(header().textContent).toContain(`Background command · ${status}`);
  expect(header().textContent).not.toMatch(/Subagent|Claude Code|Model/);
  expect(details()).toBeNull();
  act(() => header().click());
  expect(host.textContent).not.toMatch(/Subagent|Model/);
  expect(details()).toBeNull();
}

describe('terminal command cards on mobile', () => {
  it.each([
    ['running', 'Running'], ['completed', 'Completed'], ['failed', 'Failed'], ['stopped', 'Stopped'],
  ] as const)('keeps a %s command visible without presenting it as a subagent', (status, label) => {
    show(windowOf([prompt, bash], updatesOf(
      { taskType: 'local_bash', title: 'cd "/repo" && pnpm test' }, { status, summary: 'Command output' },
    )).items);
    expect(header().textContent).toContain('cd "/repo" && pnpm test');
    expectCommandCard(label);
    expect(host.textContent).toContain('Command output');
  });

  it('keeps a running command visible when its tool call is on an older page', () => {
    show(windowOf([prompt], updatesOf({ taskType: 'local_bash', title: 'pnpm dev' })).items);
    expect(header().textContent).toContain('pnpm dev');
    expectCommandCard('Running');
  });

  it('names a command without a reported title after its kind', () => {
    show(windowOf([prompt], updatesOf({ taskType: 'local_bash' })).items);
    expectCommandCard('Running');
  });

  it.each(['Bash', 'PowerShell'])('recognizes a %s command after reconnecting past its typed start event', (toolName) => {
    const command = call(toolName, { command: 'pnpm test', description: 'Run the tests' });
    show(windowOf([prompt, command], updatesOf({ status: 'completed' })).items);
    expect(header().textContent).toContain('Run the tests');
    expectCommandCard('Completed');
  });

  it('recognizes an untyped command once its reopened history work is loaded', async () => {
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView([prompt, bash], true, true), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [bash], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    try {
      await view.refresh();
      const [work] = historyWorkSummaries(view.getSnapshot().items);
      view.setActive(true);
      view.setExpanded(work!.key, true);
      await vi.waitFor(() => expect(view.getSnapshot().details.get(work!.key)?.complete).toBe(true));
      expect(view.getSnapshot().ready).toBe(true);
      show(windowOf([], updatesOf({ status: 'completed' }), view).items);
      expectCommandCard('Completed');
    } finally {
      view.setActive(false);
    }
  });

  it('keeps the resolved command stable across later renders', () => {
    const updates = updatesOf({ status: 'completed' });
    const first = taskCards(windowOf([prompt, bash], updates).items)[0];
    const second = taskCards(windowOf([prompt], updates).items)[0];
    expect(first).toMatchObject({ update: { taskType: 'local_bash' } });
    expect((second as { update?: unknown }).update).toBe((first as { update?: unknown }).update);
  });
});

describe('other task cards on mobile', () => {
  it('labels a workflow by its name instead of as a subagent', () => {
    show(windowOf([prompt], updatesOf({ taskType: 'local_workflow', workflowName: 'nightly-audit', title: 'Audit' })).items);
    expect(icon()).toBe('workflow');
    expect(header().textContent).toContain('nightly-audit');
    expect(header().textContent).toContain('Workflow · Running');
    expect(header().textContent).not.toMatch(/Subagent|Claude Code/);
    expect(details()).toBeNull();
  });

  it.each([
    ['a typed subagent', [prompt], { taskType: 'local_agent' }],
    ['an untyped task without a loaded call', [prompt], {}],
    ['an untyped task from another tool', [prompt, call('Read')], {}],
    ['an untyped task from an MCP tool named Bash', [prompt, call('Bash', {}, { mcpToolName: 'mcp__host__Bash' })], {}],
  ] as const)('still presents %s as a subagent with details', (_name, messages, update) => {
    show(windowOf([...messages], updatesOf({ title: 'Review the diff', model: 'child-model', ...update })).items);
    expect(icon()).toBe('subagent');
    expect(header().textContent).toContain('Subagent · Review the diff');
    expect(header().textContent).toContain('Claude Code · Running');
    expect(header().textContent).toContain('child-model');
    act(() => (details() as HTMLButtonElement).click());
    expect(onOpenSubagent).toHaveBeenLastCalledWith('claude-code', 'call');
  });
});
