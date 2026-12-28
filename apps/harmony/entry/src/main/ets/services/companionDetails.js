import util from '@ohos.util';
import { openControllerLink } from './controllerLink';
import { managementText } from './homeManagement';
import {
  COMPANION_IMPORT_BOTS_PRIMITIVE,
  COMPANION_IMPORT_CHUNK_PRIMITIVE,
  COMPANION_IMPORT_GROK_BOT_PRIMITIVE,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  compactCompanionImportSelection,
  companionImportIssueKey,
  companionImportReasonKey,
  remoteCompanionImportApi,
  resolveRemoteText,
  toggleCompanionImportEntries,
} from './protocol.generated';
import { feedbackError } from './interfaceFeedback';

const TEAMMATES_COLLECTION = 'teammates';
const IMPORT_COLLECTION = 'companion-import';
const VOICE_CALL_CHANNEL = 'device-link:voice:call';
const PROFILE_PRIMITIVES = ['status', 'session-link', 'markdown', 'form', 'action', 'list', 'search'];
const IMPORT_PRIMITIVES = [
  'companion-import',
  COMPANION_IMPORT_CHUNK_PRIMITIVE,
  COMPANION_IMPORT_BOTS_PRIMITIVE,
  COMPANION_IMPORT_GROK_BOT_PRIMITIVE,
];

const textOf = (value, locale) => {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof value.fallback === 'string') {
    return resolveRemoteText(value, locale);
  }
  return '';
};

const safeString = (value) => (typeof value === 'string' ? value : '');

export function isCompanionActionReady(fields, values) {
  if (!Array.isArray(fields)) return true;
  const source = values && typeof values === 'object' ? values : {};
  return fields.every((field) => {
    if (!field || field.required !== true) return true;
    if (field.kind === 'toggle') return true;
    return typeof source[field.id] === 'string' && source[field.id].trim().length > 0;
  });
}

export function companionActionConfirmation(action) {
  const label = safeString(action?.label) || safeString(action?.id);
  const raw = action?.confirmation && typeof action.confirmation === 'object' ? action.confirmation : {};
  return {
    title: safeString(raw.title) || label,
    body: safeString(raw.body) || label,
    confirmLabel: safeString(raw.confirmLabel) || label,
  };
}

export function companionActionDecision(action, confirmationOpen, confirmed = false) {
  if (action?.confirmation && !confirmed) return confirmationOpen ? 'ignore' : 'confirm';
  return 'execute';
}

export function companionActionSnapshotMatches(expected, current) {
  if (!expected || !current) return false;
  return expected.panelId === current.panelId && expected.actionId === current.actionId
    && expected.host === current.host && expected.botId === current.botId && expected.revision === current.revision
    && JSON.stringify(expected.payload) === JSON.stringify(current.payload);
}

function normalizeField(field, values, locale) {
  if (!field || typeof field !== 'object' || !safeString(field.id)) return null;
  const kind = ['text', 'multiline', 'toggle', 'select'].includes(String(field.kind)) ? String(field.kind) : 'text';
  const rawVal = values?.[field.id] ?? field.defaultValue;
  const options = Array.isArray(field.options)
    ? field.options
        .filter((o) => o && typeof o === 'object' && safeString(o.value))
        .map((o) => ({ value: String(o.value), label: textOf(o.label, locale) || String(o.value) }))
    : [];
  return {
    id: String(field.id),
    label: textOf(field.label, locale) || String(field.id),
    kind,
    required: field.required === true,
    value: typeof rawVal === 'boolean' ? '' : rawVal === undefined || rawVal === null ? '' : String(rawVal),
    checked: rawVal === true,
    options,
  };
}

