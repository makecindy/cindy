import { FrameCallback } from '@kit.ArkUI';

export class AfterEditorLayout extends FrameCallback {
  private apply: () => void;
  constructor(apply: () => void) { super(); this.apply = apply; }
  onIdle(): void { this.apply(); }
}
