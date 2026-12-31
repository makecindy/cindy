/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginReviewUpdate } from '../../../shared/pluginContributions';
import { PluginReviewUpdatesProvider, usePluginReviewUpdates } from '../PluginReviewUpdatesContext';

const harness = vi.hoisted(() => ({ owner: 'A', generation: 1, membershipKind: 'personal', read: vi.fn(), team: vi.fn(), mark: vi.fn(), teamToken: null as string | null,
  windowHidden: null as ((hidden: boolean) => void) | null }));
vi.mock('../AuthContext', () => ({ useAuth: () => ({
  dataOwnerId: harness.owner, dataOwnerGeneration: harness.generation,
  user: { id: harness.owner, membershipKind: harness.membershipKind }, mode: 'cloud',
}) }));
const update: PluginReviewUpdate = { pluginId: 'plugin', key: 'approval', releaseId: 'release',
  version: '1.0.0', sha256: 'a'.repeat(64), revision: 'revision', status: 'approved', decidedAt: 'time', unread: true };
function Probe() {
  const { updates, feedback, feedbackReady, refresh, markRead, readFeedback } = usePluginReviewUpdates();
  return <><output>{updates.filter(item => item.unread).map(item => item.key).join(',')}</output>
    <span data-testid="feedback">{feedback.map(item => `${item.pluginId}:${item.kind}`).join(',')}</span>
    <span data-testid="feedback-ready">{String(feedbackReady)}</span>
    <button onClick={() => void refresh(true)}>refresh</button>
    <button onClick={() => void refresh()}>page refresh</button>
    <button onClick={() => void markRead('plugin', 'approval')}>read result</button>
    <button onClick={() => void readFeedback('plugin', 'review')}>enter plugin</button></>;
}
const app = () => <PluginReviewUpdatesProvider><Probe /></PluginReviewUpdatesProvider>;
beforeEach(() => {
  harness.owner = 'A'; harness.generation = 1; harness.membershipKind = 'personal';
  harness.read.mockReset().mockResolvedValue([update]); harness.mark.mockReset().mockResolvedValue(undefined);
  harness.team.mockReset().mockResolvedValue([]); harness.teamToken = null;
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    pluginContributions: { reviewUpdates: harness.read, markReviewRead: harness.mark },
    pluginAuthor: { reviewUpdates: async () => ({ updates: await harness.team(), changeToken: harness.teamToken }) },
    onWindowHiddenChange: (callback: (hidden: boolean) => void) => { harness.windowHidden = callback; return () => {}; },
  } });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });
