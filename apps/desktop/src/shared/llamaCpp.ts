import type { LocalCatalogModel, LocalGgufVariant } from '@cindy/model-providers';
import type { DownloadProgress } from './downloadProgress.js';

/** Managed llama.cpp uses its own loopback port; existing user servers stay independent. */
export const MANAGED_LLAMACPP_PROVIDER_ID = 'cindy-local-llamacpp';
export const LLAMACPP_MANAGED_PORT = 11435;
export const LLAMACPP_MANAGED_ORIGIN = `http://127.0.0.1:${LLAMACPP_MANAGED_PORT}`;
export const LLAMACPP_DEFAULT_CONTEXT = 32768;
/** Minimum llama.cpp release version required for full Qwen4-35B-A3B support. */
export const MIN_RECOMMENDED_LLAMACPP_VERSION = 'v1.1.1';

/**
 * Returns true when an installed llama.cpp release tag is known to be older than
 * `MIN_RECOMMENDED_LLAMACPP_VERSION` (including legacy `b<num>` build tags).
 */
export function isOutdatedLlamaCppVersion(version?: string): boolean {
  if (!version) return false;
  const trimmed = version.trim();
  if (!trimmed) return false;
  if (/^b\d+$/i.test(trimmed)) return true;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(trimmed);
  const target = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(MIN_RECOMMENDED_LLAMACPP_VERSION);
  if (!match || !target) return false;
  for (let i = 1; i <= 3; i++) {
    const a = Number(match[i]);
    const b = Number(target[i]);
    if (a !== b) return a < b;
  }
  return false;
}

export interface LlamaCppVariantFit {
  minMemoryGb: number;
  /** Resident RAM footprint when llama.cpp default --lazy-mode auto maps large tables from disk. */
  residentBytes: number;
  appleSiliconOnly?: boolean;
}

export interface LlamaCppModelProfile {
  defaultContext: number;
  maxContext: number;
  /** Applied only when context exceeds defaultContext for models that require YaRN scaling. */
  yarnOnExtend?: { scale: number; origCtx: number };
  /** Official sampling defaults written to the model's INI preset section. */
  samplingPreset?: readonly string[];
  /** Reasoning capability metadata projected to managed provider configs. */
  reasoning?: {
    efforts: readonly ('low' | 'high' | 'xhigh')[];
    defaultEffort: 'high';
    thinkingToggle: true;
  };
  /** Verified companion GGUF sidecars (vision mmproj / MTP speculative drafter) in the same repo. */
  autoSidecars?: {
    mmproj?: boolean;
    mtp?: boolean;
  };
  /** Per-quantization hardware fit metadata (keyed by LocalGgufVariant.quantization). */
  variants?: Readonly<Record<string, LlamaCppVariantFit>>;
}

const GIB = 1024 * 1024 * 1024;

const QWEN4_LLAMACPP_PROFILE: LlamaCppModelProfile = {
  defaultContext: 262144,
  maxContext: 1_000_000,
  samplingPreset: ['temp = 1', 'top-p = 0.95', 'top-k = 20', 'min-p = 0', 'presence-penalty = 0'],
  reasoning: {
    efforts: ['low', 'high', 'xhigh'],
    defaultEffort: 'high',
    thinkingToggle: true,
  },
  autoSidecars: {
    mmproj: true,
    mtp: true,
  },
  variants: {
    Q8_0: { minMemoryGb: 64, residentBytes: Math.round(37.6 * GIB), appleSiliconOnly: true },
    Q6_K: { minMemoryGb: 48, residentBytes: Math.round(29.2 * GIB), appleSiliconOnly: true },
    Q4_K_M: { minMemoryGb: 32, residentBytes: Math.round(21.9 * GIB), appleSiliconOnly: false },
  },
};

const LLAMACPP_MODEL_PROFILES: Readonly<Record<string, LlamaCppModelProfile>> = {
  'bartowski/Qwen3.8-Flash-Next-GGUF': {
    defaultContext: 262144,
    maxContext: 1_000_000,
    yarnOnExtend: { scale: 4, origCtx: 262144 },
  },
  'ggml-org/Qwen4-35B-A3B-GGUF': QWEN4_LLAMACPP_PROFILE,
  'unsloth/Qwen4-35B-A3B-GGUF': QWEN4_LLAMACPP_PROFILE,
};

export function llamaCppModelProfile(
  model: Pick<LlamaCppModel, 'repo'>,
): LlamaCppModelProfile | undefined {
  return LLAMACPP_MODEL_PROFILES[model.repo];
}

/** Explicit per-repo settings; do not extend unrelated/unknown GGUF models. */
export function llamaCppContextSize(model: Pick<LlamaCppModel, 'repo'>): number {
  return llamaCppModelProfile(model)?.defaultContext ?? LLAMACPP_DEFAULT_CONTEXT;
}

export function supportsLlamaCppMillionContext(model: Pick<LlamaCppModel, 'repo'>): boolean {
  return (llamaCppModelProfile(model)?.maxContext ?? LLAMACPP_DEFAULT_CONTEXT) >= 1_000_000;
}

