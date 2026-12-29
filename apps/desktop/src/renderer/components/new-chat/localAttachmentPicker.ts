interface LocalAttachmentPickerContext {
  sessionId?: string;
  runtimeAgentKind?: string | null;
  isPluginEngineSession?: boolean;
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
}

export function canUseLocalAttachmentPicker({
  sessionId,
  runtimeAgentKind,
  isPluginEngineSession,
  remoteHostId,
  deviceLinkDeviceId,
}: LocalAttachmentPickerContext): boolean {
  if (remoteHostId) return false;
  if (deviceLinkDeviceId) return true;
  if (sessionId && !runtimeAgentKind && !isPluginEngineSession) return false;
  return true;
}
