import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options?.duration
        ? `${key}:${String(options.duration)}`
        : options?.count
          ? `${key}:${String(options.count)}`
          : key,
  }),
}));

vi.mock('@/components/chat/AgentActionRow', () => ({
  AgentActionRow: (props: {
    message: ChatMessage;
    showRawCommand?: boolean;
    status?: 'running' | 'done';
    toolResult?: string;
    intentOverride?: { action: string; target?: string };
    descriptorOverride?: { kind: string };
    onActivateOverride?: () => void;
  }) => {
    const toolInput = props.message.toolInput as { command?: unknown } | undefined;
    const command = typeof toolInput?.command === 'string'
      ? toolInput.command
      : props.message.clientId;
    return createElement(
      'div',
      {
        'data-testid': 'direct-tool',
        'data-show-raw': String(Boolean(props.showRawCommand)),
        'data-result': props.toolResult,
        'data-intent': props.intentOverride?.action,
        'data-target': props.intentOverride?.target,
        'data-descriptor': props.descriptorOverride?.kind,
        'aria-label': `chat.agentActionRow.status.${props.status ?? 'done'}`,
        onClick: props.onActivateOverride,
      },
      command,
    );
  },
}));

vi.mock('@/components/chat/ThinkingCard', () => ({
  ThinkingCard: (props: { content: string; isRedacted?: boolean }) =>
    createElement(
      'div',
      {
        'data-testid': 'redacted-thinking',
        'data-content': props.content,
        'data-redacted': String(Boolean(props.isRedacted)),
      },
      'chat.thinking.redacted',
    ),
  formatDuration: (ms: number) => `${Math.max(1, Math.round(ms / 1000))}s`,
}));

import {
  WorkGroupBlock,
  collectLiveWorkActivities,
  type WorkGroupChild,
} from '@/components/chat/WorkGroupBlock';
import {
  focusAnnotationPreviewForHost,
  focusAnnotationPreviewForHosts,
} from '@/components/chat/messageStreamAnnotationGuard';
import { __test_internals as expandMemory } from '@/hooks/useExpandedBlockMemory';
import type { ChatMessage } from '@/lib/makerChatStore';
import { groupWorkRuns, type RenderItem, type WorkGroupChildItem } from '@/components/chat/messageWorkGroups';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
beforeEach(() => expandMemory.reset());

const mkTool = (id: string, command = id): ChatMessage => ({
  clientId: id,
  role: 'tool_use',
  content: '',
  toolUseId: `tu-${id}`,
  toolName: 'exec',
  toolInput: { command },
});

const mkThinking = (id: string, content: string): ChatMessage => ({
  clientId: id,
  role: 'thinking',
  content,
  isStreaming: true,
  thinkingDurationMs: content ? 1000 : 2000,
});

const tools = (
  key: string,
  toolCalls: ChatMessage[],
  resultMap = new Map<string, string>(),
  settledIds = new Set<string>(),
): WorkGroupChild => ({ kind: 'tools', key, toolCalls, resultMap, settledIds });

const thinking = (message: ChatMessage): WorkGroupChild => ({
  kind: 'thinking',
  key: `msg-${message.clientId}`,
  message,
});

const rendered = (key: string, text: string): WorkGroupChild => ({
  kind: 'rendered',
  key,
  text,
  renderNode: () => createElement('div', { 'data-testid': 'assistant-progress' }, text),
});

const group = (
  key: string,
  durationMs: number,
  childItems: WorkGroupChild[],
  isStreaming = false,
): WorkGroupChild => ({
  kind: 'group',
  key,
  blockId: `work:${key}`,
  durationMs,
  isStreaming,
  childItems,
});

function clickGroup(label: string) {
  const button = screen.getByText(label).closest('button');
  if (!button) throw new Error(`Missing work-group button: ${label}`);
  fireEvent.click(button);
}

function samplingTimeline(input: RenderItem[], streaming: boolean, onJumpToMessage?: (clientId: string) => void) {
  const blockChild = (item: WorkGroupChildItem): WorkGroupChild => {
    if (item.type === 'work_group') return { kind: 'group', key: item.key,
      blockId: `work:${item.key.slice('work-'.length)}`, durationMs: item.durationMs, isStreaming: item.isStreaming,
      childItems: item.children.map(blockChild) };
    if (item.type === 'tool_segment') return tools(item.key, item.toolCalls, item.resultMap, item.settledIds);
    if (item.type === 'message') return item.message.role === 'thinking'
      ? thinking(item.message) : rendered(item.key, item.message.content);
    throw new Error('Unexpected sampling fixture child');
  };
  return createElement('div', null, ...groupWorkRuns(input, streaming).map(item => {
    if (item.type === 'work_group') return createElement('section', { key: item.key, 'data-testid': item.key },
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, blockId: `work:${item.key.slice('work-'.length)}`, isStreaming: item.isStreaming,
        durationMs: item.durationMs, childItems: item.children.map(blockChild),
        summary: item.key.startsWith('work-summary-'), openTail: item.openTail, onJumpToMessage }));
    if (item.type === 'message') return createElement('p', { key: item.key, 'data-testid': item.key }, item.message.content);
    throw new Error('Unexpected sampling fixture item');
  }));
}

