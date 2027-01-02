import { openControllerLink } from './controllerLink';
import { HOST_PROJECT_SETTINGS_VERSION_NOTIFICATIONS_MUTED, resolveProjectNotificationsMuted, PROJECT_ALIASES_GET_CHANNEL, PROJECT_SETTINGS_SET_CHANNEL, PROJECT_EMOJIS, parseHostProjectAliasesSnapshot,
  taskTagNameKey, zhTagNames, enTagNames, readOrcaCollabPolicy, isTeammateProjectPath, projectAliasComparisonKey, resolveProjectIcon, resolveProjectDirectories, parseProjectDirectories, validProjectIcon,
  buildTaskDeepLink, SHARED_TASK_HOST_CHANNEL, patchSessionWithDeleteTarget, buildSharedTaskInvitationLink, deviceLinkApiBaseUrl, isSharedTaskPeer,
  parseOrcaWorkerRoles, sessionPrUrl, parseSessionPrUrl, prNumberLabel, groupUsageCostRows, normalizeUsageCostRows, createWorkerLabel, ORCA_PREDEFINED_WORKER_ROLES, ORCA_WORKER_ROLE_MAX_LENGTH,
  resolveSessionTotalMoney, normalizeRemoteMoney, formatRemoteMoney, summarizeContextUsage, readSessionMenuAccountUsage, NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS } from './protocol.generated';
import { TASK_TAG_COLORS, canUseLocalCodexRateLimitControl, summarizeCodexRateLimitReset, parseOrcaTeamWorkers,
  ORCA_EXECUTION_DEVICES_CHANNEL, INDEFINITE_SNOOZE_UNTIL, taskSnoozeOptions, formatTaskSnoozeTime, parseMobilePiSessionTree, projectDirectoryName, dbToMakerEngineKind } from './protocol.generated';
import { TaskInputActions } from './taskInputActions';
import { pluginEnginePermissionModes } from './unifiedModelPicker';
import { homeTask } from './homeList';
import { projectMark } from './taskTools';
import { feedbackError } from './interfaceFeedback';

const unavailable = () => feedbackError('action_unavailable');
const rowsOf = list => Array.isArray(list) ? list : [];
export function normalizeExtraDirs(value) {
  if (!Array.isArray(value)) return [];
  const out = [], seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}
