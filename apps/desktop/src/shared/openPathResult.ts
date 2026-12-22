export interface PluginFileOpener {
  instanceId: string;
  name: string;
}

export interface OpenPathResult {
  success: boolean;
  error?: string;
  failureKind?: 'ipc_lifecycle';
}

export function shouldShowOpenPathError(result: OpenPathResult): boolean {
  return !result.success && result.failureKind !== 'ipc_lifecycle';
}