describe('failed sampling work-group disclosure (#6351)', () => {
  const message = (id: string, role: ChatMessage['role'], content: string,
    extra: Partial<ChatMessage> = {}): RenderItem => ({ type: 'message', key: id,
    message: { clientId: id, role, content, ...extra } });
  it.each(['same-turn success', 'stopped then manual recovery'] as const)(
    'keeps failed welcomes auditable without stacking replies through %s', (ending) => {
      vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
      const failed = [message('u1', 'user', 'Start'),
        message('f1', 'assistant', 'First failed welcome', { failedSamplingAttempt: true }),
        message('f2', 'assistant', 'Second failed welcome', { failedSamplingAttempt: true })];
      const view = render(samplingTimeline(failed, true));
      expect(screen.queryByText('First failed welcome')).toBeNull();
      expect(screen.queryByText('Second failed welcome')).toBeNull();
      const header = screen.getByTestId('work-f1').querySelector('button')!;
      expect(header.getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(header);
      expect(screen.getByText('First failed welcome')).toBeTruthy();
      expect(screen.getByText('Second failed welcome')).toBeTruthy();
      if (ending === 'stopped then manual recovery') {
        fireEvent.click(header);
        view.rerender(samplingTimeline([...failed, message('failure', 'error', 'Reply stopped')], false));
        expect(screen.queryByText('First failed welcome')).toBeNull();
        expect(screen.queryByText('Second failed welcome')).toBeNull();
        expect(screen.getByText('Reply stopped')).toBeTruthy();
        fireEvent.click(screen.getByTestId('work-f1').querySelector('button')!);
      }
      const completed = [...failed,
        ...(ending === 'same-turn success' ? [] : [message('failure', 'error', 'Reply stopped'),
          message('u2', 'user', 'Continue')]),
        message('commentary', 'assistant', 'Accepted commentary', { assistantPhase: 'commentary' }),
        message('intro', 'assistant', 'Accepted introduction'),
        message('final', 'assistant', 'Successful welcome', { turnCompleted: true })];
      view.rerender(samplingTimeline(completed, false));
      const completedWork = screen.getByTestId(ending === 'same-turn success' ? 'work-summary-f1' : 'work-f1');
      if (ending === 'same-turn success') fireEvent.click(completedWork.querySelector('button')!);
      expect(completedWork.textContent).toContain('First failed welcome');
      expect(completedWork.textContent).not.toContain('Successful welcome');
      fireEvent.click(completedWork.querySelector('button')!);
      expect(screen.queryByText('First failed welcome')).toBeNull();
      expect(screen.queryByText('Second failed welcome')).toBeNull();
      expect(screen.queryByText('Accepted commentary')).toBeNull();
      expect(screen.getByText('Accepted introduction')).toBeTruthy();
      expect(screen.getByText('Successful welcome')).toBeTruthy();
      if (ending === 'stopped then manual recovery') {
        expect(screen.getByText('Reply stopped')).toBeTruthy();
        expect(screen.getByText('Continue')).toBeTruthy();
      }
      fireEvent.click(completedWork.querySelector('button')!);
      expect(screen.getByText('First failed welcome')).toBeTruthy();
      expect(screen.getByText('Second failed welcome')).toBeTruthy();
      expect(screen.getByText('Successful welcome')).toBeTruthy();
      if (ending === 'stopped then manual recovery') {
        fireEvent.click(screen.getByTestId('work-summary-commentary').querySelector('button')!);
      }
      expect(screen.getByText('Accepted commentary')).toBeTruthy();
    });

  it('keeps equal failed prose on each side of steering independently auditable', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    render(samplingTimeline([message('u1', 'user', 'Start'),
      message('f1', 'assistant', 'Repeated failed welcome', { failedSamplingAttempt: true }),
      message('steer', 'user', 'Include the new direction', { delivery: 'steer' }),
      message('f2', 'assistant', 'Repeated failed welcome', { failedSamplingAttempt: true }),
      message('commentary', 'assistant', 'Accepted commentary', { assistantPhase: 'commentary' }),
      message('final', 'assistant', 'Successful steered welcome', { turnCompleted: true }),
    ], false));
    expect(screen.queryAllByText('Repeated failed welcome')).toHaveLength(0);
    expect(screen.getByText('Include the new direction')).toBeTruthy();
    expect(screen.queryByText('Accepted commentary')).toBeNull();
    expect(screen.getByText('Successful steered welcome')).toBeTruthy();
    const first = screen.getByTestId('work-f1');
    const second = screen.getByTestId('work-summary-f2');
    fireEvent.click(second.querySelector('button')!);
    expect(screen.getByText('Accepted commentary')).toBeTruthy();
    fireEvent.click(first.querySelector('button')!);
    expect(screen.getAllByText('Repeated failed welcome')).toHaveLength(1);
    expect(first.textContent).toContain('Repeated failed welcome');
    expect(second.textContent).not.toContain('Repeated failed welcome');
    fireEvent.click(second.querySelectorAll('button')[1]);
    expect(screen.getAllByText('Repeated failed welcome')).toHaveLength(2);
    fireEvent.click(first.querySelector('button')!);
    expect(screen.getAllByText('Repeated failed welcome')).toHaveLength(1);
    expect(screen.getByText('Successful steered welcome')).toBeTruthy();
  });
});

describe('running work fold (P4-2)', () => {
  const message = (id: string, role: ChatMessage['role'], content: string,
    extra: Partial<ChatMessage> = {}): RenderItem => ({ type: 'message', key: id,
    message: { clientId: id, role, content, ...extra } });
  const segment = (id: string, command: string, result?: string): RenderItem => ({
    type: 'tool_segment', key: `seg-${id}`, toolCalls: [mkTool(id, command)],
    resultMap: new Map(result === undefined ? [] : [[id, result]]),
    settledIds: new Set(result === undefined ? [] : [id]), resultTsMap: new Map(),
  });

  it('folds finished phases under one working header with a rhythm bar and keeps the current phase open', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const running = [message('u1', 'user', 'Fix the build'),
      segment('t1', 'git status', 'clean'), segment('t2', 'pnpm build', 'Error: exit code 2'),
      message('p1', 'assistant', 'The build fails; checking the config.'), segment('t3', 'pnpm test')];
    const view = render(samplingTimeline(running, true));
    const fold = screen.getByTestId('work-summary-t1');
    expect(screen.getAllByText('chat.workGroup.working')).toHaveLength(1);
    expect(screen.getByTestId('assistant-progress').textContent).toBe('The build fails; checking the config.');
    expect(screen.getAllByTestId('direct-tool').map((node) => node.textContent)).toEqual(['pnpm test']);
    const beats = [...fold.querySelectorAll('.work-rhythm-beat')];
    expect(beats.map((beat) => beat.hasAttribute('data-error'))).toEqual([false, true, false]);
    expect([...fold.querySelectorAll('.work-rhythm-cluster')].map((cluster) => cluster.children.length)).toEqual([2, 1]);

    fireEvent.click(fold.querySelector('button')!);
    expect(screen.getAllByText('chat.workGroup.working')).toHaveLength(2);
    expect(screen.getByText('chat.workGroup.workDetails')).toBeTruthy();
    fireEvent.click(fold.querySelector('button')!);

    view.rerender(samplingTimeline([...running.slice(0, -1), segment('t3', 'pnpm test', 'ok'),
      message('final', 'assistant', 'Fixed the config.', { turnCompleted: true })], false));
    expect(screen.getByTestId('work-summary-t1').querySelector('button')!.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('assistant-progress')).toBeNull();
    expect(screen.queryAllByTestId('direct-tool')).toHaveLength(0);
    expect(screen.getByText('Fixed the config.')).toBeTruthy();
    expect(screen.getByTestId('work-summary-t1').querySelectorAll('.work-rhythm-beat[data-error]')).toHaveLength(1);
  });

  it('opens the fold on the step a rhythm cluster stands for and explains the phase on focus', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const onJump = vi.fn();
    render(samplingTimeline([message('u1', 'user', 'Fix the build'),
      segment('t1', 'git status', 'clean'), message('h1', 'thinking', '***Inspecting*** `**kwargs` and Array<T>'),
      segment('t2', 'pnpm build', 'Error: exit code 2'),
      message('p1', 'assistant', '<Button> **build *fails***; checking the config.'), segment('t3', 'pnpm test', 'ok'),
      message('final', 'assistant', 'Fixed the config.', { turnCompleted: true })], false, onJump));
    const fold = screen.getByTestId('work-summary-t1');
    const [first, second] = [...fold.querySelectorAll<HTMLButtonElement>('.work-rhythm-cluster')];
    expect(screen.queryAllByTestId('direct-tool')).toHaveLength(0);

    fireEvent.click(first);
    expect(onJump).toHaveBeenLastCalledWith('t2');
    expect(fold.querySelector('button')!.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByTestId('direct-tool').map((node) => node.textContent)).toEqual(['git status', 'pnpm build']);
    const overview = fold.querySelector('[data-work-rhythm-overview]')!;
    expect(overview.textContent).toContain('chat.workGroup.rhythm.steps:4');
    expect(overview.querySelector('[data-rhythm-kind="error"]')!.textContent).toContain('1');
    fireEvent.click(overview.querySelector('[data-rhythm-kind="error"]')!);
    expect(onJump).toHaveBeenCalledTimes(2);
    expect(onJump).toHaveBeenLastCalledWith('t2');

    fireEvent.click(second);
    expect(onJump).toHaveBeenLastCalledWith('t3');
    expect(screen.getAllByTestId('direct-tool').map((node) => node.textContent)).toEqual(['git status', 'pnpm build', 'pnpm test']);

    fireEvent.keyDown(document.body, { key: 'Tab' });
    fireEvent.focus(second);
    const card = document.querySelector('[data-work-rhythm-card]')!;
    expect(card.textContent).toContain('<Button> build fails; checking the config.');
    expect(second.getAttribute('aria-label')).toContain('<Button> build fails; checking the config.');
    expect(card.textContent).toContain('chat.workGroup.rhythm.openPhase');
    fireEvent.blur(second);
    fireEvent.focus(first);
    expect(document.querySelector('[data-work-rhythm-card]')?.textContent).toContain('Inspecting **kwargs and Array<T>');
  });

  it('opens a merged success cluster at its first step even when the fold is already open', () => {
    const onJump = vi.fn();
    const phases = Array.from({ length: 41 }, (_, index) => [
      message('phase-' + index, 'assistant', 'Phase ' + index),
      segment('tool-' + index, 'pnpm test', 'ok'),
    ]).flat();
    render(samplingTimeline([message('u1', 'user', 'Check the build'), ...phases,
      message('final', 'assistant', 'Done', { turnCompleted: true })], false, onJump));
    const fold = screen.getByTestId('work-summary-tool-0');
    const cluster = fold.querySelector('.work-rhythm-cluster')!;
    fireEvent.click(cluster);
    expect(onJump).toHaveBeenLastCalledWith('tool-0');
    expect(screen.getAllByTestId('direct-tool').map((node) => node.textContent)).toEqual(['pnpm test']);
    fireEvent.click(cluster);
    expect(fold.querySelector('button')!.getAttribute('aria-expanded')).toBe('true');
    expect(onJump).toHaveBeenCalledTimes(2);
  });

  it.each(['header', 'rhythm', 'requested reveal'] as const)(
    'retains an annotated detail tail when opening a running summary through %s',
    (entry) => {
      vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
      const onJumpToMessage = vi.fn();
      const props = {
        pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:summary-reveal',
        isStreaming: true,
        summary: true,
        openTail: 1,
        onJumpToMessage,
        childItems: [
          group('older', 1000, [tools('older-tools', [mkTool('old-step')])]),
          group('live-tail', 1000, [tools('tail-tools', [mkTool('live-step')])], true),
        ],
      };
      const view = render(createElement(WorkGroupBlock, props));
      const summary = view.container.querySelector('[data-work-summary]')!;
      const tail = summary.querySelector('[data-work-group-headless]');
      expect(tail).not.toBeNull();
      const preview = document.body.appendChild(document.createElement('div'));
      preview.tabIndex = -1;
      preview.dataset.previewAnnotationUnsaved = 'true';
      preview.dataset.previewHost = 'work:live-tail';
      preview.dataset.previewAncestorHosts = JSON.stringify([props.blockId, 'work:live-tail']);
      preview.dataset.previewPersistentNarration = props.blockId;
      const open = (requestKey: string) => {
        if (entry === 'header') fireEvent.click(summary.querySelector('button')!);
        else if (entry === 'rhythm') fireEvent.click(summary.querySelector('.work-rhythm-cluster')!);
        else view.rerender(createElement(WorkGroupBlock, { ...props, expandRequestKey: requestKey }));
      };
      try {
        open('blocked');
        expect(summary.querySelector('[data-work-group-headless]')).toBe(tail);
        expect(document.activeElement).toBe(preview);
        expect(onJumpToMessage).not.toHaveBeenCalled();
        preview.remove();
        open('new-request');
        expect(summary.querySelector('[data-work-group-headless]')).toBeNull();
        expect(summary.querySelector('button')?.getAttribute('aria-expanded')).toBe('true');
        if (entry === 'rhythm') expect(onJumpToMessage).toHaveBeenCalledOnce();
      } finally {
        preview.remove();
      }
    },
  );
});

