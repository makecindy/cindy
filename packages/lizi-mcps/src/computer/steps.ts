import type { ComputerMcpToolName } from '../types.js';

const MODIFIER_KEYS = new Set([
  'cmd', 'command', 'super', 'meta', 'win', 'windows',
  'shift', 'option', 'alt', 'ctrl', 'control', 'fn',
]);

export function splitComputerHotkey(keys: unknown) {
  const parts = Array.isArray(keys)
    ? keys.filter((part): part is string => typeof part === 'string')
      .flatMap((part) => part.length > 1 && part.includes('+') ? part.split('+') : [part])
      .map((part) => part.length > 1 ? part.trim() : part)
      .map((part) => part.toLowerCase() === 'opt' ? 'option' : part)
      .filter(Boolean)
    : [];
  const modifiers = parts.filter((part) => MODIFIER_KEYS.has(part.toLowerCase())).map((part) => part.toLowerCase());
  const pressed = parts.filter((part) => !MODIFIER_KEYS.has(part.toLowerCase()));
  return { pressed, modifiers };
}

export const RUN_STEPS_MAX_STEPS = 16;

export const RUN_STEPS_ALLOWED_TOOLS = [
  'click',
  'double_click',
  'right_click',
  'drag',
  'type_text',
  'set_value',
  'press_key',
  'hotkey',
  'scroll',
  'invoke_menu',
  'bring_to_front',
  'set_window_frame',
] as const satisfies readonly ComputerMcpToolName[];

export const RUN_STEPS_ELEMENT_LOCATOR_TOOLS: ReadonlySet<string> = new Set([
  'click',
  'double_click',
  'right_click',
  'type_text',
  'set_value',
  'press_key',
  'scroll',
]);

export const RUN_STEPS_POST_ACTION_WAIT_TOOLS: ReadonlySet<string> = new Set([
  'click',
  'double_click',
  'right_click',
]);

const RUN_STEPS_ALLOWED_TOOL_NAMES: ReadonlySet<string> = new Set(RUN_STEPS_ALLOWED_TOOLS);

export interface NormalizedRunStep {
  tool: string;
  args: Record<string, unknown>;
}

export type NormalizeRunStepResult =
  | { ok: true; step: NormalizedRunStep }
  | { ok: false; message: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function withFlattenedArgs(tool: string, entries: Array<[string, unknown]>): NormalizeRunStepResult {
  const args: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    if (RUN_STEPS_ALLOWED_TOOL_NAMES.has(key)) {
      return {
        ok: false,
        message: 'A step cannot mix {tool,args}, flattened {tool,...args} and single-key {click:{...}} forms.',
      };
    }
    args[key] = value;
  }
  return { ok: true, step: { tool, args } };
}

export function normalizeRunStep(raw: unknown): NormalizeRunStepResult {
  if (!isPlainRecord(raw)) {
    return { ok: false, message: 'Each run_steps step must be an object.' };
  }
  const keys = Object.keys(raw);
  if (keys.length === 0) {
    return { ok: false, message: 'Each run_steps step must name a tool and arguments.' };
  }
  if (Object.hasOwn(raw, 'tool')) {
    const tool = raw.tool;
    if (typeof tool !== 'string' || tool.length === 0 || tool !== tool.trim()) {
      return { ok: false, message: 'Step tool must be a non-empty tool name.' };
    }
    if (Object.hasOwn(raw, 'args')) {
      if (keys.some((key) => key !== 'tool' && key !== 'args')) {
        return {
          ok: false,
          message: Object.hasOwn(raw, 'delay_ms')
            ? 'A step cannot mix args with flattened step arguments. Set the inter-step delay_ms (0-2000) on run_steps itself.'
            : 'A step cannot mix args with flattened step arguments. Put all action arguments inside args, or flatten them all.',
        };
      }
      const args = raw.args;
      if (args === undefined) return { ok: true, step: { tool, args: {} } };
      if (!isPlainRecord(args)) {
        return { ok: false, message: 'Step args must be an object.' };
      }
      return { ok: true, step: { tool, args: { ...args } } };
    }
    return withFlattenedArgs(
      tool,
      keys.filter((key) => key !== 'tool').map((key) => [key, raw[key]]),
    );
  }
  if (keys.length !== 1) {
    return {
      ok: false,
      message: 'Each run_steps step must use {tool,args}, flattened {tool,...args}, or a single-key {click:{...}} object.',
    };
  }
  const tool = keys[0]!;
  if (!RUN_STEPS_ALLOWED_TOOL_NAMES.has(tool)) {
    return { ok: false, message: `Unknown run_steps step form or tool: ${tool}.` };
  }
  const args = raw[tool];
  if (!isPlainRecord(args)) {
    return { ok: false, message: `Step ${tool} must map to an argument object.` };
  }
  return { ok: true, step: { tool, args: { ...args } } };
}
