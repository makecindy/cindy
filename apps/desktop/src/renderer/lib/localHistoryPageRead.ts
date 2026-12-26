const LOCAL_OLDER_PAGE_TIMEOUT_MS = 120_000;

export class LocalHistoryPageRead {
  private interruptedCursor: string | undefined;
  private readonly pending = new Set<() => void>();

  needsRetry(before: string | null): boolean {
    return before != null && this.interruptedCursor === before;
  }

  deactivate(): void {
    for (const cancel of this.pending) cancel();
  }

  async read<T>(before: string, invoke: (retry: boolean) => Promise<T>): Promise<T> {
    const interrupted = Promise.withResolvers<never>();
    const stop = (reason: string) => {
      this.interruptedCursor = before;
      interrupted.reject(new Error(reason));
    };
    const cancel = () => stop('[CANCELLED] History view left');
    const timer = setTimeout(() => stop('[INVOKE_TIMEOUT] Older history page'), LOCAL_OLDER_PAGE_TIMEOUT_MS);
    this.pending.add(cancel);
    const retry = this.needsRetry(before);
    if (retry) this.interruptedCursor = undefined;
    try {
      return await Promise.race([invoke(retry), interrupted.promise]);
    } finally {
      clearTimeout(timer);
      this.pending.delete(cancel);
    }
  }
}
