import type { OpenPathResult, OpenPathMode } from '../shared/openPathResult';

export async function invokeOpenPath(
  invoke: (channel: string, target: string, mode?: OpenPathMode) => Promise<OpenPathResult>,
  target: string,
  mode?: OpenPathMode,
): Promise<OpenPathResult> {
  try {
    if (mode !== undefined) return await invoke('shell:open-path', target, mode);
    return await invoke('shell:open-path', target);
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause);
    const message = error.replace(
      /^Error invoking remote method ['"]shell:open-path['"]: (?:Error: )?/,
      '',
    );
    const lifecycle =
      /^(?:reply was never sent[.!]?|Render frame was disposed(?: before WebFrameMain could be accessed)?[.!]?)$/.test(
        message,
      );
    return lifecycle
      ? { success: false, error, failureKind: 'ipc_lifecycle' }
      : { success: false, error };
  }
}
