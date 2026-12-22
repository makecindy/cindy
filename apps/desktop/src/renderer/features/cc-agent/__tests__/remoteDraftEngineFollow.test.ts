import { beforeEach, describe, expect, it } from 'vitest';
import {
  isRemoteDraftEngineFollowSettled,
  isRemoteDraftEngineManuallySelected,
  markRemoteDraftEngineManuallySelected,
  nextRemoteDraftEngine,
  resetRemoteDraftEngineFollow,
} from '../remoteDraftEngineFollow';

const base = { ownerId: 'owner', selectedAgentKind: undefined, defaultsReady: false } as const;

describe('remote draft engine follows the target computer', () => {
  beforeEach(() => resetRemoteDraftEngineFollow());

  it('switches to the target engine once its defaults arrive, and restores the local engine on return', () => {
    expect(nextRemoteDraftEngine({ ...base, deviceId: 'studio', currentVendor: 'pi' })).toBeNull();
    expect(nextRemoteDraftEngine({
      ...base, deviceId: 'studio', currentVendor: 'pi', defaultsReady: true, selectedAgentKind: 'claude-code',
    })).toBe('cc');
    expect(nextRemoteDraftEngine({
      ...base, deviceId: 'studio', currentVendor: 'cc', defaultsReady: true, selectedAgentKind: 'claude-code',
    })).toBeNull();
    expect(nextRemoteDraftEngine({ ...base, deviceId: null, currentVendor: 'cc' })).toBe('pi');
  });

  it('keeps an engine the user picked before the defaults arrived, but only on that computer', () => {
    nextRemoteDraftEngine({ ...base, deviceId: 'studio', currentVendor: 'pi' });
    expect(nextRemoteDraftEngine({
      ...base, deviceId: 'studio', currentVendor: 'codex', defaultsReady: true, selectedAgentKind: 'claude-code',
    })).toBeNull();
    expect(nextRemoteDraftEngine({ ...base, deviceId: null, currentVendor: 'codex' })).toBe('pi');
  });

  it('restores the local engine after the user changed engines while targeting the remote computer', () => {
    nextRemoteDraftEngine({
      ...base, deviceId: 'studio', currentVendor: 'pi', defaultsReady: true, selectedAgentKind: 'claude-code',
    });
    expect(nextRemoteDraftEngine({ ...base, deviceId: null, currentVendor: 'codex' })).toBe('pi');
  });

  it('keeps the original local engine across remote computers and follows each one', () => {
    nextRemoteDraftEngine({
      ...base, deviceId: 'studio', currentVendor: 'pi', defaultsReady: true, selectedAgentKind: 'claude-code',
    });
    nextRemoteDraftEngine({ ...base, deviceId: 'laptop', currentVendor: 'codex' });
    expect(nextRemoteDraftEngine({
      ...base, deviceId: 'laptop', currentVendor: 'codex', defaultsReady: true, selectedAgentKind: 'claude-code',
    })).toBe('cc');
    expect(nextRemoteDraftEngine({ ...base, deviceId: null, currentVendor: 'cc' })).toBe('pi');
  });

  it('leaves the engine alone for an older target that does not report one', () => {
    expect(nextRemoteDraftEngine({ ...base, deviceId: 'old', currentVendor: 'pi', defaultsReady: true })).toBeNull();
    expect(nextRemoteDraftEngine({ ...base, deviceId: null, currentVendor: 'pi' })).toBeNull();
  });

  it.each(['cc', 'orca'] as const)('restores the exact entry vendor %s after a provisional switch', (entryVendor) => {
    const visit = { ...base, deviceId: 'studio', cachedSelectedAgentKind: 'codex' } as const;
    expect(nextRemoteDraftEngine({ ...visit, currentVendor: entryVendor })).toBe('codex');
    expect(nextRemoteDraftEngine({ ...visit, currentVendor: 'codex' })).toBeNull();
    const confirmation = { ...visit, currentVendor: 'codex', defaultsReady: true } as const;
    expect(nextRemoteDraftEngine(confirmation)).toBe(entryVendor);
    expect(nextRemoteDraftEngine({ ...confirmation, defaultsReady: false })).toBe(entryVendor);
    expect(nextRemoteDraftEngine({ ...confirmation, currentVendor: entryVendor })).toBeNull();
    expect(isRemoteDraftEngineManuallySelected('owner', 'studio')).toBe(false);
  });

  it('cancels a provisional switch when confirmation arrives before the new vendor renders', () => {
    const visit = { ...base, deviceId: 'studio', currentVendor: 'pi', cachedSelectedAgentKind: 'codex' } as const;
    expect(nextRemoteDraftEngine(visit)).toBe('codex');
    expect(nextRemoteDraftEngine({ ...visit, defaultsReady: true })).toBe('pi');
    expect(nextRemoteDraftEngine({ ...visit, currentVendor: 'codex' })).toBe('pi');
    expect(nextRemoteDraftEngine(visit)).toBeNull();
  });

  it('does not undo a user selection of the same vendor as the cached switch', () => {
    const visit = { ...base, deviceId: 'studio', currentVendor: 'pi', cachedSelectedAgentKind: 'codex' } as const;
    expect(nextRemoteDraftEngine(visit)).toBe('codex');
    markRemoteDraftEngineManuallySelected();
    expect(nextRemoteDraftEngine({ ...visit, currentVendor: 'codex', defaultsReady: true })).toBeNull();
  });

  it('provisionally pre-switches using cachedSelectedAgentKind without settling before live confirmation', () => {
    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'pi',
      cachedSelectedAgentKind: 'claude-code',
    })).toBe('cc');
    expect(isRemoteDraftEngineFollowSettled('owner', 'studio')).toBe(false);
    expect(isRemoteDraftEngineManuallySelected('owner', 'studio')).toBe(false);

    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'cc',
      defaultsReady: true,
      selectedAgentKind: 'codex',
      cachedSelectedAgentKind: 'claude-code',
    })).toBe('codex');
    expect(isRemoteDraftEngineFollowSettled('owner', 'studio')).toBe(true);

    expect(nextRemoteDraftEngine({ ...base, deviceId: null, currentVendor: 'codex' })).toBe('pi');
  });

  it('marks manual override when the user changes vendor before live confirmation arrives', () => {
    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'pi',
      cachedSelectedAgentKind: 'claude-code',
    })).toBe('cc');
    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'codex',
      cachedSelectedAgentKind: 'claude-code',
    })).toBeNull();
    expect(isRemoteDraftEngineManuallySelected('owner', 'studio')).toBe(true);
    expect(isRemoteDraftEngineFollowSettled('owner', 'studio')).toBe(true);
  });

  it('does not misclassify a duplicate pre-commit render as manual override, while catching a real manual return to entry vendor', () => {
    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'pi',
      cachedSelectedAgentKind: 'claude-code',
    })).toBe('cc');
    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'pi',
      cachedSelectedAgentKind: 'claude-code',
    })).toBe('cc');
    expect(isRemoteDraftEngineManuallySelected('owner', 'studio')).toBe(false);

    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'cc',
      cachedSelectedAgentKind: 'claude-code',
    })).toBeNull();
    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'pi',
      cachedSelectedAgentKind: 'claude-code',
    })).toBeNull();
    expect(isRemoteDraftEngineManuallySelected('owner', 'studio')).toBe(true);
    expect(isRemoteDraftEngineFollowSettled('owner', 'studio')).toBe(true);
  });
});
