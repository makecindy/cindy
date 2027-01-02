import { randomUUID } from 'node:crypto';
import type { LiziMcpLogger } from '../types.js';

type Phase = 'prepare' | 'host' | 'result' | 'session' | 'driver' | 'image' | 'recovery';
type Outcome = 'ok' | 'failed' | 'cancelled' | 'timeout';

export class WindowReadTiming {
  readonly id: string;
  private readonly start = performance.now();
  private last = this.start;
  private readonly elapsed: Partial<Record<Phase, number>> = {};
  private attempts = 0;

  constructor(private phase: Phase, id?: string) {
    this.id = typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) ? id : randomUUID();
  }

  enter(phase: Phase) {
    const now = performance.now();
    this.elapsed[this.phase] = (this.elapsed[this.phase] ?? 0) + now - this.last;
    this.last = now;
    this.phase = phase;
    if (phase === 'driver') this.attempts++;
  }

  finish(logger: LiziMcpLogger | undefined, layer: 'server' | 'desktop', outcome: Outcome) {
    this.enter('result');
    const totalMs = Math.round(this.last - this.start);
    if (!logger || totalMs < 5000) return;
    try {
      logger.info('slow Computer Use window read', {
        readId: this.id, layer, outcome, totalMs,
        ...(layer === 'desktop' ? { attempts: this.attempts } : {}),
        phasesMs: Object.fromEntries(Object.entries(this.elapsed).map(([key, ms]) => [key, Math.round(ms)])),
      });
    } catch {
    }
  }
}
