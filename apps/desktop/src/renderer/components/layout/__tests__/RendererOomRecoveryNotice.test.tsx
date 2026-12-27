// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createHashRouter, MemoryRouter, RouterProvider, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RendererOomRecoveryNotice } from '../RendererOomRecoveryNotice';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

describe('RendererOomRecoveryNotice', () => {
  let emit: ((payload: { reason: 'oom'; route?: string }) => void) | undefined;

  beforeEach(() => {
    emit = undefined;
    window.history.replaceState({ idx: 7, key: 'router-key', usr: { source: 'test' } }, '', '/');
    window.electronAPI = {
      onMainRendererOomRecovery: (callback: (payload: { reason: 'oom'; route?: string }) => void) => {
        emit = callback;
        return () => {};
      },
    } as unknown as typeof window.electronAPI;
  });

  it('shows recovery state, returns to the original route, and can be dismissed', () => {
    render(
      <MemoryRouter initialEntries={['/cc-agent/new']}>
        <RendererOomRecoveryNotice />
        <LocationProbe />
      </MemoryRouter>,
    );
    act(() => emit?.({ reason: 'oom', route: '/cc-agent/original' }));
    expect(screen.getByRole('status').textContent).toContain('rendererOomRecovery.message');
    fireEvent.click(screen.getByRole('button', { name: 'rendererOomRecovery.return' }));
    expect(screen.getByTestId('location').textContent).toContain('/cc-agent/original');
    expect(window.history.state).toEqual({ idx: 7, key: 'router-key', usr: { source: 'test' } });
    expect(screen.queryByRole('status')).toBeNull();

    act(() => emit?.({ reason: 'oom' }));
    fireEvent.click(screen.getByRole('button', { name: 'rendererOomRecovery.close' }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('clears recovery query parameters when dismissed while preserving history state', () => {
    const state = { idx: 7, key: 'router-key', usr: { source: 'test' } };
    window.history.replaceState(state, '', '/cc-agent/new?oomRecovery=1&oomRoute=%2Foriginal&keep=1#view');
    render(
      <MemoryRouter initialEntries={['/cc-agent/new']}>
        <RendererOomRecoveryNotice />
      </MemoryRouter>,
    );
    act(() => emit?.({ reason: 'oom', route: '/original' }));
    fireEvent.click(screen.getByRole('button', { name: 'rendererOomRecovery.close' }));
    expect(window.location.pathname).toBe('/cc-agent/new');
    expect(window.location.search).toBe('?keep=1');
    expect(window.location.hash).toBe('#view');
    expect(window.history.state).toEqual(state);
  });

  it.each(['return', 'close'])('does not replay recovery after %s and going back', async (action) => {
    window.history.replaceState(null, '', '/?oomRecovery=1&oomRoute=%2Fcc-agent%2Foriginal&keep=1#/cc-agent/new');
    const router = createHashRouter([{
      path: '*',
      element: <RendererOomRecoveryNotice />,
    }]);
    const view = render(<RouterProvider router={router} />);
    if (action === 'close') {
      await act(async () => { await router.navigate('/cc-agent/other'); });
    }
    fireEvent.click(screen.getByRole('button', { name: `rendererOomRecovery.${action}` }));
    expect(window.location.hash).toBe(action === 'return' ? '#/cc-agent/original' : '#/cc-agent/other');
    expect(window.location.search).toBe('?keep=1');
    await act(async () => {
      const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
      await router.navigate(-1);
      await popped;
    });
    expect(window.location.hash).toBe('#/cc-agent/new');
    view.unmount();
    router.dispose();
    render(<MemoryRouter><RendererOomRecoveryNotice /></MemoryRouter>);
    expect(screen.queryByRole('status')).toBeNull();
    expect(window.location.search).toBe('?keep=1');
  });

  it('keeps a dismissed URL notice closed when the load notification arrives later', () => {
    window.history.replaceState(null, '', '/?oomRecovery=1&oomRoute=%2Fcc-agent%2Foriginal#/cc-agent/new');
    render(<MemoryRouter><RendererOomRecoveryNotice /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'rendererOomRecovery.close' }));
    act(() => emit?.({ reason: 'oom', route: '/cc-agent/original' }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('separates message and action controls into dedicated layout containers for narrow-window wrapping', () => {
    render(
      <MemoryRouter initialEntries={['/cc-agent/new']}>
        <RendererOomRecoveryNotice />
      </MemoryRouter>,
    );
    act(() => emit?.({ reason: 'oom', route: '/cc-agent/original' }));
    const notice = screen.getByRole('status');
    const message = notice.querySelector('.renderer-oom-recovery-notice__message');
    const actions = notice.querySelector('.renderer-oom-recovery-notice__actions');
    expect(message).not.toBeNull();
    expect(actions).not.toBeNull();
    expect(actions?.contains(screen.getByRole('button', { name: 'rendererOomRecovery.return' }))).toBe(true);
    expect(actions?.contains(screen.getByRole('button', { name: 'rendererOomRecovery.close' }))).toBe(true);
  });
});
