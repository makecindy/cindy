import type { CompanionModelRoute } from '@cindy/maker-shared/model-route';
import type { DataOwnerPushStamp } from './dataOwnerPush.js';

export interface AppDefaultModelOverlay {
  modelGroupId: string | null;
  pluginModel: { pluginId: string; modelId: string } | null;
}

export const EMPTY_APP_DEFAULT_MODEL_OVERLAY: AppDefaultModelOverlay = {
  modelGroupId: null,
  pluginModel: null,
};

export interface AppDefaultModelSelection {
  requestId: string;
  route: CompanionModelRoute;
  expectedRoute: CompanionModelRoute | null;
  expectedOverlay?: AppDefaultModelOverlay;
  deviceName?: string | null;
  ownerStamp: DataOwnerPushStamp;
  expiresAt: number;
}

export function sameAppDefaultModelOverlay(
  a: AppDefaultModelOverlay | null | undefined,
  b: AppDefaultModelOverlay | null | undefined,
): boolean {
  const left = a ?? EMPTY_APP_DEFAULT_MODEL_OVERLAY;
  const right = b ?? EMPTY_APP_DEFAULT_MODEL_OVERLAY;
  if (left.modelGroupId !== right.modelGroupId) return false;
  if (!left.pluginModel || !right.pluginModel) return !left.pluginModel && !right.pluginModel;
  return left.pluginModel.pluginId === right.pluginModel.pluginId
    && left.pluginModel.modelId === right.pluginModel.modelId;
}

export function sameModelRoute(a: CompanionModelRoute | null | undefined, b: CompanionModelRoute | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.harness === b.harness && a.providerId === b.providerId && a.model === b.model
    && a.effort === b.effort && a.fastMode === b.fastMode && (a.agentDeviceId ?? null) === (b.agentDeviceId ?? null)
    && (a.modelGroup ?? null) === (b.modelGroup ?? null);
}
