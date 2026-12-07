interface DefaultModelCandidate {
  id: string;
  mode?: string;
  defaultEnabled?: boolean;
  availability?: string;
  costDiscount?: number;
  newSessionDefault?: readonly string[];
  modalities?: { input: readonly string[]; output: readonly string[] };
}

export function selectDefaultModels(
  models: readonly DefaultModelCandidate[],
  _providerId?: string,
): ReadonlySet<string> {
  return new Set(models.filter(model =>
    model.defaultEnabled !== false && model.availability !== 'requires_payment' &&
    (!model.mode || model.mode === 'chat' || model.mode === 'responses')
  ).map(model => model.id));
}
