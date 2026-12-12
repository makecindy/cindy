type Effort = string;

export function modelDefaultEffort(model: {
  defaultEffort?: Effort | null;
  perAgent?: Partial<Record<string, { defaultEffort?: Effort | null }>>;
}): Effort | null | undefined {
  if (model.defaultEffort !== undefined) return model.defaultEffort;
  const legacy = [...new Set(Object.values(model.perAgent ?? {})
    .flatMap((override) => override?.defaultEffort !== undefined ? [override.defaultEffort] : []))];
  if (legacy.length <= 1) return legacy[0];
  return lowestEffort(legacy.filter((effort): effort is string => effort !== null));
}

export function defaultEffortForCapabilities<T extends string>(efforts: readonly T[]): T | null {
  for (const preferred of ['medium', 'high', 'low', 'xhigh', 'max', 'minimal', 'ultra', 'persistent']) {
    const supported = efforts.find((effort) => effort === preferred);
    if (supported !== undefined) return supported;
  }
  return efforts[0] ?? null;
}

export function resolveEffort(args: {
  efforts: readonly Effort[];
  defaultEffort: Effort | null;
  activeEffort: Effort;
  preferred?: Effort;
  providerEffort?: Effort;
  rememberedEffort?: Effort;
}): Effort {
  const { efforts, defaultEffort, activeEffort, preferred, providerEffort, rememberedEffort } = args;
  if (efforts.length === 0) return 'low';
  const ok = (e: Effort | undefined): e is Effort => !!e && efforts.includes(e);
  if (ok(preferred)) return preferred;
  if (ok(providerEffort)) return providerEffort;
  if (ok(rememberedEffort)) return rememberedEffort;
  if (efforts.includes(activeEffort)) return activeEffort;
  if (ok(defaultEffort ?? undefined)) return defaultEffort as Effort;
  return efforts[0];
}

export function resolveRequestedEffort(args: {
  requested?: Effort;
  efforts: readonly Effort[];
  defaultEffort: Effort | null;
  activeEffort: Effort;
  preferred?: Effort;
  providerEffort?: Effort;
  rememberedEffort?: Effort;
}): Effort {
  const { requested, efforts, ...rest } = args;
  if (requested && (efforts.length === 0 || efforts.includes(requested))) {
    return requested;
  }
  return resolveEffort({ efforts, ...rest });
}

export function resolveRemoteSwitchEffort(args: {
  efforts: readonly Effort[];
  requested: Effort;
  currentEffort: Effort;
}): Effort {
  return args.efforts.length > 0 ? args.requested : args.currentEffort;
}

export function composeAtomicModelSelection(args: {
  efforts: readonly Effort[];
  effort: Effort;
  fastSupported: boolean;
  requestedFast: boolean | 'ultrafast';
}): { effort: Effort | null; fastMode: boolean | 'ultrafast' } {
  return {
    effort: args.efforts.length === 0 ? null : args.effort,
    fastMode: args.fastSupported && args.requestedFast,
  };
}

export function resolveIntentReselectEffort(
  selectedEffort: string | undefined,
  intentEffort?: string,
): string | undefined {
  if (typeof selectedEffort === 'string') {
    return selectedEffort || undefined;
  }
  return intentEffort || undefined;
}

export function resolveProviderSwitchEffort(args: {
  efforts: readonly Effort[];
  defaultEffort: Effort | null;
  providerEffort?: Effort;
  preferred?: Effort;
  fallbackEffort: Effort;
}): Effort {
  const { efforts, defaultEffort, providerEffort, preferred, fallbackEffort } = args;
  if (efforts.length === 0) return fallbackEffort;
  const ok = (e: Effort | undefined): e is Effort => !!e && efforts.includes(e);
  if (ok(preferred)) return preferred;
  if (ok(providerEffort)) return providerEffort;
  if (ok(defaultEffort ?? undefined)) return defaultEffort as Effort;
  return efforts[0];
}

export const EFFORT_VALUES = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
] as const;

