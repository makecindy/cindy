import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';

import { getNextPermissionMode, getPermissionModeLabel } from '../lib/permissionModeCycle';
import type { PermissionModeDescriptor } from '../hooks/useAgentCapabilities';

function descriptors(ids: string[]): PermissionModeDescriptor[] {
  return ids.map((id) => ({ id, displayName: id }));
}

const CC_MODES = descriptors(['ask', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']);

describe('getNextPermissionMode', () => {
  it('cycles through the full capabilities list in order', () => {
    expect(getNextPermissionMode('ask', CC_MODES)).toBe('acceptEdits');
    expect(getNextPermissionMode('acceptEdits', CC_MODES)).toBe('plan');
    expect(getNextPermissionMode('plan', CC_MODES)).toBe('auto');
    expect(getNextPermissionMode('auto', CC_MODES)).toBe('bypassPermissions');
  });

  it('wraps around from the last mode to the first', () => {
    expect(getNextPermissionMode('bypassPermissions', CC_MODES)).toBe('ask');
  });

  it('falls back to the first option when current mode is not in the list', () => {
    expect(getNextPermissionMode('someUnknownMode', CC_MODES)).toBe('ask');
  });

  it('returns null when there are fewer than two options (key not consumed)', () => {
    expect(getNextPermissionMode('ask', descriptors(['ask']))).toBeNull();
    expect(getNextPermissionMode('ask', [])).toBeNull();
  });

  it('cycles a two-mode list back and forth', () => {
    const two = descriptors(['acceptEdits', 'plan']);
    expect(getNextPermissionMode('acceptEdits', two)).toBe('plan');
    expect(getNextPermissionMode('plan', two)).toBe('acceptEdits');
  });

  it('recognizes ask and default as equivalent when advancing to the next mode', () => {
    const agyModes = descriptors(['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions']);
    expect(getNextPermissionMode('ask', agyModes)).toBe('acceptEdits');
    expect(getNextPermissionMode('default', CC_MODES)).toBe('acceptEdits');
  });
});

describe('getPermissionModeLabel', () => {
  const fakeT = ((key: string, opts?: { defaultValue?: string }) => {
    const translations: Record<string, string> = {
      'newChat.permissionSelector.modes.claude-code.ask.label': 'Ask',
      'newChat.permissionSelector.modes.claude-code.auto.label': 'Auto',
      'newChat.permissionSelector.modes.acp.default.label': 'Default',
    };
    return translations[key] ?? opts?.defaultValue ?? key;
  }) as unknown as TFunction;

  it('resolves localized labels for exact and aliased permission modes', () => {
    const ccOptions: PermissionModeDescriptor[] = [
      { id: 'ask', displayName: 'Ask fallback' },
      { id: 'auto', displayName: 'Auto fallback' },
    ];
    const acpOptions: PermissionModeDescriptor[] = [
      { id: 'default', displayName: 'Default fallback' },
      { id: 'bypassPermissions', displayName: 'Full access fallback' },
    ];

    expect(getPermissionModeLabel(fakeT, 'auto', ccOptions, 'claude-code')).toBe('Auto');
    expect(getPermissionModeLabel(fakeT, 'default', ccOptions, 'claude-code')).toBe('Ask');
    expect(getPermissionModeLabel(fakeT, 'ask', acpOptions, 'acp')).toBe('Default');
  });

  it('falls back to descriptor displayName and then raw mode id when untranslated', () => {
    const acpOptions: PermissionModeDescriptor[] = [
      { id: 'bypassPermissions', displayName: 'Full access fallback' },
    ];

    expect(getPermissionModeLabel(fakeT, 'bypassPermissions', acpOptions, 'acp')).toBe('Full access fallback');
    expect(getPermissionModeLabel(fakeT, 'customMode', acpOptions, 'acp')).toBe('customMode');
  });
});
