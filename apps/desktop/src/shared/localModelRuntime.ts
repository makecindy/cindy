import {
  BUNDLED_CATALOG,
  parseLocalModelCatalog,
  type LocalModelCatalog,
  type LocalCatalogModel,
  type LocalModelVariant,
} from '@cindy/model-providers';
import { MANAGED_LLAMACPP_PROVIDER_ID } from './llamaCpp.js';
import {
  initialDownloadProgress,
  isDownloadProgressActive,
  type DownloadProgress,
  type DownloadProgressPhase,
} from './downloadProgress.js';

export const MANAGED_OLLAMA_PROVIDER_ID = 'cindy-local-ollama';
export const MANAGED_LMSTUDIO_PROVIDER_ID = 'cindy-local-lmstudio';

export function isManagedSidecarProviderId(id: string): boolean {
  return id === MANAGED_OLLAMA_PROVIDER_ID || id === MANAGED_LLAMACPP_PROVIDER_ID;
}

export const OLLAMA_LOOPBACK_ORIGIN = 'http://127.0.0.1:11434';
export const OLLAMA_OPENAI_BASE_URL = `${OLLAMA_LOOPBACK_ORIGIN}/v1`;
export const OLLAMA_ANTHROPIC_BASE_URL = OLLAMA_LOOPBACK_ORIGIN;
export const LMSTUDIO_LOOPBACK_ORIGIN = 'http://127.0.0.1:1234';
export const LMSTUDIO_OPENAI_BASE_URL = `${LMSTUDIO_LOOPBACK_ORIGIN}/v1`;
export const LMSTUDIO_ANTHROPIC_BASE_URL = LMSTUDIO_LOOPBACK_ORIGIN;
export const LLAMACPP_OPENAI_BASE_URL = 'http://127.0.0.1:8080/v1';
export const VLLM_OPENAI_BASE_URL = 'http://127.0.0.1:8000/v1';
export const LITELLM_OPENAI_BASE_URL = 'http://127.0.0.1:4000/v1';

export const LOCAL_CONNECT_PRESET_IDS = ['lmstudio'] as const;
export const LOCAL_ADVANCED_PRESET_IDS = ['llamacpp', 'vllm', 'litellm'] as const;

const LOCAL_RUNTIME_BETA_IDS = new Set<string>([
  MANAGED_LLAMACPP_PROVIDER_ID,
  MANAGED_OLLAMA_PROVIDER_ID,
  MANAGED_LMSTUDIO_PROVIDER_ID,
  'ollama',
  'lmstudio',
  'llamacpp',
  'llama-cpp',
  'vllm',
]);

export function isLocalRuntimeBetaProviderId(id: string): boolean {
  if (LOCAL_RUNTIME_BETA_IDS.has(id)) return true;
  return /^(llama-cpp|vllm)-\d+$/.test(id);
}

export const MAC_OLLAMA_APP_PATH = '/Applications/Ollama.app';
export const MAC_OPEN_BIN = '/usr/bin/open';

export const OLLAMA_CURATED_LIBRARY_NAME_RE =
  /^(?:hf\.co\/[a-zA-Z0-9._-]{1,128}\/[a-zA-Z0-9._-]{1,128}|[a-zA-Z0-9._-]{1,128})(?::[a-zA-Z0-9._-]{1,128})?$/;
const OLLAMA_NAME_SEGMENT = '[a-zA-Z0-9._-]{1,128}';
export const OLLAMA_MODEL_NAME_RE = new RegExp(
  `^(?:hf\\.co\\/${OLLAMA_NAME_SEGMENT}\\/${OLLAMA_NAME_SEGMENT}|${OLLAMA_NAME_SEGMENT}(?:\\/${OLLAMA_NAME_SEGMENT})?)(?::${OLLAMA_NAME_SEGMENT})?$`,
);
export const MAX_CURATED_OLLAMA_MODELS = 32;

export type LocalRuntimeId = 'ollama';

export type LocalRuntimeStateKind =
  | 'absent'
  | 'stopped'
  | 'starting'
  | 'ready'
  | 'incompatible'
  | 'port-conflict'
  | 'pulling'
  | 'error';

