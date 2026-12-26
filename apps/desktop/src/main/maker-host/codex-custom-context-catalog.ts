import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { AgentDeps } from '@cindy/maker-core';
import { parseCodexConfigToml as parseToml } from './codex-config-toml.js';
import { desktopMakerLogger } from './logger-adapter.js';
import {
  inspectCodexConfigExternalOverrides,
  isCindyManagedCodexCatalogPath,
} from './codexConfigIsolationCore.js';
import nativeFallbackPrompt from './codex-native-fallback-prompt.md?raw';

import { writeFileAtomicIfUnchanged } from './codex-global-plugins.js';

const BUNDLED_CATALOG_MARKERS = [
  Buffer.from('{\n  "models": [', 'utf8'),
  Buffer.from('{\r\n  "models": [', 'utf8'),
];
const MAX_CATALOG_MARKER_BYTES = Math.max(
  ...BUNDLED_CATALOG_MARKERS.map((marker) => marker.length),
);
const DEFAULT_SCAN_CHUNK_BYTES = 1024 * 1024;
const MAX_CATALOG_BYTES = 16 * 1024 * 1024;
const bundledCatalogByBinary = new Map<string, Promise<CodexModelCatalog>>();

export interface CodexModelCatalog {
  models: Array<Record<string, unknown> & { slug: string }>;
  [key: string]: unknown;
}

export function findCodexCatalogModel(catalog: CodexModelCatalog, modelId: string) {
  const find = (id: string) => catalog.models.filter((m) => id.startsWith(m.slug))
    .sort((a, b) => b.slug.length - a.slug.length)[0];
  return find(modelId) ?? (/^[a-zA-Z0-9_-]+\/[^/]+$/.test(modelId)
    ? find(modelId.slice(modelId.indexOf('/') + 1)) : undefined);
}

function nativeInstructions(text: string): string {
  return text.replace(/^## (Planning|`update_plan`|Plan tool|Plan Mode vs update_plan tool)\r?\n[\s\S]*?(?=^#{1,2} |$(?![\s\S]))/gm,
    (section, title: string) => title !== 'Planning' || /^(You have access to an `update_plan` tool|When `update_plan` is available, follow this section)/m.test(section) ? '' : section)
    .replace(/^Progress visibility:\r?\nIf update_plan is available[^\n]*\n(?:\s*\n)?/gm, '')
    .replace(/^- (?:Use the plan tool |If you create a checklist or task list,)[^\n]*\n(?:[ \t]+[^\n]*\n)*/gm, '');
}

function normalizeNativeCatalog(catalog: CodexModelCatalog): CodexModelCatalog {
  return { ...catalog, models: catalog.models.map((model) => {
    const messages = isRecord(model.model_messages) ? model.model_messages : null;
    return { ...model,
      ...(typeof model.base_instructions === 'string' ? { base_instructions: nativeInstructions(model.base_instructions) } : {}),
      ...(messages && typeof messages.instructions_template === 'string'
        ? { model_messages: { ...messages, instructions_template: nativeInstructions(messages.instructions_template) } } : {}),
    };
  }) };
}

export function nativeCodexFallbackModel(slug: string, instructions = nativeFallbackPrompt) {
  return {
    slug, display_name: slug, description: null, supported_reasoning_levels: [],
    shell_type: 'unified_exec', visibility: 'none', supported_in_api: true, priority: 99, tool_mode: 'code_mode_only',
    base_instructions: nativeInstructions(instructions).replace(
      /^- Use the `apply_patch` tool to edit files[^\r\n]*/m,
      '- Follow the current tool declarations for file edits. Use `tools.apply_patch` inside the execution tool only when declared there, or call a declared standalone `apply_patch` tool directly, using its declared input format. If no patch tool is declared, the shell command `apply_patch` may still be available through the declared shell tool; pass the patch text as its input. Otherwise use available file-editing tools or shell commands. Do not call undeclared tools or guess their argument format.',
    ),
    include_skills_usage_instructions: false, include_plugin_usage_instructions: false,
    include_apps_usage_instructions: false, supports_reasoning_summary_parameter: true,
    default_reasoning_summary: 'auto', support_verbosity: false,
    truncation_policy: { mode: 'bytes', limit: 10_000 },
    context_window: 272_000, max_context_window: 272_000,
    effective_context_window_percent: 95, experimental_supported_tools: [],
  };
}

