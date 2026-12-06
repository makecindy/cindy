import { REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION, type RemoteActionDescriptor, type RemoteResource, type RemoteResourceRef, type RemoteText } from '@cindy/device-link';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { normalizeRemoteCollectionItems } from '@/device-link/remoteResources';
import { isBotDeliverableFile } from '@cindy/maker-shared/bot-deliverable';
import type { BotDelegationListResult } from '@cindy/maker-shared/botDelegation';

export type ProfileValues = Record<string, string | boolean>;
export interface ProfilePanel {
  invitationAvailable?: boolean;
  dismissAction?: RemoteActionDescriptor;
  id: string;
  text: string;
  action?: RemoteActionDescriptor;
  values: ProfileValues;
  followsDefault?: boolean;
  /** This form accepts an explicit primary selection even when its values are unchanged. */
  acceptsModelSelection?: boolean;
  /** Optional creation capability; older hosts omit it. */
  creationModelChain?: string;
  /** The host computer's model groups (models / create panels); older hosts omit them. */
  modelGroups?: CompanionModelGroup[];
  title?: RemoteText;
  entries?: Array<{ id: string; title: RemoteText; resourceId: string; subtitle?: RemoteText; timestamp?: number }>;
  portraits?: Array<{ value: string; uri: string }>;
  /** Open primitive name, kept so pages can recognize portable blocks such as `search`. */
  primitive?: string;
  /** Host-counted list size; the entries may be a bounded page of it. */
  count?: number;
  /** `search` block: the query this read was filtered by, and host-owned placeholder copy. */
  query?: string;
  placeholder?: RemoteText;
}
export interface CompanionProfileData { resource: RemoteResource; panels: ProfilePanel[] }
export interface CompanionModelGroupCandidateEffort {
  agentKind: 'cc' | 'codex' | 'pi' | 'acp';
  providerId: string;
  model: string;
  agentDeviceId?: string;
  effort: string;
  mergedId?: string;
  mergedModel?: string;
}

/** One model group on the host: picked by the host, which fills the saved model on save (model-groups.md §6.2). */
export interface CompanionModelGroup {
  id: string; name: string; note?: string; sources: number; effort?: string;
  /** True when enabled sources have differing custom efforts (or an older host omitted route.effort with non-uniform sources). */
  mixedEffort?: boolean;
  /** Host route-level default effort, shown in a new task before a source is picked. */
  routeEffort?: string;
  /** Enabled candidate-level effort overrides for matching a settled running session's per-source default. */
  candidateEfforts?: CompanionModelGroupCandidateEffort[];
  /** The host's pick strategy; absent when this app does not know it (the host still picks, only the label is left out). */
  strategy?: CompanionModelGroupStrategy;
  /** The group's first enabled source: the saved model of a new entry until the host fills its current pick on save. */
  fallback?: { harness: 'claude' | 'codex' | 'pi'; model: string; providerId: string; agentDeviceId?: string };
}
const GROUP_STRATEGIES = ['expiring', 'order', 'rotate', 'cheapest', 'drain', 'headroom', 'weighted'] as const;
export type CompanionModelGroupStrategy = (typeof GROUP_STRATEGIES)[number];
function sanitizeGroupNote(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, 300)
    .trim();
  return cleaned || undefined;
}