export type LocalModelIpcOp =
  | 'status'
  | 'start'
  | 'list'
  | 'pull'
  | 'ensureProvider'
  | 'setModelInPicker'
  | 'delete'
  | 'discardPaused'
  | 'install';

export interface LocalRuntimeStatus {
  runtime: LocalRuntimeId;
  kind: LocalRuntimeStateKind;
  appInstalled: boolean;
  canInstallRuntime?: boolean;
  version?: string;
  message?: string;
}

export type LocalRuntimeInstallPhase =
  | 'resolving'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'starting'
  | 'success'
  | 'error'
  | 'cancelled';

export interface LocalRuntimeInstallProgress {
  phase: LocalRuntimeInstallPhase;
  version?: string;
  completed?: number;
  total?: number;
  percent?: number;
  bytesPerSecond?: number;
  done: boolean;
  error?: string;
  download?: DownloadProgress;
}

const INSTALL_DOWNLOAD_PHASE: Record<LocalRuntimeInstallPhase, DownloadProgressPhase> = {
  resolving: 'preparing',
  downloading: 'downloading',
  verifying: 'verifying',
  extracting: 'installing',
  starting: 'installing',
  success: 'completed',
  error: 'failed',
  cancelled: 'cancelled',
};

export function downloadPhaseOfInstall(phase: LocalRuntimeInstallPhase): DownloadProgressPhase {
  return INSTALL_DOWNLOAD_PHASE[phase];
}

export function installDownloadProgress(
  progress: LocalRuntimeInstallProgress,
  last: DownloadProgress | null = null,
): DownloadProgress {
  if (progress.download) return progress.download;
  const phase = downloadPhaseOfInstall(progress.phase);
  const base = last ?? initialDownloadProgress(phase, progress.total ?? null);
  const done = phase === 'completed' && base.total !== null;
  return {
    ...base,
    phase,
    speedBps: 0,
    etaSeconds: null,
    retryReason: undefined,
    ...(done ? { loaded: base.total as number, percent: 100 } : {}),
  };
}

export interface LocalInstalledModel {
  name: string;
  sizeBytes?: number;
  digest?: string;
  contextLength?: number;
  inCindy: boolean;
}

export interface RecommendedLocalModel {
  id: string;
  name: string;
  libraryName: string;
  sizeBytes: number;
  minUnifiedMemoryGb: number;
  appleSiliconOnly: boolean;
}

export interface CuratedOllamaModel extends RecommendedLocalModel {
  aliases: string[];
  descriptions?: LocalCatalogModel['descriptions'];
  runtimeProfile?: LocalCatalogModel['runtimeProfile'];
}

export type OllamaPackaging = 'mxfp8' | 'nvfp4' | 'mlx' | 'q4';

export function detectOllamaPackaging(libraryName: string): OllamaPackaging | null {
  const lowered = libraryName.trim().toLowerCase();
  const tag = lowered.includes(':') ? lowered.slice(lowered.lastIndexOf(':') + 1) : lowered;
  if (tag.includes('mxfp8')) return 'mxfp8';
  if (/(?:^|[-_.])nvfp4(?:$|[-_.])/.test(tag)) return 'nvfp4';
  if (/(?:^|[-_.])mlx(?:$|[-_.])/.test(tag)) return 'mlx';
  if (/(?:^|[-_.])q4(?:$|[-_.])/.test(tag)) return 'q4';
  if (lowered === 'qwen3.8:27b') return 'q4';
  return null;
}

export type LocalModelPullPhase =
  | 'starting'
  | 'manifest'
  | 'downloading'
  | 'verifying'
  | 'writing'
  | 'success'
  | 'error'
  | 'paused'
  | 'cancelled';

export interface LocalModelPullProgress {
  name: string;
  status: string;
  phase: LocalModelPullPhase;
  completed?: number;
  total?: number;
  percent?: number;
  bytesPerSecond?: number;
  done: boolean;
  error?: string;
  download?: DownloadProgress;
}

const PULL_DOWNLOAD_PHASE: Record<LocalModelPullPhase, DownloadProgressPhase> = {
  starting: 'preparing',
  manifest: 'preparing',
  downloading: 'downloading',
  verifying: 'verifying',
  writing: 'installing',
  success: 'completed',
  error: 'failed',
  paused: 'paused',
  cancelled: 'cancelled',
};

