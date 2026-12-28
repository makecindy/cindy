import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { MODEL_INTERFACE_CAPABILITIES } from '@cindy/model-providers';
import type { AgentKind, CatalogModel, ModelInterfaceSnapshot, ModelRegistry } from '@cindy/model-providers';
import { getLocalCatalogOverridesSnapshot } from './active-catalog.js';

let storageRoot: () => string | null = () => null;
const MAX_PIN_CACHE_ENTRIES = 512;
const cache = new Map<string, Pin>();
interface Pin { providerId: string; agent: AgentKind; modelId: string; selection: ModelInterfaceSnapshot }
function rememberPin(key: string, value: Pin, fileBacked: boolean): void {
  cache.delete(key);
  cache.set(key, value);
  if (!fileBacked) return;
  while (cache.size > MAX_PIN_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}
export function configureSessionModelInterfaceStorage(root: () => string | null): void {
  storageRoot = root;
  cache.clear();
}
function location(sessionId: string, identity: string) {
  const root = storageRoot();
  const name = createHash('sha256').update(sessionId).digest('hex');
  const model = createHash('sha256').update(identity).digest('hex');
  return { key: `${root ?? 'memory'}:${name}:${model}`, file: root ? path.join(root, name, `${model}.json`) : null };
}
function readPin(key: string, file: string | null): Pin | undefined {
  if (cache.has(key)) {
    const hit = cache.get(key)!;
    rememberPin(key, hit, Boolean(file));
    return hit;
  }
  if (!file || !fs.existsSync(file)) return;
  if (fs.statSync(file).size > 65536) throw new Error('MODEL_INTERFACE_SNAPSHOT_INVALID');
  const value: Pin = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!value || typeof value.providerId !== 'string' || typeof value.modelId !== 'string' ||
      !['claude-code', 'codex', 'pi'].includes(value.agent) || !value.selection ||
      typeof value.selection.profileId !== 'string' || typeof value.selection.route?.baseUrl !== 'string' ||
      !Array.isArray(value.selection.compatibility)) throw new Error('MODEL_INTERFACE_SNAPSHOT_INVALID');
  rememberPin(key, value, true);
  return value;
}
export function assertModelInterfaceAvailable(selection: ModelInterfaceSnapshot, modelId: string, registry?: ModelRegistry): void {
  if (!registry || registry.schemaVersion < 6) return;
  const profile = registry.interfaceProfiles?.find(p => p.id === selection.profileId);
  const matches = registry.models.flatMap(entry => entry.routes
    .filter(r => r.providerId === selection.providerId && r.modelId === modelId).map(route => ({ entry, route })));
  const binding = matches[0]?.route.interfaces?.find(b => b.profileId === selection.profileId);
  if (!profile || (profile.requires ?? []).some(c => !(MODEL_INTERFACE_CAPABILITIES as readonly string[]).includes(c)) ||
      (binding?.requires ?? []).some(c => !(MODEL_INTERFACE_CAPABILITIES as readonly string[]).includes(c)) || profile.retired || profile.providerId !== selection.providerId ||
      profile.api !== selection.api || new URL(profile.baseUrl).origin !== new URL(selection.route.baseUrl).origin ||
      matches.length > 1 || matches[0]?.entry.status === 'retired' || binding?.retired ||
      (matches[0]?.route.interfaces && !binding) ||
      (!matches[0]?.route.interfaces && profile.modelIds && !profile.modelIds.includes(modelId))) throw new Error('MODEL_INTERFACE_RETIRED');
}

function sameEfforts(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((item, index) => item === b[index]);
}

function sameInterface(pinned: ModelInterfaceSnapshot, current?: ModelInterfaceSnapshot): boolean {
  return current !== undefined
    && current.profileId === pinned.profileId
    && current.api === pinned.api
    && current.wireModelId === pinned.wireModelId
    && current.route.baseUrl === pinned.route.baseUrl
    && current.route.wireProtocol === pinned.route.wireProtocol
    && current.route.requestPath === pinned.route.requestPath;
}

