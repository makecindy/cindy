import {
  hasWorkingBackgroundCommand,
  noteClaudeSessionBackgroundCommandWork,
} from './claude-session-background-activity.js';

export interface BackgroundCommandWorkSession {
  readonly id: string;
  readonly remoteHostId?: string | null;
  readonly agentDeviceId?: string | null;
  listBackgroundTasks?: () => ReadonlyArray<{
    taskType?: string;
    backgroundCommandKind?: 'work' | 'service';
  }>;
}

export function syncBackgroundCommandWork(session: BackgroundCommandWorkSession): void {
  if (session.remoteHostId || session.agentDeviceId) return;
  if (typeof session.listBackgroundTasks !== 'function') return;
  try {
    noteClaudeSessionBackgroundCommandWork(
      session.id,
      hasWorkingBackgroundCommand(session.listBackgroundTasks()),
    );
  } catch {
  }
}
