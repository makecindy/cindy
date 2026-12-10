interface LocalAttachmentPickerContext {
  sessionId?: string;
  runtimeAgentKind?: string | null;
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
}

export function canUseLocalAttachmentPicker({
  sessionId,
  runtimeAgentKind,
  remoteHostId,
  deviceLinkDeviceId,
}: LocalAttachmentPickerContext): boolean {
  if (remoteHostId) return false;
  if (deviceLinkDeviceId) return true;
  if (sessionId && !runtimeAgentKind) return false;
  return true;
}