function normalizeAction(action, values, locale) {
  if (!action || typeof action !== 'object' || !safeString(action.id)) return null;
  const fields = Array.isArray(action.fields)
    ? action.fields.map((f) => normalizeField(f, values, locale)).filter(Boolean)
    : [];
  const confirmRaw = action.confirmation && typeof action.confirmation === 'object' ? action.confirmation : null;
  const confirmation = confirmRaw
    ? companionActionConfirmation({
        label: textOf(action.label, locale) || String(action.id),
        confirmation: {
          title: textOf(confirmRaw.title, locale),
          body: textOf(confirmRaw.body, locale),
          confirmLabel: textOf(confirmRaw.confirmLabel, locale),
        },
      })
    : null;
  return {
    id: String(action.id),
    label: textOf(action.label, locale) || String(action.id),
    destructive: action.destructive === true || action.style === 'destructive' || action.tone === 'destructive',
    disabled: action.disabled === true,
    confirmation,
    fields,
  };
}

function normalizeEntries(rawEntries, locale) {
  if (!Array.isArray(rawEntries)) return [];
  return rawEntries
    .filter((item) => item && typeof item === 'object' && safeString(item.id || item.resourceId))
    .map((item) => ({
      id: String(item.id || item.resourceId),
      resourceId: String(item.resourceId || item.id || ''),
      title: textOf(item.title, locale) || safeString(item.name) || String(item.id || ''),
      subtitle: textOf(item.subtitle, locale) || safeString(item.description),
      timestamp: Number.isFinite(item.timestamp) ? Number(item.timestamp) : 0,
    }));
}

function normalizeBlocks(blocks, locale, rawActions) {
  if (!Array.isArray(blocks)) return [];
  const actionMap = new Map();
  if (Array.isArray(rawActions)) {
    for (const item of rawActions) {
      if (item && typeof item === 'object' && safeString(item.id)) actionMap.set(String(item.id), item);
    }
  }
  return blocks
    .filter((b) => b && typeof b === 'object' && safeString(b.id))
    .map((b) => {
      const data = b.data && typeof b.data === 'object' ? b.data : {};
      const values = data.values && typeof data.values === 'object' ? data.values : {};
      const rawAct = data.action || (safeString(data.actionId) ? actionMap.get(String(data.actionId)) : null);
      const act = normalizeAction(rawAct, values, locale);
      const entries = normalizeEntries(data.entries || data.items, locale);
      return {
        id: String(b.id),
        primitive: safeString(b.primitive) || 'text',
        title: textOf(b.title || data.title, locale),
        text: textOf(data.text || data.body || data.summary || b.fallbackMarkdown, locale),
        count: Number.isFinite(data.count) ? Number(data.count) : entries.length,
        action: act,
        entries,
      };
    });
}

