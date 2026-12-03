import { FrameCallback } from '@kit.ArkUI';

// Updating TextArea.text resets the native selection during layout.
export class AfterEditorLayout extends FrameCallback {
  private apply: () => void;
  constructor(apply: () => void) { super(); this.apply = apply; }
  onIdle(): void { this.apply(); }
}