export function snoozePresets(locale = 'zh-CN', now = new Date()) {
  return {
    indefiniteUntil: INDEFINITE_SNOOZE_UNTIL,
    options: taskSnoozeOptions(now).map(option => ({
      id: option.id, hours: option.hours || 0, until: option.until.toISOString(),
      time: formatTaskSnoozeTime(option, now, locale)
    }))
  };
}
export class TaskActions extends TaskInputActions {
  constructor(ws, scoped) {
    super();
    this.ws = ws;
    this.version = ws.version;
    this.scopedHome = !!scoped;
    this.authEpoch = ws.authEpoch;
    this.task = scoped ? scoped.task : ws.state.task;
    this.host = scoped ? scoped.host : ws.state.device;
    this.row = scoped ? (scoped.row || {}) : (ws.taskRow || {});
    this.parent = this.row.source === 'side-chat' ? this.row.parentSessionId : this.task;
  }
  guard() {
    const ws = this.ws;
    if (this.scopedHome) {
      if (!this.task || !this.host || ws.authEpoch !== this.authEpoch ||
          isSharedTaskPeer(this.host) || isSharedTaskPeer(this.row.canonicalDeviceId)) throw unavailable();
      return;
    }
    ws.guard(this.version);
    if (!this.task || ws.state.device !== this.host || !ws.state.linked ||
        isSharedTaskPeer(this.host) || isSharedTaskPeer(this.row.canonicalDeviceId)) throw unavailable();
    if (ws.state.task !== this.task || !ws.state.taskTools || ws.botSession) throw unavailable();
  }
  active() {
    try { this.guard(); return true; } catch { return false; }
  }
  async call(channel, args) {
    this.guard();
    if (this.scopedHome) {
      if (this.ws.state.device !== this.host || !this.ws.state.linked) {
        await this.ws.openDevice(this.host);
        this.guard();
      }
      if (this.ws.state.device !== this.host || !this.ws.state.linked) throw unavailable();
      const result = await this.ws.invoke(channel, args, this.ws.version);
      this.guard();
      return result;
    }
    const result = await this.ws.invoke(channel, args, this.version);
    this.guard();
    return result;
  }
  link() { this.guard(); return buildTaskDeepLink(this.task, this.host); }
  message(id) {
    this.guard();
    const row = this.ws.visibleMessages?.find(m => m.id === id && m.actions && m.clientId);
    if (!row) throw unavailable();
    return row;
  }
  async deleteTask() {
    const row = await this.call('local-db:sessions:get',[this.task]);
    if (row?.id !== this.task || row.orcaRole === 'worker') throw unavailable();
    const target = row.sideChatPromoted ? 'task' : row.source === 'side-chat' ? 'side-chat' : undefined;
    await patchSessionWithDeleteTarget({status:'deleted'},target,patch=>this.call('local-db:sessions:patch-meta',[this.task,patch]));
    await this.ws.back();
  }
  async removeMessage(id) {
    const row = this.message(id);
    const result = await this.call('maker:message:delete', [this.task, row.clientId]);
    if (result?.sessionId !== this.task || result.clientId !== row.clientId) throw unavailable();
    const ids = new Set(result.clientIds?.length ? result.clientIds : [row.clientId]);
    this.ws.show({ messages: this.ws.state.messages.filter(m => !ids.has(m.clientId)) });
    await this.ws.history(this.version, false, true);
  }
  async previewRewind(id) {
    const row = this.message(id);
    this.rewind = undefined;
    if (!row.rewindable || row.role !== 'user' || !this.ws.state.canEditHistory || this.ws.editing || this.ws.pending) throw unavailable();
    const value = await this.call('maker:rewind:preview', [this.task, row.clientId]);
    if (!value?.canRewind) throw new Error(value?.error || unavailable().message);
    const files = value.conversationOnly ? [] : rowsOf(value.filesChanged).filter(x => typeof x === 'string');
    const impact = { files, conversationOnly: !files.length, insertions: Math.max(0, value.insertions || 0), deletions: Math.max(0, value.deletions || 0) };
    this.rewind = { id, clientId: row.clientId, ...impact };
    return impact;
  }
  async rewindTo(id) {
    const value = this.rewind;
    const row = this.message(id);
    if (!row.rewindable || !this.ws.state.canEditHistory || !value || value.id !== id || value.clientId !== row.clientId || this.ws.pending || this.ws.editing) throw unavailable();
    this.rewind = undefined;
    const args = [this.task, row.clientId];
    if (!value.files.length) args.push({ allowFileRestore: false });
    await this.call('maker:rewind:commit', args);
    if (!this.ws.state.draft && !this.ws.state.attachments.length) this.ws.editDraft(row.editSource?.text ?? row.messageText ?? row.title);
    await this.ws.history(this.version, false, true);
  }
  sideAllowed() { return this.parent && !this.row.remoteHostId && !this.row.agentDeviceId && !['bot','review'].includes(this.row.source); }
  async sides() {
    if (!this.sideAllowed()) throw unavailable();
    const list = await this.call('maker:side-chat:list:v1', [this.parent]);
    const children = [];
    const ids = [...new Set(rowsOf(list).map(row => row.id).filter(Boolean))];
    for (let at = 0; at < ids.length; at += 4) {
      children.push(...await Promise.all(ids.slice(at,at + 4).map(id => this.call('local-db:sessions:get',[id]))));
    }
    this.sideRows = children.filter(Boolean).filter(row => row.id && row.id !== this.task && row.parentSessionId === this.parent && row.source === 'side-chat');
    return this.sideRows.map(row => ({ id: row.id, title: row.title || '' }));
  }
  async openSide(id, quote = '', commandDraft) {
    if (!this.sideAllowed() || this.ws.transfer || this.ws.recording || this.ws.editing || this.ws.pending) throw unavailable();
    const parent = this.parent;
    const row = !id ? await this.call('maker:side-chat:v1', [parent]) :
      await this.call('local-db:sessions:get', [id]);
    if (!row?.id || (id && row.id !== id) || (row.id !== parent && (row.source !== 'side-chat' || row.parentSessionId !== parent)) ||
        (!id && row.id === parent) || row.status === 'deleted') throw unavailable();
    const clear = commandDraft !== undefined && this.ws.state.draft === commandDraft;
    if (clear) this.ws.editDraft('');
    try {
      await this.ws.flushDraft();
      await this.call('device-link:unsubscribe', [{ topics: ['session:' + this.task] }]);
    } catch (error) {
      if (clear && this.ws.version === this.version && !this.ws.state.draft) this.ws.editDraft(commandDraft);
      throw error;
    }
    this.ws.show({ tasks: [homeTask(row), ...this.ws.state.tasks.filter(item => item.id !== row.id)] });
    await this.ws.enterTask(row.id);
    if (this.ws.state.task === row.id && this.ws.version === this.version + 1 && quote) {
      this.ws.editDraft([this.ws.state.draft, quote.split('\n').map(line => '> ' + line).join('\n')].filter(Boolean).join('\n\n') + '\n');
      await this.ws.flushDraft();
    }
  }
  async tags() {
    const result = await this.call('local-db:task-tags:execute', [{ action:'get', sessionIds:[this.task] }]);
    const selected = new Set(result?.sessions?.find(row => row.sessionId === this.task)?.tags?.map(tag => tag.id));
    const catalog = await this.call('local-db:task-tags:execute', [{ action:'list' }]);
    const labels = this.ws.locale?.startsWith('en') ? enTagNames : zhTagNames;
    this.catalog = rowsOf(catalog?.tags);
    this.colors = catalog?.supportedColors || TASK_TAG_COLORS.slice(0,7);
    return this.catalog.map(tag => ({id:tag.id,title:labels[taskTagNameKey(tag)?.split('.')[1]] || tag.name,
      detail:tag.color,selected:selected.has(tag.id)}));
  }
  async tag(id, add) {
    await this.call('local-db:task-tags:execute', [{ action:add ? 'attach':'detach', tagIds:[id], sessionIds:[this.task] }]);
  }
  tagColors() { return this.colors || []; }
  async manageTag(action, id, name, color) {
    const run = input => this.call('local-db:task-tags:execute', [input]);
    const current = this.catalog?.find(row => row.id === id);
    if (action === 'create') {
      if (!name.trim() || !this.colors.includes(color)) throw unavailable();
      if (this.pendingTag?.name !== name.trim()) {
        const result = await run({action, name:name.trim(), color});
        const id = result?.tags?.find(row => row.name === name.trim())?.id;
        if (!id) throw unavailable();
        this.pendingTag = {id,name:name.trim()};
      }
      await this.tag(this.pendingTag.id,true);
      this.pendingTag = undefined;
    } else if (!current) throw unavailable();
    else if (action === 'update') {
      if (!name.trim() || (color !== current.color && !this.colors.includes(color))) throw unavailable();
      const labels = this.ws.locale?.startsWith('en') ? enTagNames : zhTagNames;
      const displayed = labels[taskTagNameKey(current)?.split('.')[1]] || current.name;
      await run({action, tagId:id, revision:current.revision, ...(name.trim() !== displayed ? {name:name.trim(), nameCustomized:true} : {}), color});
    } else if (action === 'up' || action === 'down') {
      const expectedOrder = this.catalog.map(row => row.id), tagIds = [...expectedOrder];
      const index = tagIds.indexOf(id), target = index + (action === 'up' ? -1 : 1);
      if (target < 0 || target >= tagIds.length) throw unavailable();
      [tagIds[target],tagIds[index]] = [id,tagIds[target]];
      await run({action:'reorder', tagIds, expectedOrder});
    } else if (action === 'preview') {
      const {deletion} = await run({action:'previewDelete',tagId:id});
      if (deletion?.tagId !== id || !Number.isInteger(deletion.count)) throw unavailable();
      this.tagDeletion = deletion;
      return deletion.count;
    } else if (action === 'delete') {
      const d = this.tagDeletion;
      if (!d || d.tagId !== id) throw unavailable();
      this.tagDeletion = undefined;
      await run({action,tagId:id,revision:d.revision,expectedCount:d.count});
    } else throw unavailable();
    return 0;
  }
  async moves() {
    if (this.row.remoteHostId || this.row.source === 'review' || this.row.status !== 'active') throw unavailable();
    const caps = await this.call('maker:task-copy', [{ action:'caps' }]);
    if (caps?.supported !== true) throw unavailable();
    return rowsOf(caps.projects).filter(path => typeof path === 'string' && path && !isTeammateProjectPath(path)).map(path => ({ id:path, title:path }));
  }
  async move(path) {
    if ((!this.scopedHome && this.ws.state.running) || this.row.remoteHostId || this.row.source === 'review' || this.row.status !== 'active') throw unavailable();
    const res = await this.call('maker:task-copy', [{ action:'move-project', sessionId:this.task, workingDir:path || null }]);
    if (res?.projectMove?.sessionId !== this.task) throw unavailable();
    if (this.scopedHome) {
      const latest = await this.call('local-db:sessions:get', [this.task]);
      if (latest?.id === this.task) await this.ws.applyHomeMetadata(this.host, latest);
      return;
    }
    await this.ws.attachTask(this.version, false);
    const latest = this.ws.taskRow;
    if (latest?.id === this.task) {
      this.ws.home?.metadata(this.host, this.task, latest);
      this.ws.show({ tasks:this.ws.state.tasks.map(row => row.id === this.task ? homeTask(latest) : row) });
    }
  }
  async snooze(until) {
    const patch = { snoozedUntil: until || null };
    const updated = await this.call('local-db:sessions:patch-meta', [this.task, patch]);
    const confirmed = updated?.id === this.task ? updated : await this.call('local-db:sessions:get', [this.task]);
    if (confirmed?.id !== this.task) throw unavailable();
    this.row = { ...this.row, ...confirmed };
    if (!this.scopedHome && this.ws.taskRow?.id === this.task) this.ws.taskRow = { ...this.ws.taskRow, ...confirmed };
    await this.ws.applyHomeMetadata(this.host, this.row);
  }
  async compact(instructions = '') {
    if (this.ws.state.running) throw unavailable();
    const agent = this.row.agentKind || this.ws.state.agent || '';
    const args = instructions.trim() ? [this.task, instructions.trim()] : [this.task];
    if (agent === 'pi') {
      await this.call('maker:compact-session', args);
      await this.ws.history(this.version, false, true);
      return;
    }
    try {
      await this.call('maker:compact-session', args);
    } catch (err) {
      if (!['CHANNEL_NOT_ALLOWED', 'DEVICE_LINK_CHANNEL_NOT_ALLOWED', 'UNSUPPORTED_CAPABILITY'].includes(err?.code)) throw err;
      await this.call('maker:input:compact', [this.task]);
    }
    await this.ws.history(this.version, false, true);
  }
  async sessionTree() {
    const raw = await this.call('maker:get-session-tree', [this.task]);
    const parsed = parseMobilePiSessionTree(raw);
    if (!parsed) throw unavailable();
    return parsed;
  }
  async navigateTree(entryId) {
    if (this.ws.state.running || !entryId) throw unavailable();
    const result = await this.call('maker:navigate-session-tree', [this.task, entryId]);
    if (!result || result.cancelled) return null;
    if (typeof result.draftText === 'string' && result.draftText && !this.ws.state.draft) {
      this.ws.editDraft(result.draftText);
    }
    await this.ws.history(this.version, false, true);
    return parseMobilePiSessionTree(result.tree);
  }
  extraDirs() {
    return normalizeExtraDirs(this.row.extraDirs);
  }
  canEditExtraDirs() {
    const agent = this.row.agentKind || this.ws.state.agent || '';
    return ['claude-code', 'cc', 'acp'].includes(agent) && !this.ws.state.dialogue && !!(this.row.workingDir || this.ws.state.taskDirectory);
  }
  async setExtraDirs(dirs) {
    if (!this.canEditExtraDirs()) throw unavailable();
    const clean = normalizeExtraDirs(dirs);
    const saved = await this.call('maker:set-extra-dirs', [this.task, clean]);
    const next = Array.isArray(saved) ? normalizeExtraDirs(saved) : clean;
    this.row = { ...this.row, extraDirs: next };
    if (this.ws.taskRow?.id === this.task) this.ws.taskRow = { ...this.ws.taskRow, extraDirs: next };
    this.ws.show({ extraDirs: next });
    return next;
  }
  workspacePath() {
    return this.row.workingDir || this.ws.state.taskDirectory || '';
  }
  async taskPlugins() {
    const dir = this.workspacePath();
    let raw = null;
    try {
      raw = await this.call('maker:plugins:list', dir ? [dir] : []);
    } catch {
      raw = await this.call('ghosts:composer-list', dir ? [dir] : []);
    }
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.plugins) ? raw.plugins : []);
    return list
      .filter(p => p && (p.id || p.name))
      .map(p => ({
        id: String(p.id || p.name),
        name: String(p.name || p.title || p.id),
        version: String(p.version || ''),
        enabled: (p.effectiveEnabled ?? p.enabled) !== false,
        description: String(p.description || ''),
        toolCount: Array.isArray(p.tools) ? p.tools.length : Number(p.toolCount || 0),
      }));
  }
  async sharing(action, memberId, expectedId) {
    const read = () => this.call(SHARED_TASK_HOST_CHANNEL, [{ action:'state', sessionId:this.task }]);
    let state = await read();
    if (!state?.available) throw unavailable();
    if (action === 'open' && !state.detail) {
      await this.call(SHARED_TASK_HOST_CHANNEL, [{ action:'open', sessionId:this.task }]);
      state = await read();
    }
    const detail = state.detail;
    if (detail && (detail.sessionId !== this.task || detail.hostDeviceId !== this.host || detail.status !== 'active')) throw unavailable();
    if (action === 'invite') {
      if (!detail || detail.sharedTaskId !== this.shareId) throw unavailable();
      const result = await this.call(SHARED_TASK_HOST_CHANNEL, [{ action:'invite', sharedTaskId:detail.sharedTaskId }]);
      return { active:true, link:buildSharedTaskInvitationLink(result.invitation, deviceLinkApiBaseUrl, 'cindycn') };
    }
    if (action === 'remove' || action === 'close') {
      if (!expectedId || detail?.sharedTaskId !== expectedId || this.shareId !== expectedId ||
          (action === 'remove' && !detail.memberLabels?.some(m => m.memberId === memberId))) throw unavailable();
      await this.call(SHARED_TASK_HOST_CHANNEL,[{action,sharedTaskId:expectedId,...(action === 'remove' ? {memberId} : {})}]);
      return this.sharing('state');
    }
    this.shareId = detail?.sharedTaskId;
    return { active:!!detail, id:detail?.sharedTaskId, members:rowsOf(detail?.memberLabels).filter(m => m.memberId)
      .map(m => ({id:m.memberId,title:m.displayName || m.memberId})) };
  }
  async project() {
    const path = this.row.workspaceKind === 'dialogue' ? '' : homeTask(this.row).project;
    this.projectEditor = new ProjectSettings(path, this.row.remoteHostId, this.ws.session?.id,
      (ch, args) => this.call(ch, args), async (key, snapshot, changedMark) => {
        this.guard();
        const home = this.ws.home;
        const peer = home?.peers?.get(this.host);
        if (peer) await home.applyProjectSnapshot(peer, snapshot);
        if (!changedMark) return;
        const mark = await projectMark((ch,args) => this.call(ch,args),key,this.ws.session.id,projectDirectoryName(path));
        this.guard();
        this.ws.show({ taskMark:mark });
      });
    return this.projectEditor.project();
  }
  async saveProject(name, icon, directories, notificationsMuted) {
    this.guard();
    if (!this.projectEditor) throw unavailable();
    return this.projectEditor.saveProject(name, icon, directories, notificationsMuted);
  }
  async modes() {
    const caps = await this.capabilities();
    const plan = !!caps?.planMode?.supported || rowsOf(caps?.permissionModes).some(m => m.id === 'plan');
    let collab = this.ws.taskRow?.orcaRole === 'lead';
    if (!collab && caps?.supportsOrcaWorkerPermissionMode && !this.row.orcaRemoteLead) {
      const result = await this.call('maker:plugins:get-state',['collab',this.row.remoteHostId ? undefined : this.row.workingDir,this.row.workspaceKind])
        .catch(err => { if (!['CHANNEL_NOT_ALLOWED','DEVICE_LINK_CHANNEL_NOT_ALLOWED','NOT_FOUND'].includes(err.code)) throw err; });
      collab = readOrcaCollabPolicy(result,this.row.workspaceKind).enabled;
    }
    return {plan,collab};
  }
  async capabilities() {
    if (this.ws.state.agent !== 'acp') return this.call('maker:get-capabilities', [this.ws.state.agent]);
    const optionalList = err => {
      if (!['CHANNEL_NOT_ALLOWED', 'DEVICE_LINK_CHANNEL_NOT_ALLOWED', 'NOT_FOUND'].includes(err?.code)) throw err;
      return [];
    };
    const probe = rowsOf(await this.call('maker:list-available-agents', []).catch(optionalList)).find(id => ['claude-code', 'codex', 'pi'].includes(id)) || 'claude-code';
    const [hostCaps, engines] = await Promise.all([this.call('maker:get-capabilities', [probe]), this.call('maker:list-plugin-engines', []).catch(optionalList)]);
    return { supportsOrcaWorkerPermissionMode: !!hostCaps?.supportsOrcaWorkerPermissionMode, planMode: { supported: false }, permissionModes: pluginEnginePermissionModes(engines, this.ws.state.provider || this.row.providerId) };
  }
  async plan(on) {
    const ws = this.ws, { planEnabled, permission } = ws.state;
    ws.show({planEnabled:on});
    try { await this.writePlan(on,permission); }
    catch (error) {
      if (this.active()) ws.show({planEnabled,permission});
      throw error;
    }
  }
  async writePlan(on,previous) {
    const caps = await this.capabilities();
    if (caps?.planMode?.supported === true) {
      await this.call('maker:set-plan-mode',[this.task,on]);
      this.ws.taskRow.planModeEnabled = on;
      this.ws.show({planEnabled:on});
      return;
    }
    const choices = rowsOf(caps?.permissionModes).map(p => p.id);
    if (!choices.includes('plan')) throw unavailable();
    const fallback = choices.find(id => id && id !== 'plan') || 'ask';
    const mode = on ? 'plan' : this.ws.legacyPlan?.previous || fallback;
    const reply = await this.call('maker:set-permission-mode',[this.task,mode]);
    if (reply?.ok === false || reply?.superseded || reply?.deferred) throw unavailable();
    this.ws.legacyPlan = on ? {previous:previous && previous !== 'plan' ? previous : fallback, task:this.task} : undefined;
    this.ws.taskRow.permissionMode = mode; this.ws.show({planEnabled:on,permission:mode});
  }
  async suggestTitle() {
    const result = await this.call('maker:regenerate-title', [{ sessionId: this.task }]);
    if (typeof result?.title !== 'string' || !result.title.trim()) throw unavailable();
    return result.title.trim();
  }
  async prLinks(action = 'list', value = '') {
    if (this.row.source === 'review' && action !== 'list') throw unavailable();
    let input = { sessionId: this.task, action };
    if (action === 'add') {
      if (!parseSessionPrUrl(value.trim())) throw feedbackError('invalid_pr_url');
      input.url = value.trim();
    } else if (action !== 'list') {
      const item = this.refs?.find(ref => ref.id === value);
      if (!item) throw unavailable();
      if (action === 'up') {
        const ids = this.refs.filter(ref => !ref.archived && !ref.legacy && ref.pinned === item.pinned).map(ref => ref.id);
        const index = ids.indexOf(value);
        if (index < 1) throw unavailable();
        [ids[index-1],ids[index]] = [ids[index],ids[index-1]];
        input = { sessionId: this.task, action:'reorder', ids };
      } else {
        if (!['remove','restore','pin','unpin'].includes(action)) throw unavailable();
        input.id = item.id;
      }
    }
    const result = await this.call('git-context:pr-refs:manage',[input]);
    if (!Array.isArray(result)) throw unavailable();
    this.refs = result.filter(ref => ref.sessionId === this.task && ref.id && ref.owner && ref.repo && ref.prNumber > 0).map(ref => ({
      id:ref.id, title:ref.owner + '/' + ref.repo + ' ' + prNumberLabel(ref), url:sessionPrUrl(ref),
      pinned:!!ref.pinned, legacy:ref.associationSource === 'legacy', archived:ref.removedAt != null
    }));
    return {rows:this.refs, writable:this.row.source !== 'review'};
  }
  async deviceRead(device,channel,args) {
    this.guard();
    if (!device || device === this.host) return this.call(channel,args);
    const ws = this.ws, client = ws.client;
    const guard = () => {
      this.guard();
      if (ws.client !== client || !ws.available(device)) throw unavailable();
    };
    guard();
    if (!ws.home?.peers.get(device)?.opened) {
      await openControllerLink(client, device);
      guard();
    }
    return ws.requestHost(client,device,channel,args,guard);
  }
  async workerAgents(device) {
    return rowsOf(await this.deviceRead(device,'maker:list-available-agents',[])).filter(id => ['codex','pi','claude-code'].includes(id));
  }
  async workerModels(agent,device = '') {
    this.guard();
    const query = { agent, device, options:[] };
    this.workerCatalog = query;
    const options = await this.ws.readOptions('model', this.version, agent, true,(ch,args) => this.deviceRead(device,ch,args));
    this.guard();
    query.options = options;
    return options.map(row => ({id:row.id, title:row.title, detail:row.summary || row.provider || ''}));
  }
  async collaboration() {
    if (this.row.orcaRole === 'worker' || this.row.orcaRemoteLead) throw unavailable();
    const active = this.ws.taskRow?.orcaRole === 'lead';
    const caps = await this.capabilities();
    const plugin = await this.call('maker:plugins:get-state',['collab',this.row.remoteHostId ? undefined : this.row.workingDir,this.row.workspaceKind])
      .catch(err => { if (!active || !['CHANNEL_NOT_ALLOWED','DEVICE_LINK_CHANNEL_NOT_ALLOWED','NOT_FOUND'].includes(err.code)) throw err; });
    const canAdd = !!caps?.supportsOrcaWorkerPermissionMode && readOrcaCollabPolicy(plugin,this.row.workspaceKind).enabled;
    if (!canAdd && !active) throw unavailable();
    const agents = rowsOf(await this.call('maker:list-available-agents',[])).filter(id => ['codex','pi','claude-code'].includes(id));
    let roles = ORCA_PREDEFINED_WORKER_ROLES.map(role => ({id:role,title:role})), custom = false;
    try {
      const result = await this.call('maker:worker-roles:get', []);
      const memory = parseOrcaWorkerRoles(result);
      custom = true;
      roles = memory.roles.map(item => ({id:item.role,title:item.role,detail:item.task}));
    } catch (error) {
      if (!['CHANNEL_NOT_ALLOWED','DEVICE_LINK_CHANNEL_NOT_ALLOWED','NOT_FOUND'].includes(error.code)) throw error;
    }
    const [devices,team] = await Promise.all([
      this.call(ORCA_EXECUTION_DEVICES_CHANNEL,[]).catch(error => {
        if (['CHANNEL_NOT_ALLOWED','DEVICE_LINK_CHANNEL_NOT_ALLOWED','NOT_FOUND'].includes(error.code)) return {};
        throw error;
      }), active ? this.call('local-db:orca-workflows:list-workers-by-lead',[this.task]) : []
    ]);
    this.workers = parseOrcaTeamWorkers(team);
    return { active, canAdd, agents, roles, custom, devices:rowsOf(devices?.devices).filter(d => d.supported && d.deviceId && d.deviceId !== this.host)
      .map(d => ({id:d.deviceId,title:d.name || d.deviceId})),workers:this.workers.map(w => ({id:w.workerId,title:w.label || w.title || w.role,detail:w.status})) };
  }
  async openWorker(id) {
    const workers = parseOrcaTeamWorkers(await this.call('local-db:orca-workflows:list-workers-by-lead',[this.task]));
    const worker = workers.find(row => row.workerId === id);
    if (!worker || this.ws.transfer || this.ws.recording || this.ws.editing || this.ws.pending) throw unavailable();
    const device = worker.executionDevice?.deviceId || this.host;
    const task = worker.executionDevice?.remoteSessionId || worker.sessionId;
    if (!this.ws.available(device)) throw unavailable();
    await this.ws.flushDraft();
    await this.call('device-link:unsubscribe',[{topics:['session:'+this.task]}]);
    if (device !== this.host) {
      await this.ws.openDevice(device);
      if (this.ws.version !== this.version+1 || this.ws.state.device !== device || !this.ws.state.linked) throw unavailable();
    }
    await this.ws.enterTask(task);
  }
  async workerDirectory(device,path) {
    this.guard();
    if (!device || !this.ws.available(device) || !this.ws.state.devices.some(row => row.id === device)) throw unavailable();
    const result = await this.deviceRead(device,'fs:list-dir',[{path:path || '~',canonicalDirectory:true}]);
    if (!result?.resolvedPath || !Array.isArray(result.entries)) throw unavailable();
    return {path:result.resolvedPath,parent:result.parent || '',rows:[...(result.drives || []).filter(d => !d.current),
      ...result.entries.filter(e => e.kind === 'dir' && !e.name.startsWith('.'))].map(e => ({id:e.path,title:e.name}))};
  }
  async changeCollaboration(agent, permission, stop, worker) {
    if (stop) {
      if (this.ws.taskRow?.orcaRole !== 'lead') throw unavailable();
      await this.call('maker:session:disable-orca',[this.task]);
    } else {
      const info = await this.collaboration();
      if (worker?.device && !info.devices.some(d => d.id === worker.device)) throw unavailable();
      const agents = worker?.device ? await this.workerAgents(worker.device) : info.agents;
      if (!info.canAdd || (!!worker?.add !== info.active) || !agents.includes(agent) || !['auto','bypassPermissions'].includes(permission)) throw unavailable();
      const caps = await this.deviceRead(worker?.device,'maker:get-capabilities',[agent]);
      if (!caps?.supportsOrcaWorkerPermissionMode) throw unavailable();
      const options = { workerAgent:agent, workerPermissionMode:permission };
      if (worker) {
        const role = worker.role.trim(), prompt = worker.prompt.trim();
        if (!role || role.length > ORCA_WORKER_ROLE_MAX_LENGTH || (!info.custom && !info.roles.some(r => r.id === role))) throw unavailable();
        Object.assign(options, {role, label:createWorkerLabel(role,this.workers.map(w => w.label).filter(Boolean))});
        if (worker.device) {
          if (!info.devices.some(d => d.id === worker.device) || (worker.directory && !/^(\/|[a-zA-Z]:[\\/]|\\\\)/.test(worker.directory.trim()))) throw unavailable();
          options.executionDeviceId = worker.device;
          if (worker.directory) options.workingDir = worker.directory.trim();
        }
        if (prompt) options.delegateTask = prompt;
        if (worker.model) {
          const selected = this.workerCatalog?.agent === agent && this.workerCatalog.device === (worker.device || '') && this.workerCatalog.options.find(row => row.id === worker.model);
          if (!selected) throw unavailable();
          options.model = selected.model;
          options.fast = false;
          if (selected.provider) options.providerId = selected.provider;
        }
      }
      try {
        if (info.active) {
          const {workerAgent,delegateTask,...fields} = options;
          await this.call('maker:worker:create',[{leadSessionId:this.task,agent:workerAgent,...fields,...(delegateTask ? {initialTask:delegateTask} : {})}]);
        } else await this.call('maker:session:enable-orca',[this.task,options]);
      } catch (error) {
        if (!/timeout|timed out|disconnect/i.test(String(error?.code)+' '+error?.message)) throw error;
        const current = parseOrcaTeamWorkers(await this.call('local-db:orca-workflows:list-workers-by-lead',[this.task]));
        if (!current.some(w => w.label === options.label && !this.workers.some(old => old.workerId === w.workerId) &&
          (w.executionDevice?.deviceId || this.host) === (options.executionDeviceId || this.host))) throw error;
      }
    }
    const row = await this.call('local-db:sessions:get',[this.task]);
    if (row?.id === this.task) { this.ws.taskRow = this.row = row; this.ws.show({collabActive:row.orcaRole === 'lead'}); }
  }
  goalAfter(goal, action) {
    if (action === 'clear') return {...goal,title:'',state:''};
    return {...goal,state:action === 'pause' ? 'paused' : 'active',reason:''};
  }
  async goal(action, objective, limits) {
    const read = () => this.call('maker:goal:get-status',[this.task]);
    if (action === 'set') {
      if (!objective.trim() || await read()) throw unavailable();
      await this.call('maker:goal:set',[{ sessionId:this.task, objective:objective.trim(), ...(limits ? {limits} : {}) }]);
    } else if (['pause','resume','clear'].includes(action)) {
      const { ws } = this, { goalTitle, goalStatus } = ws.state, epoch = ws.goalEpoch;
      const next = this.goalAfter({title:goalTitle,state:goalStatus},action);
      ws.show({goalTitle:next.title,goalStatus:next.state});
      try { await this.call('maker:goal:' + action,[this.task]); }
      catch (error) {
        if (this.active() && ws.goalEpoch === epoch) ws.show({goalTitle,goalStatus});
        throw error;
      }
    }
    const epoch = this.ws.goalEpoch, query = (this.ws.goalRead || 0)+1;
    this.ws.goalRead = query;
    const result = await read();
    const goal = result?.goal || result || {};
    if (this.ws.goalEpoch === epoch && this.ws.goalRead === query) this.ws.show({goalTitle:goal.objective || '',goalStatus:goal.status || ''});
    return { title:goal.objective || '', state:goal.status || '', turns:goal.turnsUsed ?? 0, tokens:goal.tokensUsed ?? 0,
      maxTurns:goal.maxTurns ?? null, budgetTokens:goal.budgetTokens ?? null, noProgressLimit:goal.noProgressLimit ?? null, reason:typeof goal.lastReason === 'string' ? goal.lastReason : '' };
  }
  async usage(refresh = false) {
    this.guard();
    const ws = this.ws;
    const { agent, provider, model, modelInfo } = ws.state;
    const selected = { agent, provider, model, label: modelInfo?.title };
    const key = JSON.stringify([this.version, this.host, this.task, ws.locale, selected]);
    let cached = ws.menuUsageCache;
    if (!cached || cached.key !== key || cached.until <= Date.now() || (refresh && cached.until !== Infinity)) {
      cached = { key, until: Infinity, result: this.readUsage(selected) };
      ws.menuUsageCache = cached;
      cached.result.then(() => { cached.until = Date.now() + 30000; }, () => {
        if (ws.menuUsageCache === cached) ws.menuUsageCache = undefined;
      });
    }
    const usage = await cached.result;
    this.guard();
    return usage;
  }
  resetScope() {
    const s = this.ws.state;
    const provider = s.provider || 'openai';
    if (this.row.remoteHostId || this.row.agentDeviceId || !canUseLocalCodexRateLimitControl({...this.row,agentKind:s.agent,model:s.model || this.row.model || '',providerId:provider},this.ws.accountProvider)) return '';
    return provider;
  }
  async resetOffer() {
    this.guard();
    const provider = this.resetScope();
    if (!provider) return undefined;
    const result = await this.call('maker:usage:codex-rate-limits',provider === 'openai' ? [] : [provider]);
    if (this.resetScope() !== provider || (provider !== 'openai' && result?.providerId !== provider)) throw unavailable();
    const info = result?.account && summarizeCodexRateLimitReset(result,Date.now());
    this.resetKey = info?.canReset && result.resetOffer?.idempotencyKey ? {provider,key:result.resetOffer.idempotencyKey} : undefined;
    return this.resetKey ? {key:this.resetKey.key,count:result.rateLimitResetCredits?.availableCount || 0} : undefined;
  }
  hasResetOffer(key) { return !!this.resetKey && this.resetKey.key === key && this.resetKey.provider === this.resetScope(); }
  async resetQuota(key) {
    const offer = this.resetKey;
    if (!offer || offer.key !== key || this.resetScope() !== offer.provider) throw unavailable();
    try {
      const result = await this.call('maker:usage:codex-rate-limit-reset', offer.provider === 'openai' ? [key] : [key,offer.provider]);
      if (this.resetScope() !== offer.provider || (offer.provider !== 'openai' && result?.providerId !== offer.provider)) throw unavailable();
      this.resetKey = undefined;
      if (!['reset','nothingToReset','noCredit','alreadyRedeemed'].includes(result?.outcome)) throw unavailable();
      return result.outcome;
    } catch (err) { if (err.code === 'PRECONDITION_FAILED') this.resetKey = undefined; throw err; }
  }
  async readUsage(selected) {
    const row = await this.call('local-db:sessions:get',[this.task]);
    if (row?.id !== this.task) throw unavailable();
    const scoped = async (channel,args,provider) => {
      const reply = await this.call(channel,args);
      if (provider && reply?.providerId !== provider) throw unavailable();
      return reply;
    };
    const modelLabel = selected.agent === (row.agentKind ? dbToMakerEngineKind(row.agentKind) : '') && selected.provider === row.providerId && selected.model === row.model
      ? selected.label : undefined;
    const readAccount = () => readSessionMenuAccountUsage({...row,model:row.model || ''},{
      getCodexRateLimits:provider => scoped('maker:usage:codex-rate-limits',provider ? [provider] : [],provider && provider !== 'openai' ? provider : undefined),
      getAccountUsage:(agent,provider) => scoped('maker:usage:account',provider ? [agent,provider] : [agent],provider && provider !== 'openai' ? provider : undefined),
      getClaudeSessionRoute:id => this.call('maker:claude-session-route:get',[id]),
      getSubscriptionUsage:(kind,provider) => {
        const target = provider && provider !== NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS[kind] ? provider : undefined;
        return scoped(kind === 'xai' ? 'maker:usage:xai-subscription':'maker:usage:claude-subscription',target ? [target] : [],target);
      },
      getPluginEngineUsage:(id,session) => this.call('maker:get-plugin-engine-usage',session ? [id,{ sessionId:session }] : [id])
    },this.ws.accountProvider?.id === row.providerId ? this.ws.accountProvider : undefined,modelLabel);
    const [raw,estimate,account] = await Promise.all([
      this.call('maker:get-context-usage',[this.task,{ agentKind:row.agentKind, workingDir:row.workingDir || '',model:row.model,effort:row.effort,permissionMode:row.permissionMode,fastMode:row.fastMode }]).catch(() => undefined),
      this.call('local-db:messages:estimatedSessionValue',[this.task,{includeBreakdown:true}]).catch(() => undefined),
      row.agentDeviceId || row.remoteHostId ? undefined : readAccount().catch(() => undefined)
    ]);
    this.guard();
    const money = normalizeRemoteMoney(estimate?.totalValueMoney) || resolveSessionTotalMoney(row) ||
      (Number.isFinite(estimate?.totalValueUsd) ? {amount:estimate.totalValueUsd,currency:'USD'} : undefined);
    const costs = (estimate?.totalValueAmounts || []).filter(m => Number.isFinite(m.amount) && m.currency).map(formatRemoteMoney);
    const rawContext = raw || (row.contextWindow ? { contextTokens:row.contextTokens, maxContextTokens:row.contextWindow } : undefined);
    const context = rawContext && summarizeContextUsage(rawContext);
    const windowLabel = slot => {
      if (slot.modelLabel || !slot.minutes) return slot.modelLabel || slot.id;
      const day = slot.minutes % 1440 === 0, hour = slot.minutes % 60 === 0;
      return new Intl.NumberFormat(this.ws.locale, {style:'unit',unit:day ? 'day' : hour ? 'hour' : 'minute',unitDisplay:'long'})
        .format(slot.minutes / (day ? 1440 : hour ? 60 : 1));
    };
    const limits = (account?.windows || []).map(slot => ({label:windowLabel(slot),
      value:slot.remainingPercent + '%' + (slot.resetsAt ? ' · ' + new Date(slot.resetsAt*1000).toLocaleString(this.ws.locale) : '')}));
    for (const balance of account?.amounts || []) limits.push({label:balance.id,value:formatRemoteMoney(balance)});
    if (account?.credits?.balance != null) limits.push({label:'credits',value:new Intl.NumberFormat(this.ws.locale,{maximumFractionDigits:2}).format(account.credits.balance)});
    return {cost:costs.length ? costs.join(' + ') : money ? formatRemoteMoney(money) : '', context:context?.detail || '',
      provider:this.ws.accountProvider?.id === row.providerId ? this.ws.accountProvider?.name || '' : '',
      breakdown:groupUsageCostRows(normalizeUsageCostRows(estimate?.costBreakdown)).map(row => ({
        model:row.model, category:row.category, channel:row.providerName || row.providerId || '', source:row.billingSource || 'unknown',
        estimated:row.money.kind === 'value-estimate', cost:formatRemoteMoney(row.money)
      })), plan:account?.plan || '', accountOnly:!!account?.accountOnly, contextRows:context?.rows || [], limits};

  }
}

