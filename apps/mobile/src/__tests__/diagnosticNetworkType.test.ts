import { afterEach, expect, it, vi } from 'vitest';
import { diagnosticNetworkType } from '@/device-link/diagnosticNetworkType';

const networkInterfaceType = vi.fn<() => string | null>();
afterEach(() => { networkInterfaceType.mockReset(); });

it.each(['WIFI', 'CELLULAR', 'ETHERNET'])('reports a single known native interface for an unknown online path: %s', type => {
  networkInterfaceType.mockReturnValue(type);
  const state = { type: 'UNKNOWN', isConnected: true };
  expect(diagnosticNetworkType(state, networkInterfaceType)).toBe(type);
  expect(state.type).toBe('UNKNOWN');
});

it('ignores unavailable, unsupported and ambiguous native results', () => {
  const state = { type: 'UNKNOWN', isConnected: true, isInternetReachable: true };
  networkInterfaceType.mockReturnValueOnce(null).mockReturnValueOnce('other').mockImplementationOnce(() => { throw Error('unavailable'); });
  for (let i = 0; i < 3; i++) expect(diagnosticNetworkType(state, networkInterfaceType)).toBe('UNKNOWN');
});

it('never overrides a known type or an offline notification', () => {
  for (const state of [
    { type: 'CELLULAR', isConnected: true }, { type: 'NONE' }, { type: 'UNKNOWN', isConnected: false },
    { type: 'UNKNOWN', isConnected: true, isInternetReachable: false }, { type: 'UNKNOWN' },
  ]) expect(diagnosticNetworkType(state, networkInterfaceType)).toBe(state.type);
  expect(networkInterfaceType).not.toHaveBeenCalled();
});
