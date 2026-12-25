import type { AgentKind } from "./types.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const AGENT_KINDS: readonly AgentKind[] = ["claude-code", "codex", "pi"];

function isAgentKind(value: unknown): value is AgentKind {
  return (
    typeof value === "string" &&
    (AGENT_KINDS as readonly string[]).includes(value)
  );
}

function isDeclared(agent: unknown, declaredRuntimes: readonly string[]) {
  return isAgentKind(agent) && declaredRuntimes.includes(agent);
}

function hasMalformedEngineFields(
  model: unknown,
  declaredRuntimes: readonly string[],
): boolean {
  if (!isPlainObject(model)) return false;
  const { engines, engineOverrides } = model;
  if (
    engines !== undefined &&
    (!Array.isArray(engines) ||
      engines.length === 0 ||
      !engines.every((agent) => isDeclared(agent, declaredRuntimes)))
  ) {
    return true;
  }
  return (
    engineOverrides !== undefined &&
    (!isPlainObject(engineOverrides) ||
      !Object.entries(engineOverrides).every(
        ([agent, override]) =>
          isDeclared(agent, declaredRuntimes) && isPlainObject(override),
      ))
  );
}

export function expandPresetModels<T>(preset: T): T {
  if (!preset || typeof preset !== "object" || Array.isArray(preset))
    return preset;
  const source = preset as Record<string, unknown>;
  if (!Array.isArray(source.models)) return preset;
  const models = source.models as unknown[];
  const runtimes =
    source.runtimes &&
    typeof source.runtimes === "object" &&
    !Array.isArray(source.runtimes)
      ? (source.runtimes as Record<string, unknown>)
      : {};
  const declaredRuntimes = Object.keys(runtimes);
  if (models.some((model) => hasMalformedEngineFields(model, declaredRuntimes)))
    return preset;
  const expanded = Object.fromEntries(
    Object.entries(runtimes).map(([agent, runtime]) => {
      if (!runtime || typeof runtime !== "object" || Array.isArray(runtime))
        return [agent, runtime];
      const list = models.flatMap((model) => {
        if (!model || typeof model !== "object" || Array.isArray(model))
          return [model];
        const { engines, engineOverrides, ...shared } = model as Record<
          string,
          unknown
        >;
        if (Array.isArray(engines) && !engines.includes(agent)) return [];
        const override =
          engineOverrides &&
          typeof engineOverrides === "object" &&
          !Array.isArray(engineOverrides)
            ? (engineOverrides as Record<string, unknown>)[agent]
            : undefined;
        return [
          {
            ...shared,
            ...(override &&
            typeof override === "object" &&
            !Array.isArray(override)
              ? override
              : {}),
          },
        ];
      });
      return [agent, { ...runtime, models: list }];
    }),
  );
  const { models: _models, ...rest } = source;
  return { ...rest, runtimes: expanded } as T;
}
