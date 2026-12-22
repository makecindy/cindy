import { isCindyApp, isMobilePlatform } from '@cindy/maker-shared/device-list';

export function canBeControlledPlatform(platform: string | null, app?: string): boolean {
  return isCindyApp(app) && !isMobilePlatform(platform);
}

export function controlToggleState(
  device: { remoteControlEnabled: boolean; controlEnabled: boolean },
): { checked: boolean; reason: 'peer-off' | null } {
  return {
    checked: device.controlEnabled,
    reason: device.remoteControlEnabled ? null : 'peer-off',
  };
}

export function inboundToggleState(
  masterEnabled: boolean,
  isRevokedController: boolean,
): { checked: boolean; disabled: boolean } {
  return { checked: !isRevokedController, disabled: !masterEnabled };
}

export function resolveActiveConnectionIssue<T extends { kind: string }>(
  linkStatus: 'stopped' | 'connecting' | 'online',
  issue: T | null,
): T | null {
  if (!issue) return null;
  if (issue.kind === 'unstable' || issue.kind === 'agent-net-relay-down') return issue;
  return linkStatus === 'online' ? null : issue;
}