type CatalogEffort = import('./types.js').Effort;
type _EffortValuesCoverUnion = CatalogEffort extends (typeof EFFORT_VALUES)[number]
  ? true
  : ['EFFORT_VALUES 缺少 types.Effort 的档位', CatalogEffort];
type _EffortValuesNoExtra = (typeof EFFORT_VALUES)[number] extends CatalogEffort
  ? true
  : ['EFFORT_VALUES 含 types.Effort 没有的档位'];
const _effortEnumLock: [_EffortValuesCoverUnion, _EffortValuesNoExtra] = [true, true];
void _effortEnumLock;

const EFFORT_ORDER: readonly Effort[] = EFFORT_VALUES;

export function effortRank(e: Effort): number {
  const i = EFFORT_ORDER.indexOf(e);
  return i === -1 ? EFFORT_ORDER.length : i;
}

export function orderEffortsForDisplay<T extends string>(efforts: readonly T[]): readonly T[] {
  if (efforts.some((effort) => effortRank(effort) === EFFORT_ORDER.length)) return efforts;
  return [...efforts].sort((a, b) => effortRank(a) - effortRank(b));
}

export function lowestEffort(efforts: readonly Effort[]): Effort | null {
  if (!efforts.length) return null;
  let best = efforts[0];
  for (const e of efforts) {
    if (effortRank(e) < effortRank(best)) best = e;
  }
  return best;
}

export function clampEffortToSupported(
  effort: Effort | null | undefined,
  efforts: readonly Effort[] | undefined,
): Effort | null | undefined {
  if (!effort) return effort;
  if (!efforts || efforts.length === 0) return effort;
  if (efforts.includes(effort)) return effort;

  const wantRank = effortRank(effort);
  let best: Effort | undefined;
  let bestRank = -1;
  for (const e of efforts) {
    const r = effortRank(e);
    if (r <= wantRank && r > bestRank) {
      best = e;
      bestRank = r;
    }
  }
  if (best !== undefined) return best;

  let lowest: Effort = efforts[0];
  for (const e of efforts) {
    if (effortRank(e) < effortRank(lowest)) lowest = e;
  }
  return lowest;
}

export function nearestSupportedEffort(
  effort: Effort,
  efforts: readonly Effort[],
): Effort | null {
  if (efforts.includes(effort)) return effort;
  if (effort === 'minimal' && efforts.includes('low')) return 'low';
  if (effort === 'persistent' && efforts.includes('ultra')) return 'ultra';
  if (effort === 'persistent' && efforts.includes('max')) return 'max';
  if (effort === 'persistent' && efforts.includes('xhigh')) return 'xhigh';
  if (effort === 'ultra' && efforts.includes('max')) return 'max';
  if (effort === 'ultra' && efforts.includes('xhigh')) return 'xhigh';
  if (effort === 'max' && efforts.includes('xhigh')) return 'xhigh';
  if (effort === 'xhigh' && efforts.includes('max')) return 'max';
  return null;
}

export function reconcileInvocationEffort<TFallback extends Effort | null | undefined>(args: {
  requested: Effort | null | undefined;
  model: { efforts: readonly Effort[]; defaultEffort: Effort | null } | undefined;
  overrides?: Readonly<Partial<Record<string, Effort>>>;
  modelId?: string;
  noEffortFallback: TFallback;
  noEffortsBehavior?: 'fallback-only' | 'requested-first' | 'override-first';
}): Effort | TFallback {
  const { requested, model, overrides, modelId, noEffortFallback } = args;
  const override =
    modelId !== undefined && overrides !== undefined && Object.hasOwn(overrides, modelId)
      ? overrides[modelId]
      : undefined;
  if (!model || model.efforts.length === 0) {
    const behavior = args.noEffortsBehavior ?? 'fallback-only';
    if (behavior === 'requested-first' && requested) return requested;
    if (behavior === 'override-first' && override) return override;
    return noEffortFallback;
  }
  const ok = (e: Effort | null | undefined): e is Effort => !!e && model.efforts.includes(e);
  if (ok(requested)) return requested;
  if (ok(override)) return override;
  if (ok(model.defaultEffort)) return model.defaultEffort;
  return model.efforts[0];
}
