export interface SessionReference {
  sessionId: string;
  state: 'available' | 'deleted' | 'missing';
  status?: 'active' | 'archived' | 'deleted';
  title?: string;
  agentKind?: 'cc' | 'codex' | 'pi';
  agentDeviceId?: string | null;
}
