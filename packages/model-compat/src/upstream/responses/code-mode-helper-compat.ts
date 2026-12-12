import {
  isCompletePatchEnvelope,
  normalizeApplyPatchDelimiters,
  unwrapFreeformToolInput,
} from "./apply-patch-envelope";
import { declaresCodeModeExec } from "../types/tools";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function unwrapPatchInput(value: string): string {
  try {
    const parsed: unknown = JSON.parse(value);
    if (isPlainObject(parsed)) {
      if (typeof parsed.input === "string") return parsed.input;
      if (typeof parsed.patch === "string") return parsed.patch;
    }
  } catch {
  }
  return value;
}

export function compileCodeModeHelperInput(argumentsText: unknown, toolName: string): string {
  if (typeof argumentsText !== "string") return "";
  if (toolName === "apply_patch") {
    const patch = normalizeApplyPatchDelimiters(unwrapPatchInput(argumentsText));
    return `const result = await tools.apply_patch(${JSON.stringify(patch)});\ntext(result);`;
  }
  let parsed: unknown = argumentsText;
  try {
    parsed = JSON.parse(argumentsText);
  } catch {
  }
  const args: unknown = isPlainObject(parsed) ? { ...parsed } : parsed;
  if (
    toolName === "shell_command"
    && isPlainObject(args)
    && typeof args.command === "string"
    && args.cmd === undefined
  ) {
    args.cmd = args.command;
    delete args.command;
  }
  if (toolName === "write_stdin") {
    return `const result = await tools.write_stdin(${JSON.stringify(args)});\ntext(result);`;
  }
  return `const result = await tools.exec_command(${JSON.stringify(args)});\ntext(result);`;
}

export function resolveCodeModeHelperName(
  codeModeHelperName: string | undefined,
  toolName: string,
  argumentsText: unknown,
  namespace?: string,
  declaredNames?: ReadonlySet<string>,
): string | undefined {
  if (codeModeHelperName) return codeModeHelperName;
  if (toolName !== "exec" || namespace !== undefined) return undefined;
  if (!declaresCodeModeExec(declaredNames)) return undefined;
  if (typeof argumentsText !== "string" || argumentsText === "") return undefined;
  return isCompletePatchEnvelope(unwrapFreeformToolInput(argumentsText)) ? "apply_patch" : undefined;
}
