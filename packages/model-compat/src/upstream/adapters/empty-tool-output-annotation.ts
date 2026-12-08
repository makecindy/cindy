export const EMPTY_TOOL_OUTPUT_ANNOTATION =
  "[ocx] empty tool output: the tool ran but produced no stdout or return value; do not treat this as success, failure, or user-provided input.";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const TEXT_PART_TYPES = new Set(["text", "input_text", "output_text"]);

export function isWhitespaceOnlyTextPartArray(parts: readonly unknown[]): boolean {
  if (parts.length === 0) return true;
  let joined = "";
  for (const part of parts) {
    if (!isPlainObject(part)) return false;
    if (typeof part.type === "string" && TEXT_PART_TYPES.has(part.type) && typeof part.text === "string") {
      joined += part.text;
      continue;
    }
    if (part.type === "refusal" && typeof part.refusal === "string") {
      joined += part.refusal;
      continue;
    }
    return false;
  }
  return joined.trim() === "";
}
