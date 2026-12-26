import type { Dispatch, SetStateAction } from "react";
import type { DeviceProvidersPayload } from "@/device-link/deviceProvidersCache";
import { isCindyAutoModelId } from "@cindy/model-providers/provider-identity";
import { modelNeedsReselection } from "./modelReselection";
import {
  assertSubmitModelResolved,
  reconcileEffortAfterFallback,
  resolveRecentModelAndProvider,
  validateModelProviderId,
  type NewSessionDraft,
  type SubmitGuardCatalog,
} from "./newSession";
import {
  buildMobileModelSections,
  flattenProviderSections,
  isFastRestorable,
  reconcileEffortForModel,
  type ProviderModelRow,
} from "./providerModelSections";
import type { draftModelMemoryFor } from "./draftModelMemory";
import type { MobileModelOption } from "./agentCapabilities";

type HiddenModelText = (key: string, options: { model: string }) => string;

export interface ReconcileNewSessionCatalogOptions {
  rowsAgentKind?: NewSessionDraft["agentKind"];
  explicitModel?: string | null;
  catalogLoading?: boolean;
}

export function reconcileNewSessionCatalogDraft(
  current: NewSessionDraft,
  modelRows: readonly ProviderModelRow[],
  deviceProviders: DeviceProvidersPayload,
  options?: ReconcileNewSessionCatalogOptions,
): NewSessionDraft {
  if (
    !current.providerId &&
    !(current.agentKind === "pi" && isCindyAutoModelId(current.model))
  )
    return current;
  if (
    options?.rowsAgentKind !== undefined &&
    options.rowsAgentKind !== current.agentKind
  )
    return current;
  if (options?.catalogLoading === true && modelRows.length === 0)
    return current;
  if (
    options?.explicitModel &&
    options.explicitModel === current.model &&
    !modelNeedsReselection(
      deviceProviders.modelVisibilityOverrides,
      current.agentKind,
      current.model,
      current.providerId,
    )
  ) {
    const exactOffered = current.providerId
      ? validateModelProviderId(
          modelRows,
          current.providerId,
          current.model,
          true,
        ) !== null
      : modelRows.some((row) => row.model.id === current.model);
    if (!exactOffered) return current;
  }
  const resolved = resolveRecentModelAndProvider(
    modelRows,
    { model: current.model, providerId: current.providerId },
    current.agentKind,
    true,
    deviceProviders.providers,
    deviceProviders.modelVisibilityOverrides,
    { preserveExplicitProvider: true },
  );
  const pairChanged =
    resolved.model !== current.model ||
    resolved.providerId !== current.providerId;
  if (!pairChanged) return current;
  return {
    ...current,
    model: resolved.model,
    providerId: resolved.providerId,
    effort: reconcileEffortAfterFallback(modelRows, resolved, current.effort),
    ...(current.fastMode ? { fastMode: false } : {}),
  };
}

export function reconcileNewSessionSubmitDraft(
  effectiveDraft: NewSessionDraft,
  g: SubmitGuardCatalog,
  hasFast: () => boolean,
  t: HiddenModelText,
): NewSessionDraft {
  if (effectiveDraft.pluginEngine) return effectiveDraft;
  if (
    g.catalogKnown &&
    modelNeedsReselection(
      g.visibilityOverrides,
      effectiveDraft.agentKind,
      effectiveDraft.model,
      effectiveDraft.providerId,
    )
  ) {
    throw new Error(
      t("session.common.modelHiddenReselect", { model: effectiveDraft.model }),
    );
  }
  const resolved = resolveRecentModelAndProvider(
    g.rows,
    { model: effectiveDraft.model, providerId: effectiveDraft.providerId },
    effectiveDraft.agentKind,
    g.catalogKnown,
    g.providers,
    g.visibilityOverrides,
    { preserveExplicitProvider: true },
  );
  assertSubmitModelResolved(resolved, effectiveDraft.model);
  if (
    g.catalogKnown &&
    resolved.providerId &&
    !validateModelProviderId(g.rows, resolved.providerId, resolved.model, true)
  ) {
    throw new Error(
      t("session.common.modelUnavailableReselect", { model: resolved.model }),
    );
  }
  const pairChanged =
    resolved.model !== effectiveDraft.model ||
    resolved.providerId !== effectiveDraft.providerId;
  return {
    ...effectiveDraft,
    ...resolved,
    ...(g.catalogKnown
      ? {
          effort: reconcileEffortAfterFallback(
            g.rows,
            resolved,
            effectiveDraft.effort,
          ),
          ...(effectiveDraft.fastMode &&
          (pairChanged ||
            !resolved.providerId ||
            !isFastRestorable(
              effectiveDraft.agentKind,
              resolved.providerId,
              resolved.model,
              g.rows,
              hasFast(),
              effectiveDraft.fastMode,
            ))
            ? { fastMode: false }
            : {}),
        }
      : pairChanged
        ? {
            ...(effectiveDraft.fastMode ? { fastMode: false } : {}),
          }
        : {}),
  };
}

