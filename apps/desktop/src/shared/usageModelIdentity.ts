import { matchAllowedModelId, modelCandidates } from '@cindy/model-providers/model-identity';

export function canonicalUsageModelId(id: string, mode: 'aliases' | 'all'): string {
  const { aliases, primary } = modelCandidates(id);
  return (mode === 'aliases' ? aliases : primary).at(-1) ?? id;
}

export function publicUsagePolicyModel(models: ReadonlySet<string>, raw: string): string | undefined {
  const exact = raw.trim();
  if (!exact || exact.length > 512 || /(?:^|\/)byok-/i.test(exact)) return;
  return matchAllowedModelId(exact, models);
}