export function downloadPhaseOfPull(phase: LocalModelPullPhase): DownloadProgressPhase {
  return PULL_DOWNLOAD_PHASE[phase];
}

export function pullDownloadProgress(progress: LocalModelPullProgress): DownloadProgress {
  const phase = downloadPhaseOfPull(progress.phase);
  if (progress.download) {
    return isDownloadProgressActive(phase)
      ? progress.download
      : {
          ...progress.download,
          phase,
          speedBps: 0,
          etaSeconds: null,
          retryReason: undefined,
          ...(phase === 'completed' ? { percent: 100 } : {}),
        };
  }
  const total = progress.total && progress.total > 0 ? progress.total : null;
  return {
    ...initialDownloadProgress(phase, total),
    loaded: progress.completed ?? 0,
    percent: progress.percent ?? (phase === 'completed' ? 100 : total ? 0 : null),
    speedBps: phase === 'downloading' ? (progress.bytesPerSecond ?? 0) : 0,
  };
}

export type OllamaPullErrorKind =
  | 'not-gguf'
  | 'not-found'
  | 'unauthorized'
  | 'refused'
  | 'permission-denied'
  | 'disk-full'
  | 'generic';

const OLLAMA_PULL_ERROR_KINDS = new Set<OllamaPullErrorKind>([
  'not-gguf',
  'not-found',
  'unauthorized',
  'refused',
  'permission-denied',
  'disk-full',
  'generic',
]);

