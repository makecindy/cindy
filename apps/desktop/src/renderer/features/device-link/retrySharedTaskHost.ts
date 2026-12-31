export async function retrySharedTaskHost(sharedTaskId?: string): Promise<void> {
  try {
    await window.electronAPI.sharedTask.account({ action: 'retry', ...(sharedTaskId ? { sharedTaskId } : {}) });
  } catch { }
}
