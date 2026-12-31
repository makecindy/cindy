import { attachmentExtension } from './attachmentSafety';
import { posixDrivePathToWin32 } from './pathText';

export interface PluginFileOpener {
  instanceId: string;
  name: string;
}

export const TASK_EDITORS = { vscode: 'VS Code', cursor: 'Cursor' } as const;

export type TaskEditor = keyof typeof TASK_EDITORS;

export type OpenPathMode = TaskEditor | 'preview-original';

const PREVIEW_SOURCE_EXTENSIONS = new Set([
  '.sql', '.psql', '.ts', '.tsx', '.jsx', '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp',
  '.cs', '.java', '.kt', '.json', '.jsonc', '.toml', '.yaml', '.yml', '.css', '.scss', '.vue',
  '.svelte', '.proto', '.graphql',
]);

export function canOpenCodeOriginal(filePath: string): boolean {
  return /^(?:\/(?![\\/])|[a-z]:[\\/])[^:\x00-\x1f]+$/i.test(filePath)
    && PREVIEW_SOURCE_EXTENSIONS.has(attachmentExtension(filePath));
}

export function codeOriginalPath(input: string, platform: string): string | null {
  const filePath = platform === 'win32' ? posixDrivePathToWin32(input) : input;
  return canOpenCodeOriginal(filePath) ? filePath : null;
}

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