describe('WorkGroupBlock — running latest-three preview', () => {
  it('keeps teammate execution collapsed while streaming and preserves explicit expansion at completion', async () => {
    const props = { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, compact: true, blockId: 'work:bot-public', isStreaming: true,
      childItems: [rendered('progress', 'Checking the market'),
        tools('tools', [mkTool('search')], new Map([['search', 'original error evidence']]), new Set(['search']))] };
    const { rerender, container } = render(createElement(WorkGroupBlock, props));
    expect(container.querySelector('[data-live-work-preview]')).toBeNull();
    expect(screen.queryByTestId('assistant-progress')).toBeNull();
    expect(screen.queryByTestId('direct-tool')).toBeNull();
    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false');
    clickGroup('chat.workGroup.workDetails');
    expect(screen.getByTestId('assistant-progress').textContent).toBe('Checking the market');
    expect(screen.getByTestId('direct-tool').getAttribute('data-result')).toBe('original error evidence');
    rerender(createElement(WorkGroupBlock, { ...props, isStreaming: false }));
    expect(screen.getByTestId('assistant-progress')).toBeTruthy();
    clickGroup('chat.workGroup.workDetails');
    await waitFor(() => expect(screen.queryByTestId('assistant-progress')).toBeNull());
  });

  it('finds a portaled unsaved preview by work-group identity before collapsing', () => {
    const makePortalPreview = (workGroupPreview: string) => {
      const preview = document.body.appendChild(document.createElement('div'));
      preview.dataset.previewAnnotationUnsaved = 'true';
      preview.dataset.workGroupPreview = workGroupPreview;
      preview.tabIndex = -1;
      return preview;
    };
    const portalPreview = makePortalPreview('work:annotation');
    const childItems: WorkGroupChild[] = [rendered('progress', 'Checking the market')];
    try {
      render(createElement(WorkGroupBlock, {
        pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        compact: true,
        blockId: 'work:annotation',
        isStreaming: false,
        durationMs: 3000,
        childItems,
      }));
      fireEvent.click(screen.getByRole('button'));
      expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('true');

      fireEvent.click(screen.getByRole('button'));
      expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(portalPreview);

      portalPreview.remove();
      makePortalPreview('work:other');
      fireEvent.click(screen.getByRole('button'));
      expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false');
    } finally {
      document.querySelectorAll('[data-preview-annotation-unsaved="true"]').forEach((node) => node.remove());
    }
  });

  it('keeps an outer group expanded for a nested descendant preview', () => {
    const preview = document.body.appendChild(document.createElement('div'));
    preview.dataset.previewAnnotationUnsaved = 'true';
    preview.dataset.workGroupPreview = 'work:inner';
    preview.dataset.previewAncestorHosts = JSON.stringify(['work:outer', 'work:inner']);
    preview.tabIndex = -1;
    try {
      expect(focusAnnotationPreviewForHost('work:outer')).toBe(true);
      expect(document.activeElement).toBe(preview);
    } finally {
      preview.remove();
    }
  });

  it('limits persistent-tail exemptions to the retaining summary', () => {
    const preview = document.body.appendChild(document.createElement('div'));
    preview.dataset.previewAnnotationUnsaved = 'true';
    preview.dataset.workGroupPreview = 'work:inner';
    preview.dataset.previewAncestorHosts = JSON.stringify(['work:outer', 'work:inner']);
    preview.dataset.previewPersistentNarration = 'work:outer';
    preview.tabIndex = -1;
    try {
      expect(focusAnnotationPreviewForHost('work:outer')).toBe(false);
      expect(focusAnnotationPreviewForHost('work:inner')).toBe(true);
      expect(document.activeElement).toBe(preview);
      delete preview.dataset.previewPersistentNarration;
      expect(focusAnnotationPreviewForHost('work:outer')).toBe(true);
      expect(document.activeElement).toBe(preview);
    } finally {
      preview.remove();
    }
  });

  it('keeps a summary expanded while its tail owns an unsaved portaled preview', () => {
    const { container } = render(createElement(WorkGroupBlock, {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      blockId: 'work:summary-tail',
      isStreaming: true,
      summary: true,
      openTail: 1,
      childItems: [
        rendered('previous', 'Previous phase'),
        group('tail', 3000, [rendered('tail-text', 'Tail image')], true),
      ],
    }));
    const summaryHeader = () => container.querySelector<HTMLButtonElement>('[data-work-summary] button');
    fireEvent.click(summaryHeader()!);
    expect(summaryHeader()?.getAttribute('aria-expanded')).toBe('true');

    const preview = document.body.appendChild(document.createElement('div'));
    preview.tabIndex = -1;
    preview.dataset.previewAnnotationUnsaved = 'true';
    preview.dataset.previewHost = 'work:tail';
    preview.dataset.previewAncestorHosts = JSON.stringify(['work:summary-tail', 'work:tail']);
    preview.dataset.previewPersistentNarration = 'work:summary-tail';
    try {
      expect(focusAnnotationPreviewForHost('work:summary-tail')).toBe(false);
      fireEvent.click(summaryHeader()!);
      expect(summaryHeader()?.getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(preview);
      expect(container.querySelector('[data-work-fold-tail]')).not.toBeNull();
      expect(container.querySelector('[data-work-group-headless]')).toBeNull();

      preview.remove();
      fireEvent.click(summaryHeader()!);
      expect(summaryHeader()?.getAttribute('aria-expanded')).toBe('false');
    } finally {
      document.querySelectorAll('[data-preview-annotation-unsaved="true"]').forEach((node) => node.remove());
    }
  });

  it('focuses only previews owned by the requested host set', () => {
    const makePreview = (hostId: string) => {
      const preview = document.body.appendChild(document.createElement('div'));
      preview.dataset.previewAnnotationUnsaved = 'true';
      preview.dataset.previewHost = hostId;
      preview.tabIndex = -1;
      return preview;
    };
    const retained = makePreview('chip:retained');
    let removed: HTMLElement | null = null;
    try {
      expect(focusAnnotationPreviewForHosts(['chip:removed'])).toBe(false);
      removed = makePreview('chip:removed');
      expect(focusAnnotationPreviewForHosts(['chip:removed'])).toBe(true);
      expect(document.activeElement).toBe(removed);
    } finally {
      retained.remove();
      removed?.remove();
    }
  });

  it('scopes journal collapse guards to the subtree that owns the unsaved preview', async () => {
    const makePortalPreview = (workGroupPreview: string, previewHost?: string) => {
      const preview = document.body.appendChild(document.createElement('div'));
      preview.dataset.previewAnnotationUnsaved = 'true';
      preview.dataset.workGroupPreview = workGroupPreview;
      if (previewHost) preview.dataset.previewHost = previewHost;
      preview.tabIndex = -1;
      return preview;
    };
    const childItems: WorkGroupChild[] = [
      rendered('progress', 'Checking the market'),
      tools('tools', [mkTool('search')], new Map([['search', 'ok']]), new Set(['search'])),
    ];
    try {
      const { container } = render(createElement(WorkGroupBlock, {
        pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        journal: true,
        blockId: 'work:journal',
        isStreaming: false,
        autoExpand: false,
        expandable: true,
        childItems,
      }));
      const header = container.querySelector('[data-teammate-process] > button') as HTMLElement;
      fireEvent.click(header);
      expect(header.getAttribute('aria-expanded')).toBe('true');
      const segmentRoot = container.querySelector('[data-teammate-segment]') as HTMLElement;
      const segmentHost = segmentRoot.dataset.workGroupSegmentHost as string;
      const segment = segmentRoot.querySelector('button') as HTMLElement;
      fireEvent.click(segment);
      expect(segment.getAttribute('aria-expanded')).toBe('true');

      const bodyPreview = makePortalPreview('work:journal', 'work:journal');
      fireEvent.click(header);
      expect(header.getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(bodyPreview);
      fireEvent.click(segment);
      await waitFor(() => expect(segment.getAttribute('aria-expanded')).toBe('false'));

      bodyPreview.remove();
      fireEvent.click(segment);
      expect(segment.getAttribute('aria-expanded')).toBe('true');
      const segmentPreview = makePortalPreview('work:journal', segmentHost);
      fireEvent.click(header);
      expect(header.getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(segmentPreview);
      fireEvent.click(segment);
      expect(segment.getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(segmentPreview);

      segmentPreview.remove();
      makePortalPreview('work:other');
      fireEvent.click(header);
      await waitFor(() => expect(header.getAttribute('aria-expanded')).toBe('false'));
    } finally {
      document.querySelectorAll('[data-preview-annotation-unsaved="true"]').forEach((node) => node.remove());
    }
  });

  it('keeps lazy teammate history load and retry controls reachable without a live preview', () => {
    const setVisible = vi.fn();
    const retry = vi.fn();
    const props = { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, compact: true, blockId: 'work:bot-lazy', isStreaming: true, childItems: [],
      deferred: { owner: {}, key: 'range', expanded: false, loading: false, failed: true,
        toggle: vi.fn(), retry, setVisible } };
    render(createElement(WorkGroupBlock, props));
    clickGroup('chat.workGroup.workDetails');
    expect(setVisible).toHaveBeenLastCalledWith(true, false);
    fireEvent.click(screen.getByText('chat.errorBanner.retry'));
    expect(retry).toHaveBeenCalledOnce();
  });

  it('rebinds visible detail interest when the Host changes without changing the group key', () => {
    const firstRelease = vi.fn();
    const secondRelease = vi.fn();
    const first = vi.fn(() => firstRelease);
    const second = vi.fn(() => secondRelease);
    const deferred = (owner: object, setVisible: typeof first) => ({ owner, key: 'range',
      expanded: false, loading: false, failed: false, toggle: vi.fn(), retry: vi.fn(), setVisible });
    const props = { blockId: 'work:same-key', isStreaming: true,
      childItems: [tools('tools', Array.from({ length: 6 }, (_, index) => mkTool(`t${index}`)))] };
    const { rerender, unmount } = render(createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, ...props, deferred: deferred({}, first) }));
    expect(first).toHaveBeenLastCalledWith(false, true);
    expect(screen.getAllByTestId('direct-tool')).toHaveLength(3);
    clickGroup('chat.workGroup.working');
    expect(first).toHaveBeenLastCalledWith(true, true);
    expect(firstRelease).toHaveBeenCalledTimes(1);
    rerender(createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, ...props, deferred: deferred({}, second) }));
    expect(firstRelease).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenLastCalledWith(true, true);
    unmount();
    expect(secondRelease).toHaveBeenCalledOnce();
  });

  it('keeps an outer summary independent from inner detail visibility and remembers the inner toggle', async () => {
    const release = vi.fn();
    const setVisible = vi.fn(() => release);
    const child: WorkGroupChild = { kind: 'group', key: 'inner', blockId: 'work:inner', durationMs: 1000,
      isStreaming: false, childItems: [tools('tools', [mkTool('inside')])],
      deferred: { owner: {}, key: 'range', expanded: false, loading: false, failed: false, toggle: vi.fn(), retry: vi.fn(), setVisible } };
    render(createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, blockId: 'work:summary', durationMs: 3000,
      childItems: [rendered('progress', 'Checking'), child] }));
    expect(setVisible).not.toHaveBeenCalled();
    clickGroup('chat.workGroup.worked:3s');
    expect(setVisible).toHaveBeenLastCalledWith(false, true);
    expect(screen.queryByTestId('direct-tool')).toBeNull();
    clickGroup('chat.workGroup.worked:1s');
    expect(setVisible).toHaveBeenLastCalledWith(true, true);
    clickGroup('chat.workGroup.worked:3s');
    await waitFor(() => expect(release).toHaveBeenCalledTimes(2));
    clickGroup('chat.workGroup.worked:3s');
    await waitFor(() => expect(setVisible).toHaveBeenCalledTimes(3));
    expect(setVisible).toHaveBeenLastCalledWith(true, true);
  });

  it('keeps the latest three tools/reasoning rows in chronological order and drops empty thinking', async () => {
    const children: WorkGroupChild[] = [
      tools('seg-1', [mkTool('t1'), mkTool('t2')]),
      thinking(mkThinking('th1', 'first reasoning summary')),
      thinking(mkThinking('empty', '')),
      tools('seg-2', [mkTool('t3'), mkTool('t4')]),
      thinking(mkThinking('th2', 'latest reasoning summary')),
    ];

    const activities = collectLiveWorkActivities(children, true);
    expect(activities.map((activity) => activity.key)).toEqual(['t3', 't4', 'th2']);
    expect(activities.some((activity) => activity.key === 'empty')).toBe(false);

    render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        isStreaming: true,
        childItems: children,
      }),
    );
    expect(document.querySelectorAll('[data-live-work-activity]')).toHaveLength(3);
    clickGroup('chat.workGroup.working');
    expect(document.querySelectorAll('[data-live-work-activity]')).toHaveLength(6);
    expect(screen.getAllByTestId('direct-tool')[0].textContent).toBe('t1');
    clickGroup('chat.workGroup.working');
    await waitFor(() =>
      expect(document.querySelectorAll('[data-live-work-activity]')).toHaveLength(3),
    );
    expect(screen.queryByText('t1')).toBeNull();
  });

  it('renders one reasoning row that updates in place as the same block receives deltas', () => {
    const { rerender } = render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [thinking(mkThinking('th1', '**inspecting**'))],
      }),
    );
    expect(screen.getAllByText('inspecting')).toHaveLength(1);
    expect(screen.queryByText('**inspecting**')).toBeNull();

    rerender(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [thinking(mkThinking('th1', '**inspecting the renderer**'))],
      }),
    );
    expect(screen.queryByText('inspecting')).toBeNull();
    expect(screen.getAllByText('inspecting the renderer')).toHaveLength(1);
    expect(document.querySelectorAll('[data-live-work-activity="thinking"]')).toHaveLength(1);
  });

  it('continues updating an expanded live reasoning row as deltas arrive', () => {
    const { rerender } = render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [thinking(mkThinking('th1', 'initial\nreasoning'))],
      }),
    );

    const thinkingButton = screen.getByText('initial reasoning').closest('button');
    if (!thinkingButton) throw new Error('Missing live thinking row');
    fireEvent.click(thinkingButton);
    expect(thinkingButton.getAttribute('aria-expanded')).toBe('true');

    rerender(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [thinking(mkThinking('th1', 'initial reasoning\nwith more detail'))],
      }),
    );

    const updatedThinkingButton = screen
      .getByText('initial reasoning with more detail')
      .closest('button');
    expect(updatedThinkingButton?.getAttribute('aria-expanded')).toBe('true');
  });

  it('shows complete commandActions as separate rows and summarizes pure exploration', () => {
    const command = mkTool('exec-1', 'cat src/a.ts && rg TODO src');
    command.toolInput = {
      command: 'cat src/a.ts && rg TODO src',
      cwd: '/repo',
      commandActions: [
        { type: 'read', command: 'cat src/a.ts', name: 'a.ts', path: 'src/a.ts' },
        { type: 'search', command: 'rg TODO src', query: 'TODO', path: 'src' },
      ],
    };

    const { rerender } = render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:exec-1',
        isStreaming: true,
        childItems: [tools('seg-1', [command])],
      }),
    );

    const rows = screen.getAllByTestId('direct-tool');
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.getAttribute('data-intent'))).toEqual(['read', 'search']);

    rerender(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:exec-1',
        isStreaming: false,
        durationMs: 4_000,
        childItems: [tools('seg-1', [command])],
      }),
    );
    expect(screen.getByText(/chat\.workGroup\.exploration\.read:1/)).toBeTruthy();
    expect(screen.getByText(/chat\.workGroup\.exploration\.search:1/)).toBeTruthy();
  });

  it('offers no toggle while running when the preview already shows everything', () => {
    const childItems = [
      tools('seg-1', [mkTool('t1', 'git status')]),
      thinking(mkThinking('th1', 'checking the\ncurrent state')),
    ];
    const { rerender } = render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        isStreaming: true,
        childItems,
      }),
    );

    expect(screen.getByText('chat.workGroup.working')).toBeTruthy();
    expect(document.querySelector('[data-live-work-preview="true"]')).toBeTruthy();
    expect(screen.getByTestId('direct-tool').getAttribute('data-show-raw')).toBe('true');

    const thinkingPreview = screen.getByText('checking the current state').closest('button');
    if (!thinkingPreview) throw new Error('Missing expandable live thinking row');
    thinkingPreview.focus();
    expect(document.activeElement).toBe(thinkingPreview);
    expect(thinkingPreview.className).toContain(
      'focus-visible:ring-[var(--focus-ring)]',
    );
    expect(thinkingPreview.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(thinkingPreview);
    expect(thinkingPreview.getAttribute('aria-expanded')).toBe('true');
    expect(thinkingPreview.textContent).toContain('checking the\ncurrent state');

    const runningButton = screen.getByText('chat.workGroup.working').closest('button');
    if (!runningButton) throw new Error('Missing work-group header button');
    expect(runningButton.hasAttribute('disabled')).toBe(true);
    expect(runningButton.getAttribute('aria-expanded')).toBeNull();
    expect(runningButton.querySelector('svg.lucide-chevron-right')).toBeNull();
    fireEvent.click(runningButton);
    expect(document.querySelector('[data-live-work-preview="true"]')).toBeTruthy();

    rerender(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        isStreaming: false,
        durationMs: 12_000,
        childItems,
      }),
    );
    const doneButton = screen.getByText('chat.workGroup.worked:12s').closest('button');
    expect(doneButton?.hasAttribute('disabled')).toBe(false);
    expect(doneButton?.querySelector('svg.lucide-chevron-right')).toBeTruthy();
    expect(screen.queryByTestId('direct-tool')).toBeNull();
    clickGroup('chat.workGroup.worked:12s');
    expect(screen.getByTestId('direct-tool').textContent).toBe('git status');
    expect(screen.getByText('checking the current state')).toBeTruthy();
  });

  it('keeps a live preview mounted when expansion would replace its unsaved image editor', () => {
    const preview = document.body.appendChild(document.createElement('div'));
    preview.dataset.previewAnnotationUnsaved = 'true';
    preview.dataset.workGroupPreview = 'work:live-annotation';
    preview.tabIndex = -1;
    try {
      render(
        createElement(WorkGroupBlock, {
          pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
          blockId: 'work:live-annotation',
          isStreaming: true,
          childItems: [
            tools('seg-1', [mkTool('t1'), mkTool('t2'), mkTool('t3'), mkTool('t4')]),
          ],
        }),
      );
      const header = screen.getByText('chat.workGroup.working').closest('button');
      if (!header) throw new Error('Missing work-group header button');
      const expandedTools = () =>
        Array.from(document.querySelectorAll('[data-testid="direct-tool"]')).filter(
          (node) => !node.closest('[data-live-work-preview="true"]'),
        );
      expect(document.querySelector('[data-live-work-preview="true"]')).toBeTruthy();

      fireEvent.click(header);

      expect(document.querySelector('[data-live-work-preview="true"]')).toBeTruthy();
      expect(expandedTools()).toHaveLength(0);
      expect(document.activeElement).toBe(preview);

      preview.remove();
      fireEvent.click(header);
      expect(expandedTools()).toHaveLength(4);
    } finally {
      preview.remove();
      document.querySelectorAll('[data-preview-annotation-unsaved="true"]').forEach((node) => node.remove());
    }
  });

  it('shares thinking expansion state between the live preview and full work-group view', () => {
    render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [
          thinking(mkThinking('th1', 'first line\nsecond line')),
          rendered('progress', 'continuing the analysis'),
        ],
      }),
    );

    const livePreview = document.querySelector('[data-live-work-preview="true"]');
    const liveThinkingButton = livePreview?.querySelector<HTMLButtonElement>(
      '[data-live-work-activity="thinking"]',
    );
    if (!liveThinkingButton) throw new Error('Missing live thinking row');
    fireEvent.click(liveThinkingButton);
    expect(liveThinkingButton.getAttribute('aria-expanded')).toBe('true');

    clickGroup('chat.workGroup.working');
    const fullThinkingButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-live-work-activity="thinking"]',
      ),
    ).find((button) => !button.closest('[data-live-work-preview="true"]'));
    expect(fullThinkingButton?.getAttribute('aria-expanded')).toBe('true');

    if (!fullThinkingButton) throw new Error('Missing full thinking row');
    fireEvent.click(fullThinkingButton);
    expect(fullThinkingButton.getAttribute('aria-expanded')).toBe('false');

    clickGroup('chat.workGroup.working');
    const restoredPreviewButton = document
      .querySelector('[data-live-work-preview="true"]')
      ?.querySelector<HTMLButtonElement>('[data-live-work-activity="thinking"]');
    expect(restoredPreviewButton?.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps an inherited expanded state toggleable for single-line long thinking', () => {
    expandMemory.setExpanded('work:t1', true);
    expandMemory.setExpanded('thinking:th1', true);
    render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        durationMs: 2_000,
        childItems: [
          thinking(mkThinking('th1', 'a single-line reasoning block that is long enough to overflow')),
          rendered('progress', 'continuing the analysis'),
        ],
      }),
    );

    const fullThinkingButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-live-work-activity="thinking"]',
      ),
    ).find((button) => !button.closest('[data-live-work-preview="true"]'));
    expect(fullThinkingButton?.getAttribute('aria-expanded')).toBe('true');
    expect(fullThinkingButton?.hasAttribute('disabled')).toBe(false);
  });

  it('keeps the toggle while running when expansion can reveal more than the preview', () => {
    render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [
          tools('seg-1', [
            mkTool('t1'),
            mkTool('t2'),
            mkTool('t3'),
            mkTool('t4'),
          ]),
        ],
      }),
    );

    const button = screen.getByText('chat.workGroup.working').closest('button');
    if (!button) throw new Error('Missing work-group header button');
    expect(button.hasAttribute('disabled')).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.querySelector('svg.lucide-chevron-right')).toBeTruthy();

    clickGroup('chat.workGroup.working');
    expect(screen.getAllByTestId('direct-tool')).toHaveLength(4);
  });

  it('keeps full details across remounts and collapses back to latest three', async () => {
    const childItems = [
      tools('seg-1', [
        mkTool('t1'),
        mkTool('t2'),
        mkTool('t3'),
        mkTool('t4'),
        mkTool('t5'),
        mkTool('t6'),
      ]),
    ];
    const first = render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        isStreaming: true,
        childItems,
      }),
    );

    clickGroup('chat.workGroup.working');
    expect(screen.getAllByTestId('direct-tool')).toHaveLength(6);
    first.unmount();

    render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        isStreaming: true,
        childItems,
      }),
    );
    expect(screen.getAllByTestId('direct-tool')).toHaveLength(6);

    clickGroup('chat.workGroup.working');
    await waitFor(() => expect(screen.getAllByTestId('direct-tool')).toHaveLength(3));
    expect(screen.queryByText('t1')).toBeNull();
    expect(document.querySelector('[data-live-work-preview="true"]')).toBeTruthy();
  });

  it('falls back to live preview when collapsing restored full details', async () => {
    expandMemory.setExpanded('work:t1', true);
    render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [
          tools('seg-1', [
            mkTool('t1'),
            mkTool('t2'),
            mkTool('t3'),
            mkTool('t4'),
            mkTool('t5'),
            mkTool('t6'),
          ]),
        ],
      }),
    );

    expect(screen.getAllByTestId('direct-tool')).toHaveLength(6);
    clickGroup('chat.workGroup.working');
    await waitFor(() => expect(screen.getAllByTestId('direct-tool')).toHaveLength(3));
    expect(screen.queryByText('t1')).toBeNull();
    expect(document.querySelector('[data-live-work-preview="true"]')).toBeTruthy();
  });

  it('keeps outer assistant text visible while nested actions need one more expansion', () => {
    render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:summary-t1',
        durationMs: 20_000,
        childItems: [
          rendered('msg-progress', 'I checked the current state.'),
          group('inner-t1', 12_000, [
            tools('seg-1', [mkTool('t1', 'git status')]),
            thinking(mkThinking('th1', 'checking the current state')),
          ]),
        ],
      }),
    );

    expect(screen.queryByTestId('assistant-progress')).toBeNull();
    clickGroup('chat.workGroup.worked:20s');
    expect(screen.getByTestId('assistant-progress').textContent).toBe('I checked the current state.');
    expect(screen.getByText('chat.workGroup.worked:12s')).toBeTruthy();
    expect(screen.queryByTestId('direct-tool')).toBeNull();
    expect(screen.queryByText('checking the current state')).toBeNull();

    clickGroup('chat.workGroup.worked:12s');
    expect(screen.getByTestId('direct-tool').textContent).toBe('git status');
    expect(screen.getByText('checking the current state')).toBeTruthy();
  });

  it('expands multi-line thinking from its compact single-line row', () => {
    render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        durationMs: 3_000,
        childItems: [thinking(mkThinking('th1', 'first line\nsecond line'))],
      }),
    );

    clickGroup('chat.workGroup.worked:3s');
    const compactText = screen.getByText('first line second line');
    const thinkingButton = compactText.closest('button');
    expect(thinkingButton?.getAttribute('aria-expanded')).toBe('false');
    if (!thinkingButton) throw new Error('Missing expandable thinking row');
    fireEvent.click(thinkingButton);
    expect(thinkingButton.getAttribute('aria-expanded')).toBe('true');
    expect(thinkingButton.textContent).toContain('first line\nsecond line');
  });

  it('marks executing tools before the latest thinking row and only discloses readable detail', () => {
    const slow = mkTool('slow');
    const view = (running: boolean, results = new Map<string, string>()) =>
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, blockId: 'work:overlap',
        isStreaming: running, childItems: [
          tools('tools', [slow], results), thinking(mkThinking('short', 'brief')),
          thinking(mkThinking('long', 'first line\nsecond line')),
        ] });
    const { container, rerender } = render(view(true));
    const current = () => container.querySelectorAll('[aria-current="step"]');
    expect(current()).toHaveLength(1);
    expect(current()[0].textContent).toContain('slow');
    const short = screen.getByText('brief').closest('button')!;
    expect(short.disabled).toBe(true);
    expect(short.querySelector('svg')).toBeNull();

    rerender(view(true, new Map([['slow', 'ok']])));
    expect(current()).toHaveLength(1);
    const long = screen.getByText('first line second line').closest('button')!;
    expect(current()[0].contains(long)).toBe(true);
    expect(long.querySelector('.work-step-chevron')).not.toBeNull();
    fireEvent.click(long);
    expect(long.getAttribute('aria-expanded')).toBe('true');

    rerender(view(false));
    expect(current()).toHaveLength(0);
    fireEvent.click(screen.getByText('chat.workGroup.workDetails'));
    expect(container.querySelector('[data-step-state="empty"]')?.textContent).toContain('slow');
    expect(current()).toHaveLength(0);
  });

  it('drops empty thinking and renders redacted thinking directly', () => {
    const redacted = { ...mkThinking('hidden', ''), thinkingRedacted: true };
    render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        childItems: [thinking(mkThinking('empty', '')), thinking(redacted)],
      }),
    );

    clickGroup('chat.workGroup.workDetails');
    expect(document.querySelectorAll('[data-live-work-activity="thinking"]')).toHaveLength(0);
    expect(screen.getAllByTestId('redacted-thinking')).toHaveLength(1);
    expect(screen.getByTestId('redacted-thinking').getAttribute('data-redacted')).toBe('true');
  });

  it('marks result/settled tools done and only unresolved tools running', () => {
    render(
      createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
        blockId: 'work:t1',
        isStreaming: true,
        childItems: [
          tools(
            'seg-1',
            [mkTool('result'), mkTool('settled'), mkTool('pending')],
            new Map([['result', 'ok']]),
            new Set(['settled']),
          ),
        ],
      }),
    );

    expect(screen.getAllByLabelText('chat.agentActionRow.status.done')).toHaveLength(2);
    expect(screen.getAllByLabelText('chat.agentActionRow.status.running')).toHaveLength(1);
  });

  it('pins an older call that is still running to the first preview row', () => {
    const view = (settled: string[]) => createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      blockId: 'work:slow-first',
      isStreaming: true,
      childItems: [tools('seg-1', ['t1', 't2', 't3', 't4', 't5'].map((id) => mkTool(id)),
        new Map(settled.map((id) => [id, 'ok'])))],
    });
    const { container, rerender } = render(view(['t2', 't3', 't4', 't5']));
    const rows = () => Array.from(container.querySelectorAll('[data-live-work-preview] .work-step'))
      .map((row) => row.textContent);
    expect(rows()).toEqual(['t1', 't4', 't5']);
    expect(container.querySelector('[aria-current="step"]')?.textContent).toBe('t1');
    expect(screen.getAllByLabelText('chat.agentActionRow.status.running')).toHaveLength(1);
    rerender(view(['t2', 't5']));
    expect(rows()).toEqual(['t3', 't4', 't5']);
    expect(Array.from(container.querySelectorAll('[aria-current="step"]'), row => row.textContent)).toEqual(['t4']);
    rerender(view(['t1', 't2', 't3', 't4', 't5']));
    expect(rows()).toEqual(['t3', 't4', 't5']);
    expect(container.querySelector('.work-group-sheen')).toBeNull();
  });
});

