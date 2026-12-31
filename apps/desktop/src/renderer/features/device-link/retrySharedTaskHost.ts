export async function retrySharedTaskHost(sharedTaskId?: string): Promise<void> {
  if (window.electronAPI.hostClientMode) return;
  try {
    await window.electronAPI.sharedTask.account({ action: 'retry', ...(sharedTaskId ? { sharedTaskId } : {}) });
  } catch { }
}
