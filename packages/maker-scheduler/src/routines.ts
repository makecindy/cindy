import type { AgentKind, PreRunHookConfig, PreRunPluginConfig, Schedule } from "./types.js";
import { normalizePreRunPlugin } from "./types.js";
import { nextRun } from "./engine/cron.js";

export interface RoutineEvent {
  id: string;
  type: string;
  occurredAt: number;
  subject?: string;
  data: Record<string, string | number | boolean>;
  originRoutineId?: string;
}

export type RoutineTrigger =
  | { id: string; kind: "cron"; expression: string; timezone: string }
  | { id: string; kind: "interval"; intervalMs: number; anchorMs?: number }
  | { id: string; kind: "once"; at: number }
  | {
      id: string;
      kind: "event";
      sourceId: string;
      eventType: string;
      filters: Array<{
        field: string;
        operator: "equals" | "contains" | "not-equals";
        value: string;
      }>;
    };

export type RoutineBuiltin = "follow-up" | "nightly-learning";

export interface RoutineModel {
  agentKind: AgentKind;
  agentDeviceId?: string | null;
  model: string;
  providerId?: string | null;
  effort?: Schedule['effort'];
  fastMode?: Schedule['fastMode'];
}

export type RoutineSessionMode = "persistent" | "fresh";

export type RoutineDelivery =
  | { kind: 'companion'; mode: 'direct' | 'process' }
  | { kind: 'im'; targetId: string }
  | { kind: 'none' };

export interface Routine {
  activity?: "queued" | "running";
  id: string;
  botId: string;
  name: string;
  prompt: string;
  enabled: boolean;
  triggers: RoutineTrigger[];
  silentWhenIdle?: boolean;
  preRunHook?: PreRunHookConfig | null;
  preRunPlugin?: PreRunPluginConfig | null;
  modelOverride?: RoutineModel | null;
  sessionMode?: RoutineSessionMode;
  delivery?: RoutineDelivery;
  builtin?: RoutineBuiltin;
  builtinVersion?: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export type RoutineInput = Pick<
  Routine,
  "name" | "prompt" | "enabled" | "triggers" | "silentWhenIdle" | "preRunHook" | "preRunPlugin" | "modelOverride"
  | "sessionMode" | "delivery"
>;

export interface RoutineRun {
  id: string;
  routineId: string;
  revision: number;
  triggerIds: string[];
  events: Array<{ sourceId: string; event: RoutineEvent }>;
  status:
    "queued" | "running" | "success" | "failed" | "interrupted" | "cancelled" | "skipped";
  createdAt: number;
  finishedAt?: number;
  error?: string;
  scheduleRunId?: string;
  sessionId?: string;
  resultText?: string;
  delivery?: { status: 'delivered' | 'failed' | 'suppressed'; error?: string };
}

export interface RoutineState {
  version: 1;
  routines: Routine[];
  runs: RoutineRun[];
  receipts: Record<string, number>;
  next: Record<string, number>;
  pausedBotIds?: string[];
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an object");
  return value as Record<string, unknown>;
}

function string(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`Expected nonempty text of at most ${max} characters`);
  }
  return value;
}

