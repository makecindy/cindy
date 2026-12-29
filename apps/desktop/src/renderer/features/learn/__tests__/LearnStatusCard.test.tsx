// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LearnRunPublic } from '../../../../shared/learnTypes';

const useLearnRunMock = vi.hoisted(() => vi.fn());
const api = vi.hoisted(() => ({
  getProposalDiff: vi.fn(), apply: vi.fn(), discard: vi.fn(),
}));
const learnApiForMock = vi.hoisted(() => vi.fn());
vi.mock('../learnTransport', async (importOriginal) => ({
  ...await importOriginal<typeof import('../learnTransport')>(),
  learnApiFor: learnApiForMock,
}));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('../useLearnRun', () => ({
  useLearnRun: useLearnRunMock,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) =>
      options?.count === undefined ? key : `${key}:${options.count}`,
  }),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ sessionId: 'session-1' }),
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => undefined,
  remoteProjectsStore: {
    subscribe: () => () => {},
    getDeviceName: () => undefined,
  },
}));

vi.mock('@/features/device-link/stickySessionOrigin', () => ({
  getStickySessionDeviceId: () => undefined,
}));

vi.mock('@/features/device-link/refreshRemoteSessions', () => ({
  refreshRemoteDeviceSessions: vi.fn(),
}));

import { LearnStatusCard } from '../LearnStatusCard';
import { DiffPanelContainer } from '@/components/diff-panel/DiffPanelShell';

afterEach(() => {
  cleanup();
  useLearnRunMock.mockReset();
  vi.clearAllMocks();
});

function mockLearnRun(run: LearnRunPublic): void {
  useLearnRunMock.mockReturnValue([run, vi.fn()]);
}

