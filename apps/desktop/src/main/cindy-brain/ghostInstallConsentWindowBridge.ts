import type { GhostInstallConsentRequest } from '../../shared/ghostInstallConsent.js';
import { WindowConfirmationBridge, type WindowConfirmationTarget } from '../windowConfirmationBridge.js';

type Consent = Omit<GhostInstallConsentRequest, 'requestId'>;
export type GhostInstallConsentWindowTarget = WindowConfirmationTarget<Consent>;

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
