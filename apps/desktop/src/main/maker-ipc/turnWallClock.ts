export class ProductTurnWallClockTracker {
  private readonly startedAtBySession = new Map<string, number>();
  private readonly continuationPendingBySession = new Set<string>();

  preserveForContinuation(sessionId: string): void {
    if (this.startedAtBySession.has(sessionId)) {
      this.continuationPendingBySession.add(sessionId);
    }
  }

  cancelPendingContinuation(sessionId: string): void {
    this.continuationPendingBySession.delete(sessionId);
  }

  start(sessionId: string, startedAt = Date.now()): boolean {
    if (!Number.isFinite(startedAt)) {
      this.clear(sessionId);
      return false;
    }
    if (
      this.continuationPendingBySession.delete(sessionId) &&
      this.startedAtBySession.has(sessionId)
    ) {
      return false;
    }
    this.startedAtBySession.set(sessionId, startedAt);
    return true;
  }

  finish(sessionId: string, completedAt = Date.now()): number | undefined {
    const startedAt = this.startedAtBySession.get(sessionId);
    this.clear(sessionId);
    if (startedAt === undefined || !Number.isFinite(completedAt)) return undefined;
    const durationMs = completedAt - startedAt;
    return durationMs > 0 && Number.isFinite(durationMs) ? durationMs : undefined;
  }

  clear(sessionId: string): void {
    this.startedAtBySession.delete(sessionId);
    this.continuationPendingBySession.delete(sessionId);
  }
}

export class ProductTurnUsageTargetTracker {
  private readonly clientIdBySession = new Map<string, string>();

  remember(sessionId: string, clientId: string | null | undefined): void {
    if (clientId) this.clientIdBySession.set(sessionId, clientId);
  }

  finish(sessionId: string, currentClientId: string | null | undefined): string | undefined {
    const rememberedClientId = this.clientIdBySession.get(sessionId);
    this.clientIdBySession.delete(sessionId);
    return currentClientId || rememberedClientId;
  }

  clear(sessionId: string): void {
    this.clientIdBySession.delete(sessionId);
  }
}
