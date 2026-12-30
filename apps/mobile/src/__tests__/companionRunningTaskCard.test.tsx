// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentTaskUpdate } from '@cindy/maker-shared/agent-task';
import { isFirstHistoryDetailLoad } from '@cindy/maker-shared/message-window';
import { isRunningAgentTaskItem } from '@cindy/maker-shared/message-render';
import { segmentTeammateWork } from '@cindy/maker-shared/work-activity-projection';
import { companionProcessItems } from '@/session/companionConversationPresentation';
import { __test_internals } from '@/session/expandedBlockMemory';
import { buildMobileMessageRenderItems, countRunningAgentTasks } from '@/session/messageRenderModel';
import { findMobileTurnQuestionLead } from '@/session/messageScroll';
import { TeammateProcess } from '@/session/TeammateProcess';
import type { RemoteMessage } from '@/session/types';
import { executeRenderer, rendererFunction, rendererSource } from './fixtures/messageRendererComponents';

function NativeView({ children, testID, onPress, accessibilityState }: any) {
  return React.createElement(onPress ? 'button' : 'div', {
    'data-testid': testID, onClick: onPress, 'aria-expanded': accessibilityState?.expanded,
  }, children);
}
const motion = vi.hoisted(() => ({ hold: false, finish: [] as (() => void)[] }));
vi.mock('react-native', () => ({
  Animated: {
    View: (props: any) => NativeView(props),
    Value: class { setValue() {} interpolate() { return '0deg'; } },
    timing: (_value: unknown, options: { useNativeDriver: boolean }) => {
      let stopped = false;
      return {
        start(done?: (result: { finished: boolean }) => void) {
          if (motion.hold && !options.useNativeDriver) motion.finish.push(() => { if (!stopped) done?.({ finished: true }); });
          else done?.({ finished: true });
        },
        stop() { stopped = true; },
      };
    },
  },
  ActivityIndicator: () => null,
  View: (props: any) => NativeView(props),
  Pressable: (props: any) => NativeView(props),
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/components/AppText', () => ({ Text: (props: any) => NativeView(props) }));
vi.mock('lucide-react-native', () => ({ ChevronRight: () => null, Layers: () => null, Sparkles: () => null, Terminal: () => null }));
vi.mock('react-i18next', async (original) => ({
  ...await original<object>(), useTranslation: () => ({ t: (key: string) => key }),
}));

const mounts: string[] = [];
function AgentTaskCard({ item }: any) {
  React.useEffect(() => { mounts.push(item.key); }, []);
  return <article data-task={item.toolCall.source.toolUseId} data-status={isRunningAgentTaskItem(item) ? 'running' : 'settled'} />;
}
const { RenderItemView } = executeRenderer<{ RenderItemView: React.ComponentType<any> }>(
  ['RenderItemView', 'TeammateProcessCard', 'TeammateProcessContents']
    .map((name) => rendererFunction(name).getText(rendererSource)).join('\n') + '; return { RenderItemView };',
  {
    useMemo: React.useMemo, useRef: React.useRef, useContext: React.useContext, useLayoutEffect: React.useLayoutEffect,
    useTranslation: () => ({ t: (key: string) => key }), useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}),
    makeStyles: () => ({}), View: NativeView, Pressable: NativeView, Text: NativeView,
    useTeammateElapsedTitle: () => 'Process', CompanionChatContext: React.createContext({}),
    TeammateProcess, AgentTaskCard, segmentTeammateWork, isRunningAgentTaskItem, countRunningAgentTasks,
    isFirstHistoryDetailLoad, CompactActivityIndicator: () => null, iconSize: {},
    TeammateProcessActivities: () => <section data-testid="steps" />,
    MessageBubble: ({ item }: any) => <p>{item.message.body}</p>,
    CompanionEntering: ({ children }: any) => children, localSendStartedAt: () => null, isCompanionTaskLetterOrigin: () => false,
  },
);

const at = (index: number) => new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString();
const row = (id: string, index: number, role: RemoteMessage['role'], content: unknown, extra: Partial<RemoteMessage> = {}): RemoteMessage => ({
  id, clientId: id, sessionId: 'chat', role, content, agentMeta: null, toolUseId: null, createdAt: at(index), ...extra,
});
const ask = row('ask', 0, 'user', 'Audit the project');
const read = (index: number) => [
  row(`read-${index}`, index, 'tool_use', { toolName: 'Read', toolUseId: `read-${index}`, input: { file_path: 'a.ts' } }),
  row(`read-result-${index}`, index, 'tool_result', { toolUseId: `read-${index}`, result: 'file' }),
];
const launch = (id: string, index: number) =>
  row(id, index, 'tool_use', { toolName: 'Task', toolUseId: id, input: { description: id, prompt: 'go' } }, { toolUseId: id });
const answer = row('answer', 9, 'assistant', 'Kicked off', { agentMeta: { turnCompleted: true } });
type Status = AgentTaskUpdate['status'];
function rows(messages: RemoteMessage[], statuses: Record<string, Status>, streaming: boolean) {
  const updates = new Map<string, AgentTaskUpdate>(Object.entries(statuses).map(([id, status]) => [id,
    { provider: 'claude-code', taskId: `run-${id}`, parentToolUseId: id, status }]));
  return companionProcessItems(buildMobileMessageRenderItems(messages, { isSessionStreaming: streaming }, updates), streaming);
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  __test_internals.reset();
  mounts.length = 0;
  motion.hold = false;
  motion.finish = [];
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

const actions = { companion: true, screenWidth: 390 };
function show(messages: RemoteMessage[], statuses: Record<string, Status>, streaming = true) {
  const items = rows(messages, statuses, streaming);
  act(() => root.render(items.map((item) => <RenderItemView key={item.key} item={item} actions={actions} />)));
  return items;
}
const card = (id: string) => host.querySelector<HTMLElement>(`[data-task="${id}"]`);
const header = () => host.querySelector<HTMLButtonElement>('[data-testid="message.teammateProcess"]')!;
const indented = (id: string) => [...host.querySelectorAll('[data-testid="message.processGuide"]')]
  .some((guide) => guide.parentElement!.contains(card(id)));

it.each<Status>(['completed', 'failed', 'stopped'])('only updates the status when a running task becomes %s', (status) => {
  const messages = [ask, ...read(1), launch('task-a', 2), ...read(3)];
  const running = show(messages, { 'task-a': 'running' });
  const node = card('task-a');
  expect(node?.dataset.status).toBe('running');
  expect(indented('task-a')).toBe(true);

  const settled = show(messages, { 'task-a': status });
  expect(settled.map((item) => item.key)).toEqual(running.map((item) => item.key));
  expect(card('task-a')).toBe(node);
  expect(node?.dataset.status).toBe('settled');
  expect(indented('task-a')).toBe(true);
  expect(mounts).toEqual(['task-task-a']);
});

it('keeps a task with no other steps and parallel tasks in place as they finish one by one', () => {
  show([ask, launch('task-a', 1)], { 'task-a': 'running' });
  const first = card('task-a');
  expect(indented('task-a')).toBe(true);
  const messages = [ask, launch('task-a', 1), launch('task-b', 2)];
  show(messages, { 'task-a': 'running', 'task-b': 'running' });
  const second = card('task-b');
  show(messages, { 'task-a': 'running', 'task-b': 'completed' });
  expect([indented('task-a'), indented('task-b')]).toEqual([true, true]);
  show(messages, { 'task-a': 'completed', 'task-b': 'completed' });
  expect(card('task-a')).toBe(first);
  expect(card('task-b')).toBe(second);
  expect(mounts).toEqual(['task-task-a', 'task-task-b']);
});

it('keeps only running tasks visible after the turn folds, then folds them once finished', () => {
  const messages = [ask, ...read(1), launch('task-a', 2), launch('task-b', 3)];
  show(messages, { 'task-a': 'running', 'task-b': 'completed' });
  const node = card('task-a');
  show([...messages, answer], { 'task-a': 'running', 'task-b': 'completed' }, false);
  expect(header().getAttribute('aria-expanded')).toBe('false');
  expect(card('task-a')).toBe(node);
  expect(indented('task-a')).toBe(true);
  expect(card('task-b')).toBeNull();
  expect(host.querySelector('[data-testid="steps"]')).toBeNull();

  motion.hold = true;
  show([...messages, answer], { 'task-a': 'completed', 'task-b': 'completed' }, false);
  expect(card('task-a')).toBe(node);
  expect(node?.dataset.status).toBe('settled');
  expect(host.querySelector('[data-testid="steps"]')).toBeNull();
  act(() => motion.finish.splice(0).forEach((finish) => finish()));
  expect(card('task-a')).toBeNull();
  expect(mounts.filter((key) => key === 'task-task-a')).toHaveLength(1);
});

it('keeps a running task mounted while the process is collapsed and reopened by hand', () => {
  const messages = [ask, ...read(1), launch('task-a', 2)];
  show(messages, { 'task-a': 'running' });
  const node = card('task-a');
  act(() => header().click());
  expect(header().getAttribute('aria-expanded')).toBe('false');
  expect(card('task-a')).toBe(node);
  expect(host.querySelector('[data-testid="steps"]')).toBeNull();
  act(() => header().click());
  expect(host.querySelector('[data-testid="steps"]')).not.toBeNull();
  expect(card('task-a')).toBe(node);
  act(() => header().click());
  show(messages, { 'task-a': 'completed' });
  expect(card('task-a')).toBeNull();
  act(() => header().click());
  expect(card('task-a')?.dataset.status).toBe('settled');
  expect(indented('task-a')).toBe(true);
});

it('waits for a real measurement when a folded process still shows a running task', () => {
  const messages = [ask, ...read(1), launch('task-a', 2), answer];
  const pinned = rows(messages, { 'task-a': 'running' }, false);
  const folded = rows(messages, { 'task-a': 'completed' }, false);
  expect(findMobileTurnQuestionLead(pinned, pinned.length - 1)).toBeNull();
  expect(findMobileTurnQuestionLead(folded, folded.length - 1)).not.toBeNull();
});