describe('in-app review result indicators', () => {
  it.each(['personal', 'org'])('preserves unread %s results offline and after failed acknowledgement, then only clears the exact result', async membershipKind => {
    harness.membershipKind = membershipKind;
    render(app());
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('approval'));
    expect(harness.mark).not.toHaveBeenCalled();
    harness.read.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByText('refresh'));
    await act(async () => {});
    expect(screen.getByRole('status').textContent).toBe('approval');
    harness.mark.mockRejectedValueOnce(new Error('disk unavailable'));
    fireEvent.click(screen.getByText('read result'));
    await act(async () => {});
    expect(screen.getByRole('status').textContent).toBe('approval');
    fireEvent.click(screen.getByText('read result'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(''));
    fireEvent.click(screen.getByText('refresh'));
    await act(async () => {});
    expect(screen.getByRole('status').textContent).toBe('');
    harness.read.mockResolvedValueOnce([{ ...update, key: 'rejection', status: 'rejected' }]);
    fireEvent.click(screen.getByText('refresh'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('rejection'));
  });
  it('shows team results while the public read is pending, and public results while the team read is pending or failing', async () => {
    harness.membershipKind = 'org';
    let finishPublic!: (value: PluginReviewUpdate[]) => void;
    harness.read.mockImplementationOnce(() => new Promise(resolve => { finishPublic = resolve; }));
    harness.team.mockResolvedValueOnce([{ ...update, pluginId: 'team-plugin', key: 'org:team' }]);
    render(app());
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('org:team'));
    await act(async () => { finishPublic([update]); });
    expect(screen.getByRole('status').textContent).toBe('approval,org:team');
    let finishTeam!: (value: PluginReviewUpdate[]) => void;
    harness.team.mockImplementationOnce(() => new Promise(resolve => { finishTeam = resolve; }));
    harness.read.mockResolvedValueOnce([{ ...update, key: 'rejection', status: 'rejected' }]);
    fireEvent.click(screen.getByText('refresh'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('rejection,org:team'));
    await act(async () => { finishTeam([]); });
    expect(screen.getByRole('status').textContent).toBe('rejection');
    harness.team.mockRejectedValueOnce(new Error('team offline'));
    harness.read.mockResolvedValueOnce([update]);
    fireEvent.click(screen.getByText('refresh'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('approval'));
  });
  it('does not read team results for a personal account', async () => {
    render(app());
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('approval'));
    expect(harness.team).not.toHaveBeenCalled();
  });
  it('hides previous-account results immediately and ignores its late response', async () => {
    let finish!: (value: PluginReviewUpdate[]) => void;
    harness.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = render(app());
    harness.owner = 'B'; harness.generation++;
    harness.read.mockResolvedValueOnce([{ ...update, key: 'B-result' }]);
    view.rerender(app());
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('B-result'));
    await act(async () => { finish([update]); });
    expect(screen.getByRole('status').textContent).toBe('B-result');
  });
  it('does not read while Main reports the window hidden, and reads once when it is shown again', async () => {
    vi.useFakeTimers();
    harness.membershipKind = 'org';
    render(app());
    await act(async () => {});
    expect(harness.read).toHaveBeenCalledTimes(1);
    expect(harness.team).toHaveBeenCalledTimes(1);
    await act(async () => { harness.windowHidden?.(true); });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(harness.read).toHaveBeenCalledTimes(1);
    expect(harness.team).toHaveBeenCalledTimes(1);
    await act(async () => { harness.windowHidden?.(false); });
    expect(harness.read).toHaveBeenCalledTimes(2);
    expect(harness.team).toHaveBeenCalledTimes(2);
  });
  it('polls while foregrounded and refreshes when returning online without acknowledging a list', async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    render(app());
    await act(async () => {});
    expect(harness.read).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue('hidden');
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(harness.read).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue('visible');
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(harness.read).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(harness.read).toHaveBeenCalledTimes(3);
    expect(harness.mark).not.toHaveBeenCalled();
  });
  it('clears a plugin feedback dot immediately on entry without waiting for per-item reading', async () => {
    const rev1 = '11111111-1111-4111-8111-111111111111';
    const rev2 = '22222222-2222-4222-8222-222222222222';
    const feedback = vi.fn().mockResolvedValue([{ pluginId: 'plugin', id: 'r1', kind: 'review', revision: rev1 }]);
    let finishWrite!: (ok: boolean) => void;
    const writeFeedback = vi.fn().mockImplementation(() => new Promise<boolean>(resolve => { finishWrite = resolve; }));
    Object.assign(window.electronAPI, { pluginMarket: { feedback, writeFeedback } });
    render(app());
    await waitFor(() => expect(screen.getByTestId('feedback').textContent).toBe('plugin:review'));
    fireEvent.click(screen.getByText('enter plugin'));
    expect(screen.getByTestId('feedback').textContent).toBe('');
    expect(writeFeedback).toHaveBeenCalledWith(null, { action: 'read', pluginId: 'plugin', kind: 'review' });
    await act(async () => { finishWrite(true); });
    feedback.mockResolvedValueOnce([{ pluginId: 'plugin', id: 'r2', kind: 'review', revision: rev2 }]);
    fireEvent.click(screen.getByText('refresh'));
    await waitFor(() => expect(screen.getByTestId('feedback').textContent).toBe('plugin:review'));
  });
  it('restores the green dot and invalidates watch stamp if writeFeedback fails', async () => {
    const rev1 = '33333333-3333-4333-8333-333333333333';
    const stamp = 'a'.repeat(64);
    const feedback = vi.fn().mockResolvedValue([{ pluginId: 'plugin', id: 'r1', kind: 'review', revision: rev1, stamp }]);
    const writeFeedback = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(true);
    Object.assign(window.electronAPI, { pluginMarket: { feedback, writeFeedback } });
    render(app());
    await waitFor(() => expect(screen.getByTestId('feedback').textContent).toBe('plugin:review'));
    fireEvent.click(screen.getByText('enter plugin'));
    await waitFor(() => expect(writeFeedback).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('feedback').textContent).toBe('plugin:review'));
    fireEvent.click(screen.getByText('refresh'));
    await waitFor(() => expect(feedback).toHaveBeenLastCalledWith(null, [], { watch: '-' }));
  });
  it('marks feedbackReady after a failed initial inbox request so later polls do not clear post-entry dots', async () => {
    const rev = '44444444-4444-4444-8444-444444444444';
    const feedback = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([{ pluginId: 'plugin', id: 'r1', kind: 'reply', revision: rev }]);
    Object.assign(window.electronAPI, { pluginMarket: { feedback, writeFeedback: vi.fn() } });
    render(app());
    await waitFor(() => expect(screen.getByTestId('feedback-ready').textContent).toBe('true'));
    expect(screen.getByTestId('feedback').textContent).toBe('');
    fireEvent.click(screen.getByText('refresh'));
    await waitFor(() => expect(screen.getByTestId('feedback').textContent).toBe('plugin:reply'));
    expect(screen.getByTestId('feedback-ready').textContent).toBe('true');
  });
  describe('when the feedback inbox keeps failing', () => {
    const setup = async () => {
      vi.useFakeTimers();
      const feedback = vi.fn().mockRejectedValue(new Error('[INTERNAL] Plugin market operation failed'));
      Object.assign(window.electronAPI, { pluginMarket: { feedback, writeFeedback: vi.fn() } });
      const view = render(app());
      await act(async () => {});
      expect(feedback).toHaveBeenCalledTimes(1);
      return { feedback, view };
    };
    const minutes = (count: number) => act(async () => { await vi.advanceTimersByTimeAsync(count * 60_000); });
    const focus = () => act(async () => { window.dispatchEvent(new Event('focus')); });
    it('backs off up to 15 minutes without slowing review result polling', async () => {
      const { feedback } = await setup();
      const requestedAt: number[] = [];
      for (let minute = 1; minute <= 60; minute++) {
        const before = feedback.mock.calls.length;
        await minutes(1);
        if (feedback.mock.calls.length > before) requestedAt.push(minute);
      }
      expect(requestedAt).toEqual([1, 3, 7, 15, 30, 45, 60]);
      expect(harness.read).toHaveBeenCalledTimes(61);
    });
    it('does not let focus, showing the window or an automatic page refresh bypass the backoff', async () => {
      const { feedback } = await setup();
      await minutes(1);
      expect(feedback).toHaveBeenCalledTimes(2);
      await focus();
      await act(async () => { harness.windowHidden?.(true); });
      await act(async () => { harness.windowHidden?.(false); });
      const reads = harness.read.mock.calls.length;
      await act(async () => { fireEvent.click(screen.getByText('page refresh')); });
      expect(harness.read).toHaveBeenCalledTimes(reads + 1);
      expect(feedback).toHaveBeenCalledTimes(2);
    });
    it('retries at once on an explicit refresh and polls every minute again after a success', async () => {
      const { feedback } = await setup();
      await minutes(3);
      expect(feedback).toHaveBeenCalledTimes(3);
      feedback.mockResolvedValue([]);
      await act(async () => { fireEvent.click(screen.getByText('refresh')); });
      expect(feedback).toHaveBeenCalledTimes(4);
      await minutes(2);
      expect(feedback).toHaveBeenCalledTimes(6);
    });
    it.each(['online', 'account switch'])('starts over after %s', async trigger => {
      const { feedback, view } = await setup();
      await minutes(3);
      expect(feedback).toHaveBeenCalledTimes(3);
      await act(async () => {
        if (trigger === 'online') window.dispatchEvent(new Event('online'));
        else { harness.owner = 'B'; harness.generation++; view.rerender(app()); }
      });
      expect(feedback).toHaveBeenCalledTimes(4);
      await minutes(1);
      expect(feedback).toHaveBeenCalledTimes(5);
    });
  });
});
