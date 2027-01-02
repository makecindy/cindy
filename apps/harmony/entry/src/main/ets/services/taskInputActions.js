import { appendComposerPluginTrigger, filterComposerPlugins, placeComposerPlugin, textComposerDocument, buildQueueRowPresentation, queueItemVisibleText, queueMoveTargetIndex, queueMoveAnchor, detectComposerTrigger, detectComposerPluginTrigger, mergeSlashCommands, filterSlashCommands, filterAtResources,
  insertSlashCommand, insertAtResource, composerSlashInvocationName, filterMobileDesktopCommands, parseMobileDesktopCommand,
  buildLearnStartRequest, parseGoalCommand, prepareMobileQueuedSessionReferences, prepareMobileQueuedSessionReferencesForSteer, composerDocumentFromSerializedMessage, composerDocumentProjectedText,
  reconcileComposerProjectedText, serializeComposerDocument, expandGhostCommand, parseGhostCommandWord, requiresAgentErrorConfigurationChange,
  matchMobileTerminalError, readProviderErrorDetails, dbToMakerAgentKind } from './protocol.generated';
import { messageMedia } from './media';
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
  const until = projection.usageLimitWait?.resumeAt;
  const resumeAt = Number.isFinite(until) && until > 0 && Number.isFinite(new Date(until).getTime()) ? until : 0;
  const { errorPersistId, errorInstanceId } = projection;
  const binding = errorPersistId || errorInstanceId || rawError.startsWith('400: ')
    ? { error: rawError, errorPersistId, errorInstanceId } : undefined;
  return { rawError, ...(resumeAt ? { resumeAt } : {}), ...(reason ? { reason } : {}), ...(waitingForComputer ? { waitingForComputer } : {}),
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
function queueView(ws,projection,items = projection.pendingQueue) {
  ws.queueEpoch = (ws.queueEpoch || 0) + 1;
  ws.queuedItems = items;
  ws.queuePaused = projection.queuePaused === true;
  const locks = {steeringQueueClientIds:list(projection.steeringQueueClientIds),queueEditLocks:list(projection.queueEditLocks),
    queueInteractionLocks:list(projection.queueInteractionLocks)};
  const queue = items.flatMap((r,index) => {
    if (!r.clientId) return [];
    const {actions,syntheticKind} = buildQueueRowPresentation({item:r,originalIndex:index,queueLength:items.length,projection:locks});
    return [{id:r.clientId,title:syntheticKind ? '' : queueItemVisibleText(r) || r.files?.[0]?.name || '…',synthetic:!!syntheticKind,
      detail:list(r.files).map(f => f.name).filter(Boolean).join(', '),edit:!actions.edit.disabled,steer:!actions.steer.disabled,
      remove:!actions.remove.disabled,up:!actions.moveUp.disabled,down:!actions.moveDown.disabled}];
  });
  return {queue,queuedInputs:items.length,paused:ws.queuePaused && !!items.length && !ws.taskStop?.resuming};
}
export function queueProjection(ws,projection) {
  if (!projection || typeof projection !== 'object') return;
  const taskError = buildTaskError(projection);
  const patch = { taskError: taskError && taskError.rawError === ws.hiddenError ? undefined : taskError };
  if (Array.isArray(projection.pendingQueue)) {
    ws.queueSource = projection;
    Object.assign(patch,queueView(ws,projection));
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
      this.queueEdit = {id,source:row.persistedContent,doc,release,files:[...list(row.files)]};
      return composerDocumentProjectedText(doc);
    } catch (e) { await release().catch(() => {}); throw e; }
    finally { this.editStarting = false; }
  }
  queueFiles() {
    return (this.queueEdit?.files || []).map((file,i) => ({id:String(i),title:file.name || file.originalName || file.id}));
  }
  changeQueueFile(index) {
    const edit = this.queueEdit;
    if (!edit || this.queueSaving || edit.transfer || !edit.files[index]) throw unavailable();
    this.guard();
    edit.files.splice(index, 1);
    edit.changed = true;
    return this.queueFiles();
  }
  async addQueueFiles(kind) {
    const edit = this.queueEdit, ws = this.ws;
    if (!edit || this.queueSaving || edit.transfer || edit.files.length >= 20) throw unavailable();
    const transfer = { cancelled:false, tickets:new Map() };
    const check = () => {
      this.guard();
      if (transfer.cancelled || edit !== this.queueEdit || this.queued(edit.id).persistedContent !== edit.source) throw unavailable();
    };
    edit.transfer = transfer;
    try {
      check();
      const limit = 20-edit.files.length;
      const uris = await ws.native.pickFile(ws.context, kind === 'image', limit, false);
      check();
      const files = [...edit.files];
      for (const uri of list(uris).slice(0,limit)) {
        const file = await ws.native.uploadFile(ws.context,uri,() => { check(); return ws.token(); },transfer,files);
        check();
        if (file && !files.some(f => f.id === file.id)) files.push(file);
      }
      if (files.length !== edit.files.length) { edit.changed = true; edit.files = files; }
      return this.queueFiles();
    } finally { edit.transfer = undefined; transfer.tickets.clear(); }
  }
  async endQueueEdit() {
    this.editSerial = (this.editSerial || 0)+1;
    if (this.queueSaving) await this.queueSaving.catch(() => {});
    const edit = this.queueEdit;
    if (edit) {
      this.queueEdit = undefined;
      if (edit.transfer) { edit.transfer.cancelled = true; edit.transfer.abort?.(); }
      await edit.release();
    }
  }
  async saveQueue(id,text) {
    if (this.queueSaving) throw unavailable();
    const edit = this.queueEdit, row = this.queued(id);
    if (!edit || edit.transfer || edit.id !== id || edit.source !== row.persistedContent || (!text.trim() && !edit.files.length)) throw unavailable();
    const save = async () => {
      if (edit.changed || composerDocumentProjectedText(edit.doc) !== text) {
        const {text:content,...meta} = serializeComposerDocument(reconcileComposerProjectedText(edit.doc,text));
        const saved = {...body(row),...meta,text:content};
        const chatMessage = {...row.chatMessage,...meta,content};
        if (edit.changed) {
          const media = messageMedia(edit.files.map(file =>
            file.category === 'image' && file.url ? { ...file, path: file.url } : file
          ));
          Object.assign(saved,media);
          Object.assign(chatMessage,media);
        }
        let agentText = content;
        if (parseGhostCommandWord(content)) {
          const plugins = await this.call('ghosts:composer-list',this.row.workingDir ? [this.row.workingDir] : []);
          agentText = expandGhostCommand(content,list(plugins));
        }
        if (this.queued(id).persistedContent !== edit.source) throw unavailable();
        const updated = {...row,...(edit.changed ? { files:edit.files } : {}),agentReferences:meta.agentReferences,text:agentText,chatMessage,persistedContent:JSON.stringify(saved)};
        const prepared = await this.prepareReferences(updated,false);
        if (this.queued(id).persistedContent !== edit.source) throw unavailable();
        let result;
        try { result = await this.call('maker:input:update-content',[this.task,id,prepared]); }
        catch (error) {
          if (edit.changed || !['CHANNEL_NOT_ALLOWED','DEVICE_LINK_CHANNEL_NOT_ALLOWED'].includes(error.code) || content !== agentText || !content ||
              meta.quotesEncoded || meta.agentReferences?.length || meta.pastedTextRanges?.length || meta.slashCommandRanges?.length) throw error;
          const args = [this.task,id,content];
          if (prepared.sessionRefs?.length) args.push(prepared.sessionRefs,prepared.trustedSessionReferenceContexts);
          result = await this.call('maker:input:update-text',args);
        }
        const receipt = result?.pendingQueue?.find(r => r.clientId === id);
        if (!receipt || body(receipt).text !== content || (edit.changed &&
            (list(receipt.files).length !== edit.files.length || edit.files.some((f,i) => f.id !== receipt.files[i].id)))) throw unavailable();
      }
      await this.refreshQueue();
    };
    this.queueSaving = save();
    try { await this.queueSaving; } finally { this.queueSaving = undefined; }
    await this.endQueueEdit();
  }
  async changeQueue(items,send) {
    const ws = this.ws, changes = ws.queueChanges, change = {};
    changes.add(change);
    ws.show(queueView(ws,ws.queueSource,items));
    try { await send(); }
    catch (error) {
      changes.delete(change);
      if (changes === ws.queueChanges) {
        ws.show(queueView(ws,ws.queueSource));
        this.refreshQueue().catch(() => {});
      }
      throw error;
    }
    changes.delete(change);
    if (!changes.size) await this.refreshQueue();
  }
  async moveQueue(id,action) {
    this.queueAllowed(id,action);
    const row = this.queued(id), queue = this.ws.queuedItems;
    const items = queue.filter(r => r !== row);
    if (action === 'up' || action === 'down') {
      const index = queue.indexOf(row);
      const target = queueMoveTargetIndex(index,queue.length,action);
      if (target === null) throw unavailable();
      const anchor = queueMoveAnchor(queue,id,target);
      items.splice(target > index ? target - 1 : target,0,row);
      await this.changeQueue(items,async () => {
        try { await this.call('maker:input:move',[this.task,id,target,...(anchor ? [anchor] : [])]); }
        catch (error) { if (!error.queueMoveAnchorStale) throw error; }
      });
    } else if (action === 'remove') await this.changeQueue(items,() => this.call('maker:input:remove',[this.task,id]));
    else if (action === 'steer') {
      if (!this.ws.state.running) throw unavailable();
      await this.changeQueue(items,async () => {
        const ready = await this.prepareReferences(row,true);
        this.guard();
        const latest = this.ws.queueSource.pendingQueue.find(r => r.clientId === id);
        if (latest?.persistedContent !== row.persistedContent) throw unavailable();
        await this.call('maker:input:steer',[this.task,ready,{removeFromQueue:true,touchUserSend:true}]);
      });
    } else throw unavailable();
    return this.ws.queuedItems.some(r => r.clientId === id);
  }
}