describe('LearnStatusCard proposal review', () => {
  function renderReview() {
    learnApiForMock.mockReturnValue(api);
    mockLearnRun({ ...runWithError(undefined), status: 'awaiting-review', error: undefined });
    return render(
      <DiffPanelContainer data-testid="viewport">
        <div data-testid="messages" style={{ position: 'relative', height: 4000 }}>
          <LearnStatusCard data={{ runId: 'run-1' }} contextSessionId="remote-pane-session" />
        </div>
      </DiffPanelContainer>,
    );
  }

  it('counts and expands each skill copy independently', async () => {
    const changes = ['.claude', '.codex'].flatMap(side => ['SKILL.md', 'old'].map(file => ({
      path: `${side}/skills/demo/${file}`, kind: file === 'old' ? 'removed' : 'modified',
      oldContent: side, newContent: file === 'old' ? '' : 'new', isBinary: false, oldSize: 7, newSize: 3,
    })));
    api.getProposalDiff.mockResolvedValue({ targetExists: true, changes });
    renderReview();
    fireEvent.click(screen.getByText('learn.card.review'));
    const summary = await screen.findByText('skillhub.diffPanel.filesCount:4', { exact: false });
    expect(summary.textContent).toContain('+2 -4');
    const button = (index: number) => screen.getByText(changes[index].path).closest('button')!;
    expect(button(0).getAttribute('aria-expanded')).toBe('true');
    expect(button(2).getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(button(0));
    expect(button(0).getAttribute('aria-expanded')).toBe('false');
    expect(button(2).getAttribute('aria-expanded')).toBe('true');
  });

  it('opens outside the scrolling messages and closes through each existing affordance', async () => {
    api.getProposalDiff.mockResolvedValue({ targetExists: false, changes: [] });
    renderReview();
    const panel = screen.getByLabelText('learn.review.ariaLabel');
    expect(panel.parentElement).toBe(screen.getByTestId('viewport'));
    expect(screen.getByTestId('messages').contains(panel)).toBe(false);

    for (const dismiss of ['close', 'backdrop', 'escape']) {
      fireEvent.click(screen.getByText('learn.card.review'));
      await waitFor(() => expect((screen.getByText('learn.review.apply') as HTMLButtonElement).disabled).toBe(false));
      expect(panel.getAttribute('aria-hidden')).toBe('false');
      if (dismiss === 'close') fireEvent.click(screen.getByLabelText('diffPanel.shell.closeAria'));
      if (dismiss === 'backdrop') fireEvent.click(panel.previousElementSibling!);
      if (dismiss === 'escape') fireEvent.keyDown(window, { key: 'Escape' });
      expect(panel.getAttribute('aria-hidden')).toBe('true');
    }
    expect(api.apply).not.toHaveBeenCalled();
    expect(api.discard).not.toHaveBeenCalled();
  });

  it('keeps loading and failure reviewable, and routes apply/discard with the card owner', async () => {
    let rejectDiff!: (error: Error) => void;
    api.getProposalDiff.mockImplementationOnce(() => new Promise((_, reject) => { rejectDiff = reject; }));
    api.apply.mockResolvedValue({ name: 'fixture' });
    api.discard.mockResolvedValue(undefined);
    renderReview();
    fireEvent.click(screen.getByText('learn.card.review'));
    expect(screen.getByText('skillhub.diffPanel.loading')).toBeTruthy();
    expect((screen.getByText('learn.review.apply') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { rejectDiff(new Error('fixture unavailable')); });
    expect(screen.getByText('fixture unavailable')).toBeTruthy();
    expect((screen.getByText('learn.review.apply') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText('learn.review.discard'));
    await waitFor(() => expect(screen.getByLabelText('learn.review.ariaLabel').getAttribute('aria-hidden')).toBe('true'));

    api.getProposalDiff.mockResolvedValue({ targetExists: false, changes: [] });
    fireEvent.click(screen.getByText('learn.card.review'));
    await waitFor(() => expect((screen.getByText('learn.review.apply') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByText('learn.review.apply'));
    await waitFor(() => expect(screen.getByLabelText('learn.review.ariaLabel').getAttribute('aria-hidden')).toBe('true'));
    expect(api.apply).toHaveBeenCalledWith({ runId: 'run-1' });
    expect(api.discard).toHaveBeenCalledWith({ runId: 'run-1' });
    expect(learnApiForMock.mock.calls.every(([owner]) => owner === 'remote-pane-session')).toBe(true);
  });

  function reviewTree() {
    return (
      <DiffPanelContainer data-testid="viewport">
        <LearnStatusCard data={{ runId: 'run-1' }} contextSessionId="session-1" />
      </DiffPanelContainer>
    );
  }

  const awaitingReview: LearnRunPublic = {
    ...runWithError(undefined),
    status: 'awaiting-review',
    error: undefined,
    skillName: 'fixture',
    proposalFingerprint: 'v2:unchanged',
  };

  const applyButton = () => screen.getByText('learn.review.apply') as HTMLButtonElement;

  it('reloads the open review when a revision turn rescans the proposal without changing its fingerprint', async () => {
    learnApiForMock.mockReturnValue(api);
    api.getProposalDiff.mockResolvedValue({ targetExists: false, changes: [] });
    mockLearnRun(awaitingReview);
    const view = render(reviewTree());
    fireEvent.click(screen.getByText('learn.card.review'));
    await waitFor(() => expect(applyButton().disabled).toBe(false));
    expect(api.getProposalDiff).toHaveBeenCalledTimes(1);

    mockLearnRun({ ...awaitingReview, updatedAt: awaitingReview.updatedAt + 1 });
    view.rerender(reviewTree());

    await waitFor(() => expect(api.getProposalDiff).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(applyButton().disabled).toBe(false));
    expect(screen.getByLabelText('learn.review.ariaLabel').getAttribute('aria-hidden')).toBe('false');
  });

  it('leaves the frozen proposal alone while applying and reloads the review once the apply is rejected', async () => {
    learnApiForMock.mockReturnValue(api);
    api.getProposalDiff.mockResolvedValue({ targetExists: false, changes: [] });
    let rejectApply!: (error: Error) => void;
    api.apply.mockImplementationOnce(() => new Promise((_, reject) => { rejectApply = reject; }));
    mockLearnRun(awaitingReview);
    const view = render(reviewTree());
    fireEvent.click(screen.getByText('learn.card.review'));
    await waitFor(() => expect(applyButton().disabled).toBe(false));

    fireEvent.click(applyButton());
    await waitFor(() => expect(api.apply).toHaveBeenCalledWith({ runId: 'run-1' }));
    mockLearnRun({ ...awaitingReview, updatedAt: awaitingReview.updatedAt + 1 });
    view.rerender(reviewTree());
    await act(async () => {});
    expect(api.getProposalDiff).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectApply(new Error("Error invoking remote method 'learn:apply': Error: [LEARN_INVALID_STATE] proposal changed after the last review"));
    });

    await waitFor(() => expect(api.getProposalDiff).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(applyButton().disabled).toBe(false));
    expect(screen.getByLabelText('learn.review.ariaLabel').getAttribute('aria-hidden')).toBe('false');
  });

  it('keeps the closed floating review panel inert until it is reopened', async () => {
    learnApiForMock.mockReturnValue(api);
    api.getProposalDiff.mockResolvedValue({ targetExists: false, changes: [] });
    mockLearnRun(awaitingReview);
    render(reviewTree());
    const panel = screen.getByLabelText('learn.review.ariaLabel');
    expect(panel.getAttribute('aria-hidden')).toBe('true');
    expect(panel.closest('[inert]')).not.toBeNull();

    fireEvent.click(screen.getByText('learn.card.review'));
    await waitFor(() => expect(panel.closest('[inert]')).toBeNull());
  });
});

function runWithError(toolLoop: unknown): LearnRunPublic {
  return {
    runId: 'run-1',
    status: 'failed',
    sourceKind: 'freetext',
    input: 'learn this',
    createdAt: Date.parse('2026-08-29T00:00:00.000Z'),
    updatedAt: Date.parse('2026-08-29T00:00:00.000Z'),
    usedSessionEvidence: false,
    error: 'missing_required_field: file_path',
    errorReason: 'tool_use_loop_detected',
    toolLoop: toolLoop as LearnRunPublic['toolLoop'],
  };
}

it('localizes a bridge closure in the failed learn card', () => {
  const raw = 'Claude Code stream ended during bridge turn. Turn ended — please resend.';
  mockLearnRun({ ...runWithError(undefined), error: raw, errorReason: 'bridge_stream_closed' });
  render(<LearnStatusCard data={{ runId: 'run-1' }} contextSessionId="session-1" />);
  expect(screen.getByText('chat.errorBanner.replyFailed')).toBeTruthy();
  expect(screen.queryByText(raw)).toBeNull();
});

describe('LearnStatusCard tool-loop error projection', () => {
  it('uses localized structured copy and hides the internal terminal message', () => {
    mockLearnRun(runWithError({ kind: 'contract', count: 3 }));

    render(<LearnStatusCard data={{ runId: 'run-1' }} contextSessionId="session-1" />);

    expect(screen.getByText('logic.errors.toolUseLoopDetectedWithCount:3')).toBeTruthy();
    expect(screen.queryByText('missing_required_field: file_path')).toBeNull();
  });

  it('fails closed to generic localized copy for malformed details', () => {
    mockLearnRun(runWithError({ kind: 'contract', count: '3' }));

    render(<LearnStatusCard data={{ runId: 'run-1' }} contextSessionId="session-1" />);

    expect(screen.getByText('logic.errors.toolUseLoopDetected')).toBeTruthy();
    expect(screen.queryByText('missing_required_field: file_path')).toBeNull();
  });
});