export function parseRoutineInput(value: unknown): RoutineInput {
  const input = record(value);
  if (typeof input.enabled !== "boolean")
    throw new Error("enabled must be boolean");
  if (
    !Array.isArray(input.triggers) ||
    (input.enabled && input.triggers.length < 1) ||
    input.triggers.length > 32
  ) {
    throw new Error("An enabled routine requires between 1 and 32 triggers; disabled drafts allow none");
  }
  const triggers = input.triggers.map((raw): RoutineTrigger => {
    const trigger = record(raw);
    const id = string(trigger.id, 128);
    if (trigger.kind === "cron") {
      const expression = string(trigger.expression, 128);
      const timezone = string(trigger.timezone, 128);
      nextRun(expression, Date.now(), timezone);
      return { id, kind: "cron", expression, timezone };
    }
    if (trigger.kind === "interval") {
      if (
        !Number.isSafeInteger(trigger.intervalMs) ||
        Number(trigger.intervalMs) < 60_000
      ) {
        throw new Error("Interval must be an integer of at least one minute");
      }
      if (trigger.anchorMs !== undefined && (!Number.isSafeInteger(trigger.anchorMs) || Number(trigger.anchorMs) < 0))
        throw new Error("Invalid interval anchor");
      return { id, kind: "interval", intervalMs: Number(trigger.intervalMs),
        ...(trigger.anchorMs === undefined ? {} : { anchorMs: Number(trigger.anchorMs) }) };
    }
    if (trigger.kind === "once") {
      if (!Number.isSafeInteger(trigger.at) || Number(trigger.at) < 0)
        throw new Error("Invalid one-time trigger");
      return { id, kind: "once", at: Number(trigger.at) };
    }
    if (
      trigger.kind !== "event" ||
      !Array.isArray(trigger.filters) ||
      trigger.filters.length > 16
    ) {
      throw new Error("Invalid event trigger");
    }
    return {
      id,
      kind: "event",
      sourceId: string(trigger.sourceId, 200),
      eventType: string(trigger.eventType, 200),
      filters: trigger.filters.map((rawFilter) => {
        const filter = record(rawFilter);
        if (
          !["equals", "contains", "not-equals"].includes(
            String(filter.operator),
          )
        ) {
          throw new Error("Invalid filter operator");
        }
        return {
          field: string(filter.field, 128),
          operator: filter.operator as "equals" | "contains" | "not-equals",
          value: string(filter.value, 2000),
        };
      }),
    };
  });
  if (new Set(triggers.map((trigger) => trigger.id)).size !== triggers.length) {
    throw new Error("Trigger IDs must be unique");
  }
  if (input.silentWhenIdle !== undefined && typeof input.silentWhenIdle !== "boolean")
    throw new Error("silentWhenIdle must be boolean");
  let preRunHook: PreRunHookConfig | null | undefined;
  if (input.preRunHook === null) preRunHook = null;
  else if (input.preRunHook !== undefined) {
    const hook = record(input.preRunHook);
    if (hook.timeoutMs !== undefined && (!Number.isSafeInteger(hook.timeoutMs) || Number(hook.timeoutMs) <= 0))
      throw new Error("Invalid pre-run check timeout");
    preRunHook = { command: string(hook.command, 32_000),
      ...(hook.timeoutMs === undefined ? {} : { timeoutMs: Number(hook.timeoutMs) }) };
  }
  const preRunPlugin = normalizePreRunPlugin(input.preRunPlugin);
  let modelOverride: RoutineModel | null | undefined;
  if (input.modelOverride === null) modelOverride = null;
  else if (input.modelOverride !== undefined) {
    const model = record(input.modelOverride);
    if (!['claude-code', 'codex', 'pi'].includes(String(model.agentKind))) throw new Error('Invalid routine agent');
    if (model.effort !== undefined && !['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(String(model.effort))) throw new Error('Invalid routine effort');
    if (model.fastMode !== undefined && typeof model.fastMode !== 'boolean' && model.fastMode !== 'ultrafast') throw new Error('Invalid routine fast mode');
    modelOverride = {
      agentKind: model.agentKind as AgentKind,
      model: string(model.model, 512),
      ...(model.agentDeviceId === undefined ? {} : { agentDeviceId: model.agentDeviceId === null || model.agentDeviceId === 'local' ? null : string(model.agentDeviceId, 512) }),
      ...(model.providerId === undefined ? {} : { providerId: model.providerId === null ? null : string(model.providerId, 512) }),
      ...(model.effort === undefined ? {} : { effort: model.effort as RoutineModel['effort'] }),
      ...(model.fastMode === undefined ? {} : { fastMode: model.fastMode as RoutineModel['fastMode'] }),
    };
  }
  let sessionMode: RoutineSessionMode | undefined;
  if (input.sessionMode !== undefined) {
    if (input.sessionMode !== "persistent" && input.sessionMode !== "fresh")
      throw new Error("Invalid routine session mode");
    sessionMode = input.sessionMode;
  }
  let delivery: RoutineDelivery | undefined;
  if (input.delivery !== undefined) {
    const value = record(input.delivery);
    if (value.kind === 'none') delivery = { kind: 'none' };
    else if (value.kind === 'companion' && (value.mode === 'direct' || value.mode === 'process'))
      delivery = { kind: 'companion', mode: value.mode };
    else if (value.kind === 'im') delivery = { kind: 'im', targetId: string(value.targetId, 4096) };
    else throw new Error('Invalid routine delivery');
  }
  return {
    ...(delivery === undefined ? {} : { delivery }),
    ...(modelOverride === undefined ? {} : { modelOverride }),
    ...(input.silentWhenIdle === undefined ? {} : { silentWhenIdle: input.silentWhenIdle as boolean }),
    ...(preRunHook === undefined ? {} : { preRunHook }),
    ...(preRunPlugin === undefined ? {} : { preRunPlugin }),
    ...(sessionMode === undefined ? {} : { sessionMode }),
    name: string(input.name, 200),
    prompt: string(input.prompt, 100_000),
    enabled: input.enabled,
    triggers,
  };
}

export function parseRoutineEvent(value: unknown): RoutineEvent {
  const event = record(value);
  const rawData = record(event.data);
  if (Object.keys(rawData).length > 64)
    throw new Error("Too many event fields");
  const data: RoutineEvent["data"] = {};
  for (const [key, field] of Object.entries(rawData)) {
    string(key, 128);
    if (
      typeof field !== "string" &&
      typeof field !== "number" &&
      typeof field !== "boolean"
    ) {
      throw new Error(
        "Event fields must be strings, finite numbers or booleans",
      );
    }
    if (
      (typeof field === "number" && !Number.isFinite(field)) ||
      (typeof field === "string" && field.length > 8000)
    ) {
      throw new Error("Invalid event field");
    }
    Object.defineProperty(data, key, {
      value: field,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  if (JSON.stringify(data).length > 32_000)
    throw new Error("Event payload is too large");
  if (
    typeof event.occurredAt !== "number" ||
    !Number.isSafeInteger(event.occurredAt) ||
    event.occurredAt < 0
  ) {
    throw new Error("Invalid event timestamp");
  }
  return {
    id: string(event.id, 256),
    type: string(event.type, 200),
    occurredAt: event.occurredAt,
    data,
    ...(event.subject === undefined
      ? {}
      : { subject: string(event.subject, 1000) }),
    ...(event.originRoutineId === undefined
      ? {}
      : { originRoutineId: string(event.originRoutineId, 128) }),
  };
}
