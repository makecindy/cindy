export interface MobileAgentNetPushRegistration { providerConfigured?: boolean }
interface Backend {
  selected(): boolean;
  mutate(method: 'PUT' | 'DELETE', body?: unknown): Promise<MobileAgentNetPushRegistration | void>;
  clear(): void;
  scope(): string | null;
  refreshPreferences(): Promise<void>;
}
type PushScopeEvent = 'scope' | 'directory';
type PushScopeListener = (event: PushScopeEvent) => void;
let backend: Backend | null = null;
const listeners = new Set<PushScopeListener>();
const reconcilers = new Set<PushScopeListener>();
export function installMobileAgentNetPush(value: Backend): void { backend = value; }
export function mobileAgentNetPushSelected(): boolean { return backend?.selected() ?? false; }
export function clearMobileAgentNetPush(): void { backend?.clear(); }
export async function refreshMobileAgentNetPushPreferences(): Promise<void> { await backend?.refreshPreferences(); }
export function mobileAgentNetPushScope(): string | null { return backend?.scope() ?? null; }
export function publishMobileAgentNetPushScope(): void { for (const listener of listeners) listener('scope'); }
export function requestMobileAgentNetPushRecovery(): void { for (const reconcile of reconcilers) reconcile('directory'); }
export function hasMobileAgentNetPushReconciler(): boolean { return reconcilers.size > 0; }
export function subscribeMobileAgentNetPushScope(
  listener: PushScopeListener,
  options?: { reconcilesRegistration?: boolean },
): () => void {
  listeners.add(listener);
  if (options?.reconcilesRegistration) reconcilers.add(listener);
  return () => {
    listeners.delete(listener);
    reconcilers.delete(listener);
  };
}
export async function mutateMobileAgentNetPush(method: 'PUT' | 'DELETE', body?: unknown): Promise<MobileAgentNetPushRegistration> {
  if (!backend?.selected()) return {};
  return await backend.mutate(method, body) ?? {};
}
