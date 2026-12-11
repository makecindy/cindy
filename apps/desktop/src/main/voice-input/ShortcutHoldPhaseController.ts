export type ShortcutHoldPhase = 'tap' | 'start' | 'end';

export interface ShortcutHoldPhaseControllerOptions {
  holdDelayMs?: number;
  maxHoldMs?: number;
  onTrigger: (phase: ShortcutHoldPhase) => void;
}

const DEFAULT_HOLD_DELAY_MS = 450;

export class ShortcutHoldPhaseController {
  private readonly holdDelayMs: number;
  private readonly maxHoldMs: number | null;
  private down = false;
  private holdThresholdReached = false;
  private canceledUntilRelease = false;
  private holdTimer: NodeJS.Timeout | null = null;
  private maxHoldTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: ShortcutHoldPhaseControllerOptions) {
    this.holdDelayMs = options.holdDelayMs ?? DEFAULT_HOLD_DELAY_MS;
    this.maxHoldMs =
      typeof options.maxHoldMs === 'number' && options.maxHoldMs > 0 ? options.maxHoldMs : null;
  }

  isPressed(): boolean {
    return this.down;
  }

  setPressed(pressed: boolean, targetDown = pressed): void {
    if (pressed) {
      if (this.canceledUntilRelease || this.down) return;
      this.down = true;
      this.holdThresholdReached = false;
      this.options.onTrigger('start');
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        if (this.down) this.holdThresholdReached = true;
      }, this.holdDelayMs);
      if (this.maxHoldMs !== null) {
        this.maxHoldTimer = setTimeout(() => {
          this.maxHoldTimer = null;
          this.releaseIfPressed();
        }, this.maxHoldMs);
      }
      return;
    }

    if (this.down) {
      this.clearHoldTimer();
      this.down = false;
      const shouldTap = !this.holdThresholdReached;
      this.holdThresholdReached = false;
      if (targetDown) {
        this.canceledUntilRelease = true;
        this.options.onTrigger('end');
        return;
      }
      this.canceledUntilRelease = false;
      this.options.onTrigger(shouldTap ? 'tap' : 'end');
      return;
    }

    if (targetDown) {
      this.canceledUntilRelease = true;
      return;
    }
    this.canceledUntilRelease = false;
  }

  releaseIfPressed(): void {
    if (!this.down) {
      this.canceledUntilRelease = false;
      return;
    }
    this.clearHoldTimer();
    this.down = false;
    this.holdThresholdReached = false;
    this.canceledUntilRelease = false;
    this.options.onTrigger('end');
  }

  reset(): void {
    this.clearHoldTimer();
    this.down = false;
    this.holdThresholdReached = false;
    this.canceledUntilRelease = false;
  }

  private clearHoldTimer(): void {
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    if (this.maxHoldTimer) {
      clearTimeout(this.maxHoldTimer);
      this.maxHoldTimer = null;
    }
  }
}
