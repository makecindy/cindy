import { getDataOwnerGeneration, isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import type { InstalledGhost } from '../../shared/ghost';
import { installedGhostStoragePart } from '../../shared/pluginIdentity';
import type { PluginViewUsageActivation } from '../../shared/pluginUsage';

type ViewIntent = Omit<PluginViewUsageActivation, 'revision'>;
const accepted = new WeakSet<ViewIntent>();
let navigation: { id: string; intent: ViewIntent } | undefined;

export function trackIndependentPluginView(instanceId: string) {
  const { acquirePanelSlot, releasePanelSlot } = window.electronAPI?.ghosts ?? {};
  if (!acquirePanelSlot || !releasePanelSlot) return;
  const scope = crypto.randomUUID();
  const slot = acquirePanelSlot(instanceId, scope, scope).catch(() => null);
  return () => {
    void slot.then(lease => {
      if (lease?.acquired && lease.token) void releasePanelSlot(instanceId, lease.token, scope).catch(() => {});
    });
  };
}

export function capturePluginViewIntent(
  instanceId: string, kind: ViewIntent['kind'], source: ViewIntent['source'] = 'user',
): ViewIntent {
  const { dataOwnerId, generation } = getDataOwnerGeneration();
  return { eventId: crypto.randomUUID(), instanceId, kind, source, owner: { dataOwnerId, ownerGeneration: generation } };
}

export function acceptPluginViewIntent(intent: ViewIntent | undefined, ghost: InstalledGhost | null | undefined): void {
  if (!intent || accepted.has(intent)) return;
  accepted.add(intent);
  if (!isDataOwnerPushStampCurrent(intent.owner) ||
      !ghost?.enabled || ghost.approval?.state !== 'approved' ||
      installedGhostStoragePart(ghost) !== intent.instanceId) return;
  void window.electronAPI?.ghosts?.recordViewActivation?.({ ...intent, revision: ghost.approval.revision })
    .catch(() => undefined);
}

export function pluginViewNavigationState(instanceId: string, kind: ViewIntent['kind']) {
  const intent = capturePluginViewIntent(instanceId, kind);
  navigation = { id: intent.eventId, intent };
  return { pluginViewActivation: intent.eventId };
}

export function takePluginViewNavigation(state: unknown, instanceId: string, kind: ViewIntent['kind']): ViewIntent | undefined {
  const id = (state as { pluginViewActivation?: unknown } | null)?.pluginViewActivation;
  if (!navigation || id !== navigation.id ||
      navigation.intent.instanceId !== instanceId || navigation.intent.kind !== kind) return undefined;
  const { intent } = navigation;
  navigation = undefined;
  return intent;
}
