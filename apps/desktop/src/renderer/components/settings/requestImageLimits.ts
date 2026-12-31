import { isRequestImageLimit, type CustomProviderConfig, type RequestImageLimit } from '@cindy/model-providers';

type Fields = { max: string; margin: string };
export function imageLimitFields(config?: CustomProviderConfig) {
  const fields = new Map<string, Fields>();
  function add(id: string, limit?: RequestImageLimit) {
    if (!limit) return;
    const current = fields.get(id);
    const max = String(limit.maxImages);
    const margin = String(limit.safetyMargin);
    fields.set(id, current && (current.max !== max || current.margin !== margin)
      ? { max: '?', margin: '?' } : { max, margin });
  }
  for (const runtime of Object.values(config?.runtimes ?? {})) {
    add('', runtime.requestImageLimit);
    for (const model of runtime.models) add(model.id, model.requestImageLimit);
  }
  return fields;
}

export function applyImageLimits(runtimes: CustomProviderConfig['runtimes'], fields: Map<string, Fields>) {
  const parsed = new Map<string, RequestImageLimit>();
  for (const [id, { max, margin }] of fields) {
    if (!max && !margin) continue;
    const limit = { maxImages: Number(max), safetyMargin: Number(margin) };
    if (!/^\d+$/.test(max) || !/^\d*$/.test(margin) || !isRequestImageLimit(limit)) return { invalid: id };
    parsed.set(id, limit);
  }
  for (const runtime of Object.values(runtimes)) {
    runtime.requestImageLimit = parsed.get('');
    runtime.models = runtime.models.map(model => ({ ...model, requestImageLimit: parsed.get(model.id) }));
  }
  return undefined;
}
