import type { SsePayloadRewrite } from "./sse-payload-rewrite";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export interface SelfNamedNamespaceScrubAuthorization {
  customToolCallNames: ReadonlySet<string>;
  functionCallNames: ReadonlySet<string>;
}

type NamespaceToolAllowed = (namespace: string, name: string, kind: string) => boolean;

function collectBareToolSpecs(
  bareCustomNames: Set<string>,
  bareFunctionNames: Set<string>,
  sameNameNamespacedCustomNames: Set<string>,
  sameNameNamespacedFunctionNames: Set<string>,
  specs: unknown,
  namespaceToolAllowed?: NamespaceToolAllowed,
): void {
  if (!Array.isArray(specs)) return;
  for (const spec of specs) {
    if (!isPlainObject(spec)) continue;
    if (spec.type === "namespace" && Array.isArray(spec.tools)) {
      const namespace = typeof spec.name === "string" ? spec.name : undefined;
      for (const inner of spec.tools) {
        if (!isPlainObject(inner) || typeof inner.name !== "string") continue;
        if (namespace !== "functions" && namespace === inner.name
          && (!namespaceToolAllowed || namespaceToolAllowed(namespace, inner.name, String(inner.type)))) {
          if (inner.type === "custom") sameNameNamespacedCustomNames.add(inner.name);
          else if (inner.type === "function") sameNameNamespacedFunctionNames.add(inner.name);
        }
        if (namespace === "functions") {
          if (inner.type === "custom") bareCustomNames.add(inner.name);
          else if (inner.type === "function") bareFunctionNames.add(inner.name);
        }
      }
      continue;
    }
    const nestedFunction = spec.type === "function" && isPlainObject(spec.function) ? spec.function : undefined;
    const name = typeof spec.name === "string" && spec.name.length > 0
      ? spec.name
      : typeof nestedFunction?.name === "string" && nestedFunction.name.length > 0
        ? nestedFunction.name
        : undefined;
    if (!name) continue;
    const namespace = typeof spec.namespace === "string" ? spec.namespace : undefined;
    if (namespace !== "functions" && namespace === name
      && (!namespaceToolAllowed || namespaceToolAllowed(namespace, name, String(spec.type)))) {
      if (spec.type === "custom") sameNameNamespacedCustomNames.add(name);
      else if (spec.type === "function") sameNameNamespacedFunctionNames.add(name);
    }
    if (!namespace || namespace === "functions") {
      if (spec.type === "custom") bareCustomNames.add(name);
      else if (spec.type === "function") bareFunctionNames.add(name);
    }
  }
}

export function collectSelfNamedNamespaceScrubAuthorization(
  body: unknown,
  authorizedBareCustomToolNames: ReadonlySet<string>,
  authorizedBareFunctionToolNames: ReadonlySet<string>,
  originalBody?: unknown,
  namespaceToolAllowed?: NamespaceToolAllowed,
): SelfNamedNamespaceScrubAuthorization {
  const bareCustomNames = new Set<string>();
  const bareFunctionNames = new Set<string>();
  const sameNameNamespacedCustomNames = new Set<string>();
  const sameNameNamespacedFunctionNames = new Set<string>();
  for (const catalog of [body, originalBody]) {
    if (!isPlainObject(catalog)) continue;
    collectBareToolSpecs(
      bareCustomNames,
      bareFunctionNames,
      sameNameNamespacedCustomNames,
      sameNameNamespacedFunctionNames,
      catalog.tools,
      namespaceToolAllowed,
    );
    if (Array.isArray(catalog.input)) {
      for (const item of catalog.input) {
        if (
          isPlainObject(item)
          && (item.type === "additional_tools" || item.type === "tool_search_output")
        ) {
          collectBareToolSpecs(
            bareCustomNames,
            bareFunctionNames,
            sameNameNamespacedCustomNames,
            sameNameNamespacedFunctionNames,
            item.tools,
            namespaceToolAllowed,
          );
        }
      }
    }
  }
  const authorizedCustomNames = [...bareCustomNames]
    .filter(name => authorizedBareCustomToolNames.has(name));
  const authorizedFunctionNames = new Set([
    ...authorizedCustomNames,
    ...[...bareFunctionNames].filter(name => authorizedBareFunctionToolNames.has(name)),
  ]);
  return {
    customToolCallNames: new Set(
      authorizedCustomNames.filter(name => !sameNameNamespacedCustomNames.has(name)),
    ),
    functionCallNames: new Set(
      [...authorizedFunctionNames].filter(name =>
        !sameNameNamespacedFunctionNames.has(name) && !sameNameNamespacedCustomNames.has(name)),
    ),
  };
}

export function scrubSelfNamedToolCallNamespace(
  value: unknown,
  authorization: SelfNamedNamespaceScrubAuthorization,
): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map(entry => {
      const result = scrubSelfNamedToolCallNamespace(entry, authorization);
      changed ||= result.changed;
      return result.value;
    });
    return changed ? { value: out, changed: true } : { value, changed: false };
  }
  if (!isPlainObject(value)) return { value, changed: false };
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const result = scrubSelfNamedToolCallNamespace(entry, authorization);
    out[key] = result.value;
    changed ||= result.changed;
  }
  const authorizedNames = value.type === "custom_tool_call"
    ? authorization.customToolCallNames
    : value.type === "function_call"
      ? authorization.functionCallNames
      : undefined;
  if (
    authorizedNames
    && typeof value.name === "string"
    && value.name.length > 0
    && value.namespace === value.name
    && authorizedNames.has(value.name)
  ) {
    delete out.namespace;
    changed = true;
  }
  return changed ? { value: out, changed: true } : { value, changed: false };
}

export function scrubSelfNamedToolCallNamespaceInJson(
  text: string,
  authorization: SelfNamedNamespaceScrubAuthorization,
): string {
  if (!text.includes("\"namespace\"")) return text;
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return text;
  }
  const result = scrubSelfNamedToolCallNamespace(payload, authorization);
  return result.changed ? JSON.stringify(result.value) : text;
}

export function createSelfNamedToolCallNamespaceScrubRewrite(
  authorization: SelfNamedNamespaceScrubAuthorization,
): SsePayloadRewrite {
  return payload => scrubSelfNamedToolCallNamespaceInJson(payload, authorization);
}
