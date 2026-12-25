function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function normalizeOpenCodeGoAdditionalTools(body: unknown, responseUrl: string): unknown {
  let destination: URL;
  try {
    destination = new URL(responseUrl);
  } catch {
    return body;
  }
  if (destination.origin !== "https://opencode.ai"
    || !["/zen/go/v1/responses", "/inference/go/openai/v1/responses"].includes(destination.pathname)
    || destination.username || destination.password
    || destination.href.includes("?") || destination.href.includes("#")) return body;
  if (!isRecord(body) || !Array.isArray(body.input)) return body;
  if (body.tools !== undefined && !Array.isArray(body.tools)) return body;

  const input: unknown[] = [];
  const promoted: unknown[] = [];
  let changed = false;
  for (const item of body.input) {
    if (isRecord(item) && item.type === "additional_tools" && Array.isArray(item.tools)) {
      changed = true;
      for (const tool of item.tools) promoted.push(tool);
    } else {
      input.push(item);
    }
  }
  return changed ? { ...body, input, tools: [...(body.tools ?? []), ...promoted] } : body;
}