describe('WorkGroupBlock — Host-projected running lines', () => {
  const deferred = (lines?: import('@cindy/maker-shared/message-window').HistoryWorkLine[]) => ({
    owner: {}, key: 'work-remote', expanded: false, loading: false, failed: false,
    toggle: vi.fn(), retry: vi.fn(), setVisible: vi.fn(), ...(lines ? { lines } : {}),
  });
  const placeholder = thinking({ ...mkThinking('placeholder', ''), thinkingRedacted: true });

  it.each([false, true])('opens Host details from a preview row (under a summary: %s)', (underSummary) => {
    const remote = deferred([
      { kind: 'tool', key: 'c1', toolName: 'exec', status: 'done',
        descriptor: { kind: 'command', toolName: 'exec', command: 'pnpm test', intent: { action: 'test' } } },
      { kind: 'thinking', key: 'c2', text: 'Checking the failing case' },
    ]);
    const group = {
      blockId: 'work:remote', isStreaming: true, childItems: [placeholder], deferred: remote,
    };
    const { container } = render(createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      ...underSummary ? { blockId: 'work:summary-remote', isStreaming: true, summary: true, openTail: 1,
        childItems: [rendered('previous', 'Previous phase'), { kind: 'group', key: group.blockId, ...group }] } : group,
    }));
    expect(remote.setVisible).toHaveBeenLastCalledWith(false, true);
    expect(container.querySelector('[data-live-work-preview]')).not.toBeNull();
    expect(screen.getByTestId('direct-tool').getAttribute('data-descriptor')).toBe('command');
    expect(screen.getByText('Checking the failing case')).toBeTruthy();
    expect(screen.queryByText('Previous phase')).toBeNull();
    fireEvent.click(screen.getByTestId('direct-tool'));
    expect(remote.setVisible).toHaveBeenLastCalledWith(true, true);
    if (underSummary) {
      expect(screen.getByText('Previous phase')).toBeTruthy();
      const summaryHeader = container.querySelector<HTMLButtonElement>('[data-work-summary] button');
      expect(summaryHeader?.getAttribute('aria-expanded')).toBe('true');
      fireEvent.click(summaryHeader!);
      expect(remote.setVisible).toHaveBeenLastCalledWith(false, true);
      fireEvent.click(screen.getByText('Checking the failing case'));
      expect(remote.setVisible).toHaveBeenLastCalledWith(true, true);
    }
  });

  it('shows the three-row preview from a Host that still sends five lines', () => {
    const line = (key: string, status: 'running' | 'done') => ({ kind: 'tool' as const, key, toolName: 'exec', status,
      descriptor: { kind: 'command' as const, toolName: 'exec', command: key } });
    const { container } = render(createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      blockId: 'work:remote-five', isStreaming: true, childItems: [placeholder],
      deferred: deferred([line('c1', 'running'), line('c2', 'done'), line('c3', 'done'), line('c4', 'done'), line('c5', 'done')]),
    }));
    expect(screen.getAllByTestId('direct-tool').map((row) => row.closest('[data-live-work-activity]')
      ?.parentElement?.getAttribute('aria-current') ?? '')).toEqual(['step', '', '']);
    expect(container.querySelectorAll('[data-live-work-preview] .work-step')).toHaveLength(3);
  });

  it('keeps the Host lines on screen after expanding until detail rows arrive', () => {
    const lines = [{ kind: 'thinking' as const, key: 'c2', text: 'Checking the failing case' }];
    const props = {
      blockId: 'work:remote-hold', isStreaming: true,
      childItems: [rendered('detail', 'Every detail row')],
    };
    const { container, rerender } = render(createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      ...props, deferred: { ...deferred(lines), awaitingDetails: true },
    }));
    clickGroup('chat.workGroup.working');
    expect(container.querySelector('[data-live-work-preview]')).not.toBeNull();
    expect(screen.getByText('Checking the failing case')).toBeTruthy();
    expect(screen.queryByTestId('assistant-progress')).toBeNull();
    const body = container.querySelector('.grid');
    expect(body).not.toBeNull();

    rerender(createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      ...props, deferred: { ...deferred(lines), awaitingDetails: false },
    }));
    expect(container.querySelector('[data-live-work-preview]')).toBeNull();
    expect(container.querySelector('.grid')).toBe(body);
    expect(screen.getByTestId('assistant-progress').textContent).toBe('Every detail row');
  });

  it('keeps the detail preview for a Host that sends no lines', () => {
    const remote = deferred();
    render(createElement(WorkGroupBlock, { pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      blockId: 'work:remote-old', isStreaming: true, childItems: [placeholder], deferred: remote,
    }));
    expect(remote.setVisible).toHaveBeenLastCalledWith(false, true);
  });
});

