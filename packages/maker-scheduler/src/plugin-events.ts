import type { ScheduleWebhookEvent } from './types.js';

export const PLUGIN_EVENT_LIMITS = {
  sources: 16,
  eventsPerSource: 32,
  filtersPerSource: 16,
  filterValueChars: 500,
  persistedFieldChars: 4_000,
  persistedFieldValueChars: 1_000,
  subjectChars: 200,
} as const;

export const PLUGIN_EVENT_FILTER_OPERATORS = ['equals', 'contains', 'not-equals'] as const;
export type PluginEventFilterOperator = (typeof PLUGIN_EVENT_FILTER_OPERATORS)[number];

export interface SchedulePluginEventFilter {
  field: string;
  operator: PluginEventFilterOperator;
  value: string;
}

export interface SchedulePluginEventSource {
  plugin: string;
  events?: string[];
  filters?: SchedulePluginEventFilter[];
}

export interface PluginPublishedEvent {
  id: string;
  type: string;
  occurredAt: number;
  subject?: string;
  data: Record<string, string | number | boolean>;
}

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const hasOnlyKeys = (value: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(value).every((key) => allowed.includes(key));

export function pluginEventSourceId(plugin: string): string {
  return `plugin:${plugin}`;
}

function normalizeFilter(value: unknown): SchedulePluginEventFilter {
  if (!isObject(value) || !hasOnlyKeys(value, ['field', 'operator', 'value'])) throw new Error('invalid plugin event filter');
  const { field, operator, value: expected } = value;
  if (typeof field !== 'string' || !NAME.test(field)) throw new Error('invalid plugin event filter field');
  if (!(PLUGIN_EVENT_FILTER_OPERATORS as readonly unknown[]).includes(operator)) throw new Error('invalid plugin event filter operator');
  if (typeof expected !== 'string' || expected.length > PLUGIN_EVENT_LIMITS.filterValueChars) {
    throw new Error('invalid plugin event filter value');
  }
  return { field, operator: operator as PluginEventFilterOperator, value: expected };
}

export function normalizePluginEventSources(value: unknown): SchedulePluginEventSource[] {
  if (!Array.isArray(value) || !value.length || value.length > PLUGIN_EVENT_LIMITS.sources) {
    throw new Error(`Plugin events require 1–${PLUGIN_EVENT_LIMITS.sources} plugin sources`);
  }
  const seen = new Set<string>();
  return value.map((item) => {
    if (!isObject(item) || !hasOnlyKeys(item, ['plugin', 'events', 'filters'])) throw new Error('invalid plugin event source');
    const { plugin, events, filters } = item;
    if (typeof plugin !== 'string' || !plugin.trim() || plugin.length > 512) throw new Error('invalid plugin event source plugin');
    const id = plugin.trim();
    if (seen.has(id)) throw new Error('duplicate plugin event source');
    seen.add(id);
    if (events !== undefined && (!Array.isArray(events) || events.length > PLUGIN_EVENT_LIMITS.eventsPerSource
      || events.some((name) => typeof name !== 'string' || !NAME.test(name)))) {
      throw new Error('invalid plugin event types');
    }
    if (filters !== undefined && (!Array.isArray(filters) || filters.length > PLUGIN_EVENT_LIMITS.filtersPerSource)) {
      throw new Error('invalid plugin event filters');
    }
    const types = [...new Set((events as string[] | undefined) ?? [])];
    const conditions = ((filters as unknown[] | undefined) ?? []).map(normalizeFilter);
    return { plugin: id, ...(types.length ? { events: types } : {}), ...(conditions.length ? { filters: conditions } : {}) };
  });
}

function filterMatches(
  filter: SchedulePluginEventFilter,
  fields: ScheduleWebhookEvent['fields'],
  omittedFields?: readonly string[],
  fieldsTruncated = false,
): boolean {
  const actual = fields && Object.hasOwn(fields, filter.field) ? fields[filter.field] : undefined;
  if (actual === undefined) {
    if (omittedFields?.includes(filter.field)) return false;
    return filter.operator === 'not-equals';
  }
  const text = String(actual);
  if (filter.operator === 'not-equals') return text !== filter.value;
  if (filter.operator === 'equals') return text === filter.value;
  return text.toLowerCase().includes(filter.value.toLowerCase())
    || (fieldsTruncated && text.length === PLUGIN_EVENT_LIMITS.persistedFieldValueChars);
}

export function pluginPublishedEventMatches(
  sources: readonly SchedulePluginEventSource[],
  plugin: string,
  event: PluginPublishedEvent,
): boolean {
  return sources.some((source) => source.plugin === plugin
    && (!source.events?.length || source.events.includes(event.type))
    && (source.filters ?? []).every((filter) => filterMatches(filter, event.data)));
}

export function pluginEventMatches(sources: readonly SchedulePluginEventSource[], event: ScheduleWebhookEvent): boolean {
  return sources.some((source) => event.source === pluginEventSourceId(source.plugin)
    && (!source.events?.length || source.events.includes(event.event))
    && (source.filters ?? []).every((filter) => filterMatches(filter, event.fields, event.omittedFields, event.fieldsTruncated)));
}

export function samePluginEventScope(
  a: readonly SchedulePluginEventSource[],
  b: readonly SchedulePluginEventSource[],
): boolean {
  const canonical = (sources: readonly SchedulePluginEventSource[]) => JSON.stringify(
    [...sources].map((source) => [
      source.plugin,
      [...new Set(source.events ?? [])].sort(),
      (source.filters ?? []).map((filter) => [filter.field, filter.operator, filter.value]).sort((x, y) =>
        JSON.stringify(x).localeCompare(JSON.stringify(y))),
    ]).sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
  );
  return canonical(a) === canonical(b);
}

export function toPluginWebhookEvent(
  plugin: string,
  event: PluginPublishedEvent,
  receivedAt: number,
  priorityFields?: Iterable<string>,
): ScheduleWebhookEvent {
  let budget: number = PLUGIN_EVENT_LIMITS.persistedFieldChars;
  let truncated = false;
  const omittedFields: string[] = [];
  const fields: Record<string, string | number | boolean> = {};
  const orderedKeys: string[] = [];
  const seenKeys = new Set<string>();
  for (const key of priorityFields ?? []) {
    if (Object.hasOwn(event.data, key) && !seenKeys.has(key)) {
      seenKeys.add(key);
      orderedKeys.push(key);
    }
  }
  for (const key of Object.keys(event.data)) {
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      orderedKeys.push(key);
    }
  }
  for (const key of orderedKeys) {
    const value = event.data[key]!;
    const cost = key.length + (typeof value === 'string' ? Math.min(value.length, PLUGIN_EVENT_LIMITS.persistedFieldValueChars) : String(value).length);
    if (cost > budget) {
      truncated = true;
      if (omittedFields.length < 64) omittedFields.push(key);
      continue;
    }
    budget -= cost;
    if (typeof value === 'string' && value.length > PLUGIN_EVENT_LIMITS.persistedFieldValueChars) {
      truncated = true;
      Object.defineProperty(fields, key, { value: value.slice(0, PLUGIN_EVENT_LIMITS.persistedFieldValueChars), enumerable: true, configurable: true, writable: true });
    } else {
      Object.defineProperty(fields, key, { value, enumerable: true, configurable: true, writable: true });
    }
  }
  const subject = event.subject?.trim().slice(0, PLUGIN_EVENT_LIMITS.subjectChars);
  return {
    deliveryId: `${pluginEventSourceId(plugin)}:${event.id}`,
    event: event.type,
    receivedAt,
    source: pluginEventSourceId(plugin),
    occurredAt: event.occurredAt,
    ...(subject ? { subject } : {}),
    ...(Object.keys(fields).length ? { fields } : {}),
    ...(truncated ? { fieldsTruncated: true as const } : {}),
    ...(omittedFields.length ? { omittedFields } : {}),
  };
}

