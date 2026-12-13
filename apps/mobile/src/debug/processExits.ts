import { mobileDebugLog } from "./mobileDebugLog";

export type ProcessExit = {
  at: number;
  reason: string;
  status?: number;
  importance?: number;
  process?: string;
  pssKb?: number;
  rssKb?: number;
  description?: string;
  thread?: string;
  frames: string[];
};

const MAX_EXITS = 10;
const MAX_FRAMES = 30;
const MAX_TEXT = 300;
const ABNORMAL = new Set([
  "crash",
  "crash-native",
  "java-exception",
  "anr",
  "low-memory",
  "excessive-resource-usage",
  "signaled",
  "initialization-failure",
]);

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value.slice(0, MAX_TEXT) : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function normalizeProcessExits(value: unknown): ProcessExit[] {
  if (!Array.isArray(value)) return [];
  const exits: ProcessExit[] = [];
  for (const item of value.slice(0, MAX_EXITS)) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const at = finite(raw.at);
    const reason = text(raw.reason);
    if (at === undefined || reason === undefined) continue;
    const exit: ProcessExit = {
      at,
      reason,
      frames: Array.isArray(raw.frames)
        ? raw.frames.flatMap((frame) => text(frame) ?? []).slice(0, MAX_FRAMES)
        : [],
    };
    for (const key of ["status", "importance", "pssKb", "rssKb"] as const) {
      const number = finite(raw[key]);
      if (number !== undefined) exit[key] = number;
    }
    for (const key of ["process", "description", "thread"] as const) {
      const value = text(raw[key]);
      if (value !== undefined) exit[key] = value;
    }
    exits.push(exit);
  }
  return exits;
}

export function processExitLevel(reason: string): "error" | "info" {
  return ABNORMAL.has(reason) ? "error" : "info";
}

export async function logPreviousProcessExits(
  take: () => Promise<unknown>,
): Promise<number> {
  let raw: unknown;
  try {
    raw = await take();
  } catch {
    return 0;
  }
  const exits = normalizeProcessExits(raw);
  for (const exit of exits)
    mobileDebugLog(processExitLevel(exit.reason), "lifecycle", "previous process exit", exit);
  return exits.length;
}

export function takeNativeProcessExitsSafely(): Promise<unknown> {
  try {
    const mod = require("../../modules/cindy-remote-presentation/src") as {
      takeNativeProcessExits?: () => Promise<unknown>;
    };
    return typeof mod.takeNativeProcessExits === "function"
      ? mod.takeNativeProcessExits()
      : Promise.resolve([]);
  } catch {
    return Promise.resolve([]);
  }
}
