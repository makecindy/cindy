export interface ModelDisableOverrides {
  disabledModels?: Record<string, boolean>;
  disabledProviders?: Record<string, boolean>;
  hiddenProviders?: Record<string, boolean>;
}

export function modelDisableKey(providerId: string, modelId: string): string {
  return `${providerId}:${modelId}`;
}

export function remoteProviderDisableKey(deviceId: string, providerId: string): string {
  return `remote:${JSON.stringify([deviceId, providerId])}`;
}

export function isProviderDisabled(
  access: ModelDisableOverrides | undefined,
  providerId: string,
): boolean {
  return access?.disabledProviders?.[providerId] === true;
}

export function isProviderHidden(
  access: ModelDisableOverrides | undefined,
  providerId: string,
): boolean {
  return access?.hiddenProviders?.[providerId] === true;
}

export function isModelDisabled(
  access: ModelDisableOverrides | undefined,
  providerId: string,
  modelId: string,
): boolean {
  return access?.disabledModels?.[modelDisableKey(providerId, modelId)] === true;
}

export function isModelDisabledWithUniqueLegacyBasename(
  access: ModelDisableOverrides | undefined,
  providerId: string,
  modelId: string,
  candidateModelIds: readonly string[],
): boolean {
  if (isModelDisabled(access, providerId, modelId)) return true;
  const slash = modelId.lastIndexOf('/');
  if (slash < 0 || slash === modelId.length - 1) return false;
  const basename = modelId.slice(slash + 1);
  if (!isModelDisabled(access, providerId, basename)) return false;
  const matches = new Set(
    candidateModelIds.filter(
      (candidate) => candidate.slice(candidate.lastIndexOf('/') + 1) === basename,
    ),
  );
  return matches.size === 1 && matches.has(modelId);
}
