import { HomeDrawerReads } from './homeDrawer';
import { openControllerLink } from './controllerLink';
import util from '@ohos.util';
import { directoryUrl, request, patchSelfName } from './platform';
import {
  isSharedTaskPeer,
  normalizeScheduleList,
  normalizeScheduleRuns, summarizeRun,
  remoteRunInterruptionKey,
  resolveRemoteText,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  createPluginManagementClient,
  marketItemMatchesPlugin,
  DEVICE_LINK_USAGE_WIDGET_SNAPSHOT_CHANNEL,
  buildDeviceManagementSections, deviceManagementStatusText, deviceDisplayName, toDeviceListItems,
  toDeviceListItem, platformLabel, managementMessages, DEVICE_MANAGEMENT_OFFLINE_PREVIEW_COUNT,
} from './protocol.generated';
import { feedbackError } from './interfaceFeedback';

const fail = () => {
  throw feedbackError('action_unavailable');
};
const text = (value, locale) => (value ? resolveRemoteText(value, locale) : '');
const row = (id, title, detail = '', actions = []) => ({ id, title, detail, actions });
const formatRunTime = (value, locale) => {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value).toLocaleString(locale);
  }
  return typeof value === 'string' ? value : '';
};
const manifestTools = (manifest) =>
  Array.isArray(manifest?.tools)
    ? manifest.tools.map((t) => (typeof t === 'string' ? t : String(t?.name || t?.id || ''))).filter(Boolean)
    : [];
export const offlinePreviewCount = DEVICE_MANAGEMENT_OFFLINE_PREVIEW_COUNT;

function directoryLanguage(locale = '') {
  const tag = locale.replace(/_/g, '-');
  if (/lzh/i.test(tag)) return /hant/i.test(tag) ? 'zh-Hant-x-lzh' : 'zh-Hans-x-lzh';
  if (/^zh/i.test(tag)) return /hant|tw|hk|mo/i.test(tag) ? 'zh-TW' : 'zh-CN';
  if (/^pt/i.test(tag)) return /br/i.test(tag) ? 'pt-BR' : 'pt-PT';
  return tag.split('-')[0].toLowerCase();
}

