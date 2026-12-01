/**
 * Keeps one hidden task window ready for assignment. The shared auxiliary
 * controller owns readiness, presentation deadlines and crash recovery.
 */

import type { BrowserWindow, WebContents } from 'electron';

import { ResourceUsageWindowController } from './resource-usage-window/controller.js';
import {
  markPrewarmedSecondaryWindow,
  unmarkPrewarmedSecondaryWindow,
} from './secondaryWindowRegistry.js';

export interface SecondaryWindowSpareCompatibility {
  transparent: boolean;
  gpuFallback: boolean;
  swallowActivationClick: boolean;
}

type PresentationTrigger = 'presentation-ready' | 'timeout';

interface SpareSlot {
  win: BrowserWindow;
  compatibility: SecondaryWindowSpareCompatibility;
  assignment?: {
    id: number;
    reveal: (trigger: PresentationTrigger) => void;
  };
}

interface SecondaryWindowSparePoolDeps {
  createSpareWindow: () => {
    win: BrowserWindow;
    compatibility: SecondaryWindowSpareCompatibility;
  };
  isQuitting: () => boolean;
  openFallbackTimeoutMs?: number;
  replenishDelayMs?: number;
  recoveryStabilityMs?: number;
}

function compatibilityMatches(
  a: SecondaryWindowSpareCompatibility,
  b: SecondaryWindowSpareCompatibility,
): boolean {
  return (
    a.transparent === b.transparent &&
    a.gpuFallback === b.gpuFallback &&
    a.swallowActivationClick === b.swallowActivationClick
  );
}

export class SecondaryWindowSparePool {
  private readonly controller: ResourceUsageWindowController;
  private spare: SpareSlot | null = null;
  private assignmentSeq = 0;
  private replenishTimer: NodeJS.Timeout | null = null;
  private prewarmEnabled = false;

  constructor(private readonly deps: SecondaryWindowSparePoolDeps) {
    this.controller = new ResourceUsageWindowController({
      createWindow: () => {
        const slot = this.deps.createSpareWindow();
        this.spare = slot;
        markPrewarmedSecondaryWindow(slot.win);
        slot.win.once('closed', () => {
          unmarkPrewarmedSecondaryWindow(slot.win);
          if (this.spare === slot) this.spare = null;
        });
        return slot.win;
      },
      activityChannel: null,
      // Allow hidden boot and host assignment to commit before Chromium throttles rAF.
      prewarmWork: true,
      onActivityChanged: (win, active) => {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.setBackgroundThrottling?.(!active);
        }
      },
      isOpenSender: (sender) => this.spare?.win.webContents === sender,
      openTimeoutMs: deps.openFallbackTimeoutMs ?? 800,
      recoveryStabilityMs: deps.recoveryStabilityMs,
      recoverHiddenWindow: () => this.scheduleReplenish(),
      transferWindow: (win, trigger) => {
        const assignment = this.spare?.assignment;
        this.spare = null;
        win.webContents.setBackgroundThrottling?.(true);
        this.scheduleReplenish();
        assignment?.reveal(trigger);
      },
    });
  }

  prewarm(): void {
    if (this.deps.isQuitting()) return;
    this.prewarmEnabled = true;
    this.clearReplenishTimer();
    this.controller.prewarm();
  }

  markRendererReady(sender: WebContents): boolean {
    const slot = this.spare;
    if (!slot || slot.win.webContents !== sender) return false;
    if (slot.assignment) return false;
    if (this.controller.getPresentationReadyWindow() === slot.win) return true;
    this.controller.markRendererReady(sender);
    // The boot shell is the entire presentation while the window is unassigned.
    return this.controller.markPresentationReady(sender);
  }

  assignReadySpare(
    expectedCompatibility: SecondaryWindowSpareCompatibility,
    assign: (win: BrowserWindow, assignmentId: number) => (trigger: PresentationTrigger) => void,
  ): boolean {
    if (this.deps.isQuitting()) return false;
    this.controller.resetRecoveryBudget();

    const slot = this.spare;
    if (!slot) {
      this.scheduleReplenish();
      return false;
    }
    if (slot.assignment) return false;
    if (!compatibilityMatches(slot.compatibility, expectedCompatibility)) {
      this.controller.destroyWindow();
      this.scheduleReplenish();
      return false;
    }
    if (this.controller.getPresentationReadyWindow() !== slot.win) return false;

    const id = ++this.assignmentSeq;
    this.controller.resetPresentation();
    this.controller.open(slot.win.webContents);
    unmarkPrewarmedSecondaryWindow(slot.win);
    slot.assignment = { id, reveal: assign(slot.win, id) };
    return true;
  }

  markPresentationReady(sender: WebContents, assignmentId: number): boolean {
    const slot = this.spare;
    if (slot?.assignment?.id !== assignmentId || slot.win.webContents !== sender) return false;
    return this.controller.markPresentationReady(sender);
  }

  destroySpare(): void {
    this.prewarmEnabled = false;
    this.clearReplenishTimer();
    this.controller.destroyWindow();
    this.controller.resetRecoveryBudget();
  }

  dispose(): void {
    this.destroySpare();
    this.controller.dispose();
  }

  private scheduleReplenish(): void {
    if (!this.prewarmEnabled || this.deps.isQuitting() || this.spare || this.replenishTimer) return;
    this.replenishTimer = setTimeout(() => this.prewarm(), this.deps.replenishDelayMs ?? 2_000);
    this.replenishTimer.unref?.();
  }

  private clearReplenishTimer(): void {
    if (!this.replenishTimer) return;
    clearTimeout(this.replenishTimer);
    this.replenishTimer = null;
  }
}
