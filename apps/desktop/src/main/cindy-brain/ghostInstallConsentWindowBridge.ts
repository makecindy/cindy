/**
 * 用户在插件页、拖入或双击 `.cindy` 发起安装时的窗口级确认往返。
 *
 * 确认只投给发起安装的那个窗口（按 webContents id 绑定），也只接受那个窗口的回答；
 * 窗口销毁、导航、账号边界或超时都按取消结算，并通知窗口收起还开着的确认框。
 * Agent 发起的安装不走这里，走任务里的宿主权限确认卡（可在手机上确认）。
 *
 * 本模块不依赖 Electron，发送函数由 index.ts 注入，便于单测。
 */
import type { GhostInstallConsentRequest } from '../../shared/ghostInstallConsent.js';
import { WindowConfirmationBridge, type WindowConfirmationTarget } from '../windowConfirmationBridge.js';

type Consent = Omit<GhostInstallConsentRequest, 'requestId'>;
export type GhostInstallConsentWindowTarget = WindowConfirmationTarget<Consent>;

/** Preserve the plugin-specific contract and duplicate capability policy. */
export class GhostInstallConsentWindowBridge extends WindowConfirmationBridge<Consent> {
  private readonly deferAllowedByRequestId = new Map<string, boolean>();
  private readonly deferredOutcomeIds = new Set<string>();

  constructor(deps: { timeoutMs?: number } = {}) {
    super({ ...deps, unavailableMessage: '没有可显示安装确认的窗口' });
  }

  override request(target: GhostInstallConsentWindowTarget, request: Consent, options: { onDecision?(confirmed: boolean): void } = {}): Promise<boolean> {
    return super.request(target, request, {
      onDecision: options.onDecision,
      key: request.purpose ? `${request.purpose}:${request.facts.ghostId}` : undefined,
    });
  }

  async requestOutcome(
    target: GhostInstallConsentWindowTarget,
    request: Consent,
    options: { onDecision?(confirmed: boolean): void } = {},
  ): Promise<boolean | 'defer'> {
    let capturedRequestId: string | null = null;
    const wrappedTarget: GhostInstallConsentWindowTarget = {
      id: target.id,
      send: (payload) => {
        capturedRequestId = payload.requestId;
        if (request.allowDeferAfterEngineTurns === true) {
          this.deferAllowedByRequestId.set(payload.requestId, true);
        }
        return target.send(payload);
      },
      dismiss: (requestId) => target.dismiss(requestId),
    };
    try {
      const confirmed = await this.request(wrappedTarget, request, options);
      if (capturedRequestId) {
        this.deferAllowedByRequestId.delete(capturedRequestId);
        const deferred = this.deferredOutcomeIds.delete(capturedRequestId);
        if (confirmed && deferred) return 'defer';
      }
      return confirmed;
    } catch (error) {
      if (capturedRequestId) {
        this.deferAllowedByRequestId.delete(capturedRequestId);
        this.deferredOutcomeIds.delete(capturedRequestId);
      }
      throw error;
    }
  }

  override resolve(
    requesterId: number,
    requestId: string,
    confirmed: unknown,
    options?: { deferAfterEngineTurns?: boolean },
  ): boolean {
    const wantsDefer =
      confirmed === true &&
      options?.deferAfterEngineTurns === true &&
      this.deferAllowedByRequestId.get(requestId) === true;
    if (wantsDefer) {
      this.deferredOutcomeIds.add(requestId);
    }
    const handled = super.resolve(requesterId, requestId, confirmed);
    if (!handled && wantsDefer) {
      this.deferredOutcomeIds.delete(requestId);
    }
    return handled;
  }
}
