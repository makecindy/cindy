export const MOBILE_BOUND_BYOK_PICKER_CAPABILITY = 'mobile-bound-byok-picker-v1';

export interface MobileBoundByokRoute {
  providerId: string;
  modelId: string;
  modelName: string;
  routeProviderId: string;
  engineName: string;
  efforts: string[];
  defaultEffort: string | null;
  permissionModes: Array<{ id: string; displayName: string }>;
  defaultPermissionMode: string;
  pluginOwnLogin: boolean;
}

export interface MobileBoundByokCatalog {
  version: 1;
  routes: MobileBoundByokRoute[];
}
