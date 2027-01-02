import { describe, expect, it } from 'vitest';
import {
  isPluginTaskPermissionAllowed, PLUGIN_TASK_PERMISSION_EXCEEDED_REASON,
  pluginTaskCreatePermissionModes, pluginTaskErrorDetails,
} from '../pluginTasks.js';

describe('plugin task create permission modes', () => {
  it.each([
    [undefined, undefined, ['ask']],
    [true, 'ask', ['ask']],
    [true, 'auto', ['ask', 'auto']],
    [true, 'bypassPermissions', ['ask', 'auto', 'bypassPermissions']],
    [undefined, 'plan', []],
    [true, 'acceptEdits', ['ask']],
    [true, 'default', ['ask']],
    [true, 42, ['ask']],
  ] as const)('showTaskPreferences %s with configured mode %s offers %j', (showTaskPreferences, configuredMode, expected) => {
    expect(pluginTaskCreatePermissionModes(showTaskPreferences, configuredMode)).toEqual(expected);
  });

  it('offers every requestable mode when task preferences are hidden regardless of stored settings', () => {
    for (const configuredMode of [undefined, 'ask', 'plan', 'acceptEdits', 'auto', 'bypassPermissions']) {
      expect(pluginTaskCreatePermissionModes(false, configuredMode)).toEqual(['ask', 'auto', 'bypassPermissions']);
    }
  });

  it('matches the shared permission rule for every visible-card ceiling', () => {
    for (const configuredMode of ['ask', 'auto', 'bypassPermissions', 'plan', 'acceptEdits'] as const) {
      const offered = pluginTaskCreatePermissionModes(true, configuredMode);
      for (const mode of ['ask', 'auto', 'bypassPermissions'] as const) {
        expect(offered.includes(mode)).toBe(isPluginTaskPermissionAllowed(mode, configuredMode));
      }
    }
  });

  it('keeps only controlled error details', () => {
    expect(pluginTaskErrorDetails({
      reason: PLUGIN_TASK_PERMISSION_EXCEEDED_REASON, requiredPermissionMode: 'bypassPermissions', message: 'ignored',
    })).toEqual({ reason: PLUGIN_TASK_PERMISSION_EXCEEDED_REASON, requiredPermissionMode: 'bypassPermissions' });
    expect(pluginTaskErrorDetails({ reason: 'PERMISSION_DENIED', requiredPermissionMode: 'acceptEdits' })).toEqual({});
    expect(pluginTaskErrorDetails(null)).toEqual({});
    expect(pluginTaskErrorDetails('PERMISSION_DENIED')).toEqual({});
  });
});