export const MODEL_GROUP_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
function sanitizeGroupEffort(value: unknown): string | undefined {
  if (!string(value, 32)) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (MODEL_GROUP_EFFORTS.some(effort => effort === trimmed)) return trimmed;
  if (trimmed === 'minimal') return 'low';
  if (trimmed === 'ultra') return 'max';
  return undefined;
}
/** Bounded like the host's own config (32 groups); only what the picker displays is kept. */
export function parseCompanionModelGroups(value: unknown): CompanionModelGroup[] | undefined {
  const routes = record(value)?.routes;
  if (!Array.isArray(routes)) return undefined;
  return routes.slice(0, 32).flatMap(raw => {
    const route = record(raw);
    const id = route?.id; const name = route?.name;
    // Newer hosts send the real strategy in `pick` and an older stand-in in `strategy` for phones that predate it.
    const strategy = GROUP_STRATEGIES.find(item => item === route?.pick) ?? GROUP_STRATEGIES.find(item => item === route?.strategy);
    if (!string(id, 64) || !id || !string(name, 40) || !name.trim()) return [];
    const note = sanitizeGroupNote(route?.note);
    const candidates = Array.isArray(route?.candidates) ? route.candidates.slice(0, 16) : [];
    const enabled = candidates.flatMap(item => (record(item) && record(item)!.off !== true ? [record(item)!] : []));
    const first = enabled.find(item => item.agentKind === 'cc' || item.agentKind === 'codex' || item.agentKind === 'pi');
    const harness: 'claude' | 'codex' | 'pi' | null = first?.agentKind === 'cc' ? 'claude' : first?.agentKind === 'codex' ? 'codex' : first?.agentKind === 'pi' ? 'pi' : null;
    const fallback = first && harness && string(first.model, 256) && first.model && string(first.providerId, 256) && first.providerId
      ? { harness, model: first.model, providerId: first.providerId,
          ...(string(first.agentDeviceId, 256) && first.agentDeviceId ? { agentDeviceId: first.agentDeviceId } : {}) }
      : undefined;
    const routeEffort = sanitizeGroupEffort(route?.effort);
    const candidateEfforts: CompanionModelGroupCandidateEffort[] = [];
    const effectiveEfforts: Array<string | undefined> = [];
    for (const item of enabled) {
      const candEffort = sanitizeGroupEffort(item.effort);
      effectiveEfforts.push(candEffort ?? routeEffort);
      const kind = item.agentKind === 'cc' || item.agentKind === 'codex' || item.agentKind === 'pi' || item.agentKind === 'acp'
        ? item.agentKind : null;
      if (candEffort && kind && string(item.providerId, 256) && item.providerId && string(item.model, 256) && item.model) {
        const merged = record(item.merged);
        const mergedId = merged && string(merged.id, 64) && merged.id ? merged.id : undefined;
        const mergedModel = merged && string(merged.model, 256) && merged.model ? merged.model : undefined;
        candidateEfforts.push({
          agentKind: kind,
          providerId: item.providerId,
          model: item.model,
          ...(string(item.agentDeviceId, 256) && item.agentDeviceId ? { agentDeviceId: item.agentDeviceId } : {}),
          effort: candEffort,
          ...(mergedId && mergedModel ? { mergedId, mergedModel } : {}),
        });
      }
    }
    const uniformEffort = enabled.length === 0
      ? routeEffort
      : (effectiveEfforts[0] && effectiveEfforts.every(item => item === effectiveEfforts[0]) ? effectiveEfforts[0] : undefined);
    const mixedEffort = !uniformEffort && (enabled.length > 0 || !routeEffort);
    return [{ id, name: name.trim(), ...(note ? { note } : {}), ...(strategy ? { strategy } : {}), sources: enabled.length,
      ...(uniformEffort ? { effort: uniformEffort } : {}),
      ...(mixedEffort ? { mixedEffort: true } : {}),
      ...(routeEffort ? { routeEffort } : {}),
      ...(candidateEfforts.length > 0 ? { candidateEfforts } : {}),
      ...(fallback ? { fallback } : {}) }];
  });
}
const record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const string = (value: unknown, max = 20_000): value is string => typeof value === 'string' && value.length <= max;
function text(value: unknown): value is RemoteText {
  if (string(value)) return true;
  const data = record(value);
  return !!data && string(data.fallback) && (data.translations === undefined || !!record(data.translations) && Object.values(record(data.translations)!).every(value => string(value)));
}
function action(value: unknown): RemoteActionDescriptor | null {
  const data = record(value);
  if (!data || !string(data.id, 160) || !data.id || !text(data.label)) return null;
  const fields: NonNullable<RemoteActionDescriptor['fields']> = [];
  if (data.fields !== undefined) {
    if (!Array.isArray(data.fields) || data.fields.length > 20) return null;
    for (const item of data.fields) {
      const field = record(item);
      if (!field || !string(field.id, 160) || !text(field.label) || !['text', 'multiline', 'toggle', 'select'].includes(String(field.kind))) return null;
      const options: Array<{ value: string; label: RemoteText }> = [];
      if (field.kind === 'select') {
        if (!Array.isArray(field.options) || field.options.length > 2000) return null;
        for (const option of field.options) {
          const choice = record(option);
          if (!choice || !string(choice.value, 160) || !text(choice.label)) return null;
          options.push({ value: choice.value, label: choice.label });
        }
      }
      fields.push({ id: field.id, label: field.label, kind: String(field.kind), required: field.required === true, ...(options.length ? { options } : {}) });
    }
  }
  const confirmation = record(data.confirmation);
  if (data.confirmation !== undefined && (!confirmation || !text(confirmation.title) || confirmation.body !== undefined && !text(confirmation.body) || confirmation.confirmLabel !== undefined && !text(confirmation.confirmLabel))) return null;
  return { id: data.id, label: data.label, fields, disabled: data.disabled === true, tone: data.tone === 'destructive' ? 'destructive' : 'neutral',
    ...(confirmation ? { confirmation: { title: confirmation.title as RemoteText, ...(confirmation.body ? { body: confirmation.body as RemoteText } : {}), ...(confirmation.confirmLabel ? { confirmLabel: confirmation.confirmLabel as RemoteText } : {}) } } : {}) };
}
/** Only finite form primitives are interpreted; unsupported or malformed actions remain read-only. */
export function parseCompanionProfileData(raw: unknown, ref: RemoteResourceRef): CompanionProfileData {
  const resource = normalizeRemoteCollectionItems({ items: [raw] }, ref.collectionId)[0];
  if (!resource || resource.ref.id !== ref.id || resource.ref.kind !== ref.kind) throw new Error('Invalid companion resource');
  const data = record(raw)!;
  const actions = new Map<string, RemoteActionDescriptor>();
  if (Array.isArray(data.actions)) for (const item of data.actions.slice(0, 512)) {
    const parsed = action(item);
    if (parsed) actions.set(parsed.id, parsed);
  }
  const panels: ProfilePanel[] = [];
  if (Array.isArray(data.blocks)) for (const item of data.blocks.slice(0, 512)) {
    const block = record(item);
    if (!block || !string(block.id, 160) || !string(block.fallbackMarkdown, 64_000)) continue;
    const payload = record(block.data);
    const values: ProfileValues = {};
    let formAction = (block.primitive === 'form' || block.primitive === 'action') && string(payload?.actionId, 160) ? actions.get(payload!.actionId as string) : undefined;
    if (formAction) for (const field of formAction.fields ?? []) {
      const value = record(payload?.values)?.[field.id];
      if (value === undefined && block.primitive === 'action') continue;
      if (field.kind === 'toggle' ? typeof value !== 'boolean' : !string(value, 65_536)) {
        formAction = undefined; // Never save an incomplete/clipped form as a full value.
        break;
      }
      values[field.id] = value as string | boolean;
    }
    const entries = Array.isArray(payload?.entries) ? payload.entries.slice(0, 2000).flatMap(item => {
      const entry = record(item);
      return entry && string(entry.id, 160) && text(entry.title) && string(entry.resourceId, 256)
        ? [{ id: entry.id, title: entry.title, resourceId: entry.resourceId,
          ...(text(entry.subtitle) ? { subtitle: entry.subtitle } : {}),
          ...(typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) ? { timestamp: entry.timestamp } : {}) }] : [];
    }) : undefined;
    const portraits = Array.isArray(payload?.portraits) ? payload.portraits.slice(0, 16).flatMap(item => {
      const portrait = record(item);
      return portrait && string(portrait.value, 160) && string(portrait.uri, 200_000) && /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(portrait.uri)
        ? [{ value: portrait.value, uri: portrait.uri }] : [];
    }) : undefined;
    panels.push({
      ...(block.id === 'follow-up' ? {
        invitationAvailable: payload?.invitationAvailable === true,
        dismissAction: actions.get(String(record(payload?.operationActions)?.dismiss ?? '')),
      } : {}),
      id: block.id, text: block.fallbackMarkdown, action: formAction, values, entries, portraits,
      ...(block.id === 'models' && formAction && payload?.acceptsModelSelection === true ? { acceptsModelSelection: true } : {}),
      ...(block.id === 'create' && string(payload?.creationModelChain, 4000) ? { creationModelChain: payload.creationModelChain as string } : {}),
      ...((block.id === 'models' || block.id === 'create') && parseCompanionModelGroups(payload?.modelGroups)?.length
        ? { modelGroups: parseCompanionModelGroups(payload?.modelGroups) } : {}),
      ...(string(block.primitive, 64) ? { primitive: block.primitive } : {}),
      ...(Number.isSafeInteger(payload?.count) && Number(payload?.count) >= 0 ? { count: Number(payload?.count) } : {}),
      ...(block.primitive === 'search' && string(payload?.query, 1_000) ? { query: payload?.query as string } : {}),
      ...(block.primitive === 'search' && text(payload?.placeholder) ? { placeholder: payload?.placeholder as RemoteText } : {}),
      ...(text(block.title) ? { title: block.title } : {}),
      ...(typeof payload?.followsDefault === 'boolean' ? { followsDefault: payload.followsDefault } : {}) });
  }
  return { resource, panels };
}
/** `search` is declared so hosts may add a search block; the query is only sent where one was advertised. */
export const COMPANION_PROFILE_PRIMITIVES = ['status', 'session-link', 'markdown', 'form', 'action', 'list', 'search'] as const;
export async function loadCompanionProfile(invoke: RemoteInvoke, deviceId: string, ref: RemoteResourceRef, locale: string, options: { query?: string } = {}): Promise<CompanionProfileData> {
  const query = options.query?.trim();
  const raw = await invoke<unknown>(deviceId, REMOTE_RESOURCE_GET_CHANNEL, [{ client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [...COMPANION_PROFILE_PRIMITIVES], locale }, ref, ...(query ? { query } : {}) }]);
  return parseCompanionProfileData(raw, ref);
}
/** Task output inventory is already host-authorized; project only relative display names and source links. */
export function companionArtifactRows(value: unknown, botId: string): Array<{ id: string; title: string; childSessionId: string | null; files: string[] }> {
  const data = record(value);
  if (data?.ok !== true || !Array.isArray(data.delegations)) return [];
  return data.delegations.slice(0, 200).flatMap(item => {
    const row = record(item);
    if (!row || row.requestingBotId !== botId || !string(row.id, 160) || !Array.isArray(row.artifacts)) return [];
    const files = row.artifacts.slice(0, 200).flatMap(item => {
      const file = record(item);
      if (!file || !['added', 'modified', 'renamed'].includes(String(file.status)) || !string(file.path, 1024)
        || /^(?:[/\\\\]|[A-Za-z]:)/.test(file.path) || file.path.split(/[/\\\\]/).includes('..')) return [];
      return [file.path];
    });
    return files.length ? [{ id: row.id, title: string(row.title, 2000) ? row.title : '', childSessionId: string(row.childSessionId, 160) ? row.childSessionId : null, files }] : [];
  });
}
const GLANCE_OUTPUT_LIMIT = 30;
export interface GlanceOutput { key: string; name: string; childSessionId: string; taskTitle: string; at: number }

