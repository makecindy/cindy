// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionModelPreference, SessionPreferencePush } from '../../shared/sessionModelPreference';
import { setDataOwnerGeneration } from '../contexts/dataOwnerGeneration';
import { getProviderModelFast, setProviderModelMemoryOwner } from '../state/providerModelMemory';
import { listenForSessionModelPreferences } from '../state/sessionModelPreference';

afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); setProviderModelMemoryOwner(null); });

it('acknowledges only the prepared current edit after persistent storage succeeds', () => {
  let deliver!: (message: SessionPreferencePush) => void;
  const reply = vi.fn();
  listenForSessionModelPreferences({ onMakerSessionPrefApply(cb) { deliver = cb; return () => {}; },
    syncSessionModelPref: reply });
  const pref: SessionModelPreference = { sessionId: 'task', agent: 'pi', providerId: 'p', model: 'model', fast: 'ultrafast' };
  const receipt = { owner: { dataOwnerId: 'a', ownerGeneration: 1 }, sequence: 1, ticket: 'one', expiresAt: Date.now() + 60_000 };
  const push = (phase: 'prepare' | 'apply', stamp = receipt) => deliver({ ...pref, receipt: stamp, phase });
  setDataOwnerGeneration('a', 1);
  setProviderModelMemoryOwner('a');
  push('prepare');
  expect(reply).toHaveBeenLastCalledWith(receipt, 'ready');
  expect(getProviderModelFast('pi', 'p', 'model')).toBeUndefined();
  const second = { ...receipt, sequence: 2, ticket: 'two' };
  push('prepare', second);
  push('apply');
  expect(reply).toHaveBeenLastCalledWith(receipt, 'failed');
  push('apply', second);
  expect(reply).toHaveBeenLastCalledWith(second, 'saved');
  expect(getProviderModelFast('pi', 'p', 'model')).toBe('ultrafast');

  const third = { ...second, sequence: 3, ticket: 'three' };
  push('prepare', third);
  setDataOwnerGeneration('a', 3);
  push('apply', third);
  expect(reply).toHaveBeenLastCalledWith(third, 'failed');
  const fourth = { ...third, owner: { ...third.owner, ownerGeneration: 3 }, sequence: 4, ticket: 'four' };
  push('prepare', fourth);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('quota'); });
  push('apply', fourth);
  expect(reply).toHaveBeenLastCalledWith(fourth, 'failed');
});