async function readConfiguredCodexCatalogPath(codexHome: string): Promise<unknown> {
  let config: Record<string, unknown> = {};
  try { config = parseToml(await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (typeof config.profile === 'string') {
    const profile = config.profile;
    const inline = isRecord(config.profiles) ? config.profiles[profile] : undefined;
    if (isRecord(inline)) config = { ...config, ...inline };
    try {
      config = { ...config, ...parseToml(await fs.readFile(path.join(codexHome, profile + '.config.toml'), 'utf8')) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !isRecord(inline)) throw error;
    }
  }
  return config.model_catalog_json;
}

export async function readNativeCodexCatalog(
  binaryPath: string,
  codexHome: string,
  scanChunkBytes?: number,
  options?: { ignoreExternalConfigCatalog?: boolean },
): Promise<CodexModelCatalog> {
  const configured = await readConfiguredCodexCatalogPath(codexHome);
  const overrides = await inspectCodexConfigExternalOverrides(codexHome, {
    diagnosticScope: 'codex-native-catalog',
    warn: (message, fields) => desktopMakerLogger.warn(message, fields),
  });
  const skipExternalCatalog = options?.ignoreExternalConfigCatalog === true
    || overrides.externalOpenAiBaseUrl
    || overrides.externalChatgptBaseUrl;
  if (
    typeof configured === 'string'
    && (!skipExternalCatalog || isCindyManagedCodexCatalogPath(codexHome, configured))
  ) {
    return parseCodexModelCatalog(await fs.readFile(path.resolve(codexHome, configured), 'utf8'));
  }
  if (!(skipExternalCatalog && overrides.hasExternalOverride)) {
    try {
      return normalizeNativeCatalog(
        parseCodexModelCatalog(await fs.readFile(path.join(codexHome, 'models_cache.json'), 'utf8')),
      );
    } catch {
      return normalizeNativeCatalog(await readBundledCatalog(binaryPath, scanChunkBytes));
    }
  }
  return normalizeNativeCatalog(await readBundledCatalog(binaryPath, scanChunkBytes));
}

export const prepareCodexNativeRequestCatalog: NonNullable<AgentDeps['prepareCodexNativeRequestCatalog']> = async (
  codexHome, extraArgs,
) => {
  try {
    const override = extraArgs.findLast((arg, i) => (extraArgs[i - 1] === '-c' || extraArgs[i - 1] === '--config')
      && /^model_catalog_json\s*=/.test(arg));
    const configured = override ? parseToml(override).model_catalog_json : await readConfiguredCodexCatalogPath(codexHome);
    if (!override && configured === undefined) return { kind: 'default' };
    if (typeof configured !== 'string' || !configured.trim() || (override && !path.isAbsolute(configured))) {
      return { kind: 'unconfirmed' };
    }
    if (!override) {
      const overrides = await inspectCodexConfigExternalOverrides(codexHome, {
        diagnosticScope: 'codex-native-request-catalog',
        warn: (message, fields) => desktopMakerLogger.warn(message, fields),
      });
      if (
        (overrides.externalOpenAiBaseUrl || overrides.externalChatgptBaseUrl)
        && !isCindyManagedCodexCatalogPath(codexHome, configured)
      ) {
        return { kind: 'default' };
      }
    }
    const content = await fs.readFile(path.resolve(codexHome, configured), 'utf8');
    parseCodexModelCatalog(content);
    const catalogPath = await persistCatalog(codexHome, content);
    return { kind: 'pinned', catalogPath, extraArgs: [...extraArgs, ...buildCodexModelCatalogSpawnArgs(catalogPath)] };
  } catch {
    return { kind: 'unconfirmed' };
  }
};

export async function supportsCodexNativeRequestTier(options: {
  binaryPath: string;
  codexHome: string;
  model: string;
  pinnedCatalogPath?: string;
  tier: 'priority' | 'ultrafast';
}): Promise<boolean> {
  const supportsTier = (catalog: CodexModelCatalog): boolean => {
    const model = findCodexCatalogModel(catalog, options.model);
    return Array.isArray(model?.service_tiers)
      && model.service_tiers.some(tier => isRecord(tier) && tier.id === options.tier);
  };
  try {
    if (options.pinnedCatalogPath) {
      const content = await fs.readFile(options.pinnedCatalogPath, 'utf8');
      const digest = catalogDigest(content);
      if (path.basename(options.pinnedCatalogPath) !== catalogFileName(digest)) return false;
      return supportsTier(parseCodexModelCatalog(content));
    }
    if (!supportsTier(await readBundledCatalog(options.binaryPath))) return false;
    try {
      const discovered = await fs.readFile(path.join(options.codexHome, 'models_cache.json'), 'utf8');
      return supportsTier(parseCodexModelCatalog(discovered));
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseCodexModelCatalog(text: string): CodexModelCatalog {
  const parsed = JSON.parse(text) as unknown;
  if (!isRecord(parsed) || !Array.isArray(parsed.models) || parsed.models.length === 0) {
    throw new Error('embedded Codex model catalog must contain a non-empty models array');
  }
  const models = parsed.models.map((model, index) => {
    if (!isRecord(model) || typeof model.slug !== 'string' || model.slug.length === 0) {
      throw new Error(`embedded Codex model catalog has an invalid model at index ${index}`);
    }
    return model as Record<string, unknown> & { slug: string };
  });
  return { ...parsed, models };
}

async function findCatalogMarkerOffsets(
  file: FileHandle,
  size: number,
  chunkBytes: number,
): Promise<number[]> {
  const offsets: number[] = [];
  let carry = Buffer.alloc(0);
  let position = 0;
  while (position < size) {
    const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, size - position));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    const window = Buffer.concat([carry, buffer.subarray(0, bytesRead)]);
    const windowStart = position - carry.length;
    for (const marker of BUNDLED_CATALOG_MARKERS) {
      let searchFrom = 0;
      while (searchFrom < window.length) {
        const index = window.indexOf(marker, searchFrom);
        if (index < 0) break;
        offsets.push(windowStart + index);
        searchFrom = index + marker.length;
      }
    }
    const carryStart = Math.max(0, window.length - MAX_CATALOG_MARKER_BYTES + 1);
    carry = Buffer.from(window.subarray(carryStart));
    position += bytesRead;
  }
  return offsets.sort((left, right) => left - right);
}

async function readJsonObjectAt(
  file: FileHandle,
  size: number,
  start: number,
  chunkBytes: number,
): Promise<string> {
  const chunks: Buffer[] = [];
  let capturedBytes = 0;
  let position = start;
  let depth = 0;
  let inString = false;
  let escaped = false;

  while (position < size) {
    const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, size - position));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    const data = buffer.subarray(0, bytesRead);
    for (let index = 0; index < data.length; index++) {
      const byte = data[index];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (byte === 0x5c) {
          escaped = true;
        } else if (byte === 0x22) {
          inString = false;
        }
        continue;
      }
      if (byte === 0x22) {
        inString = true;
      } else if (byte === 0x7b) {
        depth += 1;
      } else if (byte === 0x7d) {
        depth -= 1;
        if (depth === 0) {
          const finalChunk = data.subarray(0, index + 1);
          chunks.push(finalChunk);
          capturedBytes += finalChunk.length;
          if (capturedBytes > MAX_CATALOG_BYTES) {
            throw new Error('embedded Codex model catalog exceeds the safety limit');
          }
          return Buffer.concat(chunks, capturedBytes).toString('utf8');
        }
      }
    }
    chunks.push(data);
    capturedBytes += data.length;
    if (capturedBytes > MAX_CATALOG_BYTES) {
      throw new Error('embedded Codex model catalog exceeds the safety limit');
    }
    position += bytesRead;
  }
  throw new Error('embedded Codex model catalog JSON is incomplete');
}