function syncReasoningDefaults(
  result: ModelInterfaceSnapshot,
  model: CatalogModel,
  registry?: ModelRegistry,
): void {
  if (!registry || registry.schemaVersion < 6) return;
  if (!sameInterface(result, model.selectedInterface)) return;
  const profile = registry.interfaceProfiles?.find(p => p.id === result.profileId);
  const match = registry.models.flatMap(entry => entry.routes
    .filter(r => r.providerId === result.providerId && r.modelId === model.id))[0];
  const binding = match?.interfaces?.find(b => b.profileId === result.profileId);
  if ((binding?.defaults?.supportsReasoning ?? profile?.defaults?.supportsReasoning ?? match?.defaults?.supportsReasoning) === false) {
    return;
  }
  const defaults = { ...result.defaults };
  let changed = false;
  if (model.reasoningOverride && model.reasoningOverride !== 'omit') {
    if (defaults.supportsReasoning === false) {
      delete defaults.supportsReasoning;
      changed = true;
    }
  } else if (!model.reasoningOverride) {
    if (defaults.supportsReasoning === false && model.supportsReasoning !== false) {
      delete defaults.supportsReasoning;
      changed = true;
    } else if (defaults.supportsReasoning === true && model.supportsReasoning !== true) {
      delete defaults.supportsReasoning;
      changed = true;
    }
    if (defaults.efforts !== undefined && !sameEfforts(defaults.efforts, model.efforts)) {
      delete defaults.efforts;
      changed = true;
    }
    if (defaults.defaultEffort !== undefined && defaults.defaultEffort !== model.defaultEffort) {
      delete defaults.defaultEffort;
      changed = true;
    }
    if (defaults.reasoningOffEffort !== undefined && defaults.reasoningOffEffort !== model.reasoningOffEffort) {
      delete defaults.reasoningOffEffort;
      changed = true;
    }
    if (defaults.reasoningRequired !== undefined && defaults.reasoningRequired !== model.reasoningRequired) {
      delete defaults.reasoningRequired;
      changed = true;
    }
  }
  if (changed) result.defaults = defaults;
}

export function sessionModelInterface(
  sessionId: string, providerId: string, agent: AgentKind, model: CatalogModel,
  registry?: ModelRegistry, legacyWire?: string, options?: { readOnly?: boolean; pinnedOnly?: boolean },
): ModelInterfaceSnapshot | undefined {
  const withLocalImageInput = (selection: ModelInterfaceSnapshot, isPinned: boolean): ModelInterfaceSnapshot => {
    const patch = getLocalCatalogOverridesSnapshot().patches[`${encodeURIComponent(providerId)}:${model.id}`];
    const value = patch && (!patch.agents || patch.agents.includes(agent))
      ? patch.perAgent?.[agent]?.supportsImageInput ?? patch.base?.supportsImageInput
      : undefined;
    const result = structuredClone(selection);
    if (value !== undefined) {
      const modalities = result.defaults.modalities ?? model.modalities;
      result.defaults = { ...result.defaults, supportsImageInput: value,
        ...(modalities ? { modalities: { ...modalities,
          input: value ? [...modalities.input.filter(m => m !== 'image'), 'image'] : modalities.input.filter(m => m !== 'image'),
        } } : {}),
      };
    }
    if (isPinned) syncReasoningDefaults(result, model, registry);
    return result;
  };
  const { key, file } = location(sessionId, JSON.stringify([providerId, agent, model.id]));
  const previous = readPin(key, file);
  if (previous?.providerId === providerId && previous.agent === agent && previous.modelId === model.id) {
    assertModelInterfaceAvailable(previous.selection, model.id, registry);
    return withLocalImageInput(previous.selection, true);
  }
  if (options?.pinnedOnly) return;
  if (model.interfaceUnavailable) throw new Error('MODEL_INTERFACE_UNAVAILABLE');
  let selection = model.selectedInterface;
  if (legacyWire && !model.userModelConfig?.interfaceId && !model.userModelConfig?.api && !model.userModelConfig?.piApi && !model.userModelConfig?.route) {
    const legacy = model.availableInterfaces?.find(p => p.route.wireProtocol === legacyWire);
    if (legacy) selection = { ...legacy, defaults: { ...selection?.defaults, ...legacy.defaults } };
  }
  if (!selection) return;
  assertModelInterfaceAvailable(selection, model.id, registry);
  if (options?.readOnly) return withLocalImageInput(selection, false);
  const pin = { providerId, agent, modelId: model.id, selection: structuredClone(selection) };
  if (file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(pin), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  }
  rememberPin(key, pin, Boolean(file));
  return withLocalImageInput(selection, false);
}

export function removeSessionModelInterface(sessionId: string): void {
  const root = storageRoot();
  const name = createHash('sha256').update(sessionId).digest('hex');
  for (const key of cache.keys()) if (key.startsWith(`${root ?? 'memory'}:${name}:`)) cache.delete(key);
  if (root) fs.rmSync(path.join(root, name), { recursive: true, force: true });
}
