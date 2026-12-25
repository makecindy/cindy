import type { DiscoveredSubagent } from './subagent-definitions.js';

export type SubagentModelDiagnosticKind = 'unknown-model' | 'alias-model';

export interface SubagentModelDiagnostic {
  agent: string;
  filePath: string;
  kind: SubagentModelDiagnosticKind;
  declaredModel: string;
  suggestedModelIds: string[];
  availableModelCount: number;
}

export interface ResolveSubagentModelDefaultInput {
  configuredDefault: string | undefined;
  discovered: readonly DiscoveredSubagent[];
  availableModelIds?: readonly string[];
}

export interface ResolveSubagentModelDefaultResult {
  envSubagentModel?: string;
  diagnostics: SubagentModelDiagnostic[];
}

const MODEL_ALIASES: ReadonlySet<string> = new Set(['sonnet', 'opus', 'haiku', 'fable']);

function stripWireSuffix(model: string): string {
  return model.endsWith('[1m]') ? model.slice(0, -'[1m]'.length) : model;
}

const MAX_SUGGESTIONS = 8;
const MAX_SCORING_CHARS = 256;
const MAX_STEM_SEGMENTS = 8;

export function suggestModelIds(declared: string, available: readonly string[]): string[] {
  const lower = declared.slice(0, MAX_SCORING_CHARS).toLowerCase();
  const ns = lower.includes('/') ? lower.slice(0, lower.indexOf('/') + 1) : '';
  const stem = (lower.match(/[a-z]+/g) ?? [])
    .filter((w) => w.length >= 3 && w !== ns.replace('/', ''))
    .slice(0, MAX_STEM_SEGMENTS);
  const score = (id: string): number => {
    const l = id.toLowerCase();
    if (ns && l.startsWith(ns)) return 0;
    if (stem.some((w) => l.includes(w))) return 1;
    return 2;
  };
  return [...available]
    .map((id, index) => ({ id, rank: score(id), index }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, MAX_SUGGESTIONS)
    .map((e) => e.id);
}

export function resolveSubagentModelDefault(
  input: ResolveSubagentModelDefaultInput,
): ResolveSubagentModelDefaultResult {
  const diagnostics: SubagentModelDiagnostic[] = [];
  const available = input.availableModelIds;
  if (available && available.length > 0) {
    const known = new Set(available.map((id) => stripWireSuffix(id)));
    for (const found of input.discovered) {
      const declared = found.declaredModel;
      if (declared === undefined) continue;
      const base = (d: SubagentModelDiagnosticKind): SubagentModelDiagnostic => ({
        agent: found.name,
        filePath: found.filePath,
        kind: d,
        declaredModel: declared,
        suggestedModelIds: suggestModelIds(declared, available),
        availableModelCount: available.length,
      });
      const bare = stripWireSuffix(declared);
      if (MODEL_ALIASES.has(bare.toLowerCase())) {
        diagnostics.push(base('alias-model'));
        continue;
      }
      if (known.has(bare)) continue;
      diagnostics.push(base('unknown-model'));
    }
  }

  const configured = input.configuredDefault?.trim();
  if (!configured) return { diagnostics };

  const someoneDeclared = input.discovered.some((d) => d.declaredModel !== undefined);
  return someoneDeclared ? { diagnostics } : { envSubagentModel: configured, diagnostics };
}

export function reportSubagentModelDiagnostics(
  callback: ((diagnostics: readonly SubagentModelDiagnostic[]) => void) | undefined,
  diagnostics: readonly SubagentModelDiagnostic[],
): void {
  if (!callback || diagnostics.length === 0) return;
  try {
    const returned: unknown = callback(diagnostics);
    if (typeof (returned as { then?: unknown } | undefined)?.then === 'function') {
      void (returned as Promise<unknown>).catch(() => {
      });
    }
  } catch {
  }
}
