/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TeamPublishResults } from '../../features/plugin/team/TeamPublishResults';
import { TeamPublishProgressProvider, useTeamPublishProgress } from '../TeamPublishProgressContext';

const i18n = vi.hoisted(() => ({ t: (key: string, args?: Record<string, unknown>) => `${key} ${args?.name ?? ''}`.trim() }));
vi.mock('react-i18next', () => ({ useTranslation: () => i18n }));
const toasts = vi.hoisted(() => ({
  loading: vi.fn(() => 'toast-1'), update: vi.fn(), success: vi.fn(), error: vi.fn(), dismiss: vi.fn(),
}));
vi.mock('@/lib/toast', () => ({ toast: toasts }));
const auth = vi.hoisted(() => ({ owner: 'A', membershipKind: 'org' }));
vi.mock('../AuthContext', () => ({ useAuth: () => ({
  dataOwnerId: auth.owner, dataOwnerGeneration: 1, user: { id: auth.owner, membershipKind: auth.membershipKind }, mode: 'cloud',
}) }));

const copy = 'settings.ghosts.publish.progress';
let push: ((progress: unknown) => void) | null = null;

function StartPage({ transferId, name }: { transferId: string; name: string }) {
  const { track } = useTeamPublishProgress();
  useEffect(() => { track(transferId, name); }, [track, transferId, name]);
  return null;
}
function app(page: 'start' | 'results' | 'other', transferId = 't1', name = 'Meeting Notes') {
  return <TeamPublishProgressProvider>
    {page === 'start' ? <StartPage transferId={transferId} name={name} /> : page === 'results' ? <TeamPublishResults /> : <p>chat</p>}
  </TeamPublishProgressProvider>;
}
const shown = () => screen.queryAllByRole('status').map((item) => item.textContent);

beforeEach(() => {
  auth.owner = 'A'; auth.membershipKind = 'org';
  Object.values(toasts).forEach((mock) => mock.mockClear());
  Object.assign(window, {
    electronAPI: {
      pluginPublisher: {
        onProgress: (callback: (progress: unknown) => void) => { push = callback; return () => { push = null; }; },
        status: vi.fn(async () => ({ progress: null })),
      },
    },
  });
});
afterEach(cleanup);

describe('TeamPublishProgressProvider', () => {
  it.each([
    ['PUBLISH_AUDIENCE_CHANGED', 'audienceChanged'],
    ['PUBLISH_AUDIENCE_CHANGED_VERSION_USED', 'audienceChangedVersionUsed'],
  ])('explains the next step for a visibility conflict reported as %s', (code, key) => {
    render(app('start'));
    act(() => push?.({ transferId: 't1', stage: 'failed', errorCode: code }));
    expect(toasts.error).toHaveBeenCalledWith(`${copy}.${key} Meeting Notes`);
  });

  it('shows progress, then the refusal the user needs to act on', () => {
    render(app('start'));
    act(() => push?.({ transferId: 't1', stage: 'uploading', bytesSent: 5, totalBytes: 10 }));
    expect(toasts.loading).toHaveBeenCalledWith(`${copy}.uploading Meeting Notes`);
    act(() => push?.({ transferId: 'other', stage: 'failed', errorCode: 'INTERNAL' }));
    expect(toasts.error).not.toHaveBeenCalled();
    act(() => push?.({ transferId: 't1', stage: 'failed', errorCode: 'PUBLISH_VERSION_EXISTS' }));
    expect(toasts.dismiss).toHaveBeenCalledWith('toast-1');
    expect(toasts.error).toHaveBeenCalledWith(`${copy}.versionExists Meeting Notes`);
  });

  it('reports a publish the server does not allow as not allowed, not as a retryable failure', () => {
    render(app('start'));
    act(() => push?.({ transferId: 't1', stage: 'failed', errorCode: 'PLUGIN_ARCHIVED' }));
    expect(toasts.error).toHaveBeenCalledWith(`${copy}.notAllowed Meeting Notes`);
  });

  it('keeps following after the page is left and lists in-progress and finished results on return', async () => {
    const view = render(app('start'));
    act(() => push?.({ transferId: 't1', stage: 'hashing' }));
    view.rerender(app('other'));
    view.rerender(app('results'));
    expect(shown()).toEqual([`${copy}.publishing Meeting Notes`]);
    expect(screen.getByTestId('team-publish-spinner').className).toContain('animate-spinner');
    expect(document.querySelector('.animate-spin')).toBeNull();
    view.rerender(app('other'));
    act(() => push?.({ transferId: 't1', stage: 'succeeded', reviewStatus: 'pending', version: '1.0.0' }));
    expect(toasts.success).toHaveBeenCalledWith(`${copy}.submitted Meeting Notes`);
    view.rerender(app('results'));
    expect(shown()).toEqual([`${copy}.submitted Meeting Notes`]);
    expect(screen.queryByTestId('team-publish-spinner')).toBeNull();
    const dismiss = screen.getByRole('button', { name: `${copy}.dismiss` });
    fireEvent.focus(dismiss);
    expect((await screen.findByRole('tooltip')).textContent).toBe(`${copy}.dismiss`);
    fireEvent.click(dismiss);
    expect(shown()).toEqual([]);
  });

  it('stays silent when the user cancels and forgets transfers after an account switch', () => {
    const view = render(app('start'));
    act(() => push?.({ transferId: 't1', stage: 'failed', errorCode: 'CONFIRM_UNAVAILABLE' }));
    view.rerender(app('start', 't2', 'Ticket Router'));
    act(() => push?.({ transferId: 't2', stage: 'hashing' }));
    auth.owner = 'B';
    view.rerender(app('results'));
    act(() => push?.({ transferId: 't2', stage: 'succeeded', reviewStatus: 'pending', version: '1.0.0' }));
    expect(toasts.error).not.toHaveBeenCalled();
    expect(toasts.success).not.toHaveBeenCalled();
    expect(shown()).toEqual([]);
  });

  it('counts successful team publishes started anywhere, once per transfer', () => {
    function Signal() {
      return <output>{useTeamPublishProgress().publishedSignal}</output>;
    }
    render(<TeamPublishProgressProvider><Signal /></TeamPublishProgressProvider>);
    expect(screen.getByRole('status').textContent).toBe('0');
    act(() => push?.({ transferId: 'chat-1', stage: 'uploading', bytesSent: 1, totalBytes: 2 }));
    expect(screen.getByRole('status').textContent).toBe('0');
    act(() => push?.({ transferId: 'chat-1', stage: 'succeeded', reviewStatus: 'pending', version: '0.1.0' }));
    act(() => push?.({ transferId: 'chat-1', stage: 'succeeded', reviewStatus: 'pending', version: '0.1.0' }));
    expect(screen.getByRole('status').textContent).toBe('1');
    expect(toasts.success).not.toHaveBeenCalled();
  });
});
