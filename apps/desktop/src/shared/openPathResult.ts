export interface PluginFileOpener {
  instanceId: string;
  name: string;
}

export const TASK_EDITORS = { vscode: 'VS Code', cursor: 'Cursor' } as const;

export type TaskEditor = keyof typeof TASK_EDITORS;

export function isTaskEditor(value: unknown): value is TaskEditor {
  return typeof value === 'string' && Object.hasOwn(TASK_EDITORS, value);
}

export interface OpenPathResult {
  success: boolean;
  error?: string;
  revealed?: true;
  failureKind?: 'ipc_lifecycle';
}

export function shouldShowOpenPathError(result: OpenPathResult): boolean {
  return !result.success && result.failureKind !== 'ipc_lifecycle';
}
