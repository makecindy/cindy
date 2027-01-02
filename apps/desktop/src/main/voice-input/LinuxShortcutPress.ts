import { ShortcutHoldPhaseController, type ShortcutHoldPhase } from './ShortcutHoldPhaseController.js';

export interface LinuxShortcutState {
  pressed: boolean;
  targetDown: boolean;
  extraKeyDown: boolean;
}

export class LinuxShortcutPress {
  private generation = 0;
  private active = false;
  private timer: NodeJS.Timeout | null = null;
  private readonly hold: ShortcutHoldPhaseController;

  constructor(
    private readonly readState: (accelerator: string) => Promise<LinuxShortcutState>,
    onTrigger: (phase: ShortcutHoldPhase) => void,
  ) {
    this.hold = new ShortcutHoldPhaseController({ onTrigger });
  }

  trigger(accelerator: string): void {
    if (this.active) return;
    this.active = true;
    this.hold.setPressed(true);
    void this.checkRelease(accelerator, ++this.generation);
  }

  stop(): void {
    this.generation++;
    this.active = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.hold.releaseIfPressed();
  }

  private async checkRelease(accelerator: string, generation: number): Promise<void> {
    try {
      const state = await this.readState(accelerator);
      if (generation !== this.generation) return;
      if (state.extraKeyDown) this.hold.releaseIfPressed();
      else if (!state.pressed) this.hold.setPressed(false);
      if (state.targetDown) {
        this.timer = setTimeout(() => void this.checkRelease(accelerator, generation), 16);
      } else {
        this.active = false;
      }
    } catch {
      if (generation === this.generation) this.stop();
    }
  }
}