function normalizeVoiceSettings(raw) {
  const models = Array.isArray(raw?.models)
    ? raw.models
        .filter((m) => m && typeof m === 'object' && safeString(m.id))
        .map((m) => ({
          id: String(m.id),
          name: safeString(m.name) || String(m.id),
          providerId: safeString(m.providerId) || 'xd',
          providerName: safeString(m.providerName),
          agent: safeString(m.agent),
          protocol: safeString(m.protocol) || 'openai-realtime',
          voices: Array.isArray(m.systemVoices)
            ? m.systemVoices
                .filter((v) => v && safeString(v.id))
                .map((v) => ({ id: String(v.id), name: safeString(v.name) || String(v.id) }))
            : [],
          estimate: safeString(m.estimatedPerMinute?.rangeLabel),
        }))
    : [];
  const speechModels = Array.isArray(raw?.speechModels)
    ? raw.speechModels
        .filter((m) => m && typeof m === 'object' && safeString(m.id))
        .map((m) => ({
          id: String(m.id),
          name: safeString(m.name) || String(m.id),
          providerId: safeString(m.providerId) || 'xd',
          providerName: safeString(m.providerName),
          agent: safeString(m.agent),
          protocol: safeString(m.protocol) || 'openai',
          voices: Array.isArray(m.voices)
            ? m.voices
                .filter((v) => v && safeString(v.id))
                .map((v) => ({ id: String(v.id), name: safeString(v.name) || String(v.id) }))
            : [],
          estimate: '',
        }))
    : [];
  const isV2 =
    raw?.globalMode !== undefined ||
    raw?.companionOverride !== undefined ||
    raw?.globalRealtimeSelection !== undefined ||
    raw?.globalSpeechSelection !== undefined;
  const override = raw?.companionOverride && typeof raw.companionOverride === 'object' ? raw.companionOverride : null;
  const globalMode = raw?.globalMode === 'speech' ? 'speech' : 'realtime';
  const effectiveMode =
    raw?.effectiveMode === 'speech'
      ? 'speech'
      : raw?.effectiveMode === 'realtime'
        ? 'realtime'
        : override?.mode === 'speech'
          ? 'speech'
          : override?.mode === 'realtime'
            ? 'realtime'
            : globalMode;
  const activeSelection = isV2
    ? (effectiveMode === 'speech'
        ? (raw?.globalSpeechSelection || raw?.resolvedSpeechDefault || null)
        : (raw?.globalRealtimeSelection || raw?.selection || raw?.resolvedDefault || null))
    : (raw?.selection || raw?.resolvedDefault || null);
  const pool = effectiveMode === 'speech' ? speechModels : models;
  const matchedModel = pool.find(
    (m) => m.id === safeString(activeSelection?.modelId) && (!activeSelection?.providerId || m.providerId === safeString(activeSelection.providerId)),
  ) || pool.find((m) => m.id === safeString(activeSelection?.modelId));
  const overrideVoice = effectiveMode === 'speech'
    ? safeString(override?.speechVoice)
    : safeString(override?.realtimeVoice);
  return {
    isV2,
    models,
    speechModels,
    effectiveMode,
    globalMode,
    selectedModelId: safeString(activeSelection?.modelId),
    selectedProviderId: safeString(activeSelection?.providerId),
    selectedAgent: safeString(activeSelection?.agent),
    selectedProtocol: safeString(activeSelection?.protocol) || safeString(matchedModel?.protocol),
    selectedModelName: safeString(matchedModel?.name) || safeString(activeSelection?.modelId),
    selectedVoice: overrideVoice || safeString(activeSelection?.voice),
    overrideMode: safeString(override?.mode),
    overrideVoice,
    hasOverride: !!override && Object.keys(override).length > 0,
    sentencePlayback: raw?.sentencePlayback === true,
    openingGreeting: raw?.openingGreeting === true,
  };
}

export class CompanionDetailsService {
  constructor(ws) {
    this.ws = ws;
    this.importApis = new Map();
    this.importPreviews = new Map();
  }

  async invoke(hostId, channel, args) {
    const app = this.ws;
    if (!app.session || !app.client || !hostId || !app.available(hostId)) {
      throw feedbackError('action_unavailable');
    }
    const owner = app.session.id;
    const epoch = app.authEpoch;
    const client = app.client;
    const guard = () => {
      if (app.session?.id !== owner || app.authEpoch !== epoch || app.client !== client) {
        throw feedbackError('login_signed_out');
      }
    };
    if (!client.isLinkReady?.(hostId)) await openControllerLink(client, hostId);
    guard();
    const reply = await client.invoke(hostId, { channel, args }, undefined, { beforeDispatch: guard });
    guard();
    if (!reply?.ok) {
      const err = new Error(reply?.error?.message || '请求失败');
      err.code = reply?.error?.code || 'IPC_ERROR';
      throw err;
    }
    return reply.result;
  }

  clientDescriptor(primitives) {
    return {
      protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
      primitives,
      locale: this.ws.locale || 'zh-CN',
    };
  }

  async profile(hostId, botId) {
    if (!hostId || !botId) throw feedbackError('action_unavailable');
    const locale = this.ws.locale || 'zh-CN';
    const raw = await this.invoke(hostId, 'maker:remote-resources:get', [
      {
        ref: { collectionId: TEAMMATES_COLLECTION, kind: 'bot', id: botId },
        client: this.clientDescriptor(PROFILE_PRIMITIVES),
      },
    ]);
    if (!raw || typeof raw !== 'object') throw feedbackError('room_unavailable');
    const blocks = normalizeBlocks(raw.blocks, locale, raw.actions);
    const memoryPanel = blocks.find((b) => b.id === 'memories');
    const memoryListId = memoryPanel?.entries?.[0]?.resourceId || '';
    const artifacts = blocks
      .filter((b) => b.id === 'artifacts' || b.id === 'deliverables')
      .flatMap((b) => b.entries);
    const memoryTogglePanel = blocks.find((b) => b.id === 'memory' || b.id === 'memories');
    const memoryToggleField = memoryTogglePanel?.action?.fields?.find((f) => f.kind === 'toggle');
    return {
      hostId,
      botId,
      revision: safeString(raw.revision),
      title: textOf(raw.display?.title, locale) || botId,
      subtitle: textOf(raw.display?.subtitle, locale),
      memoryListId,
      memoryEnabled: memoryToggleField ? memoryToggleField.checked : true,
      panels: blocks,
      artifacts,
    };
  }

