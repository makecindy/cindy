// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CompanionDecisionCard } from '../CompanionDecisionCard';
import type { DecisionPanelItem, DecisionSubmission } from '../companionDecisions';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => [] }));
vi.mock('../companionDecisionActions', () => ({
  answerDecisionPermission: vi.fn(),
  answerDecisionQuestion: vi.fn(),
  readDecisionCondition: vi.fn(),
  rememberDecisionCondition: vi.fn(),
}));

afterEach(cleanup);

const item: DecisionPanelItem = {
  id: 'pc:task:permission',
  state: 'waiting',
  decision: {
    kind: 'permission', key: 'pc:task:permission', sessionId: 'task', contentSessionId: 'task',
    deviceId: 'pc', deviceName: 'Work computer', title: 'Check files', requestId: 'permission',
    permission: { requestId: 'permission', toolName: 'Bash', input: { command: 'git status' } },
    preview: 'git status',
  },
};
const submission: DecisionSubmission = { status: 'unconfirmed', answer: { kind: 'allow' } };
const props = { item, submission, entering: false, inMainChat: false, allowClick: () => true, onAnswered: vi.fn(), onOpenTopic: vi.fn() };

it('keeps the permission visible and locked while explaining that it can be checked after reconnecting', () => {
  const { rerender } = render(<CompanionDecisionCard {...props} sourceOffline />);

  expect(screen.getByRole('status').textContent).toBe('bots.decisions.offlineUnconfirmed');
  expect(screen.getByText('git status')).toBeDefined();
  expect(screen.queryByRole('button', { name: 'bots.decisions.allowOnce' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'bots.decisions.deny' })).toBeNull();

  rerender(<CompanionDecisionCard {...props} sourceOffline={false} />);

  expect(screen.getByRole('status').textContent).toBe('bots.decisions.unconfirmed');
  expect(screen.queryByRole('button', { name: 'bots.decisions.allowOnce' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'bots.decisions.deny' })).toBeNull();
});

it('preserves delivery uncertainty when the waiting source disappears offline', () => {
  render(<CompanionDecisionCard {...props} item={{ ...item, state: 'offline' }} sourceOffline />);

  expect(screen.getByRole('status').textContent).toBe('bots.decisions.offlineUnconfirmed');
});