export function supportsProjectMute(snap) {
  return snap?.settingsSupported === true && snap.settingsVersion >= HOST_PROJECT_SETTINGS_VERSION_NOTIFICATIONS_MUTED;
}

export class ProjectSettings {
  constructor(path, remote, owner, call, changed) {
    this.path = path;
    this.key = remote ? 'remote:' + encodeURIComponent(remote) + ':' + path : 'local:' + path;
    this.owner = owner;
    this.call = call;
    this.changed = changed;
  }
  async project() {
    const { path: project, key } = this;
    if (!project) throw unavailable();
    const snap = parseHostProjectAliasesSnapshot(await this.call(PROJECT_ALIASES_GET_CHANNEL, []));
    if (!snap?.settingsSupported || snap.ownerStamp?.dataOwnerId !== this.owner) throw unavailable();
    const comparison = projectAliasComparisonKey(key, snap.platform);
    const name = snap.aliases.find(row => projectAliasComparisonKey(row.projectKey, snap.platform) === comparison)?.alias || '';
    const icon = resolveProjectIcon(snap,key) || '';
    const directories = resolveProjectDirectories(snap,key) || [];
    const notificationsMuted = resolveProjectNotificationsMuted(snap, key);
    this.projectInfo = { key, snap, name, icon, directories, notificationsMuted };
    return { name, icon, notificationsMuted, allowMute: supportsProjectMute(snap), defaultName:project.split(/[\\/]/).filter(Boolean).pop() || project, directories,
      icons:PROJECT_EMOJIS, allowDirectories:(snap.settingsVersion || 0) >= 2, allowAddDirectory:(snap.settingsVersion || 0) >= 6 };
  }
  async setNotificationsMuted(muted) {
    const profile = await this.project();
    if (!profile.allowMute) throw unavailable();
    if (profile.notificationsMuted === muted) return this.changed(this.key, this.projectInfo.snap, false);
    await this.saveProject(profile.name, profile.icon, profile.directories, muted);
  }
  async saveProject(name, icon, directories, notificationsMuted) {
    const info = this.projectInfo;
    if (!info || (icon && icon !== info.icon && !validProjectIcon(icon))) throw unavailable();
    const value = {};
    if (name.trim() !== info.name) value.name = name.trim();
    if (icon !== info.icon) value.icon = icon || null;
    if (notificationsMuted !== undefined && notificationsMuted !== info.notificationsMuted) {
      if (typeof notificationsMuted !== 'boolean' || !supportsProjectMute(info.snap)) throw unavailable();
      value.notificationsMuted = notificationsMuted;
    }
    if (JSON.stringify(info.directories) !== JSON.stringify(directories)) {
      if ((info.snap.settingsVersion || 0) < 6 && directories.some(d => !info.directories.some(old => old.path === d.path))) throw unavailable();
      value.directories = parseProjectDirectories(directories);
      if (!value.directories) throw unavailable();
    }
    if (!Object.keys(value).length) return;
    const saved = await this.call(PROJECT_SETTINGS_SET_CHANNEL, [{ projectKey:info.key, field:'profile', value, ...info.snap.ownerStamp }]);
    const snapshot = parseHostProjectAliasesSnapshot(saved) ||
      parseHostProjectAliasesSnapshot(await this.call(PROJECT_ALIASES_GET_CHANNEL, []));
    if (snapshot?.ownerStamp?.dataOwnerId !== this.owner || snapshot.ownerStamp.ownerGeneration !== info.snap.ownerStamp.ownerGeneration ||
        (value.notificationsMuted !== undefined && (!supportsProjectMute(snapshot) ||
          resolveProjectNotificationsMuted(snapshot, info.key) !== value.notificationsMuted))) throw unavailable();
    await this.changed(info.key, snapshot, 'icon' in value || 'name' in value);
  }
}