export async function extractBundledCodexModelCatalog(
  binaryPath: string,
  options: { scanChunkBytes?: number } = {},
): Promise<CodexModelCatalog> {
  const chunkBytes = Math.max(64, Math.floor(options.scanChunkBytes ?? DEFAULT_SCAN_CHUNK_BYTES));
  const file = await fs.open(binaryPath, 'r');
  try {
    const { size } = await file.stat();
    const offsets = await findCatalogMarkerOffsets(file, size, chunkBytes);
    let lastError: unknown;
    for (const offset of offsets) {
      try {
        return parseCodexModelCatalog(await readJsonObjectAt(file, size, offset, chunkBytes));
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(
      lastError instanceof Error
        ? `failed to extract embedded Codex model catalog: ${lastError.message}`
        : 'current Codex binary does not contain an embedded model catalog',
    );
  } finally {
    await file.close();
  }
}

export function patchCodexModelMaxContextWindow(
  catalog: CodexModelCatalog,
  modelId: string,
  contextWindow: number,
): CodexModelCatalog {
  const window = Math.floor(contextWindow);
  if (!modelId || !Number.isFinite(window) || window <= 0) {
    throw new Error('custom Codex context catalog requires a model and positive context window');
  }
  const selected = findCodexCatalogModel(catalog, modelId) ?? nativeCodexFallbackModel(modelId);
  const model = { ...selected, slug: modelId,
    max_context_window: Math.max(Number(selected.max_context_window) || 0, window) };
  return {
    ...catalog,
    models: catalog.models.some((entry) => entry.slug === modelId)
      ? catalog.models.map((entry) => entry.slug === modelId ? model : entry)
      : [...catalog.models, model],
  };
}

export function buildCodexModelCatalogSpawnArgs(catalogPath: string): string[] {
  if (!path.isAbsolute(catalogPath)) {
    throw new Error('Codex model catalog path must be absolute');
  }
  return ['-c', `model_catalog_json=${JSON.stringify(catalogPath)}`];
}

async function readBundledCatalog(
  binaryPath: string,
  scanChunkBytes?: number,
): Promise<CodexModelCatalog> {
  const stat = await fs.stat(binaryPath);
  const cacheKey = `${path.resolve(binaryPath)}:${stat.size}:${stat.mtimeMs}`;
  let bundledPromise = bundledCatalogByBinary.get(cacheKey);
  if (!bundledPromise || scanChunkBytes !== undefined) {
    bundledPromise = extractBundledCodexModelCatalog(binaryPath, { scanChunkBytes });
    if (scanChunkBytes === undefined) bundledCatalogByBinary.set(cacheKey, bundledPromise);
  }
  try {
    return await bundledPromise;
  } catch (error) {
    if (bundledCatalogByBinary.get(cacheKey) === bundledPromise) {
      bundledCatalogByBinary.delete(cacheKey);
    }
    throw error;
  }
}

function catalogDigest(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function catalogFileName(digest: string): string {
  return 'catalog-' + digest + '.json';
}

async function persistCatalog(codexHome: string, content: string): Promise<string> {
  if (!path.isAbsolute(codexHome)) {
    throw new Error('Codex home must be absolute');
  }
  const directory = path.join(codexHome, 'cindy-runtime', 'model-catalogs');
  const file = path.join(directory, catalogFileName(catalogDigest(content)));
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await fs.chmod(directory, 0o700);

  let existing = '';
  try {
    existing = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (existing && existing !== content) {
    throw new Error(`Codex model catalog hash collision or corruption: ${file}`);
  }
  if (!existing) {
    try {
      const written = await writeFileAtomicIfUnchanged(file, content, '');
      if (!written) {
        const concurrent = await fs.readFile(file, 'utf8');
        if (concurrent !== content) {
          throw new Error(`Codex model catalog changed during creation: ${file}`);
        }
      }
    } catch (error) {
      let concurrent: string;
      try {
        concurrent = await fs.readFile(file, 'utf8');
      } catch {
        throw error;
      }
      if (concurrent !== content) {
        throw error;
      }
    }
  }
  if (process.platform !== 'win32') await fs.chmod(file, 0o600);
  return file;
}

async function readVerifiedFallbackPrompt(binaryPath: string): Promise<string | undefined> {
  const unixPrompt = nativeFallbackPrompt.replace(/\r\n/g, '\n');
  const windowsPrompt = unixPrompt.replace(/\n/g, '\r\n');
  const unixBytes = Buffer.from(unixPrompt);
  const windowsBytes = Buffer.from(windowsPrompt);
  const overlapBytes = Math.max(unixBytes.length, windowsBytes.length) - 1;
  const buffer = Buffer.allocUnsafe(DEFAULT_SCAN_CHUNK_BYTES + overlapBytes);
  const file = await fs.open(binaryPath, 'r');
  try {
    let carryBytes = 0;
    let foundWindows = false;
    while (true) {
      const { bytesRead } = await file.read(buffer, carryBytes, DEFAULT_SCAN_CHUNK_BYTES, null);
      if (bytesRead === 0) break;
      const window = buffer.subarray(0, carryBytes + bytesRead);
      if (window.includes(unixBytes)) return unixPrompt;
      if (!foundWindows && window.includes(windowsBytes)) foundWindows = true;
      carryBytes = Math.min(overlapBytes, window.length);
      buffer.copy(buffer, 0, window.length - carryBytes, window.length);
    }
    return foundWindows ? windowsPrompt : undefined;
  } finally {
    await file.close();
  }
}

async function catalogWithModels(
  base: CodexModelCatalog,
  bundled: CodexModelCatalog,
  modelIds: readonly string[],
  binaryPath: string,
  options?: { allowFallbackApplyPatch?: boolean },
): Promise<CodexModelCatalog> {
  let instructions: string | undefined;
  for (const modelId of new Set(modelIds)) {
    if (base.models.some(model => model.slug === modelId)) continue;
    const native = findCodexCatalogModel(bundled, modelId);
    if (native) {
      base = { ...base, models: [...base.models, { ...native, slug: modelId }] };
      continue;
    }
    if (instructions === undefined) {
      instructions = await readVerifiedFallbackPrompt(binaryPath);
      if (instructions === undefined) throw new Error('Codex native fallback metadata changed; update the bundled compatibility descriptor');
    }
    const fallback = nativeCodexFallbackModel(modelId, instructions);
    const descriptor = options?.allowFallbackApplyPatch
      ? { ...fallback, apply_patch_tool_type: 'freeform' }
      : fallback;
    base = { ...base, models: [...base.models, descriptor] };
  }
  return base;
}

export async function prepareCodexAccountReadCatalog(userDataDir: string): Promise<string[]> {
  const content = JSON.stringify({ models: [nativeCodexFallbackModel('cindy-account-probe', '')] });
  return buildCodexModelCatalogSpawnArgs(await persistCatalog(userDataDir, content));
}

export async function readBundledCodexNativeCatalog(binaryPath: string, scanChunkBytes?: number): Promise<CodexModelCatalog> {
  return normalizeNativeCatalog(await readBundledCatalog(binaryPath, scanChunkBytes));
}

export async function prepareCodexNativeIsolationCatalog(params: {
  binaryPath: string;
  codexHome: string;
  outputCodexHome?: string;
  scanChunkBytes?: number;
}): Promise<{ modelCatalog: CodexModelCatalog; catalogPath: string; extraArgs: string[] }> {
  const native = await readBundledCodexNativeCatalog(params.binaryPath, params.scanChunkBytes);
  const catalogPath = await persistCatalog(
    params.outputCodexHome ?? params.codexHome,
    `${JSON.stringify(native)}\n`,
  );
  return { modelCatalog: native, catalogPath, extraArgs: buildCodexModelCatalogSpawnArgs(catalogPath) };
}

export async function prepareCodexGuestModelCatalog(params: {
  binaryPath: string;
  codexHome: string;
  outputCodexHome?: string;
  modelIds: readonly string[];
  baseCatalog?: CodexModelCatalog;
  ignoreExternalConfigCatalog?: boolean;
}): Promise<{ catalogPath: string; extraArgs: string[] }> {
  if (!params.modelIds.length) throw new Error('shared-provider Codex host has no authorized models');
  const native = await readNativeCodexCatalog(params.binaryPath, params.codexHome, undefined, {
    ignoreExternalConfigCatalog: params.ignoreExternalConfigCatalog,
  });
  const base = await catalogWithModels(params.baseCatalog ?? native, native, params.modelIds, params.binaryPath);
  const catalog = { ...base, models: base.models.filter(model => params.modelIds.includes(model.slug)) };
  const catalogPath = await persistCatalog(params.outputCodexHome ?? params.codexHome, `${JSON.stringify(catalog)}\n`);
  return { catalogPath, extraArgs: buildCodexModelCatalogSpawnArgs(catalogPath) };
}

export async function prepareCodexCustomContextCatalog(params: {
  binaryPath: string;
  codexHome: string;
  outputCodexHome?: string;
  modelId: string;
  contextWindow?: number;
  scanChunkBytes?: number;
  modelIds?: readonly string[];
  declareFastMode?: boolean;
  declareUltrafastMode?: boolean;
  allowFallbackApplyPatch?: boolean;
  resolveContextWindow?: (modelId: string) => number | null;
  resolveCompactionPct?: (modelId: string) => number | null;
  baseCatalog?: unknown;
  ignoreExternalConfigCatalog?: boolean;
}): Promise<{ catalogPath: string; extraArgs: string[] }> {
  const bundled = await readNativeCodexCatalog(params.binaryPath, params.codexHome, params.scanChunkBytes, {
    ignoreExternalConfigCatalog: params.ignoreExternalConfigCatalog,
  });
  let base = params.baseCatalog === undefined
    ? bundled
    : normalizeNativeCatalog(parseCodexModelCatalog(JSON.stringify(params.baseCatalog)));
  base = await catalogWithModels(
    base,
    bundled,
    [params.modelId, ...(params.modelIds ?? [])],
    params.binaryPath,
    { allowFallbackApplyPatch: params.allowFallbackApplyPatch ?? true },
  );
  const patched = params.contextWindow === undefined
    ? base
    : patchCodexModelMaxContextWindow(base, params.modelId, params.contextWindow);
  const models = patched.models.map((entry) => {
    const tiers: unknown[] = Array.isArray(entry.service_tiers) ? entry.service_tiers : [];
    const addedTiers = [];
    if (entry.slug === params.modelId) {
      if (params.declareFastMode && !tiers.some(tier => isRecord(tier) && tier.id === 'priority')) {
        addedTiers.push({ id: 'priority', name: 'Fast', description: 'Fast mode' });
      }
      if (params.declareUltrafastMode && !tiers.some(tier => isRecord(tier) && tier.id === 'ultrafast')) {
        addedTiers.push({ id: 'ultrafast', name: 'Ultrafast', description: 'Ultrafast mode' });
      }
    }
    const model = addedTiers.length > 0 ? { ...entry, service_tiers: [...tiers, ...addedTiers] } : entry;
    const window = model.slug === params.modelId
      ? params.contextWindow : params.resolveContextWindow?.(model.slug);
    if (typeof window !== 'number' || !Number.isSafeInteger(window) || window <= 0) return model;
    return { ...model, context_window: window,
      max_context_window: Math.max(Number(model.max_context_window) || 0, window),
      auto_compact_token_limit: Math.max(1, Math.floor(window * ((params.resolveCompactionPct?.(model.slug) ?? 90) / 100))) };
  });
  const content = `${JSON.stringify({ ...patched, models })}\n`;
  const catalogPath = await persistCatalog(params.outputCodexHome ?? params.codexHome, content);
  return {
    catalogPath,
    extraArgs: buildCodexModelCatalogSpawnArgs(catalogPath),
  };
}