function pullErrorText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.message;
  if (value && typeof value === 'object' && 'message' in value) {
    const message = (value as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return '';
}

export function isHfMlxPullName(name: string): boolean {
  if (!name.startsWith('hf.co/')) return false;
  const repo = name.slice(name.lastIndexOf('/') + 1).split(':')[0] ?? '';
  return /mlx/i.test(repo) && !/gguf/i.test(name);
}

export function classifyOllamaPullError(value: unknown, pullName?: string): OllamaPullErrorKind {
  const text = pullErrorText(value).toLowerCase();
  const kind = text.match(/ollama \/api\/pull failed \(\d+\): ([a-z-]+)$/)?.[1] ?? text;
  if (OLLAMA_PULL_ERROR_KINDS.has(kind as OllamaPullErrorKind)) return kind as OllamaPullErrorKind;
  if (text.includes('no such host') || /\benotfound\b/.test(text)) return 'generic';
  if (/permission denied|\beacces\b/.test(text)) return 'permission-denied';
  if (/no space left on device|\benospc\b|disk full/.test(text)) return 'disk-full';
  if (text.includes('manifest unknown')) return 'not-found';
  if (pullName && isHfMlxPullName(pullName)) return 'not-gguf';
  if (text.includes('not gguf') || text.includes('not compatible with llama.cpp')) {
    return 'not-gguf';
  }
  if (
    text.includes('401') ||
    text.includes('unauthorized') ||
    text.includes('gated') ||
    text.includes('access denied')
  ) {
    return 'unauthorized';
  }
  if (text.includes('404') || text.includes('not found') || text.includes('file does not exist')) {
    return 'not-found';
  }
  if (
    text.includes('not reachable') ||
    text.includes('econnrefused') ||
    text.includes('connection refused')
  ) {
    return 'refused';
  }
  return 'generic';
}

export function classifyOllamaPullStatus(status: string): LocalModelPullPhase {
  const value = status.toLowerCase();
  if (value.includes('error') || value.includes('fail')) return 'error';
  if (value.includes('success')) return 'success';
  if (value.includes('manifest') && value.includes('pull')) return 'manifest';
  if (value.includes('verif')) return 'verifying';
  if (value.includes('writ')) return 'writing';
  if (value.includes('download') || value.includes('pulling')) return 'downloading';
  if (value.includes('start')) return 'starting';
  return 'downloading';
}

export interface LocalGpuMemory {
  kind: 'nvidia-unified';
  name?: string;
  dedicatedBytes: number;
}

export interface LocalModelRecommendInput {
  platform: NodeJS.Platform;
  arch: string;
  totalmemBytes: number;
  gpu?: LocalGpuMemory;
}

export interface LocalHostHardware {
  kind: 'nvidia-unified';
  gpuName?: string;
  dedicatedGb: number;
  systemGb: number;
  overflowGb: number;
}

const GIB = 1024 * 1024 * 1024;

const BUNDLED_CURATED_CATALOG = BUNDLED_CATALOG.modelRegistry!.localModels!;

function recommendedFromTag(
  id: string,
  name: string,
  spec: LocalModelVariant,
): RecommendedLocalModel {
  return { id, name, ...spec, appleSiliconOnly: spec.appleSiliconOnly === true };
}
export const QWEN38_CURATED_TAGS = new Set(['qwen3.8:27b', 'qwen3.8:27b-mlx', 'qwen3.8:27b-mxfp8']);

export function isOllamaModelName(value: unknown): value is string {
  return typeof value === 'string' && OLLAMA_MODEL_NAME_RE.test(value);
}

export function isCuratedOllamaLibraryName(value: unknown): value is string {
  return typeof value === 'string' && OLLAMA_CURATED_LIBRARY_NAME_RE.test(value);
}

const HF_REPO_SEGMENT = /^[A-Za-z0-9._-]+$/;

export function normalizeOllamaPullName(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (isOllamaModelName(trimmed)) return trimmed;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== 'huggingface.co' && host !== 'www.huggingface.co' && host !== 'hf.co') {
    return null;
  }

  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  if (parts[0] === 'models') parts.shift();
  const owner = parts[0];
  const repo = parts[1];
  if (!owner || !repo || !HF_REPO_SEGMENT.test(owner) || !HF_REPO_SEGMENT.test(repo)) {
    return null;
  }
  if (['datasets', 'spaces', 'organizations', 'login'].includes(owner.toLowerCase())) {
    return null;
  }

  let quant: string | undefined;
  const blobIndex = parts.findIndex(
    (part) => part === 'blob' || part === 'tree' || part === 'resolve',
  );
  if (blobIndex >= 0 && parts[blobIndex + 2]) {
    const file = parts[blobIndex + 2] ?? '';
    const match = file.match(/[-_.]([Qq]\d[\w.-]*|UD-[\w.-]+|iq\d[\w.-]*)\.gguf$/i);
    if (match?.[1]) quant = match[1];
  }
  const queryQuant = parsed.searchParams.get('quant') ?? parsed.searchParams.get('tag');
  if (!quant && queryQuant && HF_REPO_SEGMENT.test(queryQuant)) quant = queryQuant;

  const name = `hf.co/${owner}/${repo}${quant ? `:${quant}` : ''}`;
  return isOllamaModelName(name) ? name : null;
}

export function canonicalOllamaModelRef(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return trimmed;
  const slash = trimmed.lastIndexOf('/');
  const local = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  if (local.includes(':')) return trimmed;
  return `${trimmed}:latest`;
}

export function ollamaModelRefsEqual(left: string, right: string): boolean {
  return canonicalOllamaModelRef(left) === canonicalOllamaModelRef(right);
}

