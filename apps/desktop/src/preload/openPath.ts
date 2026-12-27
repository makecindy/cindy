import type { OpenPathResult, TaskEditor } from '../shared/openPathResult';

export async function invokeOpenPath(
  invoke: (channel: string, target: string, editor?: TaskEditor, intent?: 'system') => Promise<OpenPathResult>,
  target: string,
  editor?: TaskEditor,
  intent?: 'system',
): Promise<OpenPathResult> {
  try {
    if (editor !== undefined) return await invoke('shell:open-path', target, editor);
    if (intent === 'system') return await invoke('shell:open-path', target, undefined, intent);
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