  async runProfileAction(hostId, resourceId, actionId, input, expectedRevision, panelId = '') {
    if (!hostId || !resourceId || !actionId) throw feedbackError('action_unavailable');
    const locale = this.ws.locale || 'zh-CN';
    const raw = await this.invoke(hostId, REMOTE_RESOURCE_INVOKE_CHANNEL, [
      {
        collectionId: TEAMMATES_COLLECTION,
        resourceRef: { collectionId: TEAMMATES_COLLECTION, kind: 'bot', id: resourceId },
        actionId,
        input: input || {},
        ...(expectedRevision ? { expectedRevision } : {}),
        client: this.clientDescriptor(PROFILE_PRIMITIVES),
      },
    ]);
    const toast = Array.isArray(raw?.effects)
      ? raw.effects.find((e) => e && (e.kind === 'toast' || e.type === 'toast'))
      : null;
    const ok = raw?.ok !== false;
    return {
      ok,
      message: textOf(toast?.message || raw?.message, locale),
      deleted: ok && panelId === 'delete',
    };
  }

  async memoryList(hostId, listResourceId, query) {
    const locale = this.ws.locale || 'zh-CN';
    if (listResourceId) {
      const raw = await this.invoke(hostId, 'maker:remote-resources:get', [
        {
          ref: { collectionId: TEAMMATES_COLLECTION, kind: 'bot', id: listResourceId },
          ...(query?.trim() ? { query: query.trim() } : {}),
          client: this.clientDescriptor(PROFILE_PRIMITIVES),
        },
      ]);
      const blocks = normalizeBlocks(raw?.blocks, locale, raw?.actions);
      const groups = blocks
        .filter((b) => b.primitive === 'list' && b.entries.length > 0)
        .map((b) => ({
          id: b.id,
          title: b.title || b.id,
          count: b.count || b.entries.length,
          entries: b.entries,
        }));
      return { groups, memoryEnabled: true, usesFallback: false };
    }
    const [memRaw, settingsRaw] = await Promise.all([
      this.invoke(hostId, 'maker:memory:get', [{}]).catch(() => null),
      this.invoke(hostId, 'maker:memory:get-settings', [{}]).catch(() => null),
    ]);
    const items = Array.isArray(memRaw?.items || memRaw?.entries || memRaw)
      ? (memRaw.items || memRaw.entries || memRaw)
      : [];
    const q = (query || '').trim().toLowerCase();
    const entries = items
      .filter((item) => item && typeof item === 'object')
      .map((item, idx) => ({
        id: safeString(item.id) || String(idx),
        resourceId: '',
        title: safeString(item.title || item.key || item.name) || safeString(item.content).slice(0, 48) || `#${idx + 1}`,
        subtitle: safeString(item.body || item.content || item.summary),
        timestamp: Number.isFinite(item.updatedAt || item.createdAt) ? Number(item.updatedAt || item.createdAt) : 0,
      }))
      .filter((e) => !q || e.title.toLowerCase().includes(q) || e.subtitle.toLowerCase().includes(q));
    return {
      groups: entries.length ? [{ id: 'default', title: '', count: entries.length, entries }] : [],
      memoryEnabled: settingsRaw?.enabled !== false,
      usesFallback: true,
    };
  }