export function parseOllamaVersion(value: string): [number, number, number] {
  const match = value.trim().match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

export function ollamaVersionGte(actual: string, need: string): boolean {
  const left = parseOllamaVersion(actual);
  const right = parseOllamaVersion(need);
  for (let i = 0; i < 3; i += 1) {
    if (left[i]! > right[i]!) return true;
    if (left[i]! < right[i]!) return false;
  }
  return true;
}

export function resolveManagedOllamaAgents(input: {
  version?: string;
  capabilities?: string[];
  requires?: string;
}): Array<'pi' | 'claude-code' | 'codex'> {
  const agents: Array<'pi' | 'claude-code' | 'codex'> = ['pi'];
  if (input.requires && input.version && !ollamaVersionGte(input.version, input.requires)) {
    return agents;
  }
  const caps = new Set((input.capabilities ?? []).map((value) => value.toLowerCase()));
  const toolsOk = caps.has('tools');
  if (toolsOk && (!input.version || ollamaVersionGte(input.version, '0.14.0'))) {
    agents.push('claude-code');
  }
  if (toolsOk && (!input.version || ollamaVersionGte(input.version, '0.13.3'))) {
    agents.push('codex');
  }
  return agents;
}

export function isManagedLocalProviderId(id: string): boolean {
  return (
    id === MANAGED_OLLAMA_PROVIDER_ID ||
    id === MANAGED_LMSTUDIO_PROVIDER_ID ||
    id === MANAGED_LLAMACPP_PROVIDER_ID
  );
}

export function isAppleSilicon(
  input: Pick<LocalModelRecommendInput, 'platform' | 'arch'>,
): boolean {
  return input.platform === 'darwin' && input.arch === 'arm64';
}

export function unifiedMemoryGb(totalmemBytes: number): number {
  if (!Number.isFinite(totalmemBytes) || totalmemBytes <= 0) return 0;
  return Math.floor(totalmemBytes / GIB);
}

const NOMINAL_MEMORY_TIERS_GB = [8, 12, 16, 24, 32, 36, 48, 64, 96, 128, 192, 256, 512];
const NOMINAL_MEMORY_SLACK = 0.06;

export function nominalMemoryGb(bytes: number): number {
  const gib = Number.isFinite(bytes) && bytes > 0 ? bytes / GIB : 0;
  const tier = NOMINAL_MEMORY_TIERS_GB.find((value) => gib <= value);
  if (tier !== undefined && gib >= tier * (1 - NOMINAL_MEMORY_SLACK)) return tier;
  return Math.floor(gib);
}

function nvidiaUnifiedGpu(input: LocalModelRecommendInput): LocalGpuMemory | null {
  const gpu = input.gpu;
  if (input.platform !== 'win32' || input.arch !== 'arm64' || gpu?.kind !== 'nvidia-unified') {
    return null;
  }
  return Number.isFinite(gpu.dedicatedBytes) && gpu.dedicatedBytes >= GIB ? gpu : null;
}

export interface LocalMemoryBudget {
  memoryGb: number;
  budgetBytes: number;
  hardware?: LocalHostHardware;
}

export function localMemoryBudget(input: LocalModelRecommendInput): LocalMemoryBudget {
  const gpu = nvidiaUnifiedGpu(input);
  if (!gpu) {
    return { memoryGb: unifiedMemoryGb(input.totalmemBytes), budgetBytes: input.totalmemBytes };
  }
  const systemBytes = Number.isFinite(input.totalmemBytes) && input.totalmemBytes > 0
    ? input.totalmemBytes
    : 0;
  const memoryGb = nominalMemoryGb(gpu.dedicatedBytes);
  return {
    memoryGb,
    budgetBytes: gpu.dedicatedBytes,
    hardware: {
      kind: gpu.kind,
      ...(gpu.name ? { gpuName: gpu.name } : {}),
      dedicatedGb: Math.round((gpu.dedicatedBytes / GIB) * 10) / 10,
      systemGb: Math.round(systemBytes / GIB),
      overflowGb: Math.max(memoryGb, nominalMemoryGb(gpu.dedicatedBytes + systemBytes)),
    },
  };
}

export function usesSystemMemoryOverflow(
  hardware: Pick<LocalHostHardware, 'overflowGb'> | undefined,
  memoryGb: number,
  needGb: number,
): boolean {
  return hardware !== undefined && needGb > memoryGb && needGb <= hardware.overflowGb;
}

export function isCuratedQwen38Tag(name: string): boolean {
  return QWEN38_CURATED_TAGS.has(name);
}

export function resolveCuratedCatalogSpec(remote?: unknown): LocalModelCatalog {
  return parseLocalModelCatalog(remote) ?? BUNDLED_CURATED_CATALOG;
}

export function findCuratedOllamaModel(
  name: string,
  remote?: unknown,
): LocalCatalogModel | undefined {
  return resolveCuratedCatalogSpec(remote).models.find((m) =>
    m.variants.some((v) => ollamaModelRefsEqual(v.libraryName, name)),
  );
}

export function curatedOllamaDisplayName(name: string, remote?: unknown): string | undefined {
  return findCuratedOllamaModel(name, remote)?.name;
}

export function resolveCuratedOllamaCatalog(
  input: LocalModelRecommendInput,
  remote?: unknown,
): CuratedOllamaModel[] {
  const apple = isAppleSilicon(input);
  const memory = localMemoryBudget(input).memoryGb;
  return resolveCuratedCatalogSpec(remote).models.flatMap((model) => {
    const variants = model.variants.filter((v) => apple || !v.appleSiliconOnly);
    const variant =
      variants.find((v) => memory >= v.minUnifiedMemoryGb) ??
      [...variants].sort((a, b) => a.minUnifiedMemoryGb - b.minUnifiedMemoryGb)[0];
    if (!variant) return [];
    return [
      {
        ...recommendedFromTag(model.id, model.name, variant),
        aliases: model.aliases,
        descriptions: model.descriptions,
        runtimeProfile: model.runtimeProfile,
      },
    ];
  });
}
function fits(model: CuratedOllamaModel, memoryGb: number): boolean {
  return memoryGb >= model.minUnifiedMemoryGb;
}

export type LocalRecommendReason =
  'apple-mxfp8' | 'apple-mlx' | 'generic-27b' | 'high-memory' | 'compact' | 'unknown';

export interface HostModelRecommendation {
  primary: CuratedOllamaModel | null;
  secondary: CuratedOllamaModel | null;
  reason: LocalRecommendReason;
  appleSilicon: boolean;
  memoryGb: number;
  hardware?: LocalHostHardware;
}

export function recommendForHost(
  input: LocalModelRecommendInput,
  remote?: unknown,
): HostModelRecommendation {
  const spec = resolveCuratedCatalogSpec(remote);
  const catalog = resolveCuratedOllamaCatalog(input, remote);
  const { memoryGb, hardware } = localMemoryBudget(input);
  const appleSilicon = isAppleSilicon(input);
  const byId = (id: string) => catalog.find((entry) => entry.id === id);
  const primary =
    memoryGb > 0
      ? (spec.featuredIds.map(byId).find((entry) => entry && fits(entry, memoryGb)) ?? null)
      : null;
  let reason: LocalRecommendReason = memoryGb > 0 ? 'compact' : 'unknown';
  if (primary?.id === 'qwen38-flash-next') reason = 'high-memory';
  if (primary?.id === 'qwen38-27b') {
    reason = !appleSilicon
      ? 'generic-27b'
      : primary.libraryName === 'qwen3.8:27b-mxfp8'
        ? 'apple-mxfp8'
        : 'apple-mlx';
  }
  const coder = spec.featuredIds
    .map(byId)
    .find((entry) => entry && entry.id !== primary?.id && fits(entry, memoryGb));
  const secondary =
    primary && coder && coder.id !== primary.id && fits(coder, memoryGb) ? coder : null;
  return { primary, secondary, reason, appleSilicon, memoryGb, ...(hardware ? { hardware } : {}) };
}

export function pickFeaturedOllamaModels(
  input: LocalModelRecommendInput,
  remote?: unknown,
): CuratedOllamaModel[] {
  const recommendation = recommendForHost(input, remote);
  return [recommendation.primary, recommendation.secondary].filter(
    (entry): entry is CuratedOllamaModel => Boolean(entry),
  );
}

export function resolveOllamaModelLists(
  input: LocalModelRecommendInput,
  remote?: unknown,
): {
  featured: CuratedOllamaModel[];
  catalog: CuratedOllamaModel[];
  memoryGb: number;
  recommendReason: LocalRecommendReason;
  appleSilicon: boolean;
  hardware?: LocalHostHardware;
} {
  const catalog = resolveCuratedOllamaCatalog(input, remote);
  const recommendation = recommendForHost(input, remote);
  return {
    ...(recommendation.hardware ? { hardware: recommendation.hardware } : {}),
    catalog,
    memoryGb: recommendation.memoryGb,
    featured: [recommendation.primary, recommendation.secondary].filter(
      (entry): entry is CuratedOllamaModel => Boolean(entry),
    ),
    recommendReason: recommendation.reason,
    appleSilicon: recommendation.appleSilicon,
  };
}

export function filterCuratedOllamaModels(
  catalog: readonly CuratedOllamaModel[],
  query: string,
): CuratedOllamaModel[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...catalog];
  return catalog.filter((model) => {
    const haystack = [model.id, model.name, model.libraryName, ...model.aliases]
      .join('\n')
      .toLowerCase();
    return haystack.includes(needle);
  });
}

