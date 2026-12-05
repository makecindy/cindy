import { app } from 'electron';

import { createLogger } from '../logger';
import { ComputerActivityOverlay, type ComputerActivityState } from './overlay';

const log = createLogger('computer-activity');

/**
 * 一个动作结束后光边还留多久：连续动作之间不闪烁，Agent 停下来想事情时也不会一直亮着。
 * 用户输入被检测到时的「已让给你」提示短一些。
 */
export const ACTIVITY_HOLD_MS = 2_500;
export const USER_INPUT_HOLD_MS = 3_000;

/**
 * 「Cindy 正在操作这台电脑」的状态机。
 *
 * 由 Computer Use 的工具调用驱动（`mcp-integrations/computer.ts` 的 `desktopActivity`
 * 端口）：非只读工具开始派发时显示，全部结束后保留 `ACTIVITY_HOLD_MS` 再淡出；前台
 * 输入因为用户刚动过鼠标／键盘而被拒绝时，换成「已暂停」文案，让屏幕前的人知道
 * Agent 已经把控制权让出来了——这正是「抢鼠标」时最缺的那句反馈。
 *
 * 任何窗口错误都只记日志：提示层坏了不能影响工具调用本身。
 */
export class ComputerActivityIndicator {
  private overlay: ComputerActivityOverlay | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = 0;
  private quitHooked = false;
  private disposed = false;

  /** 一个会移动鼠标／敲键盘的工具即将派发。 */
  actionStarted(): void {
    if (this.disposed) return;
    this.hookQuit();
    this.inFlight++;
    this.clearTimer();
    this.present('acting');
  }

  /** 该工具已经结束（成功或抛错）。 */
  actionSettled(): void {
    if (this.disposed || this.inFlight === 0) return;
    this.inFlight--;
    if (this.inFlight > 0) return;
    this.schedule(ACTIVITY_HOLD_MS);
  }

  /** 前台动作被拒绝：用户刚动过输入设备，Agent 让路。 */
  userInputRefused(): void {
    if (this.disposed) return;
    this.hookQuit();
    this.present('paused');
    this.schedule(USER_INPUT_HOLD_MS);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.inFlight = 0;
    this.clearTimer();
    try {
      this.overlay?.dispose();
    } catch (error) {
      log.warn('computer activity overlay dispose failed', { error });
    }
    this.overlay = null;
  }

  private present(state: ComputerActivityState): void {
    const overlay = this.ensureOverlay();
    if (!overlay) return;
    try {
      overlay.show(state);
    } catch (error) {
      log.warn('computer activity overlay show failed', { error });
    }
  }

  private schedule(holdMs: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.overlay?.hide();
      } catch (error) {
        log.warn('computer activity overlay hide failed', { error });
      }
    }, holdMs);
    // 计时器不该拖住退出；
    (this.timer as { unref?: () => void }).unref?.();
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private ensureOverlay(): ComputerActivityOverlay | null {
    if (this.overlay) return this.overlay;
    try {
      this.overlay = new ComputerActivityOverlay();
    } catch (error) {
      log.warn('computer activity overlay unavailable', { error });
      return null;
    }
    return this.overlay;
  }

  /** 退出时把置顶窗口一起收掉，别在系统里留下一个没人管的浮层。 */
  private hookQuit(): void {
    if (this.quitHooked) return;
    this.quitHooked = true;
    try {
      app.once('before-quit', () => this.dispose());
    } catch (error) {
      log.debug('computer activity quit hook skipped', { error });
    }
  }
}

export const computerActivity = new ComputerActivityIndicator();
