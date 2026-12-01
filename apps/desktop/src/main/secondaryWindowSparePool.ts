/**
 * SecondaryWindowSparePool —— 会话多开副窗口的后台单扇预热池。
 *
 * 严格遵循 docs/dev-rules/electron-security-and-process-boundaries.md §3.1
 * (与 sidebar-tab-window/controller.ts 同源模型):
 *  - 把重型启动成本移出点击路径:主窗首帧稳定后后台创建 1 扇隐藏待命的 spare
 *    副窗(`?secondaryWindow=1&spare=1#/cc-agent/boot`, `backgroundThrottling: true`)，
 *    提前完成 BrowserWindow、Chromium Renderer 进程、preload、i18n、App/Auth/LocalDbGate
 *    与 MainLayout 壳挂载；
 *  - 待命期零干扰:不抢焦点、不登记进 secondaryWindowRegistry、跳过高频 maker:event 与
 *    agent-island 广播、不挂左栏/右栏/远程订阅；
 *  - 指派即秒开:消费热 spare 时先核对窗口创建期不可变配置(transparent / gpuFallback /
 *    swallowActivationClick)，兼容则直接移出 spare、设目标 bounds、刷外观/缩放、发送
 *    assign IPC，并在目标路由首帧提交(`presentation-ready`)或短兜底超时(800ms)后
 *    show+focus；随后延迟 2s 后台补建下一扇 spare；
 *  - 故障隔离且恢复有界:加载失败或 Renderer 崩溃最多自动补建 1 次，稳定运行 30s 后
 *    恢复额度；账号切换、主窗关闭与应用退出时同步销毁 spare，不留孤儿窗或跨账号状态。
 */

import type { BrowserWindow, WebContents } from 'electron';

import {
  isPrewarmedSecondaryWindow,
  markPrewarmedSecondaryWindow,
  unmarkPrewarmedSecondaryWindow,
} from './secondaryWindowRegistry.js';

export interface SecondaryWindowSpareCompatibility {
  transparent: boolean;
  gpuFallback: boolean;
  swallowActivationClick: boolean;
}

interface SpareSlot {
  win: BrowserWindow;
  compatibility: SecondaryWindowSpareCompatibility;
  rendererReady: boolean;
  destroying: boolean;
}

interface PendingPresentation {
  win: BrowserWindow;
  assignmentId: number;
  timeout: NodeJS.Timeout;
  reveal: (trigger: 'presentation-ready' | 'timeout') => void;
}

export interface SecondaryWindowSparePoolLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface SecondaryWindowSparePoolDeps {
  createSpareWindow: () => {
    win: BrowserWindow;
    compatibility: SecondaryWindowSpareCompatibility;
  };
  isQuitting: () => boolean;
  log: SecondaryWindowSparePoolLogger;
  openFallbackTimeoutMs?: number;
  replenishDelayMs?: number;
  recoveryStabilityMs?: number;
  maxRecoveryAttempts?: number;
}

