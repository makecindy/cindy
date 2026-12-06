const VENDOR_ID_PREFIX =
  /^(?:chatgpt|codex|openai-codex|x-ai|x-ai-grok|xai|anthropic-claude|anthropic|openai|google|deepseek-ai|deepseek|z-ai|zhipu|zai-org|moonshotai|moonshot|minimax|qwen|alibaba|bytedance-seed|bytedance|tencent|xiaomimimo|xiaomi|meta-llama|meta|nvidia|mistralai|mistral|cohere|amazon|stepfun|baichuan|01-ai|perplexity|microsoft|ibm|poolside|iflytek)\//i;

const TRAILING_VERSION_OR_TIER = /(?:-(?:20\d{6}|\d{4})|:(?:free|thinking|fast|beta|batch|auto))$/i;
export const MODEL_CONTEXT_WINDOW_SUFFIX = /\[\d+[km]\]$/i;
// Identity-changing transforms are fallbacks, applied only after local catalog lookup.
const MODEL_ID_TRANSFORMS = [
  [MODEL_CONTEXT_WINDOW_SUFFIX, ''],
  [/^x-ai\//i, 'xai/'],
  [/^(?:global|us|eu|jp|au|ap)\./i, ''],
  [/^(?:anthropic|meta|amazon|cohere|mistral|deepseek|ai21|twelvelabs|writer)\./i, ''],
  [/^(?:@cf\/|workers-ai\/(?:@cf\/)?|accounts\/fireworks\/(?:models|routers)\/)/i, ''],
  [VENDOR_ID_PREFIX, ''],
  [/-(?:minimal|low|medium|high|xhigh|max|ultra)$/i, '', 'fallback'],
  [TRAILING_VERSION_OR_TIER, '', 'fallback'],
  [/(?:-v\d+:\d+|(?<=\d)-v\d+)$/i, '', 'fallback'],
  [/(claude-(?:opus|sonnet|haiku|fable|mythos)-\d+)\.(\d+)/i, '$1-$2'],
  [/v(\d+)p(\d+)/i, 'v$1.$2'],
] as const;
export const LAST_RESORT_TIER = /-(?:fast|ultrafast|spot|thinking)$/i;
export const BYOK_PREFIX = /^byok-[^/]+\//i;

export function* modelCandidates(initial: string[], mode: 'aliases' | 'all' = 'all'): Iterable<string> {
  const limit = 128;
  const queue = new Set(initial);
  let visited = 0;
  for (const candidate of queue) {
    if (!candidate || candidate.length > 512) continue;
    if (visited++ >= limit) return;
    yield candidate;
    for (const [pattern, replacement, kind] of MODEL_ID_TRANSFORMS) {
      if (mode === 'all' || kind !== 'fallback') {
        queue.add(candidate.replace(pattern, replacement));
      }
    }
  }
}

/** Policy matching never unwraps local BYOK identifiers. Only catalog members can leave the client. */
export function publicUsagePolicyModel(models: ReadonlySet<string>, raw: string): string | undefined {
  const exact = raw.trim();
  if (!exact || exact.length > 512 || /(?:^|\/)byok-/i.test(exact)) return;
  if (!exact.includes('/') && models.has(exact)) return exact;
  const initial = [exact.toLowerCase()];
  const match = (choices: string[]) =>
    choices.find(value => !value.includes('/') && models.has(value)) ??
    choices.map(value => value.replace(/(claude-(?:opus|sonnet|haiku|fable|mythos)-\d+)-(\d+)/i, '$1.$2'))
      .find(value => !value.includes('/') && models.has(value)) ??
    choices.find(value => models.has(value));
  // Prefer the same edition before looking for a compatible base model.
  const sameEdition = match([...modelCandidates(initial, 'aliases')]);
  if (sameEdition) return sameEdition;
  if (models.has(exact)) return exact;
  const candidates = [...modelCandidates(initial)];
  const variant = match(candidates);
  if (variant) return variant;
  const fallback = candidates.flatMap(value => {
    const base = value.replace(LAST_RESORT_TIER, '');
    return base === value ? [] : [base];
  });
  return match([...modelCandidates(fallback)]);
}