export function managementText(locale, key, values = {}) {
  const path = key.split('.');
  const lookup = (messages) => path.reduce((value, part) => value?.[part], messages);
  const template = lookup(managementMessages[directoryLanguage(locale)]) ?? lookup(managementMessages.en);
  return typeof template === 'string' ? template.replace(/\{\{(\w+)\}\}/g, (match, name) => String(values[name] ?? match)) : '';
}
export function deviceLocalizer(locale) {
  return {
    translate: (key, fallback, values) => managementText(locale, key.replace('devices.presentation.deviceList.', ''), values) || fallback,
    formatDate: date => date.toLocaleDateString(locale),
  };
}
export function taskErrorTitle(locale, reason, rawError = '', waitingForComputer = false) {
  const remoteRunKey = remoteRunInterruptionKey(reason, rawError, waitingForComputer ? { reason: 'remote-device' } : null);
  if (remoteRunKey) return managementText(locale, 'taskDetail.' + remoteRunKey);
  if (reason === 'codex_compaction_not_converging') return managementText(locale, 'taskDetail.codexCompactionNotConverging');
  if (reason === 'codex_compaction_not_converging_model_switch') {
    return managementText(locale, 'taskDetail.codexCompactionNotConvergingModelSwitch');
  }
  return managementText(locale, 'taskDetail.replyFailed');
}
export class HomeManagement {
  constructor(app) {
    this.app = app;
    this.drawer = new HomeDrawerReads(this);
  }
  open(kind, host = '') {
    return new ManagementView(this.app, kind, host);
  }
}
class ManagementView {
  constructor(app, kind, host) {
    this.app = app;
    this.kind = kind;
    this.host = host;
    this.client = app.client;
    this.epoch = app.authEpoch;
    this.owner = app.session?.id;
    this.descriptor = {
      protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
      primitives: ['status', 'markdown', 'action', 'form', 'list'],
      locale: app.locale,
    };
    this.rows = new Map();
  }
  guard() {
    if (
      this.closed ||
      !this.owner ||
      this.app.session?.id !== this.owner ||
      this.epoch !== this.app.authEpoch ||
      this.client !== this.app.client
    )
      fail();
    if (this.host && (isSharedTaskPeer(this.host) || !this.app.available(this.host))) fail();
  }
  async peer(channel, args = [], guard, timeoutMs) {
    const check = () => {
      this.guard();
      guard?.();
    };
    check();
    if (!this.client.isLinkReady?.(this.host)) {
      this.opening ??= openControllerLink(this.client, this.host).finally(() => {
        this.opening = undefined;
      });
      await this.opening;
    }
    check();
    const result = await this.app.requestHost(this.client, this.host, channel, args, check, timeoutMs);
    check();
    return result;
  }
  async readDirectory() {
    this.guard();
    const relays = this.app.settings.relays;
    const token = relays.route ? null : await this.app.token();
    this.guard();
    const raw = relays.route ? await relays.directory() : await request(directoryUrl, null, token);
    this.guard();
    if (!Array.isArray(raw?.devices)) fail();
    this.rows = new Map(raw.devices.filter((d) => typeof d?.deviceId === 'string' && d.deviceId)
      .map(d => [d.deviceId, { ...d, name: d.name || '', isSelf: !!d.isSelf || d.deviceId === this.app.id }]));
    return [...this.rows.values()];
  }
  deviceActions(device) {
    return device ? device.isSelf || this.app.settings.relays.route ? ['rename'] : ['rename', 'remove'] : [];
  }
  async directory() {
    const roster = await this.readDirectory();
    const now = Date.now(), locale = this.app.locale || 'zh-CN';
    const label = (key, values) => managementText(locale, key, values);
    const localizer = deviceLocalizer(locale);
    const revoked = this.app.directoryRead || new Set();
    const computers = toDeviceListItems(roster, now, revoked, localizer);
    const sections = buildDeviceManagementSections(computers);
    const computerIds = new Set(computers.map(item => item.device.deviceId));
    const present = (item, section) => {
      const d = item.device, unknown = label('unknown'), info = d.deviceInfo || {};
      const title = deviceDisplayName(d.deviceId, d.name, section === 'other' ? label('unknown') : label('unnamed'), roster);
      const result = row(d.deviceId, title, d.platform || '', this.deviceActions(d));
      const status = section === 'other' && d.online && !d.isSelf ? label('currentlyOnline') : item.statusLabel;
      result.device = { section, rawName: d.name, ready: item.canOpen, status,
        subtitle: section === 'other' && (d.online || d.isSelf) ? status : deviceManagementStatusText(item),
        fields: Object.entries({ name: d.name || title, status, platform: d.platform && platformLabel(d.platform),
          model: info.modelLabel, systemVersion: info.osVersion, appVersion: d.appVersion, cpu: info.cpuLabel,
          memory: info.memoryGb ? info.memoryGb + ' GB' : '', lastSeen: d.online ? label('currentlyOnline') :
            item.state === 'offline' ? item.statusDetail : '', deviceId: d.deviceId })
          .map(([id, value]) => row(id, label('fields.' + id), value || unknown)) };
      return result;
    };
    return [
      ...sections.online.map(item => present(item, 'online')), ...sections.offline.map(item => present(item, 'offline')),
      ...roster.filter(d => !computerIds.has(d.deviceId)).map(d => present(toDeviceListItem(d, now, revoked, localizer), 'other')),
    ];
  }
  async device(action, id, value) {
    await this.readDirectory();
    if (!this.deviceActions(this.rows.get(id)).includes(action)) fail();
    const relays = this.app.settings.relays;
    const token = relays.route ? null : await this.app.token();
    this.guard();
    let receipt;
    if (action === 'rename') {
      value = value?.trim();
      if (!value || [...value].length > 64) fail();
      if (id === this.app.id) {
        await this.app.renameSelf(value);
        return;
      }
      receipt = relays.route ? await relays.directory('PATCH', id, value) : await patchSelfName(id, value, token);
      this.guard();
      if (receipt?.deviceId !== id || !receipt?.name) fail();
    } else {
      receipt = await request(directoryUrl + '/' + encodeURIComponent(id), null, token, 'DELETE');
      this.guard();
      if (receipt?.deleted !== true || (receipt.deviceId && receipt.deviceId !== id)) fail();
      await this.app.forgetHost(id);
    }
    await this.app.devices();
  }
  async peerOn(hostId, channel, args = []) {
    this.guard();
    if (!hostId || !this.app.available(hostId)) fail();
    const client = this.client;
    if (!client.isLinkReady?.(hostId)) await openControllerLink(client, hostId);
    this.guard();
    const reply = await client.invoke(hostId, { channel, args }, undefined, { beforeDispatch: () => this.guard() });
    this.guard();
    if (!reply?.ok) {
      const err = feedbackError('action_unavailable');
      err.code = reply?.error?.code || 'IPC_ERROR';
      throw err;
    }
    return reply.result;
  }
  async peerUpdateStatus(hostId, forceRefresh = false) {
    try {
      const raw = await this.peerOn(hostId, 'device-link:peer-app-update:v1', [{ action: 'status', forceRefresh: !!forceRefresh }]);
      return {
        state: String(raw?.state || 'unsupported'),
        currentVersion: String(raw?.currentVersion || ''),
        targetVersion: String(raw?.targetVersion || ''),
        busy: !!raw?.busy,
        activeTaskCount: Number(raw?.activeTaskCount || 0),
        autoRelaunchOnIdle: !!raw?.autoRelaunchOnIdle,
        canManageAutoUpdate: !!raw?.canManageAutoUpdate,
        errorCode: String(raw?.errorCode || raw?.lastErrorCode || ''),
      };
    } catch (err) {
      if (['CHANNEL_NOT_ALLOWED', 'UNSUPPORTED_CAPABILITY'].includes(err?.code)) {
        return { state: 'unsupported', currentVersion: '', targetVersion: '', busy: false, activeTaskCount: 0, autoRelaunchOnIdle: false, canManageAutoUpdate: false, errorCode: '' };
      }
      throw err;
    }
  }
  async peerUpdateInstall(hostId, expectedVersion) {
    if (!expectedVersion) fail();
    return this.peerOn(hostId, 'device-link:peer-app-update:v1', [{ action: 'install', expectedVersion }]);
  }
  async peerUpdatePolicy(hostId, autoRelaunchOnIdle) {
    return this.peerOn(hostId, 'device-link:peer-app-update:v1', [{ action: 'set-policy', autoRelaunchOnIdle: !!autoRelaunchOnIdle }]);
  }
  async deviceMachineStatus(hostId) {
    try {
      const raw = await this.peerOn(hostId, 'maker:machine:status', []);
      if (!raw || typeof raw !== 'object') return null;
      return {
        cpuPercent: typeof raw.cpu?.busyPercent === 'number' ? Math.round(raw.cpu.busyPercent) : -1,
        memTotalGb: typeof raw.memory?.totalBytes === 'number' ? Math.round(raw.memory.totalBytes / 1073741824) : 0,
        memAvailGb: typeof raw.memory?.availableBytes === 'number' ? Math.round(raw.memory.availableBytes / 1073741824) : -1,
        diskFreeGb: typeof raw.disk?.freeBytes === 'number' ? Math.round(raw.disk.freeBytes / 1073741824) : -1,
        runningTasks: typeof raw.runningTasks === 'number' ? raw.runningTasks : -1,
      };
    } catch {
      return null;
    }
  }
  async listSessionImports(hostId, force = false) {
    try {
      const resource = await this.peerOn(hostId, 'maker:remote-resources:get', [
        {
          ref: { collectionId: 'session-import', kind: 'import', id: force ? 'scan:force' : 'scan' },
          client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['session-import', 'session-import-sources-v2'], locale: this.app.locale },
        },
      ]);
      const block = Array.isArray(resource?.blocks)
        ? resource.blocks.find((b) => b?.primitive === 'session-import' && b?.data?.kind === 'scan')
        : null;
      const candidates = Array.isArray(block?.data?.candidates) ? block.data.candidates : [];
      const items = candidates
        .filter((c) => c && typeof c.key === 'string' && c.key && !c.unsupported)
        .map((c) => ({
          id: String(c.key),
          title: String(c.title || c.key),
          subtitle: [c.source, c.groupName].filter(Boolean).join(' · '),
        }));
      return { items, unsupported: false };
    } catch (err) {
      if (['CHANNEL_NOT_ALLOWED', 'UNSUPPORTED_CAPABILITY'].includes(err?.code)) {
        return { items: [], unsupported: true };
      }
      throw err;
    }
  }
  async importSessions(hostId, keys, options = {}) {
    const clean = (Array.isArray(keys) ? keys : []).map(k => String(k || '').trim()).filter(Boolean);
    if (!clean.length) fail();
    const client = {
      protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
      primitives: ['session-import', 'session-import-sources-v2'],
      locale: this.app.locale,
    };
    const res = await this.peerOn(hostId, REMOTE_RESOURCE_INVOKE_CHANNEL, [
      {
        collectionId: 'session-import',
        actionId: 'import',
        input: { keys: clean },
        client,
      },
    ]);
    const effects = Array.isArray(res?.effects) ? res.effects : [];
    const open = effects.find(e => e?.kind === 'open-session' && e.sessionId);
    const nav = effects.find(e => e?.kind === 'navigate' && e.target?.ref?.collectionId === 'session-import' && e.target?.ref?.id?.startsWith('job:'));
    let job = res?.result && typeof res.result === 'object' ? res.result : null;
    const jobId = nav?.target?.ref?.id || (job?.requestId ? 'job:' + job.requestId : '');
    const pollIntervalMs = Number.isFinite(options?.pollIntervalMs) ? Math.max(0, Number(options.pollIntervalMs)) : 500;
    const maxPolls = Number.isFinite(options?.maxPolls) ? Math.max(0, Number(options.maxPolls)) : 120;
    for (let attempt = 0; attempt < maxPolls && jobId && (!job || job.status === 'running'); attempt++) {
      if (pollIntervalMs > 0) await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
      const polled = await this.peerOn(hostId, 'maker:remote-resources:get', [
        { ref: { collectionId: 'session-import', kind: 'import', id: jobId }, client },
      ]);
      const block = Array.isArray(polled?.blocks) ? polled.blocks.find(b => b?.primitive === 'session-import') : null;
      job = block?.data && typeof block.data === 'object' ? block.data : null;
      if (!job || job.status === 'missing') break;
    }
    if (job && (job.status === 'running' || job.status === 'missing')) fail();
    if (job && Array.isArray(job.items)) {
      const ready = job.items.filter(it => it && (it.status === 'ready' || it.status === 'action') && typeof it.sessionId === 'string' && it.sessionId);
      const failed = job.items.filter(it => it && (it.status === 'failed' || it.status === 'cancelled'));
      if (ready.length === 0) {
        const issue = failed.find(it => it.issue)?.issue;
        if (issue) throw new Error(String(issue));
        fail();
      }
      return {
        importedCount: ready.length,
        failedCount: failed.length,
        sessionId: open ? String(open.sessionId) : String(ready[0].sessionId),
      };
    }
    if (open) return { importedCount: clean.length, failedCount: 0, sessionId: String(open.sessionId) };
    fail();
  }
  async usageSnapshot() {
    const result = await this.peer(DEVICE_LINK_USAGE_WIDGET_SNAPSHOT_CHANNEL);
    const snapshot = result?.snapshot;
    return result?.ok && snapshot?.version === 1 && Array.isArray(snapshot.usage?.daily) &&
      Array.isArray(snapshot.usage.days) ? snapshot : null;
  }
  async hasUnreadPlugins() {
    const result = await this.peer('maker:remote-resources:list', [{ collectionId: 'plugins', client: this.descriptor, limit: 200 }]);
    return Array.isArray(result?.items) && result.items.some(item =>
      item?.ref?.collectionId === 'plugins' && item.ref.kind === 'plugin' && item.ref.id &&
      Array.isArray(item.display?.badges) && item.display.badges.some(badge => !!text(badge?.accessibilityLabel, this.app.locale)));
  }
  async list() {
    this.guard();
    if (this.kind === 'devices') return this.directory();
    if (this.kind === 'accounts')
      return (this.app.savedAccounts || []).filter((r) => r.id !== this.owner).map((r) => row(r.id, r.title));
    if (!this.host) fail();
    if (this.kind === 'usage') {
      const snapshot = await this.usageSnapshot();
      if (!snapshot) return [];
      const dayRows = snapshot.usage.daily.map((day, i) =>
        row(
          'day:' + i,
          snapshot.usage.days[i],
          (day.tokens || []).reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0).toLocaleString(this.app.locale) +
            ' tokens',
        ),
      );
      return [
        ...(snapshot.sources || []).map((s, i) =>
          row(
            'plan:' + i,
            s.name || s.detail?.title || '',
            [(s.value ?? s.label) || '', s.unit, s.when].filter(Boolean).join(' '),
          ),
        ),
        ...dayRows.reverse(),
      ];
    }
    if (this.kind === 'schedules') {
      const schedules = normalizeScheduleList(await this.peer('maker:schedule:list', [null, { summaryOnly: true }]));
      this.rows = new Map(schedules.map((s) => [s.id, s]));
      return schedules.map((s) =>
        row(s.id, s.name, s.status, ['history', 'edit', 'run', s.status === 'paused' ? 'resume' : 'pause', 'delete']),
      );
    }
    if (this.kind === 'plugins') {
      this.plugins ??= createPluginManagementClient({
        deviceId: this.host,
        captureOwner: () => () => this.app.session?.id === this.owner && this.app.authEpoch === this.epoch,
        isCurrent: () => !this.closed && this.app.client === this.client && this.app.available(this.host),
        invoke: (_id, ch, args, opts) => {
          if (!this.closed) return this.peer(ch, args, opts?.preSend);
          const requireOwner = () => {
            if (
              this.app.authEpoch !== this.epoch ||
              this.app.session?.id !== this.owner ||
              this.client !== this.app.client ||
              !this.app.available(this.host)
            )
              fail();
            opts?.preSend?.();
          };
          return this.app.requestHost(this.client, this.host, ch, args, requireOwner);
        },
      });
      if ((await this.plugins.capability()) !== 'supported') throw feedbackError('action_unavailable');
      this.snapshot = await this.plugins.snapshot();
      return [
        ...this.snapshot.ghosts.map((g) =>
          row(
            'installed:' + g.instanceKey,
            g.manifest.name,
            g.manifest.version,
            g.builtin ? [g.enabled ? 'disable' : 'enable'] : [g.enabled ? 'disable' : 'enable', 'uninstall'],
          ),
        ),
        ...this.snapshot.market.items
          .filter((m) => ['not-installed', 'update-available'].includes(m.installState))
          .map((m) =>
            row('market:' + m.pluginId, m.name, m.version, [
              m.installState === 'update-available' ? 'update' : 'install',
            ]),
          ),
      ];
    }
    const raw = await this.peer('maker:remote-resources:manifest', [{ client: this.descriptor }]);
    this.collections = new Map(
      (raw?.collections || [])
        .filter((c) => c.id && c.placement === 'home-scope' && !['plugins', 'routines'].includes(c.id))
        .map((c) => [c.id, c]),
    );
    return [...this.collections.values()].map((c) => row(c.id, text(c.title, this.app.locale)));
  }
  async schedule(id) {
    if (!this.rows.has(id)) fail();
    const value = await this.peer('maker:schedule:get', [id]);
    if (value?.id !== id) fail();
    return {
      name: value.name,
      prompt: value.prompt || '',
      cron: value.cronExpr || '',
      zone: value.timezone || '',
      workingDir: value.workingDir || '',
      model: value.model || '',
    };
  }
  async writeSchedule(id, fields) {
    const name = fields.name.trim(),
      prompt = fields.prompt.trim(),
      cronExpr = fields.cron.trim(),
      timezone = fields.zone.trim(),
      workingDir = String(fields.workingDir || '').trim(),
      model = String(fields.model || '').trim();
    if (!name || !prompt || !cronExpr || !timezone || (id && !this.rows.has(id))) fail();
    if (id) {
      const old = await this.schedule(id);
      const patch = { name, prompt };
      if (old.cron !== cronExpr) Object.assign(patch, { cronExpr, manual: false, intervalMs: null });
      if (old.zone !== timezone) patch.timezone = timezone;
      if (old.workingDir !== workingDir) {
        patch.workingDir = workingDir || null;
        patch.workspaceKind = workingDir ? 'project' : 'dialogue';
      }
      if (old.model !== model) patch.model = model || null;
      return this.peer('maker:schedule:update', [id, patch]);
    }
    if (this.unconfirmedCreate) {
      const { previous, request } = this.unconfirmedCreate;
      const matches = (await this.list()).filter((r) => !previous.has(r.id) && r.title === request.name);
      if (matches.length === 1) {
        const saved = await this.schedule(matches[0].id);
        if (
          saved.name === name &&
          saved.prompt === prompt &&
          saved.cron === cronExpr &&
          saved.zone === timezone &&
          Object.keys(request).every((key) => saved[key] === request[key])
        ) {
          this.unconfirmedCreate = undefined;
          return;
        }
      }
      throw feedbackError('schedule_uncertain');
    }
    const defaults = await this.peer('maker:get-new-maker-defaults', ['codex']);
    const agentKind = defaults.selectedAgentKind || 'codex';
    let desktop = true;
    try {
      const capabilities = await this.peer('maker:get-capabilities', [agentKind], undefined, 4_000);
      if (capabilities?.supportsScheduleDesktopNotification === false) desktop = false;
    } catch (error) {
      this.guard();
      if ([
        'DEVICE_OFFLINE',
        'NOT_CONNECTED',
        'TRANSPORT_CLOSED',
        'SOCKET_CLOSED',
        'PEER_RESET',
        'ACCESS_REVOKED',
        'REMOTE_DISABLED',
        'LINK_NOT_OPEN',
        'PERMISSION_DENIED',
      ].includes(error?.code)) {
        throw error;
      }
    }
    const previous = new Set(this.rows.keys());
    try {
      return await this.peer('maker:schedule:create', [
        {
          name,
          prompt,
          cronExpr,
          timezone,
          kind: 'cron',
          recurring: true,
          agentKind,
          useWorktree: false,
          workspaceKind: workingDir ? 'project' : 'dialogue',
          ...(workingDir ? { workingDir } : {}),
          ...(model ? { model } : {}),
          notify: { desktop },
        },
      ]);
    } catch (error) {
      if (
        ![
          'INVOKE_TIMEOUT',
          'PEER_RESET',
          'TRANSPORT_CLOSED',
          'SOCKET_CLOSED',
          'NOT_CONNECTED',
          'DEVICE_OFFLINE',
        ].includes(error.code)
      )
        throw error;
      this.unconfirmedCreate = { previous, request: { name, prompt, cron: cronExpr, zone: timezone, workingDir, model } };
      throw feedbackError('schedule_uncertain');
    }
  }
  async updateRuns(scheduleId, runId) {
    if (this.kind !== 'schedules' || this.runSchedule !== scheduleId || !this.rows.has(scheduleId)) fail();
    if (runId !== undefined) {
      const run = this.historyRows?.get(runId);
      if (!run || !summarizeRun(run).canDelete) fail();
      await this.peer('maker:schedule:delete-run',[runId]);
      this.historyRows.delete(runId);
    } else {
      await this.peer('maker:schedule:mark-schedule-runs-read',[scheduleId]);
    }
    return this.scheduleAction('history',scheduleId);
  }
  async scheduleAction(action, id) {
    if (!this.rows.has(id) || !['history', 'pause', 'resume', 'run', 'delete'].includes(action)) fail();
    if (action === 'history') {
      const runs = normalizeScheduleRuns(await this.peer('maker:schedule:list-runs', [id, 50]))
        .filter(r => r.id && (!r.scheduleId || r.scheduleId === id));
      this.runSchedule = id;
      this.historyRows = new Map(runs.map(r => [r.id,r]));
      return runs.map((r) => {
        const startedAt = formatRunTime(r.firedAt ?? r.startedAt ?? r.createdAt, this.app.locale);
        const finishedAt = formatRunTime(r.finishedAt ?? r.completedAt, this.app.locale);
        return {
          ...row(r.id, r.status, startedAt, summarizeRun(r).canDelete ? ['delete'] : []),
          run: {
            id: String(r.id || ''),
            status: String(r.status || ''),
            startedAt,
            finishedAt,
            sessionId: String(r.sessionId || ''),
            summary: String(r.resultText || r.summary || r.resultSummary || ''),
            error: String(r.errorMsg || r.error || r.errorMessage || ''),
          },
        };
      });
    }
    await this.peer('maker:schedule:' + (action === 'run' ? 'run-now' : action), [id]);
    return [];
  }
  async plugin(action, id, confirm) {
    if (!this.snapshot || !this.plugins) fail();
    const key = id + '|' + action;
    if (this.operation && this.operation.key !== key) fail();
    let actionData;
    if (id.startsWith('installed:')) {
      const installed = this.snapshot.ghosts.find((g) => 'installed:' + g.instanceKey === id);
      if (
        !installed ||
        !(installed.builtin ? ['enable', 'disable'] : ['enable', 'disable', 'uninstall']).includes(action)
      )
        fail();
      actionData = { kind: action, installed };
    } else {
      if (!['install', 'update'].includes(action)) fail();
      const m = this.snapshot.market.items.find((item) => 'market:' + item.pluginId === id);
      if (!m) fail();
      const detail = await this.plugins.detail(m.pluginId);
      if (detail.releaseId !== m.releaseId) fail();
      actionData = {
        kind: 'install',
        detail,
        installed: this.snapshot.ghosts.find((g) => marketItemMatchesPlugin(detail, g)),
        installSource: 'market_list',
      };
    }
    const previous = this.operation;
    const operation = (this.operation = previous || { key, id: util.generateRandomUUID(true) });
    let receipt = previous
      ? await this.plugins.operation(operation.id)
      : await this.plugins.begin({ ...actionData, operationId: operation.id });
    while (!this.closed && ['confirmation', 'running'].includes(receipt.phase)) {
      if (receipt.phase === 'confirmation') {
        const c = receipt.consent;
        if (!c?.requestId) fail();
        const accepted = await confirm(JSON.stringify(c.facts, null, 2));
        this.guard();
        receipt = await this.plugins.answer(operation.id, c.requestId, accepted);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        this.guard();
        receipt = await this.plugins.operation(operation.id);
      }
    }
    this.guard();
    this.operation = undefined;
    if (receipt.phase === 'failed') throw feedbackError('action_unavailable');
  }
  async pluginDetail(id) {
    if (!this.snapshot || !this.plugins) fail();
    if (id.startsWith('installed:')) {
      const g = this.snapshot.ghosts.find((item) => 'installed:' + item.instanceKey === id);
      if (!g) fail();
      const resourceId = g.instanceKey || g.manifest?.id || g.id;
      const manifestId = g.manifest?.id || g.id || resourceId;
      let permissions = Array.isArray(g.manifest?.permissions)
        ? g.manifest.permissions.map((p) => (typeof p === 'string' ? p : String(p?.id || p?.scope || p?.kind || ''))).filter(Boolean)
        : [];
      const tools = manifestTools(g.manifest);
      let resourceActions = [];
      let resourceDetail = '';
      let hasReadme = false;
      try {
        const res = await this.peer('maker:remote-resources:get', [
          { ref: { collectionId: 'plugins', kind: 'plugin', id: resourceId }, client: this.descriptor },
        ]);
        if (res) {
          resourceActions = this.actions(res);
          resourceDetail = (res.blocks || []).map((b) => b.fallbackMarkdown).filter(Boolean).join('\n');
          const capBlock = (res.blocks || []).find((b) => b && (b.id === 'capabilities' || b.primitive === 'plugin-capabilities'));
          if (Array.isArray(capBlock?.data?.permissions)) {
            permissions = capBlock.data.permissions
              .map((p) => (typeof p?.title === 'string' ? p.title.trim() : ''))
              .filter(Boolean);
          }
          hasReadme = capBlock?.data?.readme === true || res.capabilities?.readme === true || (res.actions || []).some((a) => a.id === 'readme:get');
        }
      } catch { }
      return {
        id,
        pluginId: resourceId,
        installed: true,
        builtin: !!g.builtin,
        enabled: !!g.enabled,
        name: String(g.manifest?.name || manifestId),
        version: String(g.manifest?.version || ''),
        author: String(g.manifest?.author || ''),
        description: String(g.manifest?.description || resourceDetail || ''),
        permissions,
        tools,
        hasReadme,
        actions: resourceActions,
      };
    }
    const marketItem = this.snapshot.market.items.find((item) => 'market:' + item.pluginId === id);
    if (!marketItem) fail();
    const detail = await this.plugins.detail(marketItem.pluginId);
    const permissions = Array.isArray(detail?.permissions)
      ? detail.permissions.map((p) => (typeof p === 'string' ? p : String(p?.id || p?.scope || ''))).filter(Boolean)
      : [];
    return {
      id,
      pluginId: marketItem.pluginId,
      installed: false,
      builtin: false,
      enabled: false,
      name: String(detail?.name || marketItem.name || marketItem.pluginId),
      version: String(detail?.version || marketItem.version || ''),
      author: String(detail?.author || ''),
      description: String(detail?.description || detail?.summary || ''),
      permissions,
      tools: manifestTools(detail?.manifest),
      hasReadme: !!detail?.readme,
      readmeText: typeof detail?.readme === 'string' ? detail.readme : '',
      actions: [],
    };
  }
  async pluginReadme(pluginId) {
    if (!pluginId) fail();
    const reply = await this.peer(REMOTE_RESOURCE_INVOKE_CHANNEL, [
      {
        client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [], locale: this.app.locale },
        collectionId: 'plugins',
        resourceRef: { collectionId: 'plugins', kind: 'plugin', id: pluginId },
        actionId: 'readme:get',
        input: {},
      },
    ]);
    const raw = reply?.result || reply;
    if (typeof raw?.markdown === 'string') return raw.markdown;
    if (typeof raw === 'string') return raw;
    return '';
  }
  async runPluginAction(pluginId, actionId, values = {}) {
    if (!pluginId || !actionId) fail();
    const res = await this.peer(REMOTE_RESOURCE_INVOKE_CHANNEL, [
      {
        client: this.descriptor,
        collectionId: 'plugins',
        resourceRef: { collectionId: 'plugins', kind: 'plugin', id: pluginId },
        actionId,
        input: values,
      },
    ]);
    const effects = Array.isArray(res?.effects) ? res.effects : [];
    return effects.map((e) => ({
      kind: String(e?.kind || ''),
      value: String(e?.url || e?.message || e?.sessionId || ''),
    }));
  }
  async collection(id, cursor) {
    const c = this.collections?.get(id);
    if (!c) fail();
    const page = await this.peer('maker:remote-resources:list', [
      { collectionId: id, client: this.descriptor, limit: 50, ...(cursor ? { cursor } : {}) },
    ]);
    if (page?.collectionId !== id || !Array.isArray(page.items)) fail();
    if (!cursor || this.collectionId !== id) this.rows.clear();
    this.collectionId = id;
    const items = page.items.filter((i) => i.ref?.collectionId === id && i.ref.kind === c.resourceKind);
    items.forEach((i) => this.rows.set(i.ref.id, i));
    return {
      rows: items.map((i) =>
        row(i.ref.id, text(i.display.title, this.app.locale), text(i.display.subtitle, this.app.locale)),
      ),
      cursor: page.nextCursor || '',
    };
  }
  actions(source) {
    return (source?.actions || [])
      .filter(
        (action) =>
          !action.disabled &&
          (action.fields || []).every((field) => ['text', 'multiline', 'toggle', 'select'].includes(field.kind)),
      )
      .map((action) => ({
        id: action.id,
        title: text(action.label, this.app.locale),
        confirmation: action.confirmation
          ? text(action.confirmation.body || action.confirmation.title, this.app.locale)
          : '',
        fields: (action.fields || []).map((field) => ({
          id: field.id,
          title: text(field.label, this.app.locale),
          kind: field.kind,
          required: !!field.required,
          options: (field.options || []).map((o) => ({ id: o.value, title: text(o.label, this.app.locale) })),
        })),
      }));
  }
  collectionActions() {
    return this.actions(this.collections?.get(this.collectionId));
  }
  async detail(id) {
    const ref = this.rows.get(id)?.ref;
    if (!ref || ref.collectionId !== this.collectionId) fail();
    const result = await this.peer('maker:remote-resources:get', [{ ref, client: this.descriptor }]);
    if (result?.ref?.collectionId !== ref.collectionId || result.ref.kind !== ref.kind || result.ref.id !== id) fail();
    this.resource = result;
    return {
      title: text(result.display.title, this.app.locale),
      detail: (result.blocks || [])
        .map((b) => b.fallbackMarkdown)
        .filter(Boolean)
        .join('\n'),
      actions: this.actions(result),
    };
  }
  async act(id, actionId, values) {
    const source = id ? this.resource : this.collections?.get(this.collectionId);
    if (!source || (id && (source.ref?.id !== id || source.ref.collectionId !== this.collectionId))) fail();
    const action = this.actions(source).find((a) => a.id === actionId);
    if (!action) fail();
    const input = Object.create(null);
    for (const f of action.fields) {
      const value = values[f.id];
      if (f.required && (value === undefined || value === '')) fail();
      if (f.kind === 'select' && value !== undefined && !f.options.some((o) => o.id === value)) fail();
      if (value !== undefined) input[f.id] = f.kind === 'toggle' ? value === 'true' : value;
    }
    const result = await this.peer('maker:remote-resources:invoke', [
      {
        client: this.descriptor,
        collectionId: this.collectionId,
        ...(id ? { resourceRef: source.ref } : {}),
        actionId,
        input,
      },
    ]);
    return (result?.effects || []).flatMap((e) => {
      if (e.kind === 'toast') return [{ kind: 'toast', id: '', value: text(e.message, this.app.locale) }];
      if (e.kind !== 'navigate') return [];
      if (e.target?.kind === 'session' && typeof e.target.sessionId === 'string')
        return [{ kind: 'session', id: e.target.sessionId, value: '' }];
      if (e.target?.kind === 'resource' && this.collections?.has(e.target.ref?.collectionId))
        return [{ kind: 'resource', id: e.target.ref.id, value: e.target.ref.collectionId }];
      return [];
    });
  }
  close() {
    if (this.closed) return;
    const pending = this.operation;
    this.closed = true;
    if (pending) this.plugins?.cancelForCleanup(pending.id).catch(() => {});
    this.rows.clear();
    this.snapshot = undefined;
    this.resource = undefined;
  }
}
