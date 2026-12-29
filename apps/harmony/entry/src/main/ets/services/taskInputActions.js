import { appendComposerPluginTrigger, filterComposerPlugins, placeComposerPlugin, textComposerDocument, buildQueueRowPresentation, queueItemVisibleText, queueMoveTargetIndex, queueMoveAnchor, detectComposerTrigger, detectComposerPluginTrigger, mergeSlashCommands, filterSlashCommands, filterAtResources,
  insertSlashCommand, insertAtResource, composerSlashInvocationName, filterMobileDesktopCommands, parseMobileDesktopCommand,
  buildLearnStartRequest, parseGoalCommand, prepareMobileQueuedSessionReferences, prepareMobileQueuedSessionReferencesForSteer, composerDocumentFromSerializedMessage, composerDocumentProjectedText,
  reconcileComposerProjectedText, serializeComposerDocument, expandGhostCommand, parseGhostCommandWord, requiresAgentErrorConfigurationChange,
  matchMobileTerminalError, readProviderErrorDetails, dbToMakerAgentKind } from './protocol.generated';
import { feedbackError } from './interfaceFeedback';

const unavailable = () => feedbackError('action_unavailable');
const list = value => Array.isArray(value) ? value : [];
function body(row) {
  try { const value = JSON.parse(row.persistedContent); if (value && typeof value === 'object') return value; } catch {}
  return {text:row.text || ''};
}
export function buildTaskError(projection) {
  const rawError = typeof projection?.error === 'string' ? projection.error.trim() : '';
  if (!rawError) return undefined;
  const reason = typeof projection.errorReason === 'string' && projection.errorReason.trim() ? projection.errorReason.trim() : undefined;
  const hasRetryText = typeof projection.errorRetryText === 'string' && projection.errorRetryText.trim().length > 0;
  const retryable = !requiresAgentErrorConfigurationChange(rawError);
  const waitingForComputer = projection.networkRecoveryWait?.reason === 'remote-device';
  const { errorPersistId, errorInstanceId } = projection;
  const binding = errorPersistId || errorInstanceId || rawError.startsWith('400: ')
    ? { error: rawError, errorPersistId, errorInstanceId } : undefined;
  return { rawError, ...(reason ? { reason } : {}), ...(waitingForComputer ? { waitingForComputer } : {}),
    retryable, hasRetryText, ...(binding ? { binding } : {}) };
}
export function nextLiveTaskError(previous, payload) {
  const { type, data } = payload.event;
  if (type === 'done') return data?.status === 'failed' ? previous : undefined;
  const errorDetails = readProviderErrorDetails(data?.sdkError);
  if (!errorDetails || typeof data.message !== 'string' || !(payload.persistId || data.errorInstanceId)) return undefined;
  return { message: data.message.trim(), errorInstanceId: data.errorInstanceId, clientId: payload.persistId, errorDetails };
}
export function resolveTaskErrorDetails(taskError, terminal, messages) {
  const binding = taskError?.binding;
  if (!binding) return taskError;
  const live = matchMobileTerminalError(binding, terminal);
  const saved = !live && binding.errorPersistId
    ? messages.find(row => row.role === 'error' && row.clientId === binding.errorPersistId) : undefined;
  const rawError = live?.errorDetails ?? readProviderErrorDetails(saved?.rawError) ?? binding.error;
  return rawError === taskError.rawError ? taskError : { ...taskError, rawError };
}
export function queueProjection(ws,projection) {
  if (!projection || typeof projection !== 'object') return;
  const patch = { taskError: buildTaskError(projection) };
  if (Array.isArray(projection.pendingQueue)) {
    ws.queueEpoch = (ws.queueEpoch || 0) + 1;
    ws.queuedItems = projection.pendingQueue;
    ws.queuePaused = projection.queuePaused === true;
    const locks = {steeringQueueClientIds:list(projection.steeringQueueClientIds),queueEditLocks:list(projection.queueEditLocks),
      queueInteractionLocks:list(projection.queueInteractionLocks)};
    const rows = ws.queuedItems.flatMap((r,index) => {
      if (!r.clientId) return [];
      const {actions,syntheticKind} = buildQueueRowPresentation({item:r,originalIndex:index,queueLength:ws.queuedItems.length,projection:locks});
      return [{id:r.clientId,title:syntheticKind ? '' : queueItemVisibleText(r) || r.files?.[0]?.name || '…',synthetic:!!syntheticKind,
        detail:list(r.files).map(f => f.name).filter(Boolean).join(', '),edit:!actions.edit.disabled,steer:!actions.steer.disabled,
        remove:!actions.remove.disabled,up:!actions.moveUp.disabled,down:!actions.moveDown.disabled}];
    });
    patch.queue = rows;
    patch.queuedInputs = ws.queuedItems.length;
    patch.paused = !!projection.queuePaused && !!ws.queuedItems.length;
  }
  ws.show(patch);
}
function triggerOf(text) {
  const basic = detectComposerTrigger(text);
  if (basic.kind !== 'none') return basic;
  const plugin = detectComposerPluginTrigger(text);
  return plugin ? {kind:'plugin',...plugin} : basic;
}
export class TaskInputActions {
  pluginTrigger(text) { return composerDocumentProjectedText(appendComposerPluginTrigger(textComposerDocument(text))); }
  paletteKind(text) { return triggerOf(text).kind; }
  async palette(text) {
    this.guard();
    const trigger = triggerOf(text);
    if (trigger.kind === 'none') return [];
    const agent = this.ws.state.agent, dir = this.ws.state.taskDirectory;
    const key = JSON.stringify([this.version,this.host,this.task,agent,dir]);
    if (this.ws.paletteCache?.key !== key) this.ws.paletteCache = {key,entries:new Map()};
    const scope = this.ws.paletteCache, cache = scope.entries;
    const read = async (id, fetch) => {
      let hit = cache.get(id);
      if (!hit || hit.until < Date.now()) {
        hit = {value:fetch(),until:Date.now()+30000}; cache.set(id,hit);
        if (cache.size>18) cache.delete(cache.keys().next().value);
      }
      try { const value = await hit.value; this.guard(); if (this.ws.paletteCache !== scope || this.ws.state.agent !== agent || this.ws.state.taskDirectory !== dir) throw unavailable(); return value; }
      catch (e) { if (cache.get(id) === hit) cache.delete(id); throw e; }
    };
    if (trigger.kind === 'plugin') {
      const roster = await read('plugin',async () => list(await this.call('ghosts:composer-list',dir ? [dir] : []))
        .filter(plugin => plugin?.manifest?.name && plugin.manifest.command && plugin.enabled !== false)
        .map(plugin => ({...plugin,enabled:true})));
      const doc = textComposerDocument(text);
      return filterComposerPlugins(roster,trigger.query).slice(0,8).map(plugin => ({
        id:composerDocumentProjectedText(placeComposerPlugin(doc,plugin,roster)),title:plugin.manifest.name,detail:plugin.manifest.command
      }));
    }
    if (trigger.kind === 'at') {
      if (!dir) return [];
      const scan = query => this.call('maker:scan-at-resources',[dbToMakerAgentKind(agent),{workingDir:dir,cap:2000,...(query ? {query} : {})}]);
      let data = await read('at',() => scan(''));
      if (data?.truncated && trigger.query.trim()) data = await read('@'+trigger.query,() => scan(trigger.query));
      if (!Array.isArray(data?.items) || data.success === false) throw unavailable();
      return filterAtResources(data.items,trigger.query).map(item => ({id:insertAtResource(text,trigger,item),title:item.name,detail:item.relPath}));
    }
    const commands = await read('slash',async () => {
      const [builtin,skills,desktop] = await Promise.all([
        agent === 'acp' ? Promise.resolve(undefined) : this.call('maker:list-agent-commands',[agent,{sessionId:this.task}]),this.call('maker:list-agent-skills',[agent,{workingDir:dir,sessionId:this.task,forceReload:false}]),
        this.call('maker:list-desktop-commands',[]).catch(() => undefined)]);
      if ((agent === 'acp' || builtin?.success === false) && skills?.success === false) throw unavailable();
      return mergeSlashCommands(list(builtin?.commands),list(skills?.skills),filterMobileDesktopCommands(list(desktop?.commands)));
    });
    this.ws.slashCommands = commands;
    return filterSlashCommands(commands,trigger.query).map(command => ({id:insertSlashCommand(text,trigger,{name:composerSlashInvocationName(command)}),
      title:'/'+command.name,detail:command.description || ''}));
  }
  async desktopCommand(text) {
    const cmd = parseMobileDesktopCommand(text,this.ws.slashCommands || []);
    if (!cmd) return '';
    this.guard();
    if (this.ws.state.attachments.length || this.ws.transfer || this.ws.pending) throw unavailable();
    if (cmd.name === 'side') {
      await this.openSide('','',text);
      if (this.ws.version === this.version+1 && this.ws.state.sideParent === this.parent && cmd.args) {
        this.ws.editDraft([this.ws.state.draft,cmd.args].filter(Boolean).join('\n'));
      }
      return 'side';
    }
    if (cmd.name === 'goal') {
      const goal = parseGoalCommand(cmd.args);
      if (goal.action === 'open-dialog') return 'goal';
      await this.goal(goal.action,'objective' in goal ? goal.objective : '');
    } else if (cmd.name === 'learn') {
      const learned = await this.call('learn:start',[buildLearnStartRequest(cmd.args,this.task)]);
      if (!learned?.runId) throw unavailable();
    }
    return cmd.name;
  }
  queueAllowed(id,action) {
    if (!this.ws.state.queue?.find(row => row.id === id)?.[action]) throw unavailable();
  }
  async refreshQueue() {
    const epoch = this.ws.queueEpoch;
    const result = await this.call('maker:input:get-projection',[this.task]);
    if (epoch === this.ws.queueEpoch) queueProjection(this.ws,result);
  }
  queued(id) {
    this.guard();
    const row = this.ws.queuedItems?.find(r => r.clientId === id);
    if (!row) throw unavailable();
    return row;
  }
  prepareReferences(item,steer) {
    const prepare = steer ? prepareMobileQueuedSessionReferencesForSteer : prepareMobileQueuedSessionReferences;
    const source = id => {
      if (this.ws.state.tasks.some(row => row.id === id)) return this.host;
      const hosts = new Set(list(this.ws.state.homeIndex).filter(row => row.id === id).map(row => row.host));
      return hosts.size === 1 ? [...hosts][0] : undefined;
    };
    return prepare(item,(device,channel,args) => this.ws.requestHost(this.ws.client,device,channel,args || [],() => this.guard()),source,this.host);
  }
  async editQueue(id) {
    this.queueAllowed(id,'edit');
    const before = this.queued(id);
    const client = this.ws.client, owner = this.ws.state.account;
    if (this.queueEdit || this.editStarting) throw unavailable();
    const release = () => this.ws.requestHost(client,this.host,'maker:input:set-edit-lock',[this.task,id,false],() => {
      if (this.ws.client !== client || this.ws.state.account !== owner) throw unavailable();
    });
    this.editStarting = true;
    const serial = this.editSerial || 0;
    try {
      await this.call('maker:input:set-edit-lock',[this.task,id,true]);
      if ((this.editSerial || 0) !== serial) throw unavailable();
      const row = this.queued(id), saved = body(row);
      const doc = composerDocumentFromSerializedMessage(saved.text ?? row.text,saved);
      if (before.persistedContent !== row.persistedContent) throw unavailable();
      this.queueEdit = {id,source:row.persistedContent,doc,release};
      return composerDocumentProjectedText(doc);
    } catch (e) { await release().catch(() => {}); throw e; }
    finally { this.editStarting = false; }
  }
  async endQueueEdit() {
    this.editSerial = (this.editSerial || 0)+1;
    if (this.queueSaving) await this.queueSaving.catch(() => {});
    const edit = this.queueEdit;
    if (edit) { this.queueEdit = undefined; await edit.release(); }
  }
  async saveQueue(id,text) {
    if (this.queueSaving) throw unavailable();
    const edit = this.queueEdit, row = this.queued(id);
    if (!edit || edit.id !== id || edit.source !== row.persistedContent || (!text.trim() && !row.files?.length)) throw unavailable();
    const save = async () => {
      if (composerDocumentProjectedText(edit.doc) !== text) {
        const {text:content,...meta} = serializeComposerDocument(reconcileComposerProjectedText(edit.doc,text));
        const saved = {...body(row),...meta,text:content};
        const chatMessage = {...row.chatMessage,...meta,content};
        let agentText = content;
        if (parseGhostCommandWord(content)) {
          const plugins = await this.call('ghosts:composer-list',this.row.workingDir ? [this.row.workingDir] : []);
          agentText = expandGhostCommand(content,list(plugins));
        }
        if (this.queued(id).persistedContent !== edit.source) throw unavailable();
        const updated = {...row,agentReferences:meta.agentReferences,text:agentText,chatMessage,persistedContent:JSON.stringify(saved)};
        const prepared = await this.prepareReferences(updated,false);
        if (this.queued(id).persistedContent !== edit.source) throw unavailable();
        let result;
        try { result = await this.call('maker:input:update-content',[this.task,id,prepared]); }
        catch (error) {
          if (!['CHANNEL_NOT_ALLOWED','DEVICE_LINK_CHANNEL_NOT_ALLOWED'].includes(error.code) || content !== agentText || !content ||
              meta.quotesEncoded || meta.agentReferences?.length || meta.pastedTextRanges?.length || meta.slashCommandRanges?.length) throw error;
          const args = [this.task,id,content];
          if (prepared.sessionRefs?.length) args.push(prepared.sessionRefs,prepared.trustedSessionReferenceContexts);
          result = await this.call('maker:input:update-text',args);
        }
        if (!result?.pendingQueue?.some(r => r.clientId === id && body(r).text === content)) throw unavailable();
      }
      await this.refreshQueue();
    };
    this.queueSaving = save();
    try { await this.queueSaving; } finally { this.queueSaving = undefined; }
    await this.endQueueEdit();
  }
  async moveQueue(id,action) {
    this.queueAllowed(id,action);
    const row = this.queued(id);
    if (action === 'up' || action === 'down') {
      const queue = this.ws.queuedItems;
      const target = queueMoveTargetIndex(queue.indexOf(row),queue.length,action);
      if (target === null) throw unavailable();
      const anchor = queueMoveAnchor(queue,id,target);
      try {
        await this.call('maker:input:move',[this.task,id,target,...(anchor ? [anchor] : [])]);
      } catch (error) {
        if (!error.queueMoveAnchorStale) throw error;
      }
    } else if (action === 'remove') await this.call('maker:input:remove',[this.task,id]);
    else if (action === 'steer') {
      if (!this.ws.state.running) throw unavailable();
      const ready = await this.prepareReferences(row,true);
      if (this.queued(id).persistedContent !== row.persistedContent) throw unavailable();
      await this.call('maker:input:steer',[this.task,ready,{removeFromQueue:true,touchUserSend:true}]);
    } else throw unavailable();
    await this.refreshQueue();
    return this.ws.queuedItems.some(r => r.clientId === id);
  }
}
