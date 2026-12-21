interface Selection {
  file: File;
  expires: number;
}

export function createAttachmentSelection(getPath: (file: File) => string, now = Date.now) {
  const choices = new Map<string, Selection>();
  let epoch = 0;

  function remember(file: File) {
    const path = getPath(file);
    if (!path || /^(?:\\\\|\/\/)/.test(path)) return path;
    choices.delete(path);
    if (choices.size >= 256) choices.delete(choices.keys().next().value!);
    choices.set(path, { file, expires: now() + 300_000 });
    return path;
  }

  async function consume(path: string, name: string, sessionId?: string) {
    const selection = choices.get(path);
    if (!selection || selection.expires <= now() || !name || name !== selection.file.name ||
        selection.file.size > 100 * 1024 * 1024) {
      throw new Error('[PERMISSION_DENIED] Original file selection required');
    }
    choices.delete(path);
    const generation = epoch;
    const buffer = new Uint8Array(await selection.file.arrayBuffer());
    if (generation !== epoch || selection.expires <= now() || selection.file.size !== buffer.byteLength ||
        getPath(selection.file) !== path) throw new Error('[PRECONDITION_FAILED] File selection changed');
    return { selectedPath: path, name, buffer, sessionId };
  }

  return { remember, consume, clear() { choices.clear(); epoch++; } };
}