/** Finished deliverables of this teammate's own delegated tasks, newest first (same rule as Desktop). */
export function companionGlanceOutputs(value: BotDelegationListResult | null | undefined, botId: string): GlanceOutput[] {
  if (!value?.ok) return [];
  const files: GlanceOutput[] = [];
  for (const delegation of value.delegations) {
    if (delegation.requestingBotId !== botId || delegation.status !== 'completed' || !delegation.childSessionId) continue;
    for (const artifact of delegation.artifacts ?? []) {
      if (artifact.status === 'deleted') continue;
      const name = artifact.path.split(/[\\/]/).at(-1) || artifact.path;
      if (!isBotDeliverableFile({ path: artifact.path, name })) continue;
      files.push({
        key: `${delegation.id}:${artifact.path}`,
        name,
        childSessionId: delegation.childSessionId,
        taskTitle: delegation.title,
        at: delegation.completedAt ?? delegation.updatedAt,
      });
    }
  }
  return files.sort((a, b) => b.at - a.at).slice(0, GLANCE_OUTPUT_LIMIT);
}

export interface CompanionEditorSection { key: string; title?: RemoteText; panels: ProfilePanel[] }
/**
 * Sections of a host editor list, shared by the iOS and Android pages: a titled read-only block
 * (a list or a text) opens its own titled section; other blocks share the untitled section before
 * them, so hosts that send no titles keep their single group.
 */
export function companionEditorSections(panels: readonly ProfilePanel[]): CompanionEditorSection[] {
  const sections: CompanionEditorSection[] = [];
  for (const panel of panels) {
    const last = sections.at(-1);
    if (panel.title && !panel.action) sections.push({ key: panel.id, title: panel.title, panels: [panel] });
    else if (last && !last.title) last.panels.push(panel);
    else sections.push({ key: panel.id, panels: [panel] });
  }
  return sections;
}

export function profileFormDirty(panel: ProfilePanel | undefined, values: ProfileValues): boolean {
  return !!panel?.action?.fields?.some(field => (values[field.id] ?? '') !== (panel.values[field.id] ?? ''));
}
