export function normalizeDeviceLinkSetModelWireArgs(
  isDeviceLink: boolean,
  controllerSupportsExplicitProviderNull: boolean,
  providerId: unknown,
  expectedAgentSwitchRevision: unknown,
  selection: unknown,
): {
  providerId: unknown;
  expectedAgentSwitchRevision: unknown;
  selection: unknown;
} {
  if (!isDeviceLink) {
    return { providerId, expectedAgentSwitchRevision, selection };
  }
  return {
    providerId:
      providerId === null && !controllerSupportsExplicitProviderNull
        ? undefined
        : providerId,
    expectedAgentSwitchRevision:
      expectedAgentSwitchRevision === null ? undefined : expectedAgentSwitchRevision,
    selection: selection === null ? undefined : selection,
  };
}
