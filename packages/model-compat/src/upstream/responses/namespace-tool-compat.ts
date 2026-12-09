import { dottedToolName, namespacedToolName } from "../types";
import { collectResponsesToolGroups } from "./tool-groups";
import { collectAmbiguousDottedAliases, dottedAliasIsUnambiguous, wireToolInnerName } from "./tool-name-aliases";

export interface RoutedNamespaceToolIdentity {
  namespace: string;
  name: string;
  kind: "function" | "custom";
}

export type RoutedNamespaceToolAliases = ReadonlyMap<string, RoutedNamespaceToolIdentity>;

const BUILTIN_FUNCTIONS_NAMESPACE = "functions";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function namespaceIdentity(namespace: string, name: string): string {
  return `${namespace}\u0000${name}`;
}

function isRepresentableName(name: unknown): name is string {
  if (typeof name !== "string" || name.length === 0) return false;
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

type NamespaceGroup = {
  namespace: string;
  children: Record<string, unknown>[];
};

function parseNamespaceGroup(tool: unknown): NamespaceGroup | undefined {
  if (
    !isPlainObject(tool)
    || tool.type !== "namespace"
    || !isRepresentableName(tool.name)
    || !Array.isArray(tool.tools)
  ) return undefined;
  const children: Record<string, unknown>[] = [];
  for (const child of tool.tools) {
    if (!isPlainObject(child) || child.type === "namespace" || !isRepresentableName(child.name)) continue;
    children.push(child);
  }
  return { namespace: tool.name, children };
}

function loweredIdentity(namespace: string, name: string): string {
  return namespace === BUILTIN_FUNCTIONS_NAMESPACE
    ? namespaceIdentity(BUILTIN_FUNCTIONS_NAMESPACE, name)
    : namespaceIdentity(namespace, name);
}

function loweredWireName(namespace: string, name: string): string {
  return namespace === BUILTIN_FUNCTIONS_NAMESPACE ? name : namespacedToolName(namespace, name);
}

function addSelector(
  selectors: Map<string, string | null>,
  selector: string,
  wireName: string,
): void {
  const current = selectors.get(selector);
  if (current === undefined) selectors.set(selector, wireName);
  else if (current !== wireName) selectors.set(selector, null);
}

type NamespaceRewritePlan = {
  aliases: Map<string, RoutedNamespaceToolIdentity>;
  bareWireNames: Set<string>;
  identities: Map<string, string>;
  selectors: Map<string, string | null>;
};

export class NamespaceToolCollisionError extends Error {}

function buildRewritePlan(groups: readonly unknown[][], disambiguate: boolean): NamespaceRewritePlan {
  const aliases = new Map<string, RoutedNamespaceToolIdentity>();
  const bareWireNames = new Set<string>();
  const canonicalWireNames = new Set<string>();
  const identities = new Map<string, string>();
  const selectors = new Map<string, string | null>();
  const wireOwners = new Map<string, string>();
  const reserved = new Set<string>();

  for (const group of groups) for (const tool of group) {
    const name = wireToolInnerName(tool);
    if (isPlainObject(tool) && tool.type !== "namespace" && isRepresentableName(name)) reserved.add(name);
    const parsed = parseNamespaceGroup(tool);
    if (parsed) for (const child of parsed.children) {
      reserved.add(child.name as string);
      reserved.add(loweredWireName(parsed.namespace, child.name as string));
    }
  }

  for (const group of groups) {
    for (const tool of group) {
      const name = wireToolInnerName(tool);
      if (isPlainObject(tool) && tool.type !== "namespace" && isRepresentableName(name)) {
        wireOwners.set(name, loweredIdentity(BUILTIN_FUNCTIONS_NAMESPACE, name));
        bareWireNames.add(name);
        canonicalWireNames.add(name);
        addSelector(selectors, name, name);
      }
      const parsed = disambiguate ? parseNamespaceGroup(tool) : undefined;
      if (parsed?.namespace === BUILTIN_FUNCTIONS_NAMESPACE) {
        for (const child of parsed.children) {
          const name = child.name as string;
          wireOwners.set(name, loweredIdentity(BUILTIN_FUNCTIONS_NAMESPACE, name));
          canonicalWireNames.add(name);
          addSelector(selectors, name, name);
        }
      }
    }
  }

  for (const group of groups) {
    for (const tool of group) {
      const parsed = parseNamespaceGroup(tool);
      if (!parsed) continue;
      for (const child of parsed.children) {
        const childName = child.name as string;
        const identity = loweredIdentity(parsed.namespace, childName);
        let wireName = identities.get(identity) ?? loweredWireName(parsed.namespace, childName);
        const owner = wireOwners.get(wireName);
        if (owner !== undefined && owner !== identity) {
          if (!disambiguate) {
            throw new NamespaceToolCollisionError(
              `namespace tool wire-name collision for "${wireName}"; rename one of the colliding tools`,
            );
          }
          const prefix = wireName;
          let suffix = 2;
          do {
            const tail = `_${suffix++}`;
            wireName = `${prefix.slice(0, 64 - tail.length)}${tail}`;
          } while (reserved.has(wireName));
          reserved.add(wireName);
        }
        wireOwners.set(wireName, identity);
        identities.set(identity, wireName);
        addSelector(selectors, wireName, wireName);
        addSelector(selectors, `${parsed.namespace}.${childName}`, wireName);
        if (!disambiguate || !canonicalWireNames.has(childName)) addSelector(selectors, childName, wireName);
        if (parsed.namespace !== BUILTIN_FUNCTIONS_NAMESPACE) {
          const kind = child.type === "custom" ? "custom" : "function";
          aliases.set(wireName, { namespace: parsed.namespace, name: childName, kind });
        }
      }
    }
  }

  return { aliases, bareWireNames, identities, selectors };
}

function rewriteToolList(
  tools: unknown[],
  plan: NamespaceRewritePlan,
  emitted: Set<string>,
): unknown[] {
  let changed = false;
  const rewritten: unknown[] = [];
  for (const tool of tools) {
    if (isPlainObject(tool) && tool.type === "namespace") {
      changed = true;
      const parsed = parseNamespaceGroup(tool);
      if (!parsed) continue;
      for (const child of parsed.children) {
        const wireName = plan.identities.get(loweredIdentity(parsed.namespace, child.name as string));
        if (
          wireName === undefined
          || (parsed.namespace === BUILTIN_FUNCTIONS_NAMESPACE && plan.bareWireNames.has(wireName))
          || emitted.has(wireName)
        ) continue;
        emitted.add(wireName);
        rewritten.push(wireName === child.name ? child : { ...child, name: wireName });
      }
      continue;
    }
    const name = wireToolInnerName(tool);
    if (isRepresentableName(name)) {
      if (emitted.has(name)) {
        changed = true;
        continue;
      }
      emitted.add(name);
    }
    rewritten.push(tool);
  }
  return changed ? rewritten : tools;
}

function hasMalformedNamespace(value: Record<string, unknown>): boolean {
  return "namespace" in value && typeof value.namespace !== "string";
}

function rewriteNamedSelector(
  value: unknown,
  plan: NamespaceRewritePlan,
  bareFallback: boolean,
): unknown {
  if (!isPlainObject(value) || typeof value.name !== "string") return value;
  if (hasMalformedNamespace(value)) return value;
  const namespace = value.namespace;
  if (typeof namespace !== "string") {
    if (!bareFallback) return value;
    const wireName = plan.selectors.get(value.name) ?? undefined;
    return wireName === undefined || wireName === value.name ? value : { ...value, name: wireName };
  }
  const { namespace: _dropped, ...rest } = value;
  const wireName = plan.identities.get(loweredIdentity(namespace, value.name))
    ?? loweredWireName(namespace, value.name);
  return { ...rest, name: wireName };
}

function rewriteToolChoice(value: unknown, plan: NamespaceRewritePlan): unknown {
  if (!isPlainObject(value)) return value;
  if ((value.type === "function" || value.type === "custom") && typeof value.name === "string") {
    return rewriteNamedSelector(value, plan, true);
  }
  if (value.type !== "allowed_tools" || !Array.isArray(value.tools)) return value;
  let changed = false;
  const tools = value.tools.map(tool => {
    if (!isPlainObject(tool) || typeof tool.name !== "string") return tool;
    const rewritten = rewriteNamedSelector(tool, plan, true);
    changed ||= rewritten !== tool;
    return rewritten;
  });
  return changed ? { ...value, tools } : value;
}

function authorizedAliases(
  aliases: Map<string, RoutedNamespaceToolIdentity>,
  toolChoice: unknown,
): Map<string, RoutedNamespaceToolIdentity> {
  if (toolChoice === undefined || toolChoice === "auto" || toolChoice === "required") return aliases;
  if (toolChoice === "none" || !isPlainObject(toolChoice)) return new Map();

  let authorized: Map<string, "function" | "custom">;
  if (
    (toolChoice.type === "function" || toolChoice.type === "custom")
    && typeof toolChoice.name === "string"
  ) {
    if (hasMalformedNamespace(toolChoice)) return new Map();
    authorized = new Map([[toolChoice.name, toolChoice.type]]);
  } else if (toolChoice.type === "allowed_tools" && Array.isArray(toolChoice.tools)) {
    authorized = new Map();
    for (const tool of toolChoice.tools) {
      if (!isPlainObject(tool)) continue;
      if (tool.type !== "function" && tool.type !== "custom") continue;
      if (typeof tool.name !== "string") continue;
      if (hasMalformedNamespace(tool)) continue;
      authorized.set(tool.name, tool.type);
    }
  } else {
    return new Map();
  }

  return new Map(
    [...aliases].filter(([wireName, identity]) => authorized.get(wireName) === identity.kind),
  );
}

function rewriteInputItem(item: unknown, plan: NamespaceRewritePlan, emitted: Set<string>): unknown {
  if (!isPlainObject(item)) return item;
  if (item.type === "additional_tools" && Array.isArray(item.tools)) {
    const tools = rewriteToolList(item.tools, plan, emitted);
    return tools === item.tools ? item : { ...item, tools };
  }
  if (
    (item.type === "function_call" || item.type === "custom_tool_call")
    && typeof item.name === "string"
  ) return rewriteNamedSelector(item, plan, false);
  return item;
}

export function rewriteRoutedNamespaceToolsForUpstream(
  body: unknown,
  convertedCustomToolNames?: ReadonlySet<string>,
  disambiguate = false,
): {
  body: unknown;
  aliases: Map<string, RoutedNamespaceToolIdentity>;
  declarations: Map<string, RoutedNamespaceToolIdentity>;
} {
  if (!isPlainObject(body)) return { body, aliases: new Map(), declarations: new Map() };
  const groups = collectResponsesToolGroups(body);
  const plan = buildRewritePlan(groups, disambiguate);
  const declarations = new Map(plan.aliases);

  const emitted = new Set<string>();
  const tools = Array.isArray(body.tools) ? rewriteToolList(body.tools, plan, emitted) : body.tools;

  let input = body.input;
  if (Array.isArray(body.input)) {
    let inputChanged = false;
    const rewrittenInput = body.input.map(item => {
      const next = rewriteInputItem(item, plan, emitted);
      if (next !== item) inputChanged = true;
      return next;
    });
    if (inputChanged) input = rewrittenInput;
  }

  const toolChoice = rewriteToolChoice(body.tool_choice, plan);
  const aliases = authorizedAliases(plan.aliases, toolChoice);
  const ambiguousDotted = collectAmbiguousDottedAliases(groups);
  for (const identity of [...aliases.values()]) {
    const dotted = dottedToolName(identity.namespace, identity.name);
    if (dottedAliasIsUnambiguous(identity.namespace, identity.name)
      && !ambiguousDotted.has(dotted) && !plan.bareWireNames.has(dotted)
      && !aliases.has(dotted)) aliases.set(dotted, identity);
  }
  for (const identity of aliases.values()) {
    if (convertedCustomToolNames?.has(namespacedToolName(identity.namespace, identity.name))) identity.kind = "custom";
  }
  return {
    body: {
      ...body,
      ...(tools !== body.tools ? { tools } : {}),
      ...(input !== body.input ? { input } : {}),
      ...(toolChoice !== body.tool_choice ? { tool_choice: toolChoice } : {}),
    },
    aliases,
    declarations,
  };
}

export function restoreRoutedNamespaceCalls(
  value: unknown,
  aliases: RoutedNamespaceToolAliases,
  originalCoordinates: ReadonlySet<string> = new Set([...aliases.values()].map(identity =>
    namespaceIdentity(identity.namespace, identity.name))),
): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const restored = value.map(entry => {
      const result = restoreRoutedNamespaceCalls(entry, aliases, originalCoordinates);
      changed ||= result.changed;
      return result.value;
    });
    return changed ? { value: restored, changed: true } : { value, changed: false };
  }
  if (!isPlainObject(value)) return { value, changed: false };

  let changed = false;
  const restored: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const result = restoreRoutedNamespaceCalls(entry, aliases, originalCoordinates);
    restored[key] = result.value;
    changed ||= result.changed;
  }

  if (
    (value.type === "function_call" || value.type === "custom_tool_call")
    && typeof value.name === "string"
    && !(typeof value.namespace === "string"
      && originalCoordinates.has(namespaceIdentity(value.namespace, value.name)))
  ) {
    const identity = aliases.get(value.name);
    if (identity
      && (value.type !== "custom_tool_call" || identity.kind === "custom")
      && (!Object.hasOwn(value, "namespace") || value.namespace === identity.namespace)) {
      restored.name = identity.name;
      restored.namespace = identity.namespace;
      changed = true;
    }
  }
  return changed ? { value: restored, changed: true } : { value, changed: false };
}

export function restoreRoutedNamespaceCallsInJson(
  text: string,
  aliases: RoutedNamespaceToolAliases,
): string {
  if (aliases.size === 0) return text;
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return text;
  }
  const restored = restoreRoutedNamespaceCalls(payload, aliases);
  return restored.changed ? JSON.stringify(restored.value) : text;
}

export function createRoutedNamespaceCallRestoreRewrite(
  aliases: RoutedNamespaceToolAliases,
): (payload: string) => string {
  return payload => restoreRoutedNamespaceCallsInJson(payload, aliases);
}