export interface ManagedOllamaFingerprint {
  id: typeof MANAGED_OLLAMA_PROVIDER_ID;
  authMethod: 'none';
  piBaseUrl: typeof OLLAMA_OPENAI_BASE_URL;
  wireProtocol: 'openai-chat';
}

export const MANAGED_OLLAMA_FINGERPRINT: ManagedOllamaFingerprint = {
  id: MANAGED_OLLAMA_PROVIDER_ID,
  authMethod: 'none',
  piBaseUrl: OLLAMA_OPENAI_BASE_URL,
  wireProtocol: 'openai-chat',
};

type RuntimeShape = {
  baseUrl?: string;
  wireProtocol?: string;
  headers?: unknown;
  modelsUrl?: unknown;
  requestPath?: unknown;
  piCatalogProviderId?: unknown;
  models?: unknown;
};

function runtimeIsClean(
  runtime: RuntimeShape | undefined,
  expected: { baseUrl: string; wireProtocol: string },
): boolean {
  if (!runtime) return false;
  if (runtime.baseUrl !== expected.baseUrl) return false;
  if (runtime.wireProtocol !== undefined && runtime.wireProtocol !== expected.wireProtocol) {
    return false;
  }
  if (runtime.modelsUrl) return false;
  if (runtime.requestPath) return false;
  if (runtime.piCatalogProviderId) return false;
  if (
    runtime.headers &&
    typeof runtime.headers === 'object' &&
    Object.keys(runtime.headers).length > 0
  ) {
    return false;
  }
  if (
    Array.isArray(runtime.models) &&
    runtime.models.some(
      (entry) => entry && typeof entry === 'object' && 'route' in entry && entry.route,
    )
  ) {
    return false;
  }
  return true;
}