  async memoryDetail(hostId, entryResourceId) {
    if (!hostId || !entryResourceId) throw feedbackError('action_unavailable');
    const locale = this.ws.locale || 'zh-CN';
    const raw = await this.invoke(hostId, 'maker:remote-resources:get', [
      {
        ref: { collectionId: TEAMMATES_COLLECTION, kind: 'bot', id: entryResourceId },
        client: this.clientDescriptor(PROFILE_PRIMITIVES),
      },
    ]);
    const blocks = normalizeBlocks(raw?.blocks, locale, raw?.actions);
    const entryBlock = blocks.find((b) => b.id === 'entry') || blocks[0];
    const removeBlock = blocks.find((b) => b.id === 'remove' && b.action);
    const titleField = entryBlock?.action?.fields?.find((f) => f.id === 'title');
    const bodyField = entryBlock?.action?.fields?.find((f) => f.id === 'body');
    const removeConfirm = removeBlock?.action?.confirmation || null;
    return {
      resourceId: safeString(raw?.ref?.id) || entryResourceId,
      revision: safeString(raw?.revision),
      title: titleField?.value || textOf(raw?.display?.title, locale),
      body: bodyField?.value || entryBlock?.text || '',
      subtitle: textOf(raw?.display?.subtitle, locale),
      timestamp: Number.isFinite(raw?.display?.timestamp) ? Number(raw.display.timestamp) : 0,
      editActionId: entryBlock?.action?.id || '',
      editConfirmationTitle: entryBlock?.action?.confirmation?.title || '',
      editConfirmationBody: entryBlock?.action?.confirmation?.body || '',
      editConfirmationLabel: entryBlock?.action?.confirmation?.confirmLabel || '',
      deleteActionId: removeBlock?.action?.id || '',
      deleteLabel: removeBlock?.action?.label || '',
      deleteConfirmTitle: removeConfirm?.title || '',
      deleteConfirmBody: removeConfirm?.body || '',
      deleteConfirmLabel: removeConfirm?.confirmLabel || '',
    };
  }

  importApi(hostId) {
    const key = `${this.ws.session?.id || ''}:${this.ws.authEpoch || 0}:${hostId}`;
    let api = this.importApis.get(key);
    if (!api) {
      api = remoteCompanionImportApi(
        (id) => this.invoke(hostId, 'maker:remote-resources:get', [
          {
            ref: { collectionId: IMPORT_COLLECTION, kind: 'import', id },
            client: this.clientDescriptor(IMPORT_PRIMITIVES),
          },
        ]),
        (sourceId, selection) => this.invoke(hostId, REMOTE_RESOURCE_INVOKE_CHANNEL, [
          {
            collectionId: IMPORT_COLLECTION,
            resourceRef: { collectionId: IMPORT_COLLECTION, kind: 'import', id: 'preview:' + sourceId },
            actionId: 'import',
            input: { ...selection },
            client: this.clientDescriptor(IMPORT_PRIMITIVES),
          },
        ]),
      );
      this.importApis.set(key, api);
    }
    return api;
  }

  toggleImportEntries(entries, currentIds, toggleIds, checked) {
    return toggleCompanionImportEntries(
      Array.isArray(entries) ? entries : [],
      Array.isArray(currentIds) ? currentIds : [],
      Array.isArray(toggleIds) ? toggleIds : [],
      checked === true,
    );
  }

  async listImports(hostId) {
    const sources = await this.importApi(hostId).sources();
    return sources.map((s) => ({
      id: String(s.id),
      name: safeString(s.name) || String(s.id),
      kind: safeString(s.kind) || 'agent',
    }));
  }

  async previewImport(hostId, sourceId) {
    const preview = await this.importApi(hostId).preview(sourceId);
    const cacheKey = `${this.ws.session?.id || ''}:${this.ws.authEpoch || 0}:${hostId}:${preview.id}`;
    this.importPreviews.set(cacheKey, preview);
    const entries = preview.entries.map((e) => ({
      id: String(e.id),
      name: safeString(e.name) || String(e.id),
      category: safeString(e.category) || 'general',
      description: safeString(e.description),
      platform: safeString(e.platform),
      selected: e.selected === true,
      enabled: e.enabled !== false,
      exclusiveWith: Array.isArray(e.exclusiveWith) ? e.exclusiveWith.map((x) => String(x)).filter(Boolean) : [],
    }));
    return {
      id: safeString(preview.id) || sourceId,
      sourceId: safeString(preview.source?.id) || sourceId,
      sourceKind: safeString(preview.source?.kind) || 'agent',
      name: safeString(preview.name) || safeString(preview.source?.name) || sourceId,
      entries,
    };
  }

