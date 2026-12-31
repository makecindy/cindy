export async function retrySharedTaskHost(sharedTaskId?: string): Promise<void> {
  try {
    if (window.electronAPI.hostClientMode) return;
    await window.electronAPI.sharedTask.account({ action: 'retry', ...(sharedTaskId ? { sharedTaskId } : {}) });
  } catch { }
}