type SubscribingSchedule = {
  status: string;
  expireAt?: number;
  webhookTrigger?: { source?: { preset: string; sources?: readonly SchedulePluginEventSource[] } };
};

export interface PluginEventSubscription {
  events?: string[];
  filters?: SchedulePluginEventFilter[];
}

export const PLUGIN_EVENT_SUBSCRIPTIONS_PER_PLUGIN = 200;

export function pluginEventSubscriptions(schedules: readonly SubscribingSchedule[], now = Date.now()): Map<string, PluginEventSubscription[]> {
  const result = new Map<string, PluginEventSubscription[]>();
  const seen = new Map<string, Set<string>>();
  for (const schedule of schedules) {
    const source = schedule.webhookTrigger?.source;
    if (schedule.status !== 'active' || (schedule.expireAt !== undefined && schedule.expireAt <= now)) continue;
    if (source?.preset !== 'plugin') continue;
    for (const item of source.sources ?? []) {
      const list = result.get(item.plugin) ?? [];
      const keys = seen.get(item.plugin) ?? new Set<string>();
      result.set(item.plugin, list);
      seen.set(item.plugin, keys);
      const events = [...new Set(item.events ?? [])].sort();
      const filters = (item.filters ?? []).map((filter) => ({ field: filter.field, operator: filter.operator, value: filter.value }))
        .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
      const key = JSON.stringify([events, filters]);
      if (keys.has(key) || list.length >= PLUGIN_EVENT_SUBSCRIPTIONS_PER_PLUGIN) continue;
      keys.add(key);
      list.push({ ...(events.length ? { events } : {}), ...(filters.length ? { filters } : {}) });
    }
  }
  return result;
}

export function subscribedEventPlugins(schedules: readonly SubscribingSchedule[], now = Date.now()): Set<string> {
  return new Set(pluginEventSubscriptions(schedules, now).keys());
}
