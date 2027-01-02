// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      key === 'chat.agentTask.requestedCount' ? `requested:${String(vars?.count)}` : key,
  }),
}));
vi.mock('@/hooks/useExpandedBlockMemory', () => ({
  useExpandedBlockMemory: () => ({ expanded: false, setExpanded: vi.fn() }),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getSnapshot: () => ({ messages: [], taskUpdates: new Map(), isStreaming: false }),
    subscribe: () => () => {},
  },
}));
vi.mock('@/lib/makerTransport', () => ({
  getWorkflowProgressFor: vi.fn(async () => null),
  isRemoteSessionSticky: () => false,
}));
vi.mock('@/features/cc-agent/embeddedSessionNavigation', () => ({
  useSidebarPanelReachable: () => true,
}));

import { AgentTaskCard } from '../AgentTaskCard';
import type { AgentTaskUpdate, ChatMessage } from '@/hooks/useCCAgentChat';
import de from '../../../i18n/locales/de/common.json';
import en from '../../../i18n/locales/en/common.json';
import es from '../../../i18n/locales/es/common.json';
import fr from '../../../i18n/locales/fr/common.json';
import id from '../../../i18n/locales/id/common.json';
import ja from '../../../i18n/locales/ja/common.json';
import ko from '../../../i18n/locales/ko/common.json';
import ptBR from '../../../i18n/locales/pt-BR/common.json';
import ptPT from '../../../i18n/locales/pt-PT/common.json';
import zhCN from '../../../i18n/locales/zh-CN/common.json';
import lzhHans from '../../../i18n/locales/zh-Hans-x-lzh/common.json';
import lzhHant from '../../../i18n/locales/zh-Hant-x-lzh/common.json';
import zhTW from '../../../i18n/locales/zh-TW/common.json';

const entry = (task: string) => ({ agent: 'explorer', task });
const two = [entry('first'), entry('second')];

function toolCall(toolInput: unknown, extra: Record<string, unknown> = {}): ChatMessage {
  return {
    clientId: 'c1',
    role: 'tool_use',
    content: '',
    toolUseId: 'call-1',
    toolName: 'subagent',
    toolInput,
    ...extra,
  } as unknown as ChatMessage;
}

const live = (provider: AgentTaskUpdate['provider'], status: AgentTaskUpdate['status'] = 'running'): AgentTaskUpdate => ({
  provider,
  taskId: 'call-1',
  status,
  title: 'kept title',
  summary: 'kept summary',
});

const chip = (container: HTMLElement) => container.querySelector('[data-agent-task-requested-count="true"]');

afterEach(cleanup);