export function matchesLegacyPiOnlyOllamaFingerprint(input: {
  id: string;
  authMethod?: string;
  runtimes?: Partial<Record<string, RuntimeShape>>;
}): boolean {
  if (input.id !== MANAGED_OLLAMA_PROVIDER_ID) return false;
  if ((input.authMethod ?? 'none') !== 'none') return false;
  const runtimeKeys = Object.keys(input.runtimes ?? {});
  if (runtimeKeys.some((key) => key !== 'pi')) return false;
  return runtimeIsClean(input.runtimes?.pi, {
    baseUrl: OLLAMA_OPENAI_BASE_URL,
    wireProtocol: 'openai-chat',
  });
}

export function matchesManagedOllamaV2Fingerprint(input: {
  id: string;
  authMethod?: string;
  runtimes?: Partial<Record<string, RuntimeShape>>;
}): boolean {
  if (input.id !== MANAGED_OLLAMA_PROVIDER_ID) return false;
  if ((input.authMethod ?? 'none') !== 'none') return false;
  const runtimeKeys = Object.keys(input.runtimes ?? {});
  if (runtimeKeys.some((key) => key !== 'pi' && key !== 'claude-code' && key !== 'codex')) {
    return false;
  }
  return (
    runtimeIsClean(input.runtimes?.pi, {
      baseUrl: OLLAMA_OPENAI_BASE_URL,
      wireProtocol: 'openai-chat',
    }) &&
    runtimeIsClean(input.runtimes?.['claude-code'], {
      baseUrl: OLLAMA_ANTHROPIC_BASE_URL,
      wireProtocol: 'anthropic-messages',
    }) &&
    (runtimeIsClean(input.runtimes?.codex, {
      baseUrl: OLLAMA_OPENAI_BASE_URL,
      wireProtocol: 'openai-chat',
    }) ||
      runtimeIsClean(input.runtimes?.codex, {
        baseUrl: OLLAMA_OPENAI_BASE_URL,
        wireProtocol: 'openai-responses',
      }))
  );
}

export function matchesManagedOllamaFingerprint(input: {
  id: string;
  authMethod?: string;
  runtimes?: Partial<Record<string, RuntimeShape>>;
}): boolean {
  return matchesLegacyPiOnlyOllamaFingerprint(input) || matchesManagedOllamaV2Fingerprint(input);
}
