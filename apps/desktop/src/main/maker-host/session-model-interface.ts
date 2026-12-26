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

function pinnedInterfaceDisablesReasoning(
  selection: ModelInterfaceSnapshot,
  modelId: string,
  registry?: ModelRegistry,
): boolean {
  if (!registry || registry.schemaVersion < 6) return true;
  const profile = registry.interfaceProfiles?.find(p => p.id === selection.profileId);
  const match = registry.models.flatMap(entry => entry.routes
    .filter(r => r.providerId === selection.providerId && r.modelId === modelId))[0];
  const binding = match?.interfaces?.find(b => b.profileId === selection.profileId);
  return (binding?.defaults?.supportsReasoning ?? profile?.defaults?.supportsReasoning ?? match?.defaults?.supportsReasoning) === false;
}

export function sessionModelInterface(
  sessionId: string, providerId: string, agent: AgentKind, model: CatalogModel,
  registry?: ModelRegistry, legacyWire?: string, options?: { readOnly?: boolean; pinnedOnly?: boolean },
): ModelInterfaceSnapshot | undefined {
  const withLocalImageInput = (selection: ModelInterfaceSnapshot): ModelInterfaceSnapshot => {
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
    if (
      model.reasoningOverride &&
      model.reasoningOverride !== 'omit' &&
      result.defaults.supportsReasoning === false &&
      !pinnedInterfaceDisablesReasoning(result, model.id, registry)
    ) {
      const { supportsReasoning: _stale, ...defaults } = result.defaults;
      result.defaults = defaults;
    }
    return result;
  };
  const { key, file } = location(sessionId, JSON.stringify([providerId, agent, model.id]));
  const previous = readPin(key, file);
  if (previous?.providerId === providerId && previous.agent === agent && previous.modelId === model.id) {
    assertModelInterfaceAvailable(previous.selection, model.id, registry);
    return withLocalImageInput(previous.selection);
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
  if (options?.readOnly) return withLocalImageInput(selection);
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
  return withLocalImageInput(selection);
}

export function removeSessionModelInterface(sessionId: string): void {
  const root = storageRoot();
  const name = createHash('sha256').update(sessionId).digest('hex');
  for (const key of cache.keys()) if (key.startsWith(`${root ?? 'memory'}:${name}:`)) cache.delete(key);
  if (root) fs.rmSync(path.join(root, name), { recursive: true, force: true });
}
