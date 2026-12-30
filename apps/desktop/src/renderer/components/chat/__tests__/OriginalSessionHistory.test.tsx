// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, expect, it } from 'vitest';
import i18n from '@/i18n';
import type { Message } from '@/lib/ccAgent.types';
import { mapServerMessages } from '@/lib/makerChatStore';
import { SystemCard } from '../SystemCard';

beforeAll(async () => { await i18n.changeLanguage('zh-CN'); });
afterEach(cleanup);

function row(id: string, agentMeta: Record<string, unknown>, agentKind: Message['agentKind'] = 'acp'): Message {
  return {
    id, clientId: id, sessionId: 'task', role: 'assistant', content: '', toolUseId: null, agentKind,
    agentMeta, createdAt: '2026-05-01T00:00:00Z',
  };
}

function cards(rows: Message[]) {
  return mapServerMessages(rows).map(({ clientId, systemCardType, systemCardData }) =>
    systemCardType && <SystemCard key={clientId} cardType={systemCardType} data={systemCardData} />);
}

const newSession = '已整理上下文，改用新的引擎会话继续';
const original = { phase: 'end', source: 'acp-plugin:Sample:e', sourceLabel: 'Sample', mode: 'native', harness: 'acp' };

it.each(['shown', 'unavailable'])('keeps the write-back condition across an ACP rebuild and reload with history %s', (originalHistory) => {
  const opening = row('opening', { sessionImport: { ...original, originalHistory } });
  const rebuild = row('rebuild', { contextRebuild: { reason: 'context-overflow', handoff: 'summary' } });
  const linked = [opening, { ...row('before', { sdkSessionId: 'A' }), content: 'Before' }];
  const continued = [rebuild, { ...row('after', { sdkSessionId: 'B' }), content: 'After' }];
  const view = render(<MemoryRouter>{cards(linked)}</MemoryRouter>);
  const history = originalHistory === 'shown' ? '以上是原会话的历史记录' : 'Sample 未提供原会话的历史记录';
  expect(screen.getByRole('separator').textContent).toContain(history);
  expect(screen.getByRole('separator').textContent).toContain('仅在连接原会话期间');
  expect(screen.queryByText(newSession)).toBeNull();

  view.rerender(<MemoryRouter>{cards(linked)}{cards(continued)}</MemoryRouter>);
  expect(screen.getByRole('separator', { name: newSession })).toBeTruthy();
  view.unmount();

  render(<MemoryRouter>{cards([...linked, ...continued])}</MemoryRouter>);
  expect(screen.getByRole('separator', { name: newSession })).toBeTruthy();
  expect(screen.getByText(/仅在连接原会话期间/).textContent).toContain(history);
  expect(screen.queryByText(/继续对话会写回原引擎会话/)).toBeNull();
});

it.each(['native-session-recovery', 'model-window-switch'])('identifies a standalone ACP rebuild for %s', (reason) => {
  render(<MemoryRouter>{cards([row('rebuild', { contextRebuild: { reason } })])}</MemoryRouter>);
  expect(screen.getByRole('separator', { name: newSession })).toBeTruthy();
});

it('does not infer a new engine session from a copy, compaction, a summary or a missing engine', () => {
  render(<MemoryRouter>
    {cards([
      row('copy', { sessionImport: original }),
      row('summary', { contextRebuild: { handoff: 'summary' } }),
      row('legacy', { contextRebuild: { reason: 'context-overflow' } }, null),
      row('other', { contextRebuild: { reason: 'context-overflow' } }, 'cc'),
    ])}
    <SystemCard cardType="compact" data={{ trigger: 'auto' }} />
  </MemoryRouter>);
  expect(screen.getByText(i18n.t('settings.sessionImport.marker.end', { source: 'Sample' }))).toBeTruthy();
  expect(screen.queryByText(/写回/)).toBeNull();
  expect(screen.queryByText(newSession)).toBeNull();
});
