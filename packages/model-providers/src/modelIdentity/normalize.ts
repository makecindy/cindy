export const ORG_BYOK_PREFIX = /^byok-[^/]+\//i;

const CONTEXT_WINDOW_SUFFIX = /\[\d+[km]\]$/i;
const CLOUD_REGION_DOT_PREFIX = /^(?:global|us|eu|jp|au|ap|apac|in|ca)\./i;
const BEDROCK_VENDOR_DOT_PREFIX =
  /^(?:anthropic|openai|google|xai|meta|amazon|cohere|mistral|deepseek|ai21|twelvelabs|writer)\./i;
const GATEWAY_HOST_PREFIX =
  /^(?:workers-ai\/(?:@cf\/)?|@cf\/|accounts\/fireworks\/(?:models|routers)\/|pro\/|vanchin\/|siliconflow\/|vertex_ai\/)/i;
const TRAILING_EFFORT_DATE_OR_TIER =
  /(?:-(?:minimal|low|medium|high|xhigh|max|ultra)|[-:](?:20\d{2}-\d{2}-\d{2}|20\d{6}|2[4-9]\d{4}|\d{4})|:(?:free|thinking|fast|beta|batch|auto|exacto|nitro|floor|online|extended|discount|promo)|-batch|-v\d+:\d+|(?<=\d)-v\d+)$/i;
const TRAILING_SPEED_OR_ROUTER_TIER = /-(?:ultrafast|fast|spot|thinking|free|promo(?:-\d+)?|discount)$/i;
const ANTHROPIC_DOT_VERSION = /^(claude-(?:opus|sonnet|haiku|fable|mythos)-)(\d{1,3})\.(\d{1,3})(?=$|[-/:])/i;
const HYPHEN_VERSION_NOTATION = /^((?:deepseek-v|glm-|kimi-k|minimax-m|qwen|seed-)(\d{1,2}))-(\d{1,2})(?=$|[-/:])/i;
const FIREWORKS_VERSION_NOTATION = /(^|[-/]|[vkm]|qwen)(\d{1,2})p(\d{1,2})(?=$|[-/:])/gi;
const OLLAMA_SIZE_TAG = /:(\d{1,4}(?:\.\d{1,2})?[bm])$/i;
const VENDOR_STRIP_DEPTH = 2;
const SUFFIX_STRIP_DEPTH = 3;

export interface NormalizedCandidates {
  aliases: string[];
  primary: string[];
  secondary: string[];
}

export interface CandidateOptions {
  vendors: ReadonlySet<string>;
  hosts?: ReadonlySet<string>;
}

function stripKnownPrefix(value: string, prefixes: ReadonlySet<string> | undefined): string {
  if (!prefixes || prefixes.size === 0) return value;
  const slash = value.indexOf('/');
  if (slash <= 0) return value;
  return prefixes.has(value.slice(0, slash).toLowerCase()) ? value.slice(slash + 1) : value;
}

export function stripGatewayHost(value: string): string {
  return value.replace(GATEWAY_HOST_PREFIX, '');
}

export function stripContextWindowSuffix(value: string): string {
  return value.replace(CONTEXT_WINDOW_SUFFIX, '');
}

export function buildNormalizedCandidates(rawModel: string, options: CandidateOptions): NormalizedCandidates {
  const seen = new Set<string>();
  const primary: string[] = [];
  const addPrimary = (cand: string) => {
    const trimmed = cand.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    primary.push(trimmed);
  };
  const eachPrimary = (transform: (cand: string) => string) => {
    for (const cand of [...primary]) {
      const next = transform(cand);
      if (next !== cand) addPrimary(next);
    }
  };
  const versionEquivalents = () => {
    for (const cand of [...primary]) {
      const hyphenClaude = cand.replace(ANTHROPIC_DOT_VERSION, '$1$2-$3');
      if (hyphenClaude !== cand) addPrimary(hyphenClaude);
      const dottedFireworks = cand.replace(FIREWORKS_VERSION_NOTATION, '$1$2.$3');
      if (dottedFireworks !== cand) addPrimary(dottedFireworks);
      const dottedHyphen = cand.replace(HYPHEN_VERSION_NOTATION, '$1.$3');
      if (dottedHyphen !== cand) addPrimary(dottedHyphen);
    }
  };

  addPrimary(stripContextWindowSuffix(rawModel));
  eachPrimary((cand) => stripKnownPrefix(cand, options.hosts));
  eachPrimary((cand) => cand.replace(GATEWAY_HOST_PREFIX, ''));
  eachPrimary((cand) => cand.replace(CLOUD_REGION_DOT_PREFIX, ''));
  eachPrimary((cand) => cand.replace(BEDROCK_VENDOR_DOT_PREFIX, ''));
  for (const cand of [...primary]) {
    const normalizedXai = cand.replace(/^x-ai\//i, 'xai/');
    if (normalizedXai !== cand) addPrimary(normalizedXai);
    const normalizedDeepSeek = cand.replace(/^deepseek-ai\//i, 'deepseek/');
    if (normalizedDeepSeek !== cand) addPrimary(normalizedDeepSeek);
    let stripped = cand;
    for (let i = 0; i < VENDOR_STRIP_DEPTH; i++) {
      const next = stripKnownPrefix(stripped, options.vendors);
      if (next === stripped) break;
      addPrimary(next);
      stripped = next;
    }
  }
  eachPrimary((cand) => cand.replace(OLLAMA_SIZE_TAG, '-$1'));
  versionEquivalents();
  const aliases = [...primary];
  for (const cand of [...primary]) {
    let cur = cand;
    for (let i = 0; i < SUFFIX_STRIP_DEPTH; i++) {
      const next = cur.replace(TRAILING_EFFORT_DATE_OR_TIER, '');
      if (next === cur) break;
      addPrimary(next);
      cur = next;
    }
  }
  versionEquivalents();

  const secondary: string[] = [];
  const addSecondary = (cand: string) => {
    const trimmed = cand.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    secondary.push(trimmed);
  };
  for (const cand of primary) {
    let cur = cand;
    for (let i = 0; i < SUFFIX_STRIP_DEPTH; i++) {
      const strippedSpeed = cur.replace(TRAILING_SPEED_OR_ROUTER_TIER, '');
      const strippedBoth = strippedSpeed.replace(TRAILING_EFFORT_DATE_OR_TIER, '');
      if (strippedSpeed !== cur) addSecondary(strippedSpeed);
      if (strippedBoth !== strippedSpeed) addSecondary(strippedBoth);
      if (strippedBoth === cur) break;
      cur = strippedBoth;
    }
  }

  return { aliases, primary, secondary };
}
