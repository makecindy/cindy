import { describe, expect, it } from 'vitest';

import {
  shouldShowInputMonitoringBadge,
  type InputMonitoringBadgeVisibilityInput,
} from '../inputMonitoringBadge.js';

function input(
  overrides: Partial<InputMonitoringBadgeVisibilityInput> = {},
): InputMonitoringBadgeVisibilityInput {
  return {
    supportsGlobalShortcut: true,
    shortcutNeedsPermission: false,
    fnRecordingBlocked: false,
    permissionStatus: 'denied',
    ...overrides,
  };
}

describe('shouldShowInputMonitoringBadge', () => {
  it('hides the badge when the platform does not support global shortcuts', () => {
    expect(shouldShowInputMonitoringBadge(input({
      supportsGlobalShortcut: false,
      shortcutNeedsPermission: true,
    }))).toBe(false);
  });

  it('hides the badge where the permission does not apply', () => {
    expect(shouldShowInputMonitoringBadge(input({
      shortcutNeedsPermission: true,
      fnRecordingBlocked: true,
      permissionStatus: 'not-required',
    }))).toBe(false);
  });

  it('shows the badge when the saved shortcut needs the native listener', () => {
    expect(shouldShowInputMonitoringBadge(input({ shortcutNeedsPermission: true }))).toBe(true);
  });

  it('shows the badge while Fn recording is permission-blocked, even if the saved shortcut needs no permission', () => {
    expect(shouldShowInputMonitoringBadge(input({
      shortcutNeedsPermission: false,
      fnRecordingBlocked: true,
    }))).toBe(true);
  });

  it('keeps the badge visible after the permission is granted so the state stays readable', () => {
    expect(shouldShowInputMonitoringBadge(input({
      shortcutNeedsPermission: true,
      permissionStatus: 'granted',
    }))).toBe(true);
  });

  it('hides the badge when nothing needs the permission', () => {
    expect(shouldShowInputMonitoringBadge(input())).toBe(false);
  });
});