describe('AgentTaskCard requested count', () => {
  it.each(['running', 'completed', 'failed', 'stopped'] as const)(
    'adds the requested count to a %s Pi card without replacing its title or status',
    (status) => {
      const { container } = render(
        <AgentTaskCard toolCall={toolCall({ tasks: two })} update={live('pi', status)} />,
      );
      expect(chip(container)?.textContent).toBe('requested:2');
      expect(container.textContent).toContain('kept title');
      expect(container.textContent).toContain(`chat.agentTask.status.${status}`);
      expect(container.querySelectorAll('button')).toHaveLength(1);
    },
  );

  it('describes the existing button with the count for screen readers', () => {
    const { container } = render(
      <AgentTaskCard toolCall={toolCall({ action: 'run', tasks: two })} sessionAgentKind="pi" />,
    );
    const button = container.querySelector('button')!;
    expect(button.getAttribute('aria-label')).toBe('chat.agentTask.showDetails');
    expect(button.getAttribute('aria-describedby')).toBe(chip(container)?.id);
    expect(chip(container)?.id).toBeTruthy();
  });

  it('counts only the tasks entries', () => {
    const { container } = render(
      <AgentTaskCard
        toolCall={toolCall({ ...entry('top level'), tasks: [...two, entry('third')] })}
        sessionAgentKind="pi"
      />,
    );
    expect(chip(container)?.textContent).toBe('requested:3');
  });

  it.each<[string, ChatMessage, AgentTaskUpdate | undefined, 'cc' | 'codex' | 'pi' | undefined]>([
    ['a single task', toolCall(entry('only')), undefined, 'pi'],
    ['a one-item list', toolCall({ tasks: [entry('only')] }), undefined, 'pi'],
    ['an empty list', toolCall({ ...entry('only'), tasks: [] }), undefined, 'pi'],
    ['a management action', toolCall({ action: 'stop', tasks: two }), live('pi'), 'pi'],
    ['a non-string action', toolCall({ action: null, tasks: two }), undefined, 'pi'],
    ['truncated input', toolCall({ tasks: '[truncated]' }), undefined, 'pi'],
    ['dropped input', toolCall(undefined), live('pi'), 'pi'],
    ['a truncated entry', toolCall({ tasks: [entry('first'), '[truncated]'] }), undefined, 'pi'],
    ['an incomplete entry', toolCall({ tasks: [entry('first'), { agent: 'explorer' }] }), undefined, 'pi'],
    ['an ACP call', toolCall({ tasks: two }, { acp: { kind: 'other' } }), undefined, 'pi'],
    ['an MCP call', toolCall({ tasks: two }, { mcpToolName: 'subagent' }), undefined, 'pi'],
    ['ACP live data', toolCall({ tasks: two }), live('acp'), 'pi'],
    ['Codex live data', toolCall({ tasks: two }), live('codex'), 'pi'],
    ['a Codex session', toolCall({ tasks: two }), undefined, 'codex'],
    ['a Claude session', toolCall({ tasks: two }), undefined, 'cc'],
    ['an unknown session', toolCall({ tasks: two }), undefined, undefined],
    ['another tool', toolCall({ tasks: two }, { toolName: 'Task' }), undefined, 'pi'],
  ])('shows no count for %s', (_label, call, update, sessionAgentKind) => {
    const { container } = render(
      <AgentTaskCard toolCall={call} update={update} sessionAgentKind={sessionAgentKind} />,
    );
    expect(chip(container)).toBeNull();
    expect(container.querySelector('button')?.hasAttribute('aria-describedby')).toBe(false);
  });

  const many = (length: number) => Array.from({ length }, (_, index) => entry(`task ${index}`));

  it.each([2, 3, 4, 5, 6, 7, 8])('shows %i requested tasks within the Pi limit', (length) => {
    const { container } = render(
      <AgentTaskCard toolCall={toolCall({ tasks: many(length) })} sessionAgentKind="pi" />,
    );
    expect(chip(container)?.textContent).toBe(`requested:${length}`);
  });

  it.each<[string, unknown]>([
    ['nine tasks', { tasks: many(9) }],
    ['eighty tasks', { tasks: many(80) }],
    ['a list cut to eighty by device-link', { tasks: many(80), __deviceLinkTruncated: true }],
    ['a marked input', { tasks: two, __deviceLinkTruncated: true }],
    ['a marked entry', { tasks: [two[0], { ...two[1], __deviceLinkTruncated: true }] }],
    ['a cut task text', { tasks: [two[0], entry('sec\n[device-link truncated]')] }],
    ['a replaced task text', { tasks: [two[0], entry('[device-link truncated]')] }],
    ['a remote-cut task text', { tasks: [two[0], entry('sec\n\n[remote content truncated: payload too large]')] }],
    ['a replaced agent name', { tasks: [two[0], { agent: '[device-link truncated]', task: 'second' }] }],
  ])('shows no count for %s', (_label, input) => {
    const { container } = render(
      <AgentTaskCard toolCall={toolCall(input)} update={live('pi')} sessionAgentKind="pi" />,
    );
    expect(chip(container)).toBeNull();
  });

  it('has its own wording in every locale', () => {
    const locales = [de, en, es, fr, id, ja, ko, ptBR, ptPT, zhCN, lzhHans, lzhHant, zhTW];
    for (const locale of locales) {
      expect((locale.chat.agentTask as Record<string, unknown>).requestedCount).toContain('{{count}}');
    }
    expect((zhCN.chat.agentTask as Record<string, unknown>).requestedCount).toBe('请求 {{count}} 项');
  });
});