  newImportRequestId() {
    return util.generateRandomUUID(true);
  }

  async executeImport(hostId, sourceId, options) {
    const previewId = safeString(options?.previewId);
    if (!previewId) throw feedbackError('action_unavailable');
    const explicitRequestId = safeString(options?.requestId);
    const requestId = explicitRequestId || util.generateRandomUUID(true);
    const api = this.importApi(hostId);
    const cacheKey = `${this.ws.session?.id || ''}:${this.ws.authEpoch || 0}:${hostId}:${previewId}`;
    const cachedPreview = this.importPreviews.get(cacheKey);
    const entryIds = Array.isArray(options?.entryIds) ? options.entryIds : [];
    const compact = cachedPreview ? compactCompanionImportSelection(cachedPreview, entryIds) : { entryIds };
    const selection = {
      requestId,
      previewId,
      name: safeString(options?.name).trim(),
      ...(safeString(options?.avatar) ? { avatarImageBase64: safeString(options.avatar) } : {}),
      ...compact,
      takeover: options?.takeover !== false,
    };
    let result = explicitRequestId ? await api.status(requestId) : undefined;
    if (!result || result.status === 'needs-attention') result = await api.start(selection);
    const pollIntervalMs = Number.isFinite(options?.pollIntervalMs) ? Math.max(0, Number(options.pollIntervalMs)) : 1000;
    const maxPolls = Number.isFinite(options?.maxPolls) ? Math.max(0, Number(options.maxPolls)) : 60;
    for (let attempt = 0; attempt < maxPolls && result?.status === 'running'; attempt++) {
      if (pollIntervalMs > 0) await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      const next = await api.status(requestId);
      if (!next) throw feedbackError('action_unavailable');
      result = next;
    }
    const locale = this.ws.locale || 'zh-CN';
    const status = safeString(result?.status);
    const saved = result?.saved === true || status === 'complete';
    const checks = Array.isArray(result?.checks) ? result.checks : [];
    const issues = [...new Set(checks
      .filter((c) => c && c.status === 'needs-attention')
      .map((c) => {
        const code = safeString(c.message);
        const reasonKey = companionImportReasonKey(code);
        const key = reasonKey !== 'itemFailed' ? reasonKey : companionImportIssueKey(code);
        return managementText(locale, 'companionImport.' + key) || code;
      })
      .filter(Boolean))];
    const botId = safeString(result?.botId);
    const summaryKey = status === 'running'
      ? 'running'
      : status === 'needs-attention'
        ? (saved ? 'attention' : 'partial')
        : 'complete';
    return {
      status,
      saved,
      botId,
      companionKey: botId ? JSON.stringify([hostId, botId]) : '',
      checksCount: checks.length,
      summary: managementText(locale, 'companionImport.' + summaryKey),
      issues,
    };
  }

  async voiceCallSettings(hostId, botId) {
    if (!hostId || !botId) throw feedbackError('action_unavailable');
    const raw = await this.invoke(hostId, VOICE_CALL_CHANNEL, [{ op: 'get-settings', botId }]);
    return normalizeVoiceSettings(raw);
  }

  async saveVoiceCallSettings(hostId, botId, patch) {
    if (!hostId || !botId) throw feedbackError('action_unavailable');
    const payload = { op: 'set-settings', botId };
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'override')) {
      payload.override = patch.override;
    } else if (patch && Object.prototype.hasOwnProperty.call(patch, 'selection')) {
      payload.selection = patch.selection;
    }
    const raw = await this.invoke(hostId, VOICE_CALL_CHANNEL, [payload]);
    return normalizeVoiceSettings(raw);
  }
}
