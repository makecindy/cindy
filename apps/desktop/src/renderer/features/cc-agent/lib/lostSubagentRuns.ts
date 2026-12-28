interface SubagentExecutionLocation {
  deviceLinkDeviceId?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
}

export function unrecordedSubagentsStopped(input: {
  session: SubagentExecutionLocation | null | undefined;
  remoteDeviceId: string | null | undefined;
  recordsComplete: boolean;
  running: boolean;
}): boolean {
  const { session, remoteDeviceId, recordsComplete, running } = input;
  if (!recordsComplete || running || !session || remoteDeviceId) return false;
  return !session.deviceLinkDeviceId && !session.remoteHostId && !session.agentDeviceId;
}
