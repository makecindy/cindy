// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { useModelAccessStatus } from '../useModelAccessStatus';
import { __testing, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

function Probe() {
  const status = useModelAccessStatus();
  return <span data-testid="state">{status.state}:{status.endpoint ?? ''}</span>;
}

beforeEach(() => { __testing.reset(); });
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'electronAPI');
});

it('rebuilds the status store and requeries the new owner without remounting', async () => {
  const getStatus = vi.fn()
    .mockResolvedValueOnce({ state: 'ready', source: null, endpoint: 'owner-a', accountTier: null })
    .mockResolvedValueOnce({ state: 'ready', source: null, endpoint: 'owner-b', accountTier: null });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    modelAccess: { getStatus, onStatusChange: () => () => {} },
  } });
  setDataOwnerGeneration('owner-a', 1);
  render(<Probe />);
  await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('ready:owner-a'));

  act(() => setDataOwnerGeneration('owner-b', 2));
  await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('ready:owner-b'));
  expect(getStatus).toHaveBeenCalledTimes(2);
});