/** Only explicitly verified packagings opt into an expanded runtime window. */
export function llamaCppMaxContextSize(model: Pick<LlamaCppModel, 'repo'>): number {
  return llamaCppModelProfile(model)?.maxContext ?? LLAMACPP_DEFAULT_CONTEXT;
}

function joinModelSidecarPath(modelsRoot: string, modelId: string, sidecarFile: string): string {
  const sep = modelsRoot.includes('\\') ? '\\' : '/';
  const cleanRoot = modelsRoot.replace(/[\\/]+$/, '');
  const base = sidecarFile.split('/').at(-1)!;
  return `${cleanRoot}${sep}${modelId}${sep}${base}`;
}

/** One server is shared by all harnesses; allocate enough for every saved working budget. */
export function llamaCppModelPreset(
  model: LlamaCppModel,
  limits: Record<string, number>,
  modelsRoot?: string,
): string[] {
  if (!model.id || /[\r\n\]\\/]/.test(model.id)) throw new Error('INVALID_MODEL_ID');
  const profile = llamaCppModelProfile(model);
  const requested = ['pi', 'codex', 'claude-code']
    .map((agent) => limits[`${agent}:${MANAGED_LLAMACPP_PROVIDER_ID}:${model.id}`])
    .filter((value): value is number => Number.isSafeInteger(value) && value! >= 1000);
  const defaultContext = profile?.defaultContext ?? LLAMACPP_DEFAULT_CONTEXT;
  const context = Math.max(defaultContext, ...requested);
  const yarn = profile?.yarnOnExtend && context > defaultContext ? profile.yarnOnExtend : undefined;
  if (context > llamaCppMaxContextSize(model)) throw new Error('INVALID_MODEL_CONTEXT');
  const safeRoot = modelsRoot && !/[\r\n]/.test(modelsRoot) ? modelsRoot : undefined;
  const mmprojLines =
    safeRoot && model.mmproj && validLlamaCppSidecarFile(model.mmproj, 'mmproj')
      ? [`mmproj = ${joinModelSidecarPath(safeRoot, model.id, model.mmproj)}`]
      : [];
  const mtpLines =
    safeRoot && model.mtp && validLlamaCppSidecarFile(model.mtp, 'mtp')
      ? [
          `spec-draft-model = ${joinModelSidecarPath(safeRoot, model.id, model.mtp)}`,
          'spec-type = draft-mtp',
          'spec-draft-n-max = 3',
        ]
      : [];
  return [
    `[${model.id}]`,
    `ctx-size = ${context}`,
    ...(yarn
      ? [
          'rope-scaling = yarn',
          `rope-scale = ${yarn.scale}`,
          `yarn-orig-ctx = ${yarn.origCtx}`,
        ]
      : []),
    ...(profile?.samplingPreset ?? []),
    ...mmprojLines,
    ...mtpLines,
  ];
}

export interface LlamaCppFile {
  name: string;
  size: number;
}
export interface LlamaCppModel {
  id: string;
  repo: string;
  file: string;
  size: number;
  /** Companion multimodal vision projector filename saved in the model directory. */
  mmproj?: string;
  /** Companion MTP speculative decoding draft head filename saved in the model directory. */
  mtp?: string;
}
export interface LlamaCppSnapshot {
  installed: boolean;
  supported: boolean;
  running: boolean;
  /** Only the instance owning the child can expose stop/restart controls. */
  canManageRuntime?: boolean;
  /** Configuration is writable only while unowned or owned by this instance. */
  canConfigure?: boolean;
  canPauseDownload?: boolean;
  version?: string;
  models: LlamaCppModel[];
  catalog?: LlamaCppCatalogEntry[];
  recommendation?: {
    /** Model-level shortlist, not a llama.cpp benchmark or peak-memory guarantee. */
    featuredIds: string[];
    memoryGb: number;
    appleSilicon: boolean;
    chip?: string;
  };
  operation?: {
    kind: 'install' | 'download' | 'start';
    model?: LlamaCppDownloadInput;
    bytesPerSecond?: number;
    paused?: boolean;
    completed: number;
    total: number;
    /** Standard progress (retries, verifying, time left) for the shared DownloadMeter. */
    download?: DownloadProgress;
  };
}
export interface LlamaCppCatalogEntry {
  id: string;
  name: string;
  aliases: string[];
  descriptions?: LocalCatalogModel['descriptions'];
  variants: LocalGgufVariant[];
}
export interface LlamaCppDownloadInput {
  repo: string;
  file: string;
}

/** Repository IDs, never local paths, URLs, revisions or arbitrary CLI arguments. */
export function validLlamaCppRepo(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(value)
  );
}
export function validLlamaCppFile(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 240 &&
    value.split('/').every((part) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(part)) &&
    value.endsWith('.gguf') &&
    !/^(mmproj|mtp|dflash)[-_.]/i.test(value.split('/').at(-1)!)
  );
}

export function validLlamaCppSidecarFile(
  value: unknown,
  kind: 'mmproj' | 'mtp',
): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 240 &&
    value.split('/').every((part) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(part)) &&
    value.endsWith('.gguf') &&
    new RegExp(`^${kind}[-_.]`, 'i').test(value.split('/').at(-1)!)
  );
}
