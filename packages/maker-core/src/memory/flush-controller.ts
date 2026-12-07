import type { Logger } from '../interfaces/logger.js';

export const DEFAULT_FLUSH_THRESHOLDS: readonly number[] = [0.7, 0.85, 0.92];

export interface MemoryFlushControllerDeps {
  logger: Logger;
  workdir: string;
  agentKind: string;
  thresholds?: readonly number[];
}

export class MemoryFlushController {
  private readonly thresholds: readonly number[];
  private readonly fired = new Set<number>();

  constructor(private readonly deps: MemoryFlushControllerDeps) {
    const t = (deps.thresholds ?? DEFAULT_FLUSH_THRESHOLDS).slice().sort((a, b) => a - b);
    if (t.some((v) => v <= 0 || v > 1)) {
      throw new Error(`MemoryFlushController: thresholds must be in (0, 1], got ${JSON.stringify(t)}`);
    }
    this.thresholds = Object.freeze(t);
  }

  onUsageUpdate(contextTokens: number, contextWindow: number): void {
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) return;
    if (!Number.isFinite(contextTokens) || contextTokens < 0) return;
    const ratio = contextTokens / contextWindow;
    for (const t of this.thresholds) {
      if (ratio >= t && !this.fired.has(t)) {
        this.fired.add(t);
        this.deps.logger.debug('memory flush window crossed (A: log only)', {
          threshold: t,
          ratio: Number(ratio.toFixed(3)),
          contextTokens,
          contextWindow,
          workdir: this.deps.workdir,
          agentKind: this.deps.agentKind,
          remainingTokens: contextWindow - contextTokens,
          firedSoFar: Array.from(this.fired).sort(),
        });
      }
    }
  }

  onCompactBoundary(): void {
    if (this.fired.size === 0) return;
    const prev = Array.from(this.fired).sort();
    this.fired.clear();
    this.deps.logger.debug('memory flush thresholds reset (compact_boundary)', {
      prevFired: prev,
      workdir: this.deps.workdir,
      agentKind: this.deps.agentKind,
    });
  }

  getFiredThresholds(): number[] {
    return Array.from(this.fired).sort();
  }
}