export function revalidateNewSessionDraftAfterAuth(
  effectiveDraft: NewSessionDraft,
  fresh: DeviceProvidersPayload,
  hasFast: () => boolean,
  t: HiddenModelText,
): Partial<NewSessionDraft> {
  const rows = flattenProviderSections(
    buildMobileModelSections({
      providers: fresh.providers,
      agentKind: effectiveDraft.agentKind,
      visibilityOverrides: fresh.modelVisibilityOverrides,
      selectedModelId: effectiveDraft.model,
      selectedProviderId: effectiveDraft.providerId,
    }).sections,
  );
  const next = reconcileNewSessionSubmitDraft(
    effectiveDraft,
    {
      rows,
      providers: fresh.providers,
      catalogKnown: true,
      visibilityOverrides: fresh.modelVisibilityOverrides,
      genAt: 0,
    },
    hasFast,
    t,
  );
  return {
    model: next.model,
    providerId: next.providerId,
    effort: next.effort,
    ...(next.fastMode !== effectiveDraft.fastMode
      ? { fastMode: next.fastMode }
      : {}),
  };
}

export function restoreNewSessionFastPreference({
  selectedDeviceId,
  draft,
  activeSourceId,
  capabilitiesKnown,
  catalogReady,
  modelRows,
  hasFast,
  draftMemory,
  setDraft,
}: {
  selectedDeviceId: string;
  draft: NewSessionDraft;
  activeSourceId: string | null;
  capabilitiesKnown: boolean;
  catalogReady: boolean;
  modelRows: readonly ProviderModelRow[];
  hasFast: () => boolean;
  draftMemory: Pick<ReturnType<typeof draftModelMemoryFor>, "getFast">;
  setDraft: Dispatch<SetStateAction<NewSessionDraft>>;
}): void {
  if (!selectedDeviceId) return;
  const pid = draft.providerId ?? activeSourceId;
  if (!pid) return;
  const capsKnown = capabilitiesKnown;
  if (draft.fastMode) {
    if (
      capsKnown &&
      catalogReady &&
      !isFastRestorable(
        draft.agentKind,
        pid,
        draft.model,
        modelRows,
        hasFast(),
        draft.fastMode,
      )
    ) {
      setDraft((current) =>
        current.fastMode &&
        current.agentKind === draft.agentKind &&
        current.model === draft.model &&
        current.providerId === draft.providerId
          ? { ...current, fastMode: false }
          : current,
      );
    }
    return;
  }
  const rememberedFast =
    draftMemory.getFast(draft.agentKind, pid, draft.model) ?? false;
  if (!rememberedFast) return;
  if (
    !isFastRestorable(
      draft.agentKind,
      pid,
      draft.model,
      modelRows,
      hasFast(),
      rememberedFast,
    )
  )
    return;
  setDraft((current) =>
    !current.fastMode &&
    current.agentKind === draft.agentKind &&
    current.model === draft.model &&
    current.providerId === draft.providerId
      ? { ...current, fastMode: rememberedFast }
      : current,
  );
}

export function restoreNewSessionEffortPreference({
  selectedDeviceId,
  draft,
  activeSourceId,
  modelRows,
  availableModels,
  draftMemory,
  getRememberedEffort,
  userTouched,
  setDraft,
}: {
  selectedDeviceId: string;
  draft: NewSessionDraft;
  activeSourceId: string | null;
  modelRows: readonly ProviderModelRow[];
  availableModels?: readonly MobileModelOption[];
  draftMemory: Pick<ReturnType<typeof draftModelMemoryFor>, "getEffort">;
  getRememberedEffort?: (
    agentKind: NewSessionDraft["agentKind"],
    providerId: string | null,
    model: string,
  ) => string | undefined;
  userTouched: boolean;
  setDraft: Dispatch<SetStateAction<NewSessionDraft>>;
}): void {
  if (!selectedDeviceId || userTouched) return;
  if (draft.modelGroup?.id || draft.pluginEngine) return;
  const pid = draft.providerId ?? activeSourceId;
  if (!pid || !draft.model) return;
  const remembered =
    getRememberedEffort?.(draft.agentKind, pid, draft.model) ??
    draftMemory.getEffort(draft.agentKind, pid, draft.model);
  if (!remembered) return;
  const model = modelRows.find((entry) => entry.provider.id === pid && entry.model.id === draft.model)?.model
    ?? modelRows.find((entry) => entry.model.id === draft.model)?.model
    ?? availableModels?.find((entry) => entry.id === draft.model);
  if (!model) return;
  const effort = reconcileEffortForModel(model, remembered);
  if (!effort || effort !== remembered || effort === draft.effort) return;
  setDraft((current) =>
    current.agentKind === draft.agentKind &&
    current.model === draft.model &&
    (current.providerId ?? activeSourceId) === pid &&
    !current.modelGroup?.id &&
    !current.pluginEngine &&
    current.effort !== effort
      ? { ...current, effort }
      : current,
  );
}
