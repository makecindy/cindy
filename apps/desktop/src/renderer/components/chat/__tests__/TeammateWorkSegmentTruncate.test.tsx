// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { TeammateWorkSegment } from '../WorkGroupBlock';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import type { ChatMessage } from '@/lib/makerChatStore';

const stableT = (key: string) => key;
vi.mock('@/hooks/useStableTranslation', () => ({
  useStableTranslation: () => ({ t: stableT }),
}));

const LONG_COMMAND = [
  "python3 - <<'PY'",
  'import numpy as np',
  'data = np.loadtxt("series.csv", delimiter=",", skiprows=1)',
  'print(np.convolve(data, np.ones(50) / 50, mode="valid").tolist())',
  'PY',
].join('\n');

function toolsChild() {
  const message = {
    clientId: 'msg-acp-long-command',
    content: '',
    role: 'tool_use',
    toolName: 'bash',
    toolInput: { command: LONG_COMMAND, description: LONG_COMMAND },
  } as unknown as ChatMessage;
  return {
    kind: 'tools' as const,
    key: 'seg-tools',
    toolCalls: [message],
    resultMap: new Map([['msg-acp-long-command', 'ok']]),
    settledIds: new Set(['msg-acp-long-command']),
  };
}

function renderSegment(blockId: string) {
  const view = render(
    <TeammateWorkSegment blockId={blockId} childItems={[toolsChild()]}
      pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} />,
  );
  const button = view.container.querySelector<HTMLElement>('[data-teammate-segment] button[data-scroll-disclosure-header]');
  if (!button) throw new Error('segment header button not found');
  return { view, button };
}

function titleSpan(button: HTMLElement) {
  const span = button.querySelector('span.min-w-0');
  if (!span) throw new Error('title span not found');
  return span as HTMLElement;
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe('TeammateWorkSegment 折叠摘要截断与悬停原文（#13720）', () => {
  it('折叠态：标题单行截断并以 title 提示原文', () => {
    const { button } = renderSegment('work:test-segment');
    const span = titleSpan(button);
    expect(span.textContent).toContain('python3');
    expect(span.className).toContain('truncate');
    expect(span.className).not.toContain('break-words');
    expect(span.getAttribute('title')).toContain('python3');
  });

  it('展开态：标题恢复完整折行并移除 title', () => {
    const { button } = renderSegment('work:test-segment-open');
    fireEvent.click(button);
    const span = titleSpan(button);
    expect(span.className).toContain('break-words');
    expect(span.className).not.toContain('truncate');
    expect(span.textContent).toBe(LONG_COMMAND);
    expect(span.getAttribute('title')).toBeNull();
  });

  it('无工具的 thinking 行保留原有折行显示，不套用折叠按钮截断', () => {
    const message = {
      clientId: 'thinking-long-title',
      content: LONG_COMMAND,
      role: 'thinking',
    } as unknown as ChatMessage;
    const view = render(
      <TeammateWorkSegment blockId="work:thinking-only" childItems={[{ kind: 'thinking', key: 'thinking', message }]}
        pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} />,
    );
    const span = view.container.querySelector<HTMLElement>('[data-teammate-segment] span.min-w-0');
    if (!span) throw new Error('thinking summary span not found');
    expect(span.className).toContain('break-words');
    expect(span.className).not.toContain('truncate');
    expect(span.getAttribute('title')).toBeNull();
  });
});
