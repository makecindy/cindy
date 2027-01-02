export interface PluginCallRow {
  callId: string;
  sessionId: string;
  ghostId: string;
  logicalGhostId: string;
  pluginName: string;
  toolName: string;
  toolUseId: string | null;
  status: string;
  executionId: string | null;
  errorCode: string | null;
  createdAt: number;
  dispatchedAt: number | null;
  acceptedAt: number | null;
  cancelledAt: number | null;
  settledAt: number | null;
  updatedAt: number;
}
