import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { MoneyCurrency } from '../../../../desktop/src/shared/regionalMoney.js';
import type { createHostModelAccess } from '../model-access.js';

type ModelAccess = Pick<ReturnType<typeof createHostModelAccess>, 'gateway' | 'reportRejectedKey'> & {
  readonly sync: Pick<ReturnType<typeof createHostModelAccess>['sync'], 'rotate'>;
};
type Rotation = Pick<ReturnType<typeof createHostModelAccess>['sync'], 'rotate'>;
type Writer = { assertCurrent(): void; deliver(): void };

export interface GatewayMediaLease {
  readonly endpoint: string;
  readonly credential: string;
  reportRejected(usedKey: string): void;
}

export interface GatewayMediaServices {
  captureGateway(): GatewayMediaLease | null;
  billingCurrency(): Promise<MoneyCurrency | null>;
}

export interface ModelServicesPorts {
  captureWriter(): Writer | null;
  captureRotation(sync: Rotation, check: () => void, deliver: () => void): Rotation;
  modelAccess(): ModelAccess | null;
  billingCurrency(): Promise<MoneyCurrency | null>;
}

export function createModelServicesCore(ports: ModelServicesPorts) {
  function capture() {
    const writer = ports.captureWriter();
    const original = ports.modelAccess();
    if (!writer || !original) return null;
    const assertCurrent = () => {
      writer.assertCurrent();
      if (ports.modelAccess() !== original) throwIpcError('PRECONDITION_FAILED', 'Model service retired');
    };
    return { writer, original, assertCurrent };
  }

  const gatewayMedia: GatewayMediaServices = {
    captureGateway() {
      const captured = capture();
      if (!captured || isAppSessionBoundaryPending()) return null;
      const { endpoint, credential } = captured.original.gateway;
      if (!endpoint || !credential) return null;
      const owner = getActiveDataOwnerPushStamp();
      return {
        endpoint,
        credential,
        reportRejected(usedKey) {
          if (usedKey !== credential || isAppSessionBoundaryPending()) return;
          const now = getActiveDataOwnerPushStamp();
          if (now.dataOwnerId !== owner.dataOwnerId || now.ownerGeneration !== owner.ownerGeneration) return;
          try { captured.assertCurrent(); } catch { return; }
          captured.original.reportRejectedKey(usedKey);
        },
      };
    },
    billingCurrency: () => ports.billingCurrency(),
  };

  return {
    modelAccessSync(): Rotation | null {
      const captured = capture();
      return captured && ports.captureRotation(captured.original.sync, captured.assertCurrent, captured.writer.deliver);
    },
    gatewayMedia,
  };
}
