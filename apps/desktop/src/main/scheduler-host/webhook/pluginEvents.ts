import type { PluginEventSubscription, PluginPublishedEvent } from '@cindy/maker-scheduler';

export type PluginEventListenState = 'listening' | 'disconnected' | 'error';

export interface PluginEventSourceStatus {
  plugin: string;
  state: PluginEventListenState | 'stopped' | 'unknown';
  reportedAt?: number;
  lastEventAt?: number;
}

export interface PluginEventPublishResult {
  accepted: number;
  duplicate: boolean;
}

type Sink = (plugin: string, event: PluginPublishedEvent, assertBeforeAccept?: () => void) => Promise<PluginEventPublishResult>;

const reports = new Map<string, { state: PluginEventListenState; reportedAt: number }>();
const lastEvents = new Map<string, number>();
let subscribed = new Set<string>();
let subscriptionDetails = new Map<string, PluginEventSubscription[]>();
const detailListeners = new Set<(plugin: string, subscriptions: PluginEventSubscription[]) => void>();
const subscriptionListeners = new Set<(plugins: ReadonlySet<string>) => void>();
const statusListeners = new Set<() => void>();
let sink: Sink | null = null;
let isRunning: ((plugin: string) => boolean) | null = null;

export function reportPluginEventStatus(plugin: string, state: PluginEventListenState, now = Date.now()): boolean {
  if (reports.get(plugin)?.state === state) return false;
  reports.set(plugin, { state, reportedAt: now });
  for (const listener of statusListeners) listener();
  return true;
}

export function forgetPluginEventStatus(plugin: string): void {
  if (!reports.delete(plugin)) return;
  for (const listener of statusListeners) listener();
}

export function onPluginEventStatusChanged(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

export function setPluginRuntimeProbe(probe: ((plugin: string) => boolean) | null): void {
  isRunning = probe;
}

export function pluginEventSourceStatus(plugin: string): PluginEventSourceStatus {
  const report = reports.get(plugin);
  const lastEventAt = lastEvents.get(plugin);
  const running = isRunning?.(plugin);
  return {
    plugin,
    state: running === false ? 'stopped' : report?.state ?? 'unknown',
    ...(report ? { reportedAt: report.reportedAt } : {}),
    ...(lastEventAt ? { lastEventAt } : {}),
  };
}

export function setPluginEventSubscriptions(next: ReadonlyMap<string, PluginEventSubscription[]>): void {
  const previous = subscriptionDetails;
  subscriptionDetails = new Map(next);
  setSubscribedEventPlugins(new Set(next.keys()));
  for (const plugin of new Set([...previous.keys(), ...next.keys()])) {
    if (JSON.stringify(previous.get(plugin) ?? []) === JSON.stringify(next.get(plugin) ?? [])) continue;
    const copy = pluginEventSubscriptionsFor(plugin);
    for (const listener of detailListeners) listener(plugin, copy);
  }
}

export function onPluginEventSubscriptionsChanged(
  listener: (plugin: string, subscriptions: PluginEventSubscription[]) => void,
): () => void {
  detailListeners.add(listener);
  return () => detailListeners.delete(listener);
}

export function pluginEventSubscriptionsFor(plugin: string): PluginEventSubscription[] {
  return (subscriptionDetails.get(plugin) ?? []).map((item) => ({
    ...(item.events ? { events: [...item.events] } : {}),
    ...(item.filters ? { filters: item.filters.map((filter) => ({ ...filter })) } : {}),
  }));
}

function setSubscribedEventPlugins(plugins: ReadonlySet<string>): void {
  if (plugins.size === subscribed.size && [...plugins].every((plugin) => subscribed.has(plugin))) return;
  subscribed = new Set(plugins);
  for (const listener of subscriptionListeners) listener(subscribed);
}

export function subscribedEventPluginIds(): ReadonlySet<string> {
  return subscribed;
}

export function onSubscribedEventPluginsChanged(listener: (plugins: ReadonlySet<string>) => void): () => void {
  subscriptionListeners.add(listener);
  return () => subscriptionListeners.delete(listener);
}

export function setPluginEventSink(next: Sink): () => void {
  sink = next;
  return () => {
    if (sink !== next) return;
    sink = null;
    setPluginEventSubscriptions(new Map());
  };
}

export function pluginEventSinkReady(): boolean {
  return sink !== null;
}

export async function publishPluginEvent(
  plugin: string,
  event: PluginPublishedEvent,
  assertBeforeAccept?: () => void,
): Promise<PluginEventPublishResult> {
  if (!sink) return { accepted: 0, duplicate: false };
  const result = await sink(plugin, event, assertBeforeAccept);
  lastEvents.set(plugin, Date.now());
  return result;
}

export function resetPluginEventsForTest(): void {
  reports.clear();
  lastEvents.clear();
  subscribed = new Set();
  subscriptionDetails = new Map();
  detailListeners.clear();
  subscriptionListeners.clear();
  statusListeners.clear();
  sink = null;
  isRunning = null;
}