describe('WorkGroupBlock — running background tools inside a collapsed active-turn work group', () => {
  it('pins only still-running tools below the collapsed header and marks them running when expanded', () => {
    const settled = mkTool('t-done', 'cat main.js');
    const running = mkTool('t-bg', 'grep -rn "Cindy could not approve"');
    const childItems: WorkGroupChild[] = [
      {
        kind: 'tools',
        key: 'seg-1',
        toolCalls: [settled, running],
        resultMap: new Map([['t-done', 'ok']]),
        settledIds: new Set(['t-done']),
      },
    ];

    const { container } = render(createElement(WorkGroupBlock, {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      blockId: 'work:bg-tool',
      durationMs: 488_000,
      isStreaming: false,
      hasRunningTools: true,
      childItems,
    }));

    const preview = container.querySelector('[data-running-tools-preview="true"]');
    expect(preview).not.toBeNull();
    const previewRows = Array.from(preview!.querySelectorAll('[data-testid="direct-tool"]'));
    expect(previewRows.map((row) => [row.textContent, row.getAttribute('aria-label')])).toEqual([
      ['grep -rn "Cindy could not approve"', 'chat.agentActionRow.status.running'],
    ]);

    fireEvent.click(container.querySelector('[data-scroll-disclosure-header]')!);
    expect(container.querySelector('[data-running-tools-preview="true"]')).toBeNull();
    const expandedRows = screen.getAllByTestId('direct-tool');
    expect(expandedRows.map((row) => [row.textContent, row.getAttribute('aria-label')])).toEqual([
      ['cat main.js', 'chat.agentActionRow.status.done'],
      ['grep -rn "Cindy could not approve"', 'chat.agentActionRow.status.running'],
    ]);
  });

  it('surfaces a running background tool nested inside a folded multi-phase summary', () => {
    const running = mkTool('t-nested', 'grep -rn "timeout"');
    const nestedGroup: WorkGroupChild = {
      kind: 'group',
      key: 'work-t-nested',
      blockId: 'work:t-nested',
      isStreaming: false,
      hasRunningTools: true,
      childItems: [{
        kind: 'tools',
        key: 'seg-nested',
        toolCalls: [running],
        resultMap: new Map(),
        settledIds: new Set(),
      }],
    };
    const { container } = render(createElement(WorkGroupBlock, {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      blockId: 'work:summary-nested',
      isStreaming: true,
      hasRunningTools: true,
      summary: true,
      openTail: 0,
      childItems: [nestedGroup],
    }));

    const preview = container.querySelector('[data-running-tools-preview="true"]');
    expect(preview).not.toBeNull();
    expect(preview!.querySelector('[data-testid="direct-tool"]')?.textContent).toBe('grep -rn "timeout"');
    expect(preview!.querySelector('[data-testid="direct-tool"]')?.getAttribute('aria-label')).toBe(
      'chat.agentActionRow.status.running',
    );
  });

  it('pins folded running tools above openTail without duplicating running tools already shown in the tail', () => {
    const foldedRunning = mkTool('t-folded-bg', 'grep -rn "folded"');
    const tailRunning = mkTool('t-tail-live', 'pnpm test');
    const foldedPhase: WorkGroupChild = {
      kind: 'group',
      key: 'work-t-folded-bg',
      blockId: 'work:t-folded-bg',
      isStreaming: false,
      hasRunningTools: true,
      childItems: [{
        kind: 'tools',
        key: 'seg-folded',
        toolCalls: [foldedRunning],
        resultMap: new Map(),
        settledIds: new Set(),
      }],
    };
    const tailPhase: WorkGroupChild = {
      kind: 'group',
      key: 'work-t-tail-live',
      blockId: 'work:t-tail-live',
      isStreaming: true,
      childItems: [{
        kind: 'tools',
        key: 'seg-tail',
        toolCalls: [tailRunning],
        resultMap: new Map(),
        settledIds: new Set(),
      }],
    };
    const { container } = render(createElement(WorkGroupBlock, {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      blockId: 'work:summary-open-tail',
      isStreaming: true,
      hasRunningTools: true,
      summary: true,
      openTail: 1,
      childItems: [foldedPhase, tailPhase],
    }));

    const preview = container.querySelector('[data-running-tools-preview="true"]');
    expect(preview).not.toBeNull();
    const previewRows = Array.from(preview!.querySelectorAll('[data-testid="direct-tool"]'));
    expect(previewRows.map((row) => row.textContent)).toEqual(['grep -rn "folded"']);
    const allDirectTools = screen.getAllByTestId('direct-tool').map((row) => row.textContent);
    expect(allDirectTools).toEqual(['grep -rn "folded"', 'pnpm test']);
  });

  it('renders deferred host running tool lines when history details are not loaded yet', () => {
    const runningLine = {
      kind: 'tool' as const,
      key: 'c-bg',
      toolName: 'Bash',
      descriptor: { kind: 'command' as const, toolName: 'Bash', command: 'grep -rn "timeout" .' },
      status: 'running' as const,
    };
    const deferred = {
      key: 'work-c-bg',
      revision: 'r1:running:0',
      hasRunningTools: true,
      lines: [runningLine],
      expanded: false,
      loading: false,
      failed: false,
      toggle: vi.fn(),
      retry: vi.fn(),
    };
    const { container } = render(createElement(WorkGroupBlock, {
      pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
      blockId: 'work:c-bg',
      isStreaming: false,
      hasRunningTools: true,
      durationMs: 4000,
      deferred,
      childItems: [],
    }));

    const preview = container.querySelector('[data-running-tools-preview="true"]');
    expect(preview).not.toBeNull();
    const row = preview!.querySelector('[data-testid="direct-tool"]');
    expect(row?.textContent).toBe('c-bg');
    expect(row?.getAttribute('data-descriptor')).toBe('command');
    expect(row?.getAttribute('aria-label')).toBe('chat.agentActionRow.status.running');
  });
});