const DEFAULT_OPEN_FALLBACK_TIMEOUT_MS = 800;
const DEFAULT_REPLENISH_DELAY_MS = 2_000;
const DEFAULT_RECOVERY_STABILITY_MS = 30_000;
const DEFAULT_MAX_RECOVERY_ATTEMPTS = 1;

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
  private spare: SpareSlot | null = null;
  private readonly pendingPresentations = new Map<BrowserWindow, PendingPresentation>();
  private assignmentSeq = 0;
  private recoveryAttempts = 0;
  private replenishTimer: NodeJS.Timeout | null = null;
  private stabilityTimer: NodeJS.Timeout | null = null;
  private prewarmEnabled = false;
  private disposed = false;

  constructor(private readonly deps: SecondaryWindowSparePoolDeps) {}

  private get openFallbackTimeoutMs(): number {
    return this.deps.openFallbackTimeoutMs ?? DEFAULT_OPEN_FALLBACK_TIMEOUT_MS;
  }

  private get replenishDelayMs(): number {
    return this.deps.replenishDelayMs ?? DEFAULT_REPLENISH_DELAY_MS;
  }

  private get recoveryStabilityMs(): number {
    return this.deps.recoveryStabilityMs ?? DEFAULT_RECOVERY_STABILITY_MS;
  }

  private get maxRecoveryAttempts(): number {
    return this.deps.maxRecoveryAttempts ?? DEFAULT_MAX_RECOVERY_ATTEMPTS;
  }

  /** 判断窗口当前是否仍是未指派的隐藏预热 spare。 */
  isPrewarmedSpare(win: BrowserWindow | null | undefined): boolean {
    return isPrewarmedSecondaryWindow(win);
  }

  /** 后台预热 1 扇隐藏待命副窗；幂等，已有存活 spare 时 no-op。 */
  prewarm(): void {
    if (this.disposed || this.deps.isQuitting()) return;
    this.prewarmEnabled = true;
    if (this.spare && !this.spare.win.isDestroyed()) return;
    this.clearReplenishTimer();
    try {
      const { win, compatibility } = this.deps.createSpareWindow();
      const slot: SpareSlot = {
        win,
        compatibility,
        rendererReady: false,
        destroying: false,
      };
      this.spare = slot;
      markPrewarmedSecondaryWindow(win);
      this.attachSpareListeners(slot);
      this.deps.log.info('prewarming spare secondary window');
    } catch (error) {
      this.deps.log.warn('failed to create spare secondary window', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** spare 的 renderer 挂载到 BootGate 待命壳后上报就绪。 */
  markRendererReady(sender: WebContents): boolean {
    const slot = this.spare;
    if (!slot || slot.win.isDestroyed() || slot.win.webContents !== sender) return false;
    if (slot.rendererReady) return true;
    slot.rendererReady = true;
    // 首启完成后切回后台节流，确保长期隐藏待命期零多余 CPU 开销。
    if (!slot.win.webContents.isDestroyed()) {
      slot.win.webContents.setBackgroundThrottling?.(true);
    }
    this.armStabilityTimer(slot);
    this.deps.log.info('spare secondary window renderer ready');
    return true;
  }

  /**
   * 尝试取出已就绪且配置兼容的热 spare 窗口。
   * - 命中:脱离 spare 池、分配 assignmentId、调度后台补建，并返回窗口；
   * - 配置不兼容:销毁陈旧 spare、调度后台补建，返回 null 由调用方冷建；
   * - 尚在加载中/不存在:返回 null 由调用方冷建。
   */
  takeReadySpare(
    expectedCompatibility: SecondaryWindowSpareCompatibility,
  ): { win: BrowserWindow; assignmentId: number } | null {
    if (this.disposed || this.deps.isQuitting()) return null;
    // 用户显式开新窗时恢复有界自动补建额度。
    this.recoveryAttempts = 0;

    const slot = this.spare;
    if (!slot) {
      this.scheduleReplenish();
      return null;
    }
    if (slot.win.isDestroyed()) {
      this.spare = null;
      this.clearStabilityTimer();
      this.scheduleReplenish();
      return null;
    }
    if (!compatibilityMatches(slot.compatibility, expectedCompatibility)) {
      this.deps.log.info('discarding incompatible spare secondary window');
      this.destroySpare();
      this.scheduleReplenish();
      return null;
    }
    if (!slot.rendererReady) {
      return null;
    }

    this.spare = null;
    this.clearStabilityTimer();
    unmarkPrewarmedSecondaryWindow(slot.win);
    // 即将对隐藏窗下发指派并等待路由首帧提交：临时解除后台节流，避免 Chromium 挂起 rAF 拖到兜底超时。
    if (!slot.win.webContents.isDestroyed()) {
      slot.win.webContents.setBackgroundThrottling?.(false);
    }
    const assignmentId = ++this.assignmentSeq;
    this.scheduleReplenish();
    return { win: slot.win, assignmentId };
  }

  /**
   * 为刚指派的热窗注册「首帧提交后展示」握手与超时兜底。
   * 展示回调最多执行一次；窗口提前关闭或崩溃时自动取消。
   */
  trackPresentation(
    win: BrowserWindow,
    assignmentId: number,
    onReveal: (trigger: 'presentation-ready' | 'timeout') => void,
  ): void {
    this.clearPendingPresentation(win);
    let revealed = false;
    const revealOnce = (trigger: 'presentation-ready' | 'timeout') => {
      if (revealed) return;
      revealed = true;
      this.clearPendingPresentation(win);
      if (win.isDestroyed()) return;
      if (!win.webContents.isDestroyed()) {
        win.webContents.setBackgroundThrottling?.(true);
      }
      onReveal(trigger);
    };
    const timeout = setTimeout(() => revealOnce('timeout'), this.openFallbackTimeoutMs);
    timeout.unref?.();
    const pending: PendingPresentation = {
      win,
      assignmentId,
      timeout,
      reveal: revealOnce,
    };
    this.pendingPresentations.set(win, pending);
    win.once('closed', () => this.clearPendingPresentation(win));
    win.webContents.once('render-process-gone', () => this.clearPendingPresentation(win));
  }

  /** 热窗目标路由提交首帧后通知 main 立刻 show+focus。 */
  markPresentationReady(sender: WebContents, assignmentId: number): boolean {
    for (const [win, pending] of this.pendingPresentations.entries()) {
      if (win.isDestroyed()) {
        this.clearPendingPresentation(win);
        continue;
      }
      if (win.webContents !== sender) continue;
      if (pending.assignmentId !== assignmentId) return false;
      pending.reveal('presentation-ready');
      return true;
    }
    return false;
  }

  /** 主动销毁当前待命中的 spare(账号切换、主窗关闭时调用)；不影响已指派的可见副窗。 */
  destroySpare(): void {
    this.clearReplenishTimer();
    this.clearStabilityTimer();
    const slot = this.spare;
    this.spare = null;
    if (!slot) return;
    slot.destroying = true;
    unmarkPrewarmedSecondaryWindow(slot.win);
    if (!slot.win.isDestroyed()) {
      try {
        slot.win.destroy();
      } catch {
        // Window may already be tearing down.
      }
    }
  }

  /** 应用退出时释放全部定时器与待命 spare。 */
  dispose(): void {
    this.disposed = true;
    this.prewarmEnabled = false;
    for (const win of [...this.pendingPresentations.keys()]) {
      this.clearPendingPresentation(win);
    }
    this.destroySpare();
  }

  /** 测试用:重置停机与预热开关。 */
  resetForTests(): void {
    this.disposed = false;
    this.prewarmEnabled = false;
    this.recoveryAttempts = 0;
    for (const win of [...this.pendingPresentations.keys()]) {
      this.clearPendingPresentation(win);
    }
    this.destroySpare();
  }

  /** 仅测试用:读取当前是否有已就绪 spare。 */
  hasReadySpareForTests(): boolean {
    return Boolean(this.spare && !this.spare.win.isDestroyed() && this.spare.rendererReady);
  }

  /** 仅测试用:读取当前是否有存活 spare(含预热中)。 */
  hasSpareForTests(): boolean {
    return Boolean(this.spare && !this.spare.win.isDestroyed());
  }

  private attachSpareListeners(slot: SpareSlot): void {
    const handleSpareFailure = (reason: string) => {
      if (this.spare !== slot || slot.destroying) return;
      slot.destroying = true;
      this.spare = null;
      this.clearStabilityTimer();
      unmarkPrewarmedSecondaryWindow(slot.win);
      this.deps.log.warn('spare secondary window failed; discarding', { reason });
      if (!slot.win.isDestroyed()) {
        try {
          slot.win.destroy();
        } catch {
          // ignore
        }
      }
      if (
        !this.disposed &&
        !this.deps.isQuitting() &&
        this.recoveryAttempts < this.maxRecoveryAttempts
      ) {
        this.recoveryAttempts += 1;
        this.scheduleReplenish();
      }
    };

    slot.win.webContents.on('did-fail-load', (_event, errorCode, _desc, _url, isMainFrame) => {
      if (isMainFrame === false || errorCode === -3) return;
      handleSpareFailure(`did-fail-load:${errorCode}`);
    });
    slot.win.webContents.on('render-process-gone', (_event, details) => {
      handleSpareFailure(`render-process-gone:${details?.reason ?? 'unknown'}`);
    });
    slot.win.on('closed', () => {
      if (this.spare !== slot) return;
      this.spare = null;
      this.clearStabilityTimer();
      unmarkPrewarmedSecondaryWindow(slot.win);
    });
  }

  private scheduleReplenish(): void {
    if (!this.prewarmEnabled || this.disposed || this.deps.isQuitting()) return;
    if (this.spare && !this.spare.win.isDestroyed()) return;
    this.clearReplenishTimer();
    this.replenishTimer = setTimeout(() => {
      this.replenishTimer = null;
      this.prewarm();
    }, this.replenishDelayMs);
    this.replenishTimer.unref?.();
  }

  private armStabilityTimer(slot: SpareSlot): void {
    this.clearStabilityTimer();
    this.stabilityTimer = setTimeout(() => {
      this.stabilityTimer = null;
      if (this.spare === slot && !slot.win.isDestroyed()) {
        this.recoveryAttempts = 0;
      }
    }, this.recoveryStabilityMs);
    this.stabilityTimer.unref?.();
  }

  private clearReplenishTimer(): void {
    if (!this.replenishTimer) return;
    clearTimeout(this.replenishTimer);
    this.replenishTimer = null;
  }

  private clearStabilityTimer(): void {
    if (!this.stabilityTimer) return;
    clearTimeout(this.stabilityTimer);
    this.stabilityTimer = null;
  }

  private clearPendingPresentation(win: BrowserWindow): void {
    const pending = this.pendingPresentations.get(win);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.pendingPresentations.delete(win);
  }
}
