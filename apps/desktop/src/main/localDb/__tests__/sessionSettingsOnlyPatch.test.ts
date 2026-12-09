import { describe, expect, it } from 'vitest';

import { isSessionSettingsOnlyPatch } from '../sessionSettingsOnlyPatch';

describe('isSessionSettingsOnlyPatch', () => {
  it.each([
    ['model', 'gpt-5'],
    ['effort', 'high'],
    ['permissionMode', 'default'],
    ['fastMode', true],
    ['planModeEnabled', true],
    ['providerId', 'xd'],
    ['contextWindowBudget', 200_000],
    ['orcaRole', 'worker'],
    ['extraDirs', ['/work/a']],
    ['writableDirs', ['/work/b']],
    ['pinnedAt', '2026-11-17T00:00:00.000Z'],
    ['notificationsMuted', true],
    ['workingDir', '/work/project'],
    ['workspaceKind', 'project'],
    ['title', 'Renamed'],
  ])('a %s-only patch leaves updatedAt alone', (field, value) => {
    expect(isSessionSettingsOnlyPatch({ [field]: value })).toBe(true);
  });

  it.each([
    ['status', 'archived'],
    ['clearedAt', '2026-11-17T00:00:00.000Z'],
    ['sdkSessionId', 'sdk-1'],
  ])('a %s patch moves updatedAt', (field, value) => {
    expect(isSessionSettingsOnlyPatch({ [field]: value })).toBe(false);
  });

  it('a patch mixing a setting with activity moves updatedAt', () => {
    expect(isSessionSettingsOnlyPatch({ title: 'Renamed', status: 'archived' })).toBe(false);
  });
});
