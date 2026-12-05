/** One owner/generation at a time; only successful work gets a short completion TTL. */
export class PreparationCache {
  private pending: { key: string; promise: Promise<boolean> } | null = null;
  private completed: { key: string; until: number } | null = null;

  constructor(private readonly ttlMs: number, private readonly now = Date.now) {}

  /**
   * Resolves with whether the preparation was clean (no warnings). A cached
   * completion is only kept when it was clean, so a hit always reports true.
   * A preparation may also return the verified final key it reconciled to.
   */
  async ensure(key: string, prepare: () => Promise<boolean | string>): Promise<boolean> {
    while (this.pending) {
      const pending = this.pending;
      if (pending.key === key) return pending.promise;
      await pending.promise.catch(() => undefined);
    }
    if (this.completed?.key === key && this.now() < this.completed.until) return true;
    this.completed = null;
    const promise = Promise.resolve().then(prepare).then((success) => {
      // A preparation that reconciles its own inputs can return the verified final key.
      const verifiedKey = typeof success === 'string' ? success : success ? key : null;
      if (verifiedKey !== null && this.ttlMs > 0) {
        this.completed = { key: verifiedKey, until: this.now() + this.ttlMs };
      }
      return verifiedKey !== null;
    }).finally(() => { this.pending = null; });
    this.pending = { key, promise };
    return promise;
  }
}
