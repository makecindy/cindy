import { GroupManagement } from './groupManagement';
import { roomMentionRoster } from './roomMentions';
import { CONTROLLER_CAPABILITIES, getControllerAppVersion, openControllerLink, setControllerAppVersion } from './controllerLink';
import { MobileVoiceCallController, DL_VOICE_CALL_EVENT_CHANNEL } from './protocol.generated';
import { isQueueMoveAnchorStaleError, resolveHomeAvatarConnection } from './protocol.generated';
import { HomeManagement, managementText } from './homeManagement';
import { GuestTasks } from './guestTasks';
import { SettingsService } from './settingsService';
import { CompanionDetailsService } from './companionDetails';
import { isMobilePlatform, deviceDisplayName, compareDevicesByName, toDeviceListItems, serializeAtResource, SHARED_TASK_CAPABILITY, sharedTaskInvitationServer } from './protocol.generated';
import { TaskPrompt, TaskRunMetrics } from './taskComposerInfo';
import { resolveWorktreeEligibility, buildWorktreeCreateRequest, parseWorktreeCreateResult, RICH_ANSWER_CALL_CHANNEL } from './protocol.generated';
import { TaskAnswerCards } from './richCards';
import { queueProjection } from './taskInputActions';
import { TaskActions } from './taskActions';
import { TaskStop, stopFailure } from './taskStop';
import { isLocalOnlyProviderForAgent, isSubscriptionDirectRoute, boundAgentReferenceText, readAgentInputReferences, expandGhostCommand, parseGhostCommandWord, splitGhostDirective } from './protocol.generated';
import { pendingQuestionLinks, questionHistoryLinks, questionFollowUpInput } from './taskQuestions';
import { TaskTimeline } from './taskTimeline';
import { RoutedDeviceLinkClient, DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1, projectDirectoryName } from './protocol.generated';
import { desktopViewer, defaultProjectMark, projectMark, readTaskFiles, TaskFileSearch, taskMedia } from './taskTools';
import { cachedWorkRow, taskWorkRows } from './taskWork';
import { TaskPlanStream } from './taskPlanStream';
import { HOME_LIST_FOCUS_REUSE_MAX_MS, PeerRecoveryScheduler, isScopedPeer, isTransientRemoteError, isOptimisticConnectionError } from './protocol.generated';
import { feedbackError, feedbackText, setFeedbackResources } from './interfaceFeedback';
import { conversationRows } from './companionTimeline';
import { editAttachments, updateEditRanges } from './messageEdit';
import { Companions, resolveCompanion } from './companions';
import { HomeDevices } from './homeDevices';
import { HomeAccess } from './homeAccess';
import { readHomeDisplay, homeTask, cachedHomeTitle, isHomeTaskListSession } from './homeList';
import { modelBrand, providerBrand } from './modelBrand';
import { mergeRetainedCatalog, missingPickerChannel, modelControls, modelParameters, needsRetainedModel, orderProviderCatalog, retainedRoute, selectedModel } from './modelPicker';
import { buildFavoriteMutation, buildUnifiedPickerCatalog, computeModelWarning, formatContextWindow, MODEL_GROUPS_FILTER_ID, normalizeFavorites, normalizeModelGroups, normalizePluginEngines, pluginEnginePermissionModes, providerDisplayTitle, providerSectionTitle, safeParseFavorites } from './unifiedModelPicker';
import { messageMedia } from './media';
import { openCache } from './cache';
import { approvalKey, messageFileTarget, taskPage, messageActionRows, mergePage, presentCards, questionAnswer, decisionFor } from './taskModel';
import util from '@ohos.util';
import { TaskTextStream } from './taskTextStream';
import { CINDY_MAKE_ENABLED, isCindyMakeSource, isTeammateTask, consumeRemoteSessionSync, ambiguousBotGroupMentionLabels, resolveBotGroupMentions, retainBotGroupTrackedMentions, readChatReplyQuote, resolveRemoteInvokeTimeoutMs, buildTaskDeepLink, patchSessionWithDeleteTarget, isSharedTaskPeer, mobileSessionBulkPatch, normalizeScheduleList, buildMobileModelSections, flattenProviderSections, actualSourceIdForModel, nativeDefaultSourceId, modelKey, modelNeedsReselection, mobileQuotaSource, MODEL_FAVORITES_GET, MODEL_FAVORITES_APPLY, parseModelFavorites, providerPickerListArgs, deviceLinkApiBaseUrl, DeviceLinkClient, DEVICE_LINK_MEDIA_FETCH_CHANNEL, isPayloadDesktopLocalMediaUrl, buildLegacyAttachmentOssRef, parseAttachmentOssRef, isSharedTaskMediaKey, permissionModeOrAsk, isTurnContinuationBoundaryEvent, dbToMakerAgentKind, dbToMakerEngineKind } from './protocol.generated';
import { accountUrl, directoryUrl, relayUrl, request, patchSelfName, deviceIdentity, homeDisplayPreferences, readSession, saveSession, createSocket } from './platform';

import { parseCaptchaWebViewMessage } from './protocol.generated';
import { authorizationPair, decodeQrLoginUrl, authorize, cancelAuthorization, consumeAuthorization, listenForWant, pendingAuthorization } from './sso';

const DEFINITIVE_CREATE_FAILURE_CODES = new Set([
  'INVALID_PARAMS',
  'PRECONDITION_FAILED',
  'NOT_FOUND',
  'PERMISSION_DENIED',
  'FORBIDDEN',
  'CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
  'UNSUPPORTED_CAPABILITY',
  'NOT_SUPPORTED',
  'MODEL_VISIBILITY_NOT_READY',
  'MODEL_SELECTION_UNAVAILABLE',
  'PAYLOAD_TOO_LARGE',
]);

const taskView = { focusContext:[], focusClientId:'', goalTitle:'', goalStatus:'', collabActive:false, queue:[], taskError: undefined, taskItem: undefined, sideAvailable:false, canMove:false, planEnabled:false, sideParent:undefined, extraDirs:[], completionRevision: 0, terminalError: false, metrics: undefined, prompt: '', taskDirectory: undefined, taskMark: undefined, taskTools: false, dialogue: false, companionQuote: undefined, canEditHistory: false, editingMessage: '', editFileCount: 0, editRecoverable: false, editSubmitting: false, queuedInputs: 0, taskCompanion: undefined, legacyPicker: false, agent: '', model: '', modelInfo: undefined, modelWarning: '', agentDeviceId: '', modelGroupId: '', modelGroupName: '', effort: '', fastMode: false, provider: '', permission: '', voicePreview: '', voiceCaret: undefined, pendingUploads: [], pickingFiles: false, waitingToCreate: false, failedFile: '', task: '', messages: [], live: '', draft: '', cards: [], running: false,
  attachments: [], transfer: '', uploadPending: false, voice: '', activity: '', hasOlder: false, paused: false, retryable: false, delivery: '', sending: false, stoppable: false, stopping: false, choosingModel: undefined, choosingPermission: undefined };
const sortHomeDevices = rows => rows.slice().sort((a, b) =>
  (!!a.offline !== !!b.offline ? (a.offline ? 1 : -1) : compareDevicesByName({ name: a.title || '', deviceId: a.id }, { name: b.title || '', deviceId: b.id })));
const companionDisplayDefaults = { companionsCollapsed: false, showCollapsedCompanionAvatars: true };
const hostView = { ...taskView, device: '', tasks: [], linked: false, moreTasks: false };
const SHARED_LINK_WAIT_MS = 15_000;

function displayName(uri, limit = 80) {
  try { return decodeURIComponent(uri.split(/[?#]/)[0].split('/').pop()).replace(/[\u0000-\u001f]/g, '').slice(0, limit); }
  catch { return ''; }
}
const normalizeAgent = kind => (kind ? dbToMakerEngineKind(kind) : '');
function pendingIntentOrNull(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.targetAgentKind !== 'string' || !value.targetAgentKind || typeof value.model !== 'string' || !value.model) return null;
  return value;
}
function preferenceState(row, intent) {
  return {
    agent: normalizeAgent(intent?.targetAgentKind || row?.agentKind),
    model: intent?.model || row?.model || '',
    provider: intent ? (intent.providerId || '') : (row?.providerId || ''),
    agentDeviceId: intent && intent.agentDeviceId !== undefined ? (intent.agentDeviceId || '') : (row?.agentDeviceId || ''),
    effort: intent ? (intent.effort || '') : (row?.effort || ''),
    fastMode: intent ? (intent.fastMode || false) : (row?.fastMode || false),
  };
}

export class Workspace {
  constructor(changed, taskHome = false) {
    this.taskHome = taskHome;
    this.home = taskHome ? new HomeDevices(this) : null;
    this.homeAccess = new HomeAccess();
    this.openWork = new Set();
    this.management=new HomeManagement(this);
    this.guestTasks = new GuestTasks(this);
    this.settings = new SettingsService(this);
    this.companionDetails = new CompanionDetailsService(this);
    this.textStream = new TaskTextStream();
    this.planStream = new TaskPlanStream();
    this.promptMemory = new Map();
    this.promptVisible = true;
    this.localMedia = new Map();
    this.pictureAssets = new Map();
    this.recentImages = new Map();
    this.historyThumbnails = new Map();
    this.thumbnailQueue = Promise.resolve();
    this.changed = changed;
    this.version = 0;
    this.navigationEpoch = 0;
    this.voiceTake = 0;
    this.authEpoch = 0;
    this.nameRevision = 0;
    this.sessionWrite = Promise.resolve();
    this.taskStop = new TaskStop(this);
    this.deciding = new Map();
    this.queueChanges = new Set();
    this.state = { ...hostView, ...companionDisplayDefaults, shareLabel: '', shareText: '', shareFiles: [], pushStatus: '', pushEnabled: false, ssoWaiting: false, ssoMethods: [], verification: '', accounts: [], account: '', relay: '', devices: [], error: '' };
  }
  show(patch, errorSource) {
    this.settings.recordChanges(this.state, patch);
    const previousFilter = this.home?.listStatus;
    if ('error' in patch) this.errorSource = errorSource;
    if ('model' in patch || 'provider' in patch || 'agent' in patch || 'agentDeviceId' in patch || 'modelGroupId' in patch) {
      const model = patch.model ?? this.state.model, provider = patch.provider ?? this.state.provider;
      const agent = patch.agent ?? this.state.agent;
      const remoteDeviceId = patch.agentDeviceId ?? this.state.agentDeviceId ?? '';
      const modelGroupId = patch.modelGroupId ?? this.state.modelGroupId ?? '';
      patch.modelInfo = this.modelOptions?.find(o => {
        if (o.kind === 'group') return !!modelGroupId && o.modelGroupId === modelGroupId;
        if (modelGroupId) return false;
        if ((o.remoteDeviceId || '') !== remoteDeviceId) return false;
        if (o.kind === 'plugin') return agent === 'acp' && o.provider === provider && o.model === model;
        if (agent === 'acp' && o.kind) return false;
        const agentMatch = !o.agent || o.agent === agent || agent === this.modelOptionsAgent;
        return agentMatch && o.model === model &&
          (o.provider ? (provider ? o.provider === provider : o.activeSource) : o.runtimeProvider === (provider || ''));
      });
      if (this.pickerProviders) {
        patch.modelWarning = computeModelWarning({
          providers: this.pickerProviders,
          visibilityOverrides: this.modelVisibilityOverrides,
          agent,
          provider,
          model,
          ready: true,
          legacyPicker: patch.legacyPicker ?? this.state.legacyPicker,
          modelGroupId,
          remoteDeviceId,
        });
      }
    }
    if (this.taskHome && patch.devices) {
      const devices = patch.devices, owner = this.session?.id;
      const allowed = new Set(devices.map(d => d.id));
      for (const id of this.home.peers.keys()) {
        if (!allowed.has(id) || devices.find(d => d.id === id)?.offline) this.home.drop(id, true);
      }
      if (!allowed.has(this.home.scope)) this.home.scope = '';
      patch.homeIndex = (this.state.homeIndex || []).filter(row => allowed.has(row.host));
      if (this.state.unsyncedHosts?.length) patch.unsyncedHosts = this.state.unsyncedHosts.filter(id => allowed.has(id));
      if (this.state.manualUnsyncedHosts?.length) patch.manualUnsyncedHosts = this.state.manualUnsyncedHosts.filter(id => allowed.has(id));
      for (const host of devices) {
        if (!owner || this.home.peers.get(host.id)?.loaded) continue;
        Promise.all([this.cache.read([owner, host.id, '', 'tasks-v2']), this.cache.draftTasks?.(owner, host.id)])
          .then(([rows, drafts]) => {
            if (!rows || this.session?.id !== owner || this.state.devices !== devices) return;
            const peer = this.home.peers.get(host.id);
            const cached = rows.map(row => ({ ...row, title: cachedHomeTitle(row), localDraft: drafts ? drafts.has(row.id) : row.localDraft }));
            if (peer?.loaded) {
              if (!cached.some(row => !peer.fetched.has(row.status === 'archived' ? 'archived' : 'active') && !peer.rows.has(row.id))) return;
              const merged = this.home.mergeCached(peer, cached);
              this.putHomeRows(host.id, merged);
              return this.cache.write([owner, host.id, '', 'tasks-v2'], this.home.cacheableRows(peer, merged));
            }
            this.putHomeRows(host.id, cached);
          }).catch(() => {});
      }
    }
    if (this.home && patch.tasks && !patch.homeIndex && patch.device === undefined && this.state.device) {
      const host = this.state.device;
      patch.homeIndex = [...(this.state.homeIndex || []).filter(row => row.host !== host), ...patch.tasks.map(row => ({ ...row, host }))];
    }
    if (patch.linked === false) {
      this.pendingQuestionsKnown = false;
      patch.editSubmitting = false;
      this.timeline?.view.setNetworkAvailable(false);
    } else if (patch.linked === true) {
      this.timeline?.view.setNetworkAvailable(true);
    }
    const wasRunning = this.state.running;
    if (patch.linked === false || ('task' in patch && patch.task !== this.state.task) || ('device' in patch && patch.device !== this.state.device)) {
      this.textStream = new TaskTextStream();
      this.planStream = new TaskPlanStream();
    }
    if (patch.messages) patch.messages = this.textStream.acceptHistory(patch.messages);
    if (patch.running === false) this.textStream.finish();
    patch.live = this.textStream.live;
    if (('task' in patch && patch.task !== this.state.task) || ('device' in patch && patch.device !== this.state.device)) this.openWork.clear();
    const previousError = this.state.taskError;
    Object.assign(this.state, patch);
    this.taskStop.observe(patch, previousError);
    if ('devices' in patch || 'relay' in patch || 'account' in patch || 'networkUnavailable' in patch || 'connectionSignal' in patch) {
      const devices = this.directoryReady ? this.state.devices : [];
      const issueKind = this.client?.getConnectionIssue?.()?.kind || '';
      this.state.connectionIssue = issueKind;
      this.state.avatarConnection = resolveHomeAvatarConnection(this.state.networkUnavailable === true, this.state.relay || 'connecting',
        issueKind || undefined, devices.map(row => ({ canOpen: !row.offline, device: { deviceId: row.id } })),
        id => this.homePresence?.get(id) ?? true);
    }
    if (this.home && ('devices' in patch || 'relay' in patch || 'directoryStatus' in patch)) {
      this.state.homeGuide = this.directoryReady && !this.state.devices.some(row => !row.offline)
        ? this.homeAccess.guide(this.locale) : undefined;
    }
    if (this.home) {
      const live = [...this.home.peers.values()].filter(peer => peer.loaded);
      this.state.liveHosts = live.map(peer => peer.id);
    }
    const running = this.state.running;
    const refreshActions = patch.messages || wasRunning !== running || 'linked' in patch || 'taskCompanion' in patch ||
      patch.cards || patch.queue || 'canEditHistory' in patch;
    if (refreshActions) {
      const writable = this.state.linked && !isSharedTaskPeer(this.state.device);
      const history = this.state.taskCompanion ? this.state.messages : this.planStream.project(this.state.messages, running);
      const rows = questionHistoryLinks(history, this.queuedItems?.map(item => item.clientId), this.questionOrigin);
      this.visibleMessages = messageActionRows(rows, running, writable && !this.companion && !this.botSession,
        writable && this.state.canEditHistory && !this.state.cards.length && !this.deciding.size,
        this.pendingQuestionsKnown ? new Set([...this.state.cards.filter(card => card.kind === 'ask_user_question').map(card => card.id), ...this.deciding.keys()]) : undefined, this.questionOrigin);
      if (this.state.taskCompanion) this.visibleMessages = conversationRows(this.visibleMessages, this.locale, true, true);
      else this.visibleMessages = taskWorkRows(this.visibleMessages, running, this.openWork, this.locale, this.state.hasOlder);
    }
    if (refreshActions || this.questionStreamBlock !== this.textStream.current || this.questionStreamCount !== this.textStream.pending.size) {
      this.questionStreamBlock = this.textStream.current;
      this.questionStreamCount = this.textStream.pending.size;
      this.questionCards = this.state.cards.some(card => card.kind === 'ask_user_question')
        ? pendingQuestionLinks(this.textStream.project(this.state.messages), this.state.cards) : this.state.cards;
    }
    if (this.editing && !this.state.editSubmitting && (this.state.queuedInputs ||
        ((refreshActions || 'editSubmitting' in patch) && !this.currentEditRow(this.editing.id)))) {
      this.cancelMessageEdit();
      return;
    }
    if (this.editing && !this.state.editSubmitting && wasRunning !== running) {
      this.editing.previewSequence++;
      this.state.editFileCount = 0;
      if (!running) this.previewMessageEdit(this.editing);
    }
    if (patch.running === false) { this.metrics = undefined; this.turnStart = undefined; }
    if (this.state.running) this.runningMetrics();
    this.state.metrics = this.metrics?.snapshot();
    this.state.prompt = this.suggestion?.observe(this.state) || '';
    this.changed({ ...this.state, cards: this.questionCards || this.state.cards, messages: this.textStream.project(this.visibleMessages || this.state.messages) });
    if (this.directoryReady && this.home && previousFilter !== this.home.listStatus) this.home.sync();
  }
  runningMetrics() {
    this.metrics ??= new TaskRunMetrics(this.turnStart || Date.now());
    const start = this.turnStart || this.visibleMessages?.find(row => row.role === 'work' && row.running)?.startedAt;
    if (start > 0 && start <= Date.now()) this.metrics.start = start;
    return this.metrics;
  }
  answerCards() {
    if (!this.state.task || !this.session || !this.cache) return undefined;
    if (!this.cardMemory) {
      const version = this.version, key = this.key('answer-controls');
      this.cardMemory = new TaskAnswerCards({
        read:() => this.cache.read(key),
        write:value => this.version === version ? this.cache.write(key,value) : Promise.resolve()
      }, text => this.sendCard(text,version), () => this.version === version && this.ready && this.state.linked && !this.botSession,
        async (src,kind,visible,onCancel) => {
          const guard = () => { this.guard(version); if (!visible()) throw new Error('PREVIEW_CLOSED'); };
          guard();
          if (/^https:\/\//i.test(src)) return {url:src};
          if (/^cindy-media:\/\/blobs\/[a-f0-9]{64}\.[a-z0-9]+$/i.test(src) || parseAttachmentOssRef(src)) {
            const file = await this.previewMedia(src,kind === 'image');
            guard(); return {url:file.uri};
          }
          const target = messageFileTarget(src,this.state.taskDirectory);
          if (!target || target.type !== 'file') throw new Error('INVALID_PREVIEW');
          return this.taskMedia(target.relPath,kind,visible,onCancel);
        }, isSharedTaskPeer(this.state.device) ? undefined : async request => {
          this.guard(version);
          if (!this.ready || !this.state.linked || !this.state.task || this.botSession) throw feedbackError('action_unavailable');
          return this.invoke(RICH_ANSWER_CALL_CHANNEL,[this.state.task,request],version);
        }, () => this.version === version && this.state.task ? { ...this.historyOrigin, task: this.state.task } : undefined);
    }
    return this.cardMemory;
  }
  async sendCard(text, version) {
    if (!text.trim() || text.length > 16000) return false;
    return this.sendIndependent(version, () => ({ id: util.generateRandomUUID(true), text, restorePlan: this.legacyPlan?.previous }));
  }
  async sendQuestionFollowUp(task, id, drafts) {
    if (task !== this.state.task) throw feedbackError('action_unavailable');
    let active = '';
    const prepare = () => {
      const source = this.state.messages.find(row => row.id === id)?.questionHistory;
      if (source?.requestId && (this.deciding.has(source.requestId) || this.state.cards.some(card => card.id === source.requestId))) {
        active = source.requestId;
        return;
      }
      const receipt = this.visibleMessages?.find(row => row.id === id)?.questionHistory;
      const input = questionFollowUpInput(receipt, drafts);
      if (!input || (source?.pending && !this.pendingQuestionsKnown)) throw feedbackError('action_unavailable');
      if (this.state.messages.some(row => row.clientId === input.id) || this.queuedItems?.some(row => row.clientId === input.id)) return;
      return input;
    };
    if (!await this.sendIndependent(this.version, prepare, true)) throw feedbackError('action_unavailable');
    return active;
  }
  async sendIndependent(version, prepare, retrySame = false) {
    if (this.version !== version || !this.ready || !this.state.linked || this.sending || this.editing || (this.pending && !retrySame) ||
        !this.state.task || this.botSession) return false;
    const message = this.taskStop.begin();
    const delivery = (async () => {
      const task = this.state.task, row = await this.sendSession(task,version);
      this.guard(version);
      const input = prepare();
      if (!input) return true;
      if (this.pending) {
        const pending = this.pending;
        if (!pending.independent || pending.id !== input.id) return false;
        this.taskStop.name(message, pending.id);
        const retry = await this.reconcile(version);
        this.guard(version);
        if (!this.pending) return true;
        if (!retry || this.pending !== pending) return false;
        await this.enqueuePending(task, version, row, pending);
        return true;
      }
      const pending = { ...input, independent:true, attachments:[], retrySafe:this.deliverySupported };
      await this.cache.write(this.key('outbox'),pending);
      this.guard(version);
      this.pending = pending;
      this.taskStop.name(message, pending.id);
      await this.enqueuePending(task,version,row,pending);
      return true;
    })();
    this.sending = delivery;
    try { return await delivery; } finally {
      if (this.sending === delivery) this.sending = null;
      this.taskStop.finish(message);
    }
  }
  visibleHomePr(host,id,on) { this.home?.visiblePr(host,id,on); }
  async refreshHome() { await this.home?.sync(true); }
  voiceDictionary(updated) { return this.home.voiceDictionary(updated); }
  homeProject(host, id) { return this.home.projectEditor(host, id); }
  async setHomeProjectMuted(item, mute) {
    const row = this.home.peers.get(item.host)?.rows.get(item.id);
    if (!row || typeof mute !== 'boolean' || homeTask(row).project !== item.project ||
        (row.remoteHostId || '') !== (item.remoteHostId || '')) throw feedbackError('action_unavailable');
    await this.homeProject(item.host, item.id).setNotificationsMuted(mute);
  }
  homeTaskLink(host, id) { return buildTaskDeepLink(id, host); }
  async homeTaskActions(host, id) {
    if (!this.session || !this.available(host)) throw new Error('请连接任务所在的电脑');
    if (!this.home && this.state.device && this.state.device !== host && this.state.linked) this.client.closeLink(this.state.device, 'user');
    const connecting = this.state.device !== host ? this.openDevice(host) : undefined;
    const v = this.version;
    if (connecting) await connecting;
    this.guard(v);
    if (host !== this.state.device || !this.state.linked) throw new Error('请连接任务所在的电脑');
    const row = await this.invoke('local-db:sessions:get', [id], v);
    this.guard(v);
    if (row?.id !== id || row.status === 'deleted' || row.hiddenAt) throw new Error('任务已不可用');
    return new TaskActions(this, { host, task: id, row });
  }
  taskActions() { return new TaskActions(this); }
  addReference(task, id) {
    const url = this.messageLink(task,id);
    const row = this.visibleMessages?.find(m => m.id === id);
    if (!url || !row) return;
    const label = (row.messageText || row.title || row.media?.[0]?.name || id).replace(/[\[\]\r\n]/g,' ').trim().slice(0,48);
    this.editDraft([this.state.draft, '[' + label + '](' + url + ')'].filter(Boolean).join(' ') + ' ');
  }
  draftReferences(text) {
    const references = [];
    const prefix = buildTaskDeepLink(this.state.task,this.state.device);
    for (const match of text.matchAll(/\[[^\]\n]*\]\(([^\s)]+)\)/g)) {
      const href = match[1];
      if (!href.startsWith(prefix + (prefix.includes('?') ? '&' : '?') + 'message=')) continue;
      let id;
      try { id = decodeURIComponent(href.slice(href.indexOf('message=') + 8)); } catch { continue; }
      const row = this.visibleMessages?.find(m => m.clientId === id);
      const body = row && boundAgentReferenceText(row.messageText || row.title || '');
      references.push({ kind:'message', start:match.index, end:match.index + match[0].length, href,
        ...(body?.text ? { text:body.text, truncated:body.truncated } : {}) });
    }
    return readAgentInputReferences(references,text);
  }
  searchTask(input) {
    const query = input.trim().toLocaleLowerCase();
    if (!query) return [];
    const hits = [];
    const match = row => [row.messageText ?? row.title, row.detail, row.workOutput, ...(row.media || []).map(file => file.name)]
      .some(value => typeof value === 'string' && value.toLocaleLowerCase().includes(query));
    for (const row of this.visibleMessages || []) {
      if (match(row) || row.searchChildren?.some(match)) hits.push(row.id);
    }
    return hits;
  }
  revealQuestionMessage(clientId) {
    if (!clientId) return '';
    const matches = row => row.clientId === clientId || row.id === clientId;
    const source = this.state.messages.find(matches);
    if (source?.questionHistory?.pending && this.state.cards.some(card => card.id === source.questionHistory.requestId)) {
      this.questionOrigin = source.id;
      this.show({ messages: this.state.messages });
    }
    let target = this.textStream.project(this.visibleMessages || []).find(matches);
    const visited = new Set();
    while (!target) {
      const parent = this.visibleMessages?.find(row => !row.expanded && !visited.has(row.id) && row.searchChildren?.some(matches));
      if (!parent) break;
      visited.add(parent.id);
      this.toggleWork(parent.id);
      target = this.visibleMessages.find(matches);
    }
    return target?.id || '';
  }
  toggleWork(id) {
    const work = this.visibleMessages?.find(row => row.id === id && (row.workStep || ['work', 'subagent', 'todo'].includes(row.role)));
    if (!work) return;
    const key = work.disclosureKey || id;
    if (this.openWork.has(key)) this.openWork.delete(key);
    else this.openWork.add(key);
    this.show({ messages: this.state.messages });
    this.timeline?.syncExpanded();
  }
  putHomeRows(host, tasks) {
    const homeIndex = [...(this.state.homeIndex || []).filter(row => row.host !== host), ...tasks.map(row => ({ ...row, host }))];
    this.show(host === this.state.device ? { tasks, homeIndex } : { homeIndex });
  }
  historicalWorkerRows(status, query, scope) {
    return this.home?.historicalWorkerRows(status, query, scope) ?? [];
  }
  setHomeScope(id) {
    if (!this.home || this.home.scope === id) return;
    this.home.scope = id;
    this.home.refreshRemoteWorkersForLeadDevice();
    this.show({});
    if (this.directoryReady) this.home.sync();
  }
  setHomeStatus(status) {
    if (!this.home || !['active','archived','all'].includes(status) || this.home.status === status) return;
    const previous = this.home.listStatus;
    this.home.status = status;
    if (this.directoryReady && previous !== this.home.listStatus) return this.home.sync();
  }
  setNetworkUnavailable(value) {
    const wasDown = this.state.networkUnavailable;
    if (wasDown !== value) this.show({ networkUnavailable: value });
    if (wasDown && !value && !this.backgrounded) this.client?.notifyNetworkChanged?.({ urgent: true });
  }
  setLocale(locale) {
    if (!locale || locale === this.locale) return;
    this.locale = locale;
    if (this.state.homeGuide) this.show({ homeGuide: this.homeAccess.guide(locale) });
    if (this.state.task) this.show({ messages: this.state.messages });
    if (this.companions?.open) this.companions.present(this.companions.open);
  }
  async init(context, locale) {
    this.context = context;
    setControllerAppVersion(this.native?.readAppVersion?.() || context?.applicationInfo?.versionName);
    setFeedbackResources(context.resourceManager);
    this.locale = locale || context.config?.language || 'zh-CN';
    try { this.state.promptEnabled = homeDisplayPreferences(context).getSync('prompt-enabled', true) === true; }
    catch { this.state.promptEnabled = false; }
    if (this.native?.readPushPreview) {
      try { this.show({ pushPreview: this.native.readPushPreview(context) }); }
      catch (error) { this.show({ pushPreview: false }); this.report(error); }
    }
    this.cache = this.localCache = await openCache(context);
    this.id = await deviceIdentity(context);
    const saved = await readSession('cn.account-list');
    this.savedAccounts = Array.isArray(saved) ? saved.filter(row => row && typeof row.id === 'string' && typeof row.title === 'string') : [];
    const session = await readSession();
    if (session) {
      this.session = session;
      await this.startAccount();
    } else {
      this.show({ ssoWaiting: !!await pendingAuthorization(this.id) });
    }
    this.showSavedAccounts();
    if (this.native) {
      await this.native.cleanStaging(context);
      this.native.listen(event => this.external(event));
    }
    listenForWant(uri => {
      this.callbackQueue = (this.callbackQueue || Promise.resolve()).then(() => this.finishSSO(uri)).catch(e => this.report(e));
    });
  }
  clearMethods() {
    this.loginEpoch = (this.loginEpoch || 0) + 1;
    this.ticket = this.verificationTicket = this.signupTicket = this.bindTicket = undefined;
    this.newRegistration = false;
    this.cancelPoll?.();
    clearTimeout(this.captchaTimer);
    this.show({ ssoMethods: [], error: '', accounts: [], verification: '', verificationChannel: '',
      binding: '', bindContact: '', signup: false, signupTarget: '', captcha: '', captchaFailed: false, qrWaiting: false });
  }
  async discover(org) {
    const epoch = this.loginEpoch = (this.loginEpoch || 0) + 1;
    const reply = await this.loginRequest('/sso/discovery', { org: org.trim() }, epoch);
    if (!reply) return;
    if (reply.region !== 'cn') throw feedbackError('sso_region');
    const methods = (reply.connections || []).filter(c => typeof c.connectionId === 'string' && c.connectionId);
    if (!methods.length) throw feedbackError('sso_disabled');
    this.show({ ssoMethods: methods.map(c => ({ id: c.connectionId, title: c.connectionName || reply.orgName })), error: '' });
    if (methods.length === 1) await this.startSSO(methods[0].connectionId);
  }
  async loginRequest(path, body, epoch = this.loginEpoch) {
    if (epoch !== this.loginEpoch || this.session) return;
    try {
      const reply = await request(accountUrl + '/api/auth' + path, body);
      if (epoch === this.loginEpoch && !this.session) {
        if (!reply) throw feedbackError('login_response');
        return reply;
      }
    } catch (e) {
      if (epoch === this.loginEpoch && !this.session) throw e;
    }
  }
  async providerOptions() {
    const config = await this.loginRequest('/providers');
    if (!config) return;
    if (config.region !== 'cn') throw feedbackError('sso_region');
    const social = ['apple', 'google', 'wechat'].filter(id => config.social?.includes(id));
    if (!social.length) throw feedbackError('sso_disabled');
    this.show({ social });
  }
  async startSSO(id, social = false) {
    if (social ? !this.state.social?.includes(id) : !this.state.ssoMethods.some(row => row.id === id)) throw feedbackError('sso_choose');
    const epoch = this.ssoEpoch = (this.ssoEpoch || 0) + 1;
    this.show({ ssoWaiting: true, error: '' });
    try { await authorize(this.context, this.id, id, this.authLocale(), social, () => epoch === this.ssoEpoch); }
    catch (error) { if (epoch === this.ssoEpoch) { this.show({ ssoWaiting: false }); throw error; } }
  }
  async cancelSSO() {
    this.ssoEpoch = (this.ssoEpoch || 0) + 1;
    this.clearMethods();
    this.show({ ssoWaiting: false });
    await cancelAuthorization();
  }
  async finishSSO(uri) {
    if (this.session || !this.state.ssoWaiting) return;
    const epoch = this.ssoEpoch;
    try {
      const body = await consumeAuthorization(uri, this.id);
      if (!body || epoch !== this.ssoEpoch) return;
      const reply = await request(accountUrl + '/api/auth/token', body);
      if (epoch !== this.ssoEpoch) return;
      await this.completeLogin(reply);
      this.show({ ssoWaiting: false, ssoMethods: [] });
    } catch (error) {
      if (epoch === this.ssoEpoch) this.show({ ssoWaiting: false });
      throw error;
    }
  }
  async verificationCode() {
    await this.loginRequest('/sso/verification/request-code', { verificationTicket: this.verificationTicket, deviceId: this.id });
  }
  async verifyOrganization(code) {
    if (!/^[0-9]{6}$/.test(code)) throw feedbackError('login_digits');
    const reply = await this.loginRequest('/sso/verification/verify', {
      verificationTicket: this.verificationTicket, code, deviceId: this.id
    });
    if (reply) await this.completeLogin(reply);
  }
  authLocale() {
    return /^zh(?:-|$)/i.test(this.locale) ? 'zh-CN' : 'en';
  }
  startCaptcha() {
    clearTimeout(this.captchaTimer);
    this.challengeNumber = (this.challengeNumber || 0) + 1;
    const address = accountUrl + '/captcha/turnstile?action=phone_request_code&lang=' + this.authLocale() + '&attempt=' + this.challengeNumber;
    this.show({ captcha: address, captchaFailed: false });
    this.captchaTimer = setTimeout(() => this.failCaptcha(address), 120000);
    return false;
  }
  failCaptcha(address) {
    if (!address || this.state.captcha !== address) return;
    clearTimeout(this.captchaTimer);
    this.show({ captchaFailed: true });
  }
  retryCaptcha(address) {
    if (address && this.state.captcha === address && this.state.captchaFailed) this.startCaptcha();
  }
  async code(phone, token) {
    const epoch = this.loginEpoch;
    if (!token) {
      const config = await this.loginRequest('/providers', undefined, epoch);
      if (!config) return false;
      if (config.region !== 'cn' || !config.phone) throw feedbackError('login_phone_disabled');
      if (config.captcha?.requiredFor?.includes('phone_request_code')) return this.startCaptcha();
    }
    try {
      const response = await this.loginRequest('/phone/request-code', { phone, locale: this.authLocale(), ...(token ? { captchaToken: token } : {}) }, epoch);
      if (!response) return false;
      if (response.status !== 'sent') throw feedbackError('login_no_code');
      return true;
    } catch (error) {
      if (['CAPTCHA_REQUIRED','CAPTCHA_INVALID'].includes(error.code)) return this.startCaptcha();
      throw error;
    }
  }
  async captchaResult(phone, challenge, message) {
    if (!this.state.captcha || this.state.captcha !== challenge || this.state.captchaFailed) return false;
    const result = parseCaptchaWebViewMessage(message);
    if (!result?.ok) {
      this.failCaptcha(challenge);
      if (!result) throw feedbackError('login_captcha');
      return false;
    }
    clearTimeout(this.captchaTimer);
    this.show({ captcha: '', captchaFailed: false });
    return this.code(phone, result.token);
  }
  async login(phone, code) {
    if (!/^[0-9]{6}$/.test(code)) throw feedbackError('login_digits');
    const reply = await this.loginRequest('/phone/verify-code', {
      phone, code, deviceId: this.id, clientType: 'mobile', locale: this.authLocale(),
      capabilities: ['signup_confirmation_v1']
    });
    if (reply) await this.completeLogin(reply);
  }
  async choose(id) {
    if (!this.ticket || !this.state.accounts.some(row => row.id === id)) throw feedbackError('login_verify');
    const reply = await this.loginRequest('/select-account', { loginTicket: this.ticket, accountId: id, deviceId: this.id });
    if (reply) await this.completeLogin(reply);
  }
  async signup() {
    if (!this.signupTicket) throw feedbackError('login_verify');
    const reply = await this.loginRequest('/signup', { signupTicket: this.signupTicket, deviceId: this.id });
    if (reply) { this.newRegistration = true; await this.completeLogin(reply); }
  }
  async bindingCode(input) {
    const kind = this.state.binding;
    const contact = kind === 'email' ? input.trim() : '+86' + input.trim().replace(/^\+86/, '');
    if (!this.bindTicket || !(kind === 'phone' ? /^\+861[3-9]\d{9}$/.test(contact) : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact))) throw feedbackError('login_verify');
    const reply = await this.loginRequest('/binding/request-code', { bindTicket: this.bindTicket, [kind]: contact, locale: this.authLocale() });
    if (!reply) return;
    if (reply.status !== 'sent') throw feedbackError('login_no_code');
    this.show({ bindContact: contact });
  }
  async bindAccount(code) {
    if (!this.bindTicket || !this.state.bindContact || !/^\d{6}$/.test(code)) throw feedbackError('login_verify');
    const reply = await this.loginRequest('/binding/verify', { bindTicket: this.bindTicket, [this.state.binding]: this.state.bindContact, code, deviceId: this.id });
    if (reply) await this.completeLogin(reply);
  }
  async scanLogin(raw) {
    const data = raw.length <= 8192 && decodeQrLoginUrl(raw);
    if (!data) throw feedbackError('login_verify');
    if (data.region !== 'cn') throw feedbackError('sso_region');
    this.clearMethods();
    const epoch = this.loginEpoch;
    const { verifier, challenge } = authorizationPair();
    const path = '/qr-login/handoffs/' + encodeURIComponent(data.id);
    this.show({ qrWaiting: true });
    try {
      const claim = await this.loginRequest(path + '/claim', { scanToken: data.scanToken, pollSecretHash: challenge,
        deviceId: this.id, clientType: 'mobile', platform: 'harmonyos' }, epoch);
      if (!claim) return;
      const until = Math.min(Date.parse(claim.expiresAt), Date.now() + 120000);
      if (claim.status !== 'claimed') throw feedbackError('login_verify');
      while (epoch === this.loginEpoch && Date.now() < until) {
        let result;
        let delay = 2000;
        try {
          result = await this.loginRequest(path + '/poll', { pollSecret: verifier, deviceId: this.id }, epoch);
        } catch (error) {
          if (epoch !== this.loginEpoch || this.session) return;
          const status = error.httpStatus;
          if (error.code === 'INVALID_QR_LOGIN' || (status && status < 500 && status !== 429 && status !== 408)) throw error;
          if (error.retryAt >= until) break;
          if (Number.isFinite(error.retryAt)) delay = Math.max(delay, error.retryAt - Date.now());
        }
        if (epoch !== this.loginEpoch || this.session) return;
        if (Date.now() >= until) break;
        if (result?.status === 'approved') return await this.completeLogin(result.outcome);
        if (result && result.status !== 'pending') break;
        await new Promise(resolve => {
          const done = () => { clearTimeout(timer); this.cancelPoll = undefined; resolve(); };
          const timer = setTimeout(done, Math.min(delay, until - Date.now()));
          this.cancelPoll = done;
        });
      }
      if (epoch === this.loginEpoch) throw feedbackError('login_verify');
    } finally {
      if (epoch === this.loginEpoch) this.show({ qrWaiting: false });
    }
  }
  async completeLogin(reply) {
    const reset = { verification: '', verificationChannel: '', accounts: [], binding: '', bindContact: '', signup: false, signupTarget: '', qrWaiting: false };
    if (reply.status === 'sso_verification_required' && reply.verificationTicket && reply.targetMasked) {
      this.verificationTicket = reply.verificationTicket;
      this.show({ ...reset, verification: reply.targetMasked, verificationChannel: reply.channel });
      return;
    }
    if (reply.status === 'select_account' && reply.loginTicket && reply.accounts?.length) {
      this.ticket = reply.loginTicket;
      this.show({ ...reset, accounts: reply.accounts.map(row => ({ id: row.id, title: row.orgName || row.displayName || '个人账号' })) });
      return;
    }
    if (reply.status === 'signup_required' && reply.signupTicket) {
      this.signupTicket = reply.signupTicket;
      this.show({ ...reset, signup: true, signupTarget: reply.targetMasked || '' });
      return;
    }
    if (reply.status === 'binding_required' && reply.bindTicket && ['phone','email'].includes(reply.bindType)) {
      this.bindTicket = reply.bindTicket;
      this.show({ ...reset, binding: reply.bindType });
      return;
    }
    if (reply.status !== 'ok') throw feedbackError('login_response');
    const welcome = this.newRegistration;
    this.show({ loginSaving: true });
    try {
      await this.accept(reply);
      this.clearMethods();
      if (welcome) await this.cache.write(this.key('onboarding', '', ''), true).catch(() => {});
      await this.startAccount();
    } finally { this.show({ loginSaving: false }); }
  }
  async dismissWelcome() {
    if (!this.session) return;
    const key = this.key('onboarding', '', '');
    await this.cache.write(key, null);
    if (this.session?.id === key[0]) this.show({ onboarding: false });
  }
  async accept(reply) {
    if (!reply.membership?.id || !reply.accessToken || !reply.refreshToken) throw feedbackError('login_response');
    const session = { id: reply.membership.id, name: reply.membership.displayName || 'Cindy', refresh: reply.refreshToken };
    const epoch = this.authEpoch;
    await this.storeSession(session);
    if (epoch !== this.authEpoch) throw feedbackError('login_signed_out');
    this.session = session;
    this.showSavedAccounts();
    this.access = reply.accessToken;
    const { email, avatarUrl, kind, orgName, orgLogoUrl } = reply.membership;
    const accountOrg = kind === 'org' && typeof orgName === 'string' ? orgName.trim() : '';
    const accountOrgLogo = accountOrg && typeof orgLogoUrl === 'string' && orgLogoUrl.startsWith('https://') ? orgLogoUrl : '';
    const accountEmail = typeof email === 'string' ? email.trim() : '';
    const accountAvatar = typeof avatarUrl === 'string' && avatarUrl.startsWith('https://') ? avatarUrl : '';
    if (accountEmail !== this.state.accountEmail || accountAvatar !== this.state.accountAvatar ||
      accountOrg !== this.state.accountOrg || accountOrgLogo !== this.state.accountOrgLogo) {
      this.show({ accountEmail, accountAvatar, accountOrg, accountOrgLogo });
    }
    const payload = reply.accessToken.split('.')[1];
    try {
      const bytes = new util.Base64Helper().decodeSync(payload.replace(/-/g, '+').replace(/_/g, '/'));
      this.expires = JSON.parse(util.TextDecoder.create().decodeWithStream(bytes)).exp * 1000;
    } catch { this.expires = 0; }
  }
  storeSession(session) {
    const write = this.sessionWrite.then(() => saveSession(session));
    this.sessionWrite = write.catch(() => {});
    return write;
  }
  showSavedAccounts() {
    this.show({savedAccounts:(this.savedAccounts||[]).filter(row=>row.id!==this.session?.id).map(({id,title})=>({id,title}))});
  }
  async saveParked(session) {
    if(!session?.id || !session.refresh)throw feedbackError('login_again');
    const rows=(this.savedAccounts||[]).filter(row=>row.id!==session.id);
    rows.push({id:session.id,title:session.name});
    await saveSession(session,'cn.parked.'+session.id);
    await saveSession(rows,'cn.account-list');
    this.savedAccounts=rows;
  }
  async forgetParked(id) {
    if(!(this.savedAccounts||[]).some(row=>row.id===id))return;
    const rows=this.savedAccounts.filter(row=>row.id!==id);
    await saveSession(null,'cn.parked.'+id);
    await saveSession(rows,'cn.account-list');this.savedAccounts=rows;
    this.showSavedAccounts();
  }
  async switchAccount(target) {
    if(this.switchingAccount)throw feedbackError('action_unavailable');
    this.switchingAccount=true;
    try{
      if(this.refreshing)await this.refreshing;
      await this.sessionWrite;
      const epoch=this.authEpoch, owner=this.session;
      if(target && (!(this.savedAccounts||[]).some(row=>row.id===target) || owner?.id===target))throw feedbackError('login_again');
      let reply;
      if(target){
        const saved=await readSession('cn.parked.'+target);
        if(saved?.id!==target || !saved.refresh)throw feedbackError('login_again');
        try{ reply=await request(accountUrl+'/api/auth/refresh',{refreshToken:saved.refresh,deviceId:this.id}); }
        catch(e){if(epoch===this.authEpoch && [401,403].includes(e.httpStatus))await this.forgetParked(target);throw e;}
        if(reply?.membership?.id!==target || !reply.refreshToken || !reply.accessToken)throw feedbackError('login_response');
        if (epoch !== this.authEpoch || this.session?.id !== owner?.id) throw feedbackError('login_signed_out');
        await this.saveParked({...saved,refresh:reply.refreshToken});
      }
      if(epoch!==this.authEpoch || this.session?.id!==owner?.id)throw feedbackError('login_signed_out');
      if(owner){
        await this.flushDraft();
        if (epoch!==this.authEpoch || this.session?.id!==owner.id) throw feedbackError('login_signed_out');
        await this.saveParked(this.session);
        if (epoch!==this.authEpoch || this.session?.id!==owner.id) throw feedbackError('login_signed_out');
        await this.clearAccount(true, true);
      }
      if (this.session || this.authEpoch!==epoch+(owner?1:0)) throw feedbackError('login_signed_out');
      if(reply){await this.accept(reply);await this.startAccount();await this.forgetParked(target);}
      this.showSavedAccounts();
    }finally{this.switchingAccount=false;}
  }
  async token() {
    if (this.access && Date.now() + 30000 < this.expires) return this.access;
    if (!this.refreshing) {
      this.refreshing = this.refresh().finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }
  async refresh() {
    const owner = this.session;
    if (!owner) throw feedbackError('login_again');
    let reply;
    try { reply = await request(accountUrl + '/api/auth/refresh', { refreshToken: owner.refresh, deviceId: this.id }); }
    catch (error) {
      if (owner === this.session && [401, 403].includes(error.httpStatus)) await this.clearAccount(false);
      throw error;
    }
    if (owner !== this.session) throw new Error('登录身份已变更');
    if (reply.membership?.id !== owner.id) {
      await this.clearAccount(false);
      throw new Error('登录身份已变更');
    }
    await this.accept(reply);
    return this.access;
  }
  readCompanionDisplay() {
    const display = { ...companionDisplayDefaults };
    if (!this.taskHome) return display;
    try {
      this.homePreferences = homeDisplayPreferences(this.context);
      for (const key of Object.keys(display)) {
        display[key] = this.homePreferences.getSync(this.session.id + '/' + key, display[key]);
      }
    } catch (e) { return { ...companionDisplayDefaults, error: e.message }; }
    display.homeDisplay = this.readHomeOptions();
    return display;
  }
  readHomeOptions() {
    try { return readHomeDisplay(this.homePreferences?.getSync(this.session.id + '/list-display', '')); }
    catch { return readHomeDisplay(); }
  }
  changeHomeDisplay(options) {
    if (!this.session || !this.homePreferences) return;
    const owner = this.session.id;
    const serialized = JSON.stringify(options);
    const homeDisplay = readHomeDisplay(serialized);
    this.homePreferences.putSync(owner + '/list-display', JSON.stringify(homeDisplay));
    this.show({ homeDisplay });
    this.home?.refreshRemoteWorkersForLeadDevice();
    this.homePreferences.flush().catch(e => { if (this.session?.id === owner) this.report(e); });
  }
  setCompanionDisplay(key, value) {
    const owner = this.session?.id;
    if (!owner || this.state[key] === value) return;
    this.show({ [key]: value });
    try {
      this.homePreferences.putSync(owner + '/' + key, value);
      this.homePreferences.flush().catch(e => { if (this.session?.id === owner) this.report(e); });
    } catch (e) { this.report(e); }
  }
  async startAccount() {
    const session = this.session;
    const onboarding = !!await this.cache.read(this.key('onboarding', '', '')).catch(() => null);
    if (this.session !== session) return;
    this.show({ onboarding });
    if (await this.settings.relays.restore() && this.session === session) this.start();
  }
  restartForRelay() {
    const client = this.client;
    this.client = undefined;
    this.authEpoch++;
    this.navigationEpoch++;
    this.version++;
    this.nameRevision++;
    this.directoryEpoch = (this.directoryEpoch || 0) + 1;
    this.cancelDiscovery();
    this.peerRecovery?.clear();
    this.home?.clear(false);
    if (this.home) this.home = new HomeDevices(this);
    this.homeReturn = this.directoryFlight = this.directoryRead = this.renamingSelf = undefined;
    this.ready = this.directoryReady = false;
    this.management = new HomeManagement(this);
    this.notification = undefined;
    this.clearDeferredSharedLink();
    this.companions = null;
    this.recentImages.clear();
    this.historyThumbnails.clear();
    this.promptMemory.clear();
    this.localMedia.clear();
    this.pictureAssets.clear();
    this.resetTask();
    client?.stop();
    this.show({ ...hostView, selfName: '', devices: [], companions: [], manualUnsyncedHosts: [], relay: '', error: '' });
    this.start();
  }
  start() {
    this.clearDeferredSharedLink();
    this.client?.stop();
    this.localCache ??= this.cache;
    this.cache = this.settings.relays.scopeCache(this.localCache);
    const epoch = this.authEpoch;
    const official = {
      getWsUrl: () => relayUrl, createWebSocket: createSocket,
      getToken: async () => {
        if (epoch !== this.authEpoch) return null;
        const token = await this.token();
        return epoch === this.authEpoch ? token : null;
      },
      ...(this.home ? { peerFailurePolicy: 'isolate-peer', backoffOfflineLinkOpen: true } : {}),
      getHello: () => ({ deviceName: 'Cindy HarmonyOS', platform: 'harmonyos', capabilities:[SHARED_TASK_CAPABILITY], app: 'cindy', appVersion: getControllerAppVersion(), remoteControlEnabled: false, busy: false }),
      logger: { debug() {}, info() {}, warn() {}, error() {} }
    };
    const relays = this.settings.relays;
    const client = relays.route ? new RoutedDeviceLinkClient({ ...official, ...relays.connection() },
      { active: () => epoch === this.authEpoch, options: official }) : new DeviceLinkClient(official);
    this.client = client;
    this.homeAccess = new HomeAccess();
    this.homePresence = new Map();
    this.suppressedPeers = new Set();
    this.peerRecovery = new PeerRecoveryScheduler(id => this.restoreHomePeer(client, id));
    if (this.backgrounded) this.peerRecovery.pause();
    client.onPresenceChanged?.(snapshot => {
      if (this.client === client) this.homePresenceChanged(snapshot);
    });
    client.onPeerTransportReset?.(({ deviceId }) => {
      if (this.client === client) this.peerClosed(deviceId, 'transport-timeout');
    });
    client.onConnectionIssue?.(() => { if (this.client === client) this.show({ connectionSignal: true }); });
    this.show({ account: this.session.name, error: '', directoryStatus: 'loading', ...this.readCompanionDisplay() });
    const nameRevision = this.nameRevision;
    this.cache.read(this.key('self-device-name', this.id, '')).then(name => {
      if (name && this.client === client && this.nameRevision === nameRevision) this.show({ selfName: name });
    }).catch(e => { if (this.client === client) this.report(e); });
    const directoryEpoch = this.directoryEpoch || 0;
    this.cache.read(this.key('devices', '', '')).then(rows => {
      if (client !== this.client || directoryEpoch !== (this.directoryEpoch || 0) || !rows) return;
      rows = sortHomeDevices(rows.filter(row => !isMobilePlatform(row.platform)));
      this.show({ devices: rows });
      if (this.taskHome && this.state.relay !== 'online' && !this.state.device && rows.length) {
        return this.cache.read(this.key('home-device', '', '')).then(id => {
          if (client === this.client && !this.state.device && this.state.relay !== 'online' && directoryEpoch === (this.directoryEpoch || 0)) {
            const host = this.homeHost(rows, id);
            if (host) return this.openDevice(host.id, { automatic: true });
          }
        });
      }
    }).catch(e => { if (client === this.client) this.report(e); });
    client.onStatusChange(status => {
      if (this.client !== client) return;
      if (status === 'stopped') this.clearDeferredSharedLink();
      this.connectionEpoch = (this.connectionEpoch || 0) + 1;
      this.version++;
      this.callController?.handleHostDisconnected();
      this.directoryReady = false;
      this.directoryRead = this.directoryFlight = this.accessCheck = undefined;
      this.homeReturn = undefined;
      this.homePresence.clear();
      this.peerRecovery.clear();
      this.cancelDiscovery();
      this.home?.clear(false);
      this.ready = false;
      this.cancelVoice();
      this.cancelTransfer();
      this.discardFailed();
      if(status!=='online' && this.guestTasks.active) { this.guestTasks.lost(); }
      this.show({ relay: status, directoryStatus: 'loading', linked: false, cards: [], running: false, activity: '', paused: false,
        ...(status !== 'online' ? { manualUnsyncedHosts: [] } : {}) });
      if (status === 'online') this.recover().catch(error => {
        if (this.client !== client) return;
        if (this.home && this.state.directoryStatus === 'failed') {
          if (this.state.homeIndex?.length || this.state.companions?.length) {
            this.show({ error: managementText(this.locale, 'connectionNotice.syncFailed') }, 'directory');
          }
          return;
        }
        if (this.state.homeGuide && ['ACCESS_REVOKED', 'REMOTE_DISABLED'].includes(error.code)) return;
        this.report(error);
      });
    });
    client.onSeparateCrossAccountStatus?.(status => {
      if (this.client === client && status === 'online') this.resumeDeferredSharedLink(client);
    });
    client.onFrame(env => {
      if (client !== this.client || !env.src) return;
      if (env.kind === 'link-close') {
        this.peerClosed(env.src, env.payload?.reason);
        return;
      }
      if (env.kind !== 'push') return;
      const { channel, payload } = env.payload || {};
      if (channel === 'maker:remote-resources:changed' && payload?.collectionId === 'plugins') this.management.drawer.invalidatePlugins(env.src);
      this.guestTasks.changed(env.src,channel,payload);
      if(channel===DL_VOICE_CALL_EVENT_CHANNEL)this.callPush?.(env.src,payload);
      this.home?.push(env.src, channel, payload);
      if (env.src !== this.state.device) return;
      if (this.state.task && this.state.linked && payload?.sessionId === this.state.task) this.push(channel, payload);
    });
    if (this.home) {
      this.companions = new Companions(this);
      this.companions.refresh();
      if (this.notification?.chatActorId) this.openNotification().catch(e => this.report(e));
    }
    client.start();
    this.refreshPush();
  }
  peerClosed(id, reason) {
    if (this.guestTasks.active?.peer === id) this.guestTasks.lost();
    const selected = id === this.state.device;
    if (reason === 'transport-timeout' && this.peerRecovery?.getSnapshot(id).phase === 'running' &&
        !this.home?.peers.get(id)?.opened && !(selected && this.state.linked)) return;
    if (selected) this.callController?.handleHostDisconnected();
    this.home?.drop(id);
    if (reason === 'revoked' || reason === 'toggle-off') {
      this.forgetHost(id, reason === 'revoked' ? 'ACCESS_REVOKED' : 'REMOTE_DISABLED').catch(error => this.report(error));
      return;
    }
    if (selected) {
      this.version++;
      this.ready = false;
      this.cancelVoice(); this.cancelTransfer(); this.discardFailed();
      this.show({ linked: false, cards: [], running: false, paused: false, activity: '', live: '',
        error: this.state.task || this.newDraft ? feedbackText('host_disconnected') : '' });
    } else if (this.home) this.show({});
    if (reason === 'transport-timeout') this.requestPeerRecovery(id);
    else this.peerRecovery?.cancel(id);
  }
  requestPeerRecovery(id) {
    if (!this.suppressedPeers?.has(id) && this.available(id) && (this.home ? this.home.includes(id) : id === this.state.device)) {
      this.peerRecovery?.request(id);
    }
  }
  async restoreHomePeer(client, id) {
    const current = () => this.client === client && !this.suppressedPeers?.has(id) && this.available(id) &&
      (this.home ? this.home.includes(id) : id === this.state.device);
    if (!current()) return { retry: false };
    const version = this.version;
    try {
      if (this.home) await this.home.load(id, this.state.unsyncedHosts?.includes(id));
      if (current() && this.version === version && this.state.device === id) {
        if (!this.state.linked) await this.connectDevice(id, version);
        this.guard(version);
        if (this.state.task && !this.ready) await this.attachTask(version);
        else if (this.newDraft && !this.state.agent) await this.configureNew();
      }
      if (current() && (this.state.unsyncedHosts?.includes(id) || this.state.manualUnsyncedHosts?.includes(id))) {
        this.show({
          unsyncedHosts: (this.state.unsyncedHosts || []).filter(host => host !== id),
          manualUnsyncedHosts: (this.state.manualUnsyncedHosts || []).filter(host => host !== id),
        });
      }
      return { retry: false };
    } catch (error) {
      if (!current()) return { retry: false };
      const transient = isTransientRemoteError(error);
      const errorText = (error?.code ? '[' + error.code + '] ' : '') + (error?.message || String(error || ''));
      const manual = !transient && !isOptimisticConnectionError(errorText);
      if (this.home) {
        const nextUnsynced = this.state.unsyncedHosts?.includes(id) ? this.state.unsyncedHosts : [...(this.state.unsyncedHosts || []), id];
        const nextManual = manual && !this.state.manualUnsyncedHosts?.includes(id)
          ? [...(this.state.manualUnsyncedHosts || []), id]
          : (this.state.manualUnsyncedHosts || []);
        if (nextUnsynced !== this.state.unsyncedHosts || nextManual !== this.state.manualUnsyncedHosts) {
          this.show({ unsyncedHosts: nextUnsynced, manualUnsyncedHosts: nextManual });
        }
      }
      return { retry: transient };
    }
  }
  homePresenceChanged(snapshot) {
    const id = snapshot.deviceId;
    if (!id || id === this.id || isScopedPeer(id) || isMobilePlatform(snapshot.platform)) return;
    const device = this.state.devices.find(row => row.id === id);
    const online = snapshot.online === true && snapshot.remoteControlEnabled !== false;
    this.directoryFlight?.presence.set(id, snapshot);
    const known = this.homeAccess.computers.get(id);
    const wasDisabled = known?.remoteControlEnabled === false;
    const changed = this.homeAccess.presence(snapshot);
    if (!device) {
      if (changed && !online && this.state.homeGuide) this.show({ homeGuide: this.homeAccess.guide(this.locale) });
      if (wasDisabled && online && snapshot.remoteControlEnabled === true && !this.homeAccess.revoked.has(id)) {
        this.suppressedPeers?.delete(id);
      }
      if (this.home && !known && snapshot.online && snapshot.remoteControlEnabled === false && !this.suppressedPeers.has(id)) {
        if (this.homePresence.get(id) !== false) {
          this.homePresence.set(id, false);
          this.discoverHomePeer(id);
        }
      } else if (!online) {
        this.homePresence.delete(id);
        this.discovery?.ids.delete(id);
      } else if (this.home && snapshot.remoteControlEnabled === true && !this.suppressedPeers.has(id) && !this.homePresence.get(id)) {
        this.homePresence.set(id, true);
        this.discoverHomePeer(id);
      }
      return;
    }
    const previous = this.homePresence.get(id);
    const offline = !online;
    if (previous === online && Boolean(device.offline) === offline) {
      if (changed && this.state.homeGuide) this.show({ homeGuide: this.homeAccess.guide(this.locale) });
      return;
    }
    this.homePresence.set(id, online);
    if (!this.home || !this.directoryReady) { this.show({ connectionSignal: true }); return; }
    if (!online) {
      this.peerRecovery.cancel(id);
      if (this.home.peers.has(id) || id === this.state.device && this.state.linked) this.peerClosed(id, 'offline');
    }
    if (Boolean(device.offline) !== offline) {
      this.show({ devices: sortHomeDevices(this.state.devices.map(row => row.id === id ? { ...row, offline } : row)) });
      if (!online) this.home.refreshRemoteWorkersForLeadDevice(id);
    } else this.show({ connectionSignal: true });
    if (online && !this.home.peers.get(id)?.loaded) this.requestPeerRecovery(id);
  }
  cancelDiscovery() {
    if (this.discovery) clearTimeout(this.discovery.timer);
    this.discovery = undefined;
  }
  discoverHomePeer(id) {
    if (this.backgrounded || this.state.relay !== 'online') return;
    if (this.discovery) { this.discovery.ids.add(id); return; }
    const batch = this.discovery = { ids: new Set([id]) };
    batch.timer = setTimeout(async () => {
      let pending = [];
      try {
        if (this.directoryFlight) await this.directoryFlight.promise;
        if (this.discovery !== batch) return;
        pending = [...batch.ids];
        batch.ids.clear();
        const needsDirectory = pending.some(host => this.homePresence.get(host) === false
          ? !this.homeAccess.computers.has(host) : !this.available(host));
        if (needsDirectory) await this.devices(false);
        if (this.discovery !== batch) return;
        for (const host of pending) if (!this.home.peers.get(host)?.loaded) this.requestPeerRecovery(host);
      } catch (error) {
        if (this.discovery === batch) {
          for (const host of pending) if (!this.available(host)) this.homePresence.delete(host);
          this.report(error);
        }
      } finally {
        if (this.discovery === batch) {
          this.discovery = undefined;
          for (const host of batch.ids) if (!this.available(host)) this.discoverHomePeer(host);
          else if (!this.home.peers.get(host)?.loaded) this.requestPeerRecovery(host);
        }
      }
    }, 200);
  }
  report(error) { this.show({ error: error.message || feedbackText('network_retry') }); }
  key(name, host = this.state.device, task = this.state.task) {
    return [this.session.id, host, task, name];
  }
  guard(version) {
    if (version !== this.version || !this.session) throw new Error('任务连接已变更');
  }
  async forgetHost(host, reason = '') {
    const directoryUpdate = reason === 'directory';
    if (!this.session) return;
    const owner = this.session.id;
    this.peerRecovery?.cancel(host);
    if (!directoryUpdate) {
      this.suppressedPeers?.add(host);
      this.homePresence?.delete(host);
      if (this.home) this.homeAccess.deny(host, reason);
      this.directoryRead?.add(host);
    }
    const lostScope = this.home?.scope === host;
    this.home?.drop(host, true);
    if (this.state.device === host) {
      this.version++;
      this.cancelDraftTimer();
      const wasViewingTask = !!this.state.task || !!this.newDraft;
      this.resetTask();
      this.show({ ...hostView, error: this.home && !wasViewingTask ? '' : '电脑远程访问权限已关闭' }, 'access');
    }
    const devices = this.state.devices.filter(d => d.id !== host);
    this.show({ devices });
    this.companions?.forgetHost(host);
    await Promise.all([this.cache.forget(owner, host), this.cache.write([owner, '', '', 'devices'], devices)]);
    if (lostScope && !directoryUpdate && this.session?.id === owner && this.directoryReady) await this.home.sync();
  }
  checkHomeAccess(revokedIds) {
    if (this.accessCheck) return this.accessCheck.promise;
    const check = this.accessCheck = {};
    const current = () => this.accessCheck === check;
    const guide = this.state.homeGuide;
    const targets = revokedIds ?? (guide?.reason === 'accessRevoked' ? guide.devices.map(row => row.deviceId) : undefined);
    const operation = targets ? this.homeAccess.retry(this, targets, current) : this.devices();
    check.promise = operation.catch(() => {
      if (current()) throw feedbackError('network_retry');
    }).finally(() => { if (current()) this.accessCheck = undefined; });
    return check.promise;
  }
  async devices(syncHome = true) {
    const client = this.client;
    this.directoryReads = (this.directoryReads || 0) + 1;
    if (syncHome) this.suppressedPeers?.clear();
    let flight = this.directoryFlight;
    if (!flight || flight.client !== client) {
      flight = this.directoryFlight = { client, presence: new Map() };
      flight.promise = this.readDirectory(flight).catch(error => {
        if (this.directoryFlight === flight && !this.directoryReady) this.show({ directoryStatus: 'failed' });
        throw error;
      });
    }
    try {
      if (await flight.promise === false || this.client !== client) return false;
    } finally {
      if (this.directoryFlight === flight) this.directoryRead = this.directoryFlight = undefined;
    }
    if (syncHome) await this.home?.sync(true);
  }
  async readDirectory({ client, presence }) {
    const revoked = this.directoryRead = new Set();
    const nameRevision = this.nameRevision;
    const current = () => client === this.client && this.directoryRead === revoked;
    let result;
    const relays = this.settings.relays;
    const custom = !!relays.route;
    try {
      if (custom) result = await relays.directory();
      else {
        const token = await this.token();
        try { result = await request(directoryUrl, null, token); }
        catch (error) {
          if (error.httpStatus !== 401 || !current()) throw error;
          if (this.access === token) this.expires = 0;
          result = await request(directoryUrl, null, await this.token());
        }
      }
    } catch (error) {
      if (!current()) return false;
      if (!custom && this.session && [401,403].includes(error.httpStatus)) {
        const account = this.session.id;
        const host = this.state.device;
        this.directoryEpoch = (this.directoryEpoch || 0) + 1;
        this.version++;
        this.directoryReady = false;
        if (host && !this.home && this.state.linked) client.closeLink(host, 'user');
        this.cancelDraftTimer();
        this.resetTask();
        this.homeAccess = new HomeAccess();
        this.show({ ...hostView, devices: [], directoryStatus: 'failed', error: '当前账号无法访问设备目录' }, 'directory');
        await this.cache.forget(account);
      }
      throw error;
    }
    if (!current()) return false;
    this.directoryEpoch = (this.directoryEpoch || 0) + 1;
    const key = this.key('devices', '', '');
    const known = await this.cache.read(key) || [];
    if (!current()) return false;
    const self = result.devices.find(d => d.deviceId === this.id);
    if (self?.name && this.nameRevision === nameRevision && !this.renamingSelf) {
      await this.publishSelfName(self.name);
      if (!current()) return false;
    }
    const roster = result.devices.map(d => {
      const fresh = presence.get(d.deviceId);
      return { ...d, name: d.name || '', isSelf: !!d.isSelf || d.deviceId === this.id, online: !!(fresh?.online ?? d.online),
        busy: !!d.busy, lastSeenAt: d.lastSeenAt ?? null, platform: d.platform ?? null,
        remoteControlEnabled: !!d.remoteControlEnabled && !(fresh?.online && fresh.remoteControlEnabled === false) };
    });
    const computers = toDeviceListItems(roster, Date.now(), revoked);
    const unnamed = managementText(this.locale, 'unnamed') || 'Unnamed Computer';
    const nameSources = computers.map(item => ({ deviceId: item.device.deviceId, name: item.device.name }));
    const listed = computers
      .filter(({ device: d }) => d.remoteControlEnabled && (d.online || known.some(old => old.id === d.deviceId)))
      .map(({ device: d }) => ({
        id: d.deviceId,
        title: d.name,
        displayName: deviceDisplayName(d.deviceId, d.name, unnamed, nameSources),
        platform: d.platform,
        appVersion: d.appVersion || '',
        offline: !d.online,
      }));
    for (const d of known) {
      if (!listed.some(row => row.id === d.id)) {
        await this.forgetHost(d.id, 'directory');
        if (!current()) return false;
      }
    }
    if (this.home) this.homeAccess.replace(computers, revoked, this.suppressedPeers);
    const devices = listed.filter(d => !revoked.has(d.id) && !this.suppressedPeers?.has(d.id) && !this.homeAccess.revoked.has(d.id));
    this.directoryReady = true;
    this.show({ devices, directoryStatus: 'ready',
      ...(['directory', 'access'].includes(this.errorSource) ? { error: '' } : {}) });
    await this.cache.write(key, devices);
    return current();
  }
  async invoke(channel, args, version) {
    this.guard(version);
    const host = this.state.device;
    try {
      return await this.requestHost(this.client, host, channel, args, () => this.guard(version));
    } catch (error) {
      if (version === this.version && ['ACCESS_REVOKED','REMOTE_DISABLED'].includes(error.code)) await this.forgetHost(host, error.code);
      throw error;
    }
  }
  async requestHost(client, host, channel, args, guard, timeoutMs) {
    guard();
    const timeout = timeoutMs ?? ((['maker:fork','maker:regenerate-title','maker:goal:set','maker:goal:resume','maker:session:enable-orca','maker:session:disable-orca','maker:worker:create'].includes(channel) || channel.startsWith('maker:rewind:')) ? resolveRemoteInvokeTimeoutMs(channel, args, 'mobile') : undefined);
    const response = await client.invoke(host, { channel, args }, timeout, { beforeDispatch: guard });
    guard();
    if (!response.ok) {
      const inner = /^\[(INVALID_PARAMS|NOT_FOUND|PERMISSION_DENIED|ACCESS_REVOKED|FORBIDDEN|PRECONDITION_FAILED|CHANNEL_NOT_ALLOWED|DEVICE_LINK_CHANNEL_NOT_ALLOWED|UNSUPPORTED_CAPABILITY|NOT_SUPPORTED|SESSION_RUNNING|REWIND_TARGET_NOT_LATEST|EDIT_NOT_LAST_MESSAGE|NO_PRIOR_ASSISTANT|MODEL_VISIBILITY_NOT_READY|MODEL_SELECTION_UNAVAILABLE)\](?:\s+(.*))?/.exec(response.error.message || '');
      const code = response.error.code === 'IPC_ERROR' && inner ? inner[1] : response.error.code;
      const detail = (response.error.code === 'IPC_ERROR' && inner ? inner[2] || '' : response.error.message || '').trim();
      const error = new Error('电脑请求失败（' + code + '）');
      error.code = code;
      if (detail) error.remoteDetail = detail;
      if (channel === 'maker:input:move' && code === 'PRECONDITION_FAILED' && isQueueMoveAnchorStaleError(response.error.message)) {
        error.queueMoveAnchorStale = true;
      }
      throw error;
    }
    return response.result;
  }
  async recover() {
    const version = this.version;
    const client = this.client;
    const connectionEpoch = this.connectionEpoch;
    const invitationRevision = this.state.invitationRevision || 0;
    const openedGuest = () => (this.state.invitationRevision || 0) !== invitationRevision || !!this.guestTarget;
    let routeError;
    let directoryAttempted = false;
    if (this.notification && !this.notification.chatActorId) {
      const directoryReads = this.directoryReads || 0;
      const wasDirectoryReady = this.directoryReady;
      try {
        await this.openNotification();
      } catch (error) {
        routeError = error;
      }
      if (this.client !== client || this.connectionEpoch !== connectionEpoch) return;
      directoryAttempted = (this.directoryReads || 0) !== directoryReads || (!wasDirectoryReady && this.directoryReady);
      if (directoryAttempted && !this.deferredSharedLink) {
        if (routeError) throw routeError;
        return;
      }
    }
    if (!directoryAttempted && await this.devices(false) === false) return;
    const { device, task } = this.state;
    const retryIds = [...this.homeAccess.revoked.keys()].filter(id => this.homeAccess.computers.get(id)?.online);
    const syncing = this.home?.sync(true);
    if (this.home && retryIds.length) this.checkHomeAccess(retryIds).catch(() => {});
    const throwRouteError = () => {
      if (routeError && this.client === client && this.connectionEpoch === connectionEpoch) throw routeError;
    };
    if (version !== this.version) {
      await syncing;
      throwRouteError();
      return;
    }
    if (this.taskHome && !device) {
      if (openedGuest()) {
        await syncing;
        throwRouteError();
        return;
      }
      const preferred = await this.cache.read(this.key('home-device', '', ''));
      if (version !== this.version || this.state.device || openedGuest()) {
        await syncing;
        throwRouteError();
        return;
      }
      const next = this.homeHost(this.state.devices, preferred);
      if (next) await this.openDevice(next.id, { automatic: true });
      await syncing;
      throwRouteError();
      return;
    }
    if (!device || !this.available(device)) {
      await syncing;
      throwRouteError();
      return;
    }
    await this.connectDevice(device, version);
    if (version === this.version && task) await this.attachTask(version);
    else if (version === this.version && this.newDraft && !this.state.agent) await this.configureNew();
    throwRouteError();
  }
  homeHost(devices, preferred) {
    return devices.find(host => host.id === preferred) || (devices.length === 1 ? devices[0] : undefined);
  }
  available(id) {
    return this.state.relay === 'online' && this.state.devices.some(d => d.id === id && !d.offline);
  }
  async connectDevice(id, version) {
    if (this.home) {
      await this.home.load(id);
      this.guard(version);
      const tasks = (this.state.homeIndex || []).filter(row => row.host === id);
      this.show({ tasks, linked: true, error: '' });
      return;
    }
    try {
      const accepted = await openControllerLink(this.client, id);
      this.guard(version);
      this.peerHistory = accepted?.capabilities?.includes(DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1);
    } catch (error) {
      if (version === this.version && ['ACCESS_REVOKED','REMOTE_DISABLED'].includes(error.code)) await this.forgetHost(id, error.code);
      throw error;
    }
    this.guard(version);
    await this.listTasks(version, this.limit || 40);
    this.guard(version);
    this.show({ linked: true, error: '' });
  }
  async listTasks(version, limit) {
    const rows = await this.invoke('local-db:sessions:list', [limit, 'all'], version);
    const tasks = rows.filter(row => row?.id && row.status !== 'deleted' && !row.hiddenAt && isHomeTaskListSession(row) && row.source !== 'side-chat' && !(row.source === 'bot' && !isTeammateTask(row)) && (CINDY_MAKE_ENABLED || !isCindyMakeSource(row.source))).map(row => homeTask(row));
    this.limit = limit;
    this.show({ tasks, moreTasks: rows.length >= limit && limit < 1000 });
    await this.cache.write(this.key('tasks-v2', this.state.device, ''), tasks);
  }
  async more() {
    if (!this.home && this.state.moreTasks && this.state.linked) await this.listTasks(this.version, Math.min(1000, this.limit + 40));
  }
  async openDevice(id, { automatic = false } = {}) {
    if (!this.state.devices.some(d => d.id === id)) throw new Error('电脑不在当前账号的设备列表');
    if (!automatic) {
      this.navigationEpoch++;
      this.clearDeferredSharedLink();
    }
    const version = ++this.version;
    this.limit = 40;
    this.resetTask();
    this.show({ ...hostView, device: id, error: '' });
    if (this.taskHome) await this.cache.write(this.key('home-device', '', ''), id);
    this.guard(version);
    if (this.home && this.directoryReady) this.home.sync();
    if (this.available(id)) return this.connectDevice(id, version);
    const [tasks, drafts] = await Promise.all([this.cache.read(this.key('tasks-v2')), this.home && this.cache.draftTasks?.(this.session.id, id)]);
    if (version === this.version) this.show({ tasks: (tasks || []).map(row => drafts ? { ...row, localDraft: drafts.has(row.id) } : row) });
  }
  async reconnect() {
    if (this.state.relay !== 'online') throw feedbackError('network_offline');
    this.suppressedPeers?.clear();
    await this.recover();
  }
  async beginCompanionCall() {
    const buddy=this.state.taskCompanion, client=this.client, owner=this.session?.id, version=this.version;
    const deviceId=this.state.device, sessionId=this.state.task;
    if(!buddy?.id || !deviceId || !sessionId || !this.ready || !this.state.linked || isSharedTaskPeer(deviceId) || this.recording || this.callController || this.backgrounded)
      throw feedbackError('action_unavailable');
    const controller=new MobileVoiceCallController({
      deviceId, botId:buddy.id, sessionId, locale:this.locale, createCallId:()=>util.generateRandomUUID(true),
      isAudioSupported:()=>!!this.native?.callAudio,
      requestMicPermission:async()=>{
        if(this.backgrounded){if(this.callController===controller)void controller.pauseForBackground();return 'dismissed';}
        if(this.callController!==controller)return 'dismissed';
        const permission=await this.native.callPermission(this.context);
        if(this.backgrounded){if(this.callController===controller)void controller.pauseForBackground();return 'dismissed';}
        if(this.callController!==controller)return 'dismissed';
        return permission;
      },
      startAudio:options=>this.native.callAudio({...options,canStart:()=>!this.backgrounded && this.callController===controller && options.canStart()}),
      shouldPlayCue:()=>!this.backgrounded && this.callController===controller, shouldEmitLevel:()=>false,
      invoke:async(peer,channel,args,opts)=>{
        const guard=()=>{
          if(this.client!==client || this.session?.id!==owner || peer!==deviceId ||
            (args[0]?.op!=='end' && (this.backgrounded || this.callController!==controller || this.version!==version || this.state.task!==sessionId)))throw feedbackError('host_disconnected');
          opts?.preSend?.();
        };
        guard();const result=await client.invoke(peer,{channel,args},undefined,{beforeDispatch:guard,noResultCache:opts?.noResultCache===true});
        if(!result.ok)throw new Error(result.error?.code || 'CONNECTION');return result.result;
      },subscribePush:fn=>{this.callPush=fn;return ()=>{if(this.callPush===fn)this.callPush=undefined;};}
    });
    this.callController=controller;
    const publish=()=>{if(controller===this.callController){const {phase,muted,error,transcript,callRecord,modelName,voice}=controller.getSnapshot();const turns=Array.isArray(callRecord?.turns)?callRecord.turns.map(t=>({id:String(t.id||''),role:t.role==='user'?'user':'assistant',text:String(t.text||''),at:Number(t.at)||0,failed:t.failed===true})):[];this.show({callPhase:phase,callMuted:muted,callError:error,callText:transcript,callTurns:turns,callModelName:modelName||'',callVoice:voice||''});}};
    this.callSubscription=controller.subscribe(publish);
    try {await controller.start();} catch(e){await this.endCompanionCall();throw e;}
  }
  async endCompanionCall() {
    const active=this.callController;
    if(!active)return;
    this.callSubscription?.();this.callSubscription=undefined;this.callController=undefined;
    this.show({callPhase:'',callMuted:false,callText:'',callError:'',callTurns:[],callModelName:'',callVoice:''});
    await active.end();
  }
  muteCompanionCall() {return this.callController?.toggleMute();}
  resetTask() {
    this.taskStop.reset();
    this.deciding = new Map();
    this.queueChanges = new Set(); this.queueSource = undefined; this.hiddenError = undefined;
    this.taskWatch = undefined;
    this.endCompanionCall().catch(()=>{});
    this.queuedItems = []; this.queuePaused = false; this.queueEpoch = 0; this.slashCommands = []; this.paletteCache = undefined;
    this.cardMemory = undefined;
    this.taskRow = undefined;
    this.switchIntent = null;
    this.modelQuery = undefined;
    this.modelOptions = undefined;
    this.pickerSnapshot = undefined;
    this.pickerContext = undefined;
    this.pickerProviders = undefined;
    this.modelVisibilityOverrides = undefined;
    this.legacyPlan = undefined;
    this.preferenceList = undefined;
    this.accountProvider = undefined;
    this.textStream = new TaskTextStream();
    this.timeline?.dispose();
    this.timeline = undefined;
    this.suggestion?.cancel();
    this.suggestion = undefined;
    this.metrics = undefined;
    this.turnStart = undefined;
    this.editing = null;
    this.companion = null;
    this.botSession = false;
    this.newDraft = null;
    this.newPermissionRequest = null;
    this.historyOrigin = undefined;
    this.localMedia.clear();
    for (const asset of this.pictureAssets.values()) asset.dispose().catch(() => {});
    this.pictureAssets.clear();
    this.recentImages.clear();
    this.historyThumbnails.clear();
    this.thumbnailQueue = Promise.resolve();
    this.cancelTransfer();
    this.cancelVoice();
    this.recording = null;
    this.uploadBatch = null;
    this.createWait?.resolve?.(false);
    this.createWait = null;
    this.uploadTickets = new Map();
    clearTimeout(this.timer);
    this.timer = null;
    this.historyFlight = null;
    this.pending = null;
    this.edits = new Map();
    this.choiceRevision = new Map();
    this.requests = [];
    this.pendingQuestionsKnown = false;
    this.questionCards = undefined;
    this.questionOrigin = undefined;
    this.runtimeTick = 0;
    this.cardTick = 0;
    this.preferenceList = null;
    this.ready = false;
    this.hydrated = false;
    this.cachedCount = 0;
  }
  async openTask(id) {
    if (!this.state.tasks.some(r => r.id === id) && !this.home?.canOpenRow(this.state.device, id)) {
      throw new Error('请选择当前电脑上的任务');
    }
    await this.enterTask(id);
  }
  async refreshCompanions() {
    const reads = [...this.home.peers.values()].flatMap(peer => [peer.bots?.refresh(), peer.groups?.refresh()]);
    await Promise.all([this.companions?.refresh(), ...reads]);
  }
  loadCompanionCall(key, visible = true) { return this.companions?.loadCall(key, visible); }
  async companionAvatar(row, visible, cachedOnly) { return await this.companions?.avatars.load(row, visible, cachedOnly) || ''; }
  createHomeCompanion(host, kind, name, members, portrait, requestId) { return this.companions.createOn(host, kind, name, members, portrait, requestId); }
  seenCompanionMessage(id, key, thread) { this.companions?.seenMessage(id, key, thread); }
  async openCompanion(key, fromRoom) {
    const roster = this.companions;
    const lookup = () => roster.rows().find(row => row.key === key);
    const row = lookup();
    if (!row) throw new Error('伙伴已不可访问');
    if (!fromRoom) {
      this.navigationEpoch++;
      this.clearDeferredSharedLink();
    }
    if (row.group || row.actor) return roster.openRoom(row);
    if (!this.available(row.host)) throw new Error('请等待伙伴的电脑上线');
    const navigation = this.navigationEpoch;
    const current = () => this.companions === roster && this.navigationEpoch === navigation &&
      (!fromRoom || roster.canResumeDirectRoom(fromRoom));
    let id;
    try {
      if (this.state.device !== row.host || !this.state.linked) await this.openDevice(row.host, { automatic: true });
      if (!current()) return;
      const v = this.version;
      if (this.state.device !== row.host || !lookup()) throw new Error('伙伴名单已变更');
      id = await resolveCompanion((ch, args) => this.invoke(ch, args, v), row.id, this.locale);
      if (!current()) return;
      if (fromRoom) {
        const latest = lookup();
        if (!latest || latest.actor) return;
      }
      this.guard(v);
    } catch (error) {
      if (!current()) return;
      throw error;
    }
    await this.enterTask(id, row);
  }
  async retryGroupProfile() {
    const roster = this.companions;
    if (!roster?.open?.group) return;
    if (roster.open.host) await roster.readRoom();
    else await roster.refresh();
  }
  messageLink(task, id) {
    const row = this.visibleMessages?.find(m => m.id === id && m.actions);
    if (this.state.task !== task || !row?.clientId) return '';
    const link = buildTaskDeepLink(task, this.state.device);
    return link + (link.includes('?') ? '&' : '?') + 'message=' + encodeURIComponent(row.clientId);
  }
  currentEditRow(id) {
    return this.visibleMessages?.find(row => row.id === id && row.editPlacement);
  }
  async beginMessageEdit(task, id) {
    const row = this.currentEditRow(id);
    if (!this.ready || this.state.task !== task || !row) throw new Error('只能编辑当前任务最后一条可编辑的用户消息');
    if (this.editing?.id === id) return;
    if (this.sending || this.pending || this.state.queuedInputs) throw new Error('请先处理排队或待确认的消息');
    if (this.recording || this.transfer || this.state.pickingFiles || this.state.failedFile) throw new Error('请先完成录音或处理附件传输');
    const editing = { id, clientId: row.clientId, draft: this.state.draft, attachments: this.state.attachments,
      metadata: row.editSource.metadata, version: this.version, previewSequence: 0 };
    this.editing = editing;
    this.show({ editingMessage: id, editFileCount: 0, draft: row.editSource.text ?? row.messageText ?? row.title, attachments: editAttachments(row), error: '' });
    if (!this.state.running && !this.state.live) this.previewMessageEdit(editing);
  }
  previewMessageEdit(editing) {
    const sequence = ++editing.previewSequence;
    this.invoke('maker:rewind:preview', [this.state.task, editing.clientId], editing.version).then(preview => {
      if (this.editing === editing && editing.previewSequence === sequence && !this.state.editSubmitting &&
          preview?.canRewind && !preview.conversationOnly) {
        this.show({ editFileCount: preview.filesChanged?.length || 0 });
      }
    }).catch(() => {});
  }
  restoreEditStash() {
    const editing = this.editing;
    if (!editing) return;
    this.editing = null;
    this.cancelVoice();
    this.cancelTransfer();
    if (this.uploadBatch) this.discardFailed();
    this.show({ editingMessage: '', editFileCount: 0, draft: editing.draft, attachments: editing.attachments });
  }
  cancelMessageEdit() {
    if (!this.state.editSubmitting) this.restoreEditStash();
  }
  async submitMessageEdit(editing, text) {
    const { task } = this.state, version = editing.version;
    const guard = () => {
      this.guard(version);
      if (this.editing !== editing || !this.currentEditRow(editing.id) || !this.state.linked || this.state.queuedInputs) {
        throw new Error('消息或队列已变更，请检查任务后重试');
      }
    };
    guard();
    if (this.pending || this.state.editSubmitting || (!text.trim() && !this.state.attachments.length)) return;
    const outboxKey = this.key('outbox');
    const candidate = { id: util.generateRandomUUID(true), editTarget: editing.clientId, text, metadata: editing.metadata,
      attachments: this.state.attachments.slice(), retrySafe: this.deliverySupported, awaitingRewind: true };
    const opts = { requireLatestUser: true, ...(this.state.editFileCount > 0 ? {} : { allowFileRestore: false }) };
    let commitAttempted = false;
    this.show({ editSubmitting: true });
    try {
      await this.flushDraft();
      await this.sendSession(task, version);
      await this.reconcile(version);
      guard();
      this.pending = candidate;
      await this.cache.write(outboxKey, candidate);
      guard();
      let updated;
      for (let attempt = 0; ; attempt++) {
        guard();
        try {
          commitAttempted = true;
          updated = await this.invoke('maker:rewind:commit', [task, editing.clientId, opts], version);
          break;
        } catch (error) {
          if (error.code !== 'SESSION_RUNNING' || attempt >= 20) throw error;
          guard();
          if (attempt === 0) await this.invoke('maker:input:stop', [task, { keepQueue: true, pauseQueue: true }], version);
          await new Promise(resolve => setTimeout(resolve, 750));
        }
      }
      this.guard(version);
      if (updated?.id !== task) throw new Error('无法确认电脑的回退结果');
      const replacement = { ...candidate, awaitingRewind: false };
      await this.cache.write(outboxKey, replacement);
      this.guard(version);
      this.pending = replacement;
      this.restoreEditStash();
      this.show({ delivery: feedbackText('edit_sending'), pendingLabel: text });
      this.validateSendSession(task, updated);
      await this.enqueuePending(task, version, updated, replacement);
    } catch (error) {
      if (version === this.version && this.pending === candidate) {
        if (!commitAttempted || ['SESSION_RUNNING', 'EDIT_NOT_LAST_MESSAGE', 'REWIND_TARGET_NOT_LATEST', 'NO_PRIOR_ASSISTANT',
          'CHANNEL_NOT_ALLOWED', 'PERMISSION_DENIED', 'FORBIDDEN'].includes(error.code)) {
          await this.cache.write(outboxKey, null);
          this.guard(version);
          this.pending = null;
        } else {
          this.restoreEditStash();
          this.show({ editRecoverable: true, delivery: feedbackText('edit_unconfirmed'), pendingLabel: text });
        }
      }
      throw error;
    } finally {
      if (version === this.version) {
        if (this.pending?.editTarget && !this.pending.awaitingRewind && this.state.delivery) {
          this.reconcile(version).catch(() => {});
        }
        this.show({ editSubmitting: false });
        this.scheduleHistory();
      }
    }
  }
  async recoverMessageEdit() {
    const pending = this.pending, version = this.version;
    if (!pending?.awaitingRewind || this.state.editSubmitting) return;
    await this.history(version, false, true);
    this.guard(version);
    const row = this.visibleMessages?.find(item => item.clientId === pending.editTarget && item.editPlacement);
    if (row && !this.state.queuedInputs) {
      this.pending = null;
      try { await this.beginMessageEdit(this.state.task, row.id); }
      catch (err) { this.pending = pending; throw err; }
      this.guard(version);
      if (this.editing?.id !== row.id) {
        this.pending = pending;
        throw new Error('消息或队列已变更，请重新取回内容');
      }
      this.editing.metadata = pending.metadata;
      this.show({ draft: pending.text, attachments: pending.attachments });
    } else {
      const draft = this.state.draft;
      const text = pending.text;
      if (text && draft !== text && !draft.startsWith(text + '\n\n')) this.editDraft([text, draft].filter(Boolean).join('\n\n'));
      const ids = new Set(this.state.attachments.map(file => file.id));
      await this.setAttachments([...this.state.attachments, ...pending.attachments.filter(file => !ids.has(file.id))]);
      await this.flushDraft();
    }
    this.guard(version);
    await this.cache.write(this.key('outbox'), null);
    this.guard(version);
    this.pending = null;
    this.show({ editRecoverable: false, delivery: '', pendingLabel: '', retryable: false });
  }
  async forkMessage(task, id) {
    const pending = this.forkRequest;
    if (pending?.version === this.version) {
      if (pending.task === task && pending.id === id) return pending.promise;
      throw new Error('正在创建分叉任务');
    }
    const request = { version: this.version, task, id, promise: this.openFork(task, id) };
    this.forkRequest = request;
    try { await request.promise; }
    finally { if (this.forkRequest === request) this.forkRequest = null; }
  }
  async openFork(task, id) {
    const row = this.visibleMessages?.find(m => m.id === id && m.forkable);
    if (task !== this.state.task || !row || !this.state.linked || this.companion) throw new Error('消息当前无法分叉');
    if (this.recording || this.transfer) throw new Error('请先完成录音或附件传输');
    const version = this.version, device = this.state.device;
    await this.flushDraft();
    this.guard(version);
    const fork = await this.invoke('maker:fork', [task, row.clientId], version);
    this.guard(version);
    if (!fork?.id || fork.id === task || (fork.parentSessionId && fork.parentSessionId !== task) ||
      (fork.forkedAtMessageId && fork.forkedAtMessageId !== row.clientId)) throw new Error('电脑返回的分叉任务不匹配');
    this.home?.metadata(device, fork.id, fork);
    this.show({ tasks: [homeTask(fork), ...this.state.tasks.filter(t => t.id !== fork.id)] });
    await this.flushDraft();
    this.guard(version);
    await this.invoke('device-link:unsubscribe', [{ topics: ['session:' + task] }], version);
    this.guard(version);
    const openedVersion = this.version + 1;
    await this.enterTask(fork.id);
    if (this.version === openedVersion && this.state.task === fork.id && this.state.device === device && row.role === 'user' && !this.state.draft) {
      this.editDraft(row.messageText ?? row.title);
      await this.flushDraft();
    }
  }
  roomMentionIds(text, tracked) {
    if (!/[@＠]/.test(text)) return [];
    const group = this.state.cloudProfile;
    const input = { members: roomMentionRoster(group), tracked,
      allLabels: [managementText(this.locale, 'mentions.all')], allBotLabels: [managementText(this.locale, 'mentions.allBots'), 'bots'] };
    const [name] = ambiguousBotGroupMentionLabels(text, input);
    if (name) throw new Error(managementText(this.locale, 'mentions.ambiguous', { name }));
    const resolved = resolveBotGroupMentions(text, input);
    const ids = new Set(resolved.botIds);
    if (resolved.all) ids.add('@all');
    if (resolved.allBots) ids.add('@bots');
    return [...ids];
  }
  roomEditedMentions(previous, text, tracked, editStart, editEnd) {
    if (!tracked.length) return tracked;
    return retainBotGroupTrackedMentions(previous, text, { tracked, members: [], allLabels: [], editStart, editEnd });
  }
  saveRoomDraft(key, thread, draft) {
    const room = this.companions?.open;
    if (!room || room.key !== key || (room.thread || '') !== thread) return;
    room.draft = draft;
    if (this.state.cloudPending && !this.state.cloudPending.signature) this.state.cloudPending = draft;
  }
  groupSettings(key) {
    const c = this.companions;
    return c?.open?.group && !c.open.thread && c.open.key === key ? new GroupManagement(c, c.open) : undefined;
  }
  groupChoices(member) { const c=this.companions; return c?.open ? c.actions.groupChoices(c.open,member) : []; }
  groupInvitation() { const c=this.companions; return c.actions.invitation(c.open); }
  revokeGroupInvitation() { const c=this.companions; return c.actions.revokeInvitation(c.open); }
  pickGroupAvatar() { const c=this.companions; return c.actions.pickGroupAvatar(c.open); }
  groupInvitees() { const c=this.companions; return c.actions.inviteCandidates(c.open); }
  manageGroup(action, member, value) { const c=this.companions; return c.actions.manage(c.open,action,member,value); }
  roomTopics() {
    const room=this.companions?.open;
    return room?.group && !room.host && !room.thread ? [...room.messages.values()].filter(m=>m.interactive && m.replyCount > 0)
      .sort((a,b)=>(b.seq || 0)-(a.seq || 0) || String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).map(m=>({id:m.id,title:m.title || m.author, count:m.replyCount})) : [];
  }
  openRoomThread(id) { this.navigationEpoch++; return this.companions.thread(id); }
  closeRoomThread() { this.navigationEpoch++; return this.companions?.leaveThread(); }
  sendRoom(text, mentions, files, quote) { const c = this.companions; return c.actions.send(c.open, text, mentions, files, quote); }
  pickRoomFiles(kind, files, added) { const c = this.companions; return c.actions.pick(c.open, kind, files, added); }
  reactToRoomMessage(id, emoji, present) { const c = this.companions; return c.actions.react(c.open, id, emoji, present); }
  roomFile(id, file) { const c = this.companions; return c.actions.media(c.open, id, file); }
  roomThumbnail(id, file, visible, refresh = false) { const c = this.companions; return c.actions.thumbnail(c.open, id, file, visible, refresh); }
  roomTargets() { const c = this.companions; return c.actions.targets(c.open); }
  moveRoom(target, retry) { const c = this.companions; return c.actions.takeOver(c.open, target, retry); }
  closeCloudCompanion() { this.navigationEpoch++; this.companions?.close(); }
  cloudHistory(older) { return this.companions?.readRoom(older); }
  async enterTask(id, companion) {
    this.navigationEpoch++;
    this.clearDeferredSharedLink();
    if (this.companions?.open) this.companions.close();
    const version = ++this.version;
    this.resetTask();
    this.homeCoveredAt = Date.now();
    this.companion = companion;
    this.show({ ...taskView, task: id, taskCompanion: companion, error: '' });
    const cached = await this.loadLocalTask(version);
    this.guard(version);
    if (this.state.linked) return this.attachTask(version, true, !!companion);
    this.show({ messages: cached?.messages || [], hasOlder: !!cached?.hasOlder });
    this.ready = true;
  }
  async loadLocalTask(version) {
    const [draft, pending, cached, attachments] = await Promise.all(['draft','outbox','history','attachments'].map(name => this.cache.read(this.key(name))));
    this.guard(version);
    this.pending = pending;
    this.hydrated = true;
    this.cachedCount = cached?.messages?.length || 0;
    this.show({ attachments: attachments || [], draft: this.dirtyDraft ? this.state.draft : (draft || ''), pendingLabel: pending?.text || pending?.attachments?.[0]?.name || '', delivery: pending ? feedbackText('send_checking') : '' });
    return cached;
  }
  async validateCompanion(version) {
    const buddy = this.companion;
    if (!buddy) return;
    const id = await resolveCompanion((ch, args) => this.invoke(ch, args, version), buddy.id, this.locale);
    if (this.state.device !== buddy.host || id !== this.state.task) throw Object.assign(new Error('伙伴会话已变更，请从首页重新打开'), { code: 'COMPANION_CHANGED' });
  }
  async syncTaskWatch(version) {
    this.guard(version);
    if (this.taskWatch?.version !== version) this.taskWatch = { version, subscribed: false };
    const watch = this.taskWatch;
    if (watch.pending) return watch.pending;
    if (watch.subscribed === !this.backgrounded) return;
    const topics = ['session:' + this.state.task];
    const sync = async () => {
      while (this.taskWatch === watch && this.version === version && this.state.linked) {
        const visible = !this.backgrounded;
        if (watch.subscribed === visible) return;
        try {
          if (visible) await this.invoke('device-link:subscribe', [{ topics, controllerName: 'Cindy HarmonyOS', capabilities: CONTROLLER_CAPABILITIES }], version);
          else await this.invoke('device-link:unsubscribe', [{ topics }], version);
          watch.subscribed = visible;
        } catch (error) {
          watch.subscribed = undefined;
          if (version !== this.version || visible === !this.backgrounded) throw error;
        }
      }
    };
    watch.pending = sync();
    try { await watch.pending; } finally { watch.pending = undefined; }
  }
  async attachTask(version, subscribe = true, bindingVerified = false) {
    const id = this.state.task;
    if (!this.hydrated) await this.loadLocalTask(version);
    try {
      if (!bindingVerified) await this.validateCompanion(version);
      const row = await this.invoke('local-db:sessions:get', [id], version);
      if (this.companion && (row?.source !== 'bot' || row.status !== 'active')) throw Object.assign(new Error('伙伴会话已不可用'), { code: 'COMPANION_CHANGED' });
      if (!row || row.id !== id || row.status === 'deleted' || row.hiddenAt) throw Object.assign(new Error('任务已不可访问'), { code: 'NOT_FOUND' });
      this.taskRow = row;
      this.botSession = row.source === 'bot';
      const canProject = this.home ? this.home.peers.get(this.state.device)?.capabilities?.includes(DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1) : this.peerHistory;
      if (this.timeline?.version !== version || !canProject) {
        this.timeline?.dispose();
        this.timeline = undefined;
      }
      this.historyOrigin = { workdir: row.workingDir, ssh: row.remoteHostId };
      if (!this.timeline && canProject && !this.companion && !this.botSession) this.timeline = new TaskTimeline(this, version, id);
      const tools = !this.companion && row.orcaRole !== 'worker' && !isSharedTaskPeer(this.state.device);
      const directory = tools ? row.workingDir : undefined;
      const initialIntent = pendingIntentOrNull(row.agentSwitchIntent);
      this.switchIntent = initialIntent;
      this.show({ taskItem: homeTask(row), sideAvailable:!!this.taskActions().sideAllowed(), canMove:tools && !row.remoteHostId && row.status === 'active' && !['bot','review'].includes(row.source), planEnabled: !!row.planModeEnabled || row.permissionMode === 'plan', sideParent: row.source === 'side-chat' ? row.parentSessionId : undefined, extraDirs: Array.isArray(row.extraDirs) ? row.extraDirs : [], taskDirectory: directory, taskTools: tools, dialogue: row.workspaceKind === 'dialogue', canEditHistory: !!row.workingDir && !row.agentDeviceId && !initialIntent, ...preferenceState(row, initialIntent), permission: row.permissionMode || '' });
      this.show({collabActive:row.orcaRole === 'lead'});
      if (tools && !this.botSession) this.taskActions().goal('read','').catch(() => {});
      this.turnStart = row.activeTurnStartedAt > (row.lastTurnEndedAt || 0) ? row.activeTurnStartedAt : undefined;
      if (!row.remoteHostId && tools && !this.botSession && !this.suggestion) {
        this.suggestion = new TaskPrompt(this, JSON.stringify([this.session?.id, this.state.device, id]), this.promptMemory);
      }
      this.show({ completionRevision: row.lastTurnEndedAt || 0 });
      const project = homeTask(row).project;
      if (tools && project && row.workspaceKind !== 'dialogue') {
        const projectName = projectDirectoryName(project);
        this.show({ taskMark: defaultProjectMark(projectName) });
        const projectKey = row.remoteHostId ? 'remote:' + encodeURIComponent(row.remoteHostId) + ':' + project : 'local:' + project;
        projectMark((ch, args) => this.invoke(ch, args, version), projectKey, this.session?.id, projectName)
          .then(mark => { if (this.version === version && this.state.task === id) this.show({ taskMark: mark }); }).catch(() => {});
      }
      if (subscribe) await this.syncTaskWatch(version);
      const tick = this.runtimeTick;
      const intentTick = this.intentTick || 0;
      await Promise.all([
        this.history(version, false, true), this.refreshCards(version),
        this.readSessionAgentSwitchIntent(id, version).catch(() => undefined).then(intent => {
          if (version === this.version && this.state.task === id && intentTick === (this.intentTick || 0) && intent !== undefined) {
            this.switchIntent = intent;
            if (intent || initialIntent) {
              const currentRow = this.taskRow || row;
              this.show({
                canEditHistory: !!currentRow.workingDir && !currentRow.agentDeviceId && !intent,
                ...preferenceState(currentRow, intent),
              });
            }
          }
        }),
        this.invoke('maker:list-active', [{ summary: true, snapshotVersion: 2 }], version).then(active => {
          if (version === this.version && tick === this.runtimeTick) {
            const rows = Array.isArray(active) ? active : active?.sessions || [];
            this.show({ running: rows.some(r => r.sessionId === id && r.isTurnRunning !== false) });
          }
        }),
      ]);
      await this.reconcile(version);
      this.guard(version);
      this.ready = true;
      if (!this.taskWatch || this.taskWatch.subscribed !== undefined) this.show({ error: '' });
    } catch (error) {
      if (version === this.version && this.companion && ['COMPANION_CHANGED','NOT_FOUND','FORBIDDEN','PERMISSION_DENIED'].includes(error.code)) {
        await this.back();
        throw error;
      }
      if (version === this.version && ['NOT_FOUND','FORBIDDEN','PERMISSION_DENIED'].includes(error.code)) {
        const keys = ['draft','outbox','history','attachments'].map(name => this.key(name));
        this.cancelDraftTimer();
        this.version++;
        this.resetTask();
        this.home?.metadata(this.state.device, id, { status: 'deleted' });
        const tasks = this.state.tasks.filter(r => r.id !== id);
        this.show({ ...taskView, tasks, error: '任务已不可访问' });
        await Promise.all([...keys.map(key => this.cache.write(key, null)), this.cache.write(this.key('tasks-v2'), this.cacheableTasks(this.state.device, tasks))]);
      }
      throw error;
    }
  }
  push(channel, payload) {
    if (channel === 'maker:goal:status-changed') {
      this.goalEpoch = (this.goalEpoch || 0) + 1;
      this.show({goalTitle:payload.goal?.objective || '',goalStatus:payload.goal?.status || ''});
      return;
    }
    if (channel === 'maker:session-sync') {
      consumeRemoteSessionSync(payload, { applyEvent: p => this.push('maker:event', p), invalidateHistory: () => this.scheduleHistory() });
      return;
    }
    if (channel === 'maker:history-view-changed') {
      if (this.timeline) this.scheduleHistory();
      return;
    }
    if (channel === 'maker:history-work-patch') {
      if (payload.item?.type === 'work' && payload.item.summary && typeof payload.baseRevision === 'string') this.timeline?.view.applyWorkPatch(payload);
      else if (this.timeline) this.scheduleHistory();
      return;
    }
    const event = payload.event;
    if (channel === 'local-db:sessions:patched') {
      const prefs = {};
      if (this.taskRow && payload.patch) {
        Object.assign(this.taskRow, payload.patch);
        prefs.taskItem = homeTask(this.taskRow);
      }
      if (payload.patch && ('planModeEnabled' in payload.patch || 'permissionMode' in payload.patch)) prefs.planEnabled = !!this.taskRow?.planModeEnabled || this.taskRow?.permissionMode === 'plan';
      if (payload.patch && 'permissionMode' in payload.patch) prefs.permission = payload.patch.permissionMode || '';
      if (payload.patch && 'orcaRole' in payload.patch) prefs.collabActive = this.taskRow?.orcaRole === 'lead';
      const hasIntentPatch = !!(payload.patch && 'agentSwitchIntent' in payload.patch);
      const touchedRuntimePref = !!(payload.patch && ['model', 'agentKind', 'providerId', 'agentDeviceId', 'effort', 'fastMode'].some(k => k in payload.patch));
      const touchedPolicyPref = !!(payload.patch && ('permissionMode' in payload.patch || 'planModeEnabled' in payload.patch));
      if (hasIntentPatch) this.intentTick = (this.intentTick || 0) + 1;
      if (hasIntentPatch || touchedRuntimePref) this.prefTick = (this.prefTick || 0) + 1;
      if (touchedPolicyPref) this.policyTick = (this.policyTick || 0) + 1;
      if (hasIntentPatch) {
        this.switchIntent = pendingIntentOrNull(payload.patch.agentSwitchIntent);
      }
      if (hasIntentPatch) {
        if (this.switchIntent || this.taskRow) Object.assign(prefs, preferenceState(this.taskRow || {}, this.switchIntent));
        prefs.canEditHistory = !!this.taskRow?.workingDir && !this.taskRow?.agentDeviceId && !this.switchIntent;
      } else if (touchedRuntimePref) {
        if (this.switchIntent) {
          Object.assign(prefs, preferenceState(this.taskRow || {}, this.switchIntent));
        } else {
          for (const [wire, field] of [['model','model'], ['agentKind','agent'], ['providerId','provider'], ['agentDeviceId','agentDeviceId'], ['effort','effort']]) {
            if (wire in payload.patch) prefs[field] = wire === 'agentKind' ? normalizeAgent(payload.patch[wire]) : (payload.patch[wire] || '');
          }
          if ('fastMode' in payload.patch) prefs.fastMode = payload.patch.fastMode || false;
        }
        if (this.taskRow && 'agentDeviceId' in payload.patch) prefs.canEditHistory = !!this.taskRow.workingDir && !this.taskRow.agentDeviceId && !this.switchIntent;
      }
      if (Object.keys(prefs).length) this.show(prefs);
      const start = payload.patch?.activeTurnStartedAt;
      const end = payload.patch?.lastTurnEndedAt;
      if (typeof start === 'number' && start > (end ?? this.state.completionRevision)) this.turnStart = start;
      if (typeof end === 'number') this.show({ completionRevision: end });
    }
    if (channel === 'maker:interaction-request' || channel === 'maker:interaction-dismissed') {
      this.cardTick++;
      const id = payload.request?.requestId || payload.requestId;
      const keep = this.requests.filter(row => row.request.requestId !== id);
      if (channel === 'maker:interaction-request' && id) keep.push({ request: payload.request, persistId: payload.persistId });
      this.setCards(keep);
      return;
    }
    if (channel === 'maker:input:projection') {
      queueProjection(this,payload);
    }
    if (channel === 'local-db:messages:deleted') {
      const ids = new Set(payload.clientIds || [payload.clientId]);
      this.planStream.remove(ids);
      this.show({ messages: this.state.messages.filter(m => !ids.has(m.clientId)) });
    }
    if (channel.startsWith('local-db:messages:')) this.scheduleHistory();
    if (channel !== 'maker:event' || !event || event.turnScope === 'background') return;
    const data = event.data || {};
    if (event.type === 'text' && typeof data.text === 'string') {
      const active = this.textStream.update(payload);
      if (active === undefined) return;
      this.runtimeTick++;
      this.show(active ? { running: true } : {});
    } else if (event.type === 'tool_use' || event.type === 'tool_result') {
      this.textStream.boundary();
      this.runtimeTick++;
      const plan = event.type === 'tool_use' && !this.state.taskCompanion && this.planStream.update(payload, this.state.task);
      this.show({ running: true, ...(plan ? { messages: this.state.messages } : {}),
        activity: (event.type === 'tool_use' ? '正在使用 ' : '已完成 ') + (data.toolName || data.name || '工具') });
    } else if (event.type === 'status' && typeof data.isRunning === 'boolean') {
      this.runtimeTick++;
      if (data.isRunning) {
        this.runningMetrics().update(data);
        this.show({ running: true, terminalError: false, activity: data.status || this.state.activity });
      } else if (!isTurnContinuationBoundaryEvent(event)) this.show({ running: false, activity: '' });
    } else if (['done','error'].includes(event.type) && !isTurnContinuationBoundaryEvent(event)) {
      this.runtimeTick++;
      const plan = this.planStream.finish(event, this.state.messages);
      this.show({ running: false, ...(plan ? { messages: this.state.messages } : {}),
        terminalError: event.type === 'error', activity: '', error: event.type === 'error' ? (data.message || '执行失败') : '' });
      this.scheduleHistory();
    }
  }
  setCards(rows) {
    for (const entry of rows) {
      const request = entry?.request;
      const old = this.requests.find(row => row.request.requestId === request?.requestId)?.request;
      if (old && request.kind === 'ask_user_question' && JSON.stringify(old.questions) !== JSON.stringify(request.questions)) {
        this.edits.delete(request.requestId);
        this.choiceRevision.delete(request.requestId);
      }
    }
    this.requests = rows.filter(row => row?.request?.requestId);
    if (this.questionOrigin) {
      const id = this.state.messages.find(row => row.id === this.questionOrigin)?.questionHistory?.requestId;
      if (!this.requests.some(row => row.request.requestId === id)) this.questionOrigin = undefined;
    }
    for (const id of this.edits.keys()) if (!this.requests.some(r => r.request.requestId === id)) {
      this.edits.delete(id);
      this.choiceRevision.delete(id);
    }
    this.showCards();
  }
  showCards() {
    this.show({ cards: presentCards(this.requests.filter(row => !this.deciding.get(row.request.requestId)), this.edits, this.choiceRevision) });
  }
  async refreshCards(version) {
    const tick = this.cardTick;
    const rows = await this.invoke('maker:get-pending-interactions', [this.state.task], version);
    if (tick === this.cardTick) {
      this.pendingQuestionsKnown = true;
      this.setCards(rows);
    }
  }
  editAnswer(id, key, value, select) {
    const request = this.requests.find(row => row.request.requestId === id)?.request;
    if (!request || !this.state.linked) return;
    if (!this.edits.has(id)) this.edits.set(id, new Map());
    if (select) this.choiceRevision.set(id, (this.choiceRevision.get(id) || 0) + 1);
    questionAnswer(request, this.edits.get(id), key, value, select);
    this.showCards();
  }
  async decide(id, choice, confirmedKey = '') {
    if (!this.ready || !this.state.linked) throw new Error('请先连接任务');
    const version = this.version, deciding = this.deciding;
    if (deciding.has(id)) return;
    const listed = () => this.requests.some(row => row.request.requestId === id);
    const currentDecision = () => {
      const r = this.requests.find(row => row.request.requestId === id)?.request;
      if (!r) throw new Error('请求已结束或已由另一端处理');
      if (choice === 'allow' && approvalKey(r) !== confirmedKey) throw new Error('请重新确认当前高风险操作');
      return decisionFor(r, this.edits.get(id), choice);
    };
    let hidden = true;
    try { currentDecision(); } catch { hidden = false; }
    deciding.set(id, hidden);
    if (hidden) this.showCards();
    const release = () => {
      if (deciding.delete(id) && hidden && version === this.version) this.showCards();
    };
    try {
      await this.refreshCards(version);
      const decision = currentDecision();
      let receipt;
      try { receipt = await this.invoke('maker:resolve-interaction', [id, decision], version); }
      catch (error) {
        release();
        await this.refreshCards(version);
        if (listed()) throw error;
        throw new Error('请求已结束，请查看电脑端结果');
      }
      if (receipt?.accepted !== false) {
        this.cardTick++;
        this.setCards(this.requests.filter(row => row.request.requestId !== id));
      }
      await this.refreshCards(version);
      if (receipt?.accepted === false) throw feedbackError('request_closed');
    } finally { release(); }
  }
  async control(resume) {
    if (!this.state.linked || !this.ready) throw new Error('请先连接任务');
    if (!resume) return this.taskStop.press();
    const version = this.version;
    const starting = this.taskStop.resume();
    this.show({ paused: false });
    try { await this.invoke('maker:input:resume', [this.state.task], version); }
    catch (error) {
      this.taskStop.resumed(starting, false);
      if (version === this.version) {
        if (this.taskStop.starting === starting) this.taskStop.clearStart();
        this.show({ paused: this.queuePaused && !!this.queuedItems.length });
      }
      throw error;
    }
    this.taskStop.resumed(starting, true);
    try { await this.refreshInput(version); }
    catch (error) { if (version === this.version) this.report(error); }
    this.scheduleHistory();
  }
  async sendStop() {
    const version = this.version;
    try { await this.invoke('maker:input:stop', [this.state.task, { keepQueue: true, pauseQueue: true }], version); }
    catch (error) { throw version === this.version ? stopFailure(error) : feedbackError('stop_not_delivered'); }
    try { await this.refreshInput(version); }
    catch (error) { if (version === this.version) this.report(error); }
    if (version === this.version) this.scheduleHistory();
  }
  async refreshInput(version) {
    if (!this.sending) return this.reconcile(version);
    const epoch = this.queueEpoch;
    const projection = await this.invoke('maker:input:get-projection', [this.state.task], version);
    if (epoch === this.queueEpoch) queueProjection(this, projection);
  }
  scheduleHistory() {
    const version = this.version;
    if (this.historyFlight?.version === version) {
      this.historyFlight.dirty = true;
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      if (version !== this.version) return;
      const flight = { version, dirty: false };
      this.historyFlight = flight;
      try { await this.history(version); }
      catch (error) { if (version === this.version) this.report(error); }
      finally {
        if (this.historyFlight === flight) this.historyFlight = null;
        if (flight.dirty && version === this.version) this.scheduleHistory();
      }
    }, 200);
  }
  async readPage(version, task, before) {
    let limit = 40;
    for (;;) {
      try {
        const rows = await this.invoke('local-db:messages:list', [task, before ? { limit, before } : { limit }], version);
        const source = this.taskRow;
        const boundary = source?.source === 'side-chat' || source?.sideChatPromoted ? Date.parse(source.createdAt) : 0;
        const visible = boundary ? rows.filter(row => Date.parse(row.createdAt) >= boundary) : rows;
        return { page: taskPage(visible, task, { ...this.historyOrigin, accountId: this.session?.id, remoteDeviceId: this.state.device }), more: visible.length === rows.length && rows.length >= limit };
      } catch (error) {
        if (error.code !== 'PAYLOAD_TOO_LARGE' || limit === 1) throw error;
        limit = Math.max(1, Math.floor(limit / 2));
      }
    }
  }
  async history(version, older = false, reset = false) {
    const task = this.state.task;
    if (this.timeline) {
      const timeline = this.timeline;
      const available = await timeline.read(older, reset);
      this.guard(version);
      if (available) {
        const rows = this.state.messages;
        const cached = rows.slice(-240).map(cachedWorkRow);
        this.cachedCount = cached.length;
        await this.cache.write(this.key('history'), { messages: cached, hasOlder: this.state.hasOlder || rows.length > cached.length });
        return;
      }
      timeline.dispose();
      this.timeline = undefined;
      older = false;
      reset = true;
    }
    const before = older && this.state.messages[0]?.id;
    if (older && (!before || !this.state.hasOlder)) return;
    const sequence = older ? 0 : (this.readSequence = (this.readSequence || 0) + 1);
    const previous = reset ? [] : this.state.messages;
    const { page, more } = await this.readPage(version, task, before);
    let messages = mergePage(older ? this.state.messages : previous, page, older, more);
    let hasOlder = older ? more && messages.length > previous.length :
      (messages.length > page.length ? this.state.hasOlder : more);
    const restoreSize = reset ? Math.min(240, Math.max(this.cachedCount, this.state.messages.length)) : 0;
    let additionalPages = 0;
    const needsTurnStart = () => reset && additionalPages < 3 && !this.state.taskCompanion && messages.length < 240 &&
      !messages.some(row => row.realUser) && messages.some(row => row.role === 'tool_use' || row.role === 'thinking');
    while ((messages.length < restoreSize || needsTurnStart()) && hasOlder && messages.length) {
      if (sequence !== this.readSequence) return;
      const next = await this.readPage(version, task, messages[0].id);
      additionalPages++;
      const combined = mergePage(messages, next.page, true, next.more);
      hasOlder = next.more && combined.length > messages.length;
      messages = combined;
    }
    if (older ? this.state.messages[0]?.id !== before : sequence !== this.readSequence) return;
    this.show({ messages, hasOlder });
    const cached = messages.slice(-240).map(cachedWorkRow);
    this.cachedCount = cached.length;
    await this.cache.write(this.key('history'), {messages: cached, hasOlder: hasOlder || messages.length > cached.length});
  }
  older() { return this.history(this.version, true); }
  setForeground(visible) {
    if (this.promptVisible === visible) return;
    this.promptVisible = visible;
    this.show({});
  }
  async changePrompts(enabled) {
    const prefs = homeDisplayPreferences(this.context);
    const previous = prefs.getSync('prompt-enabled', true);
    prefs.putSync('prompt-enabled', enabled);
    try {
      await prefs.flush();
    } catch (error) {
      prefs.putSync('prompt-enabled', previous);
      await prefs.flush();
      throw error;
    }
    this.show({ promptEnabled: enabled });
  }
  dismissPrompt() {
    this.suggestion?.consume();
    this.show({});
  }
  acceptPrompt() {
    const text = this.state.prompt;
    if (!text || this.state.draft.trim()) return false;
    this.suggestion.consume();
    this.editDraft(text);
    return true;
  }
  cancelDraftTimer() { clearTimeout(this.draftTimer); this.draftTimer = null; this.dirtyDraft = null; }
  editDraft(text) {
    if (!this.session || (!this.state.task && !this.newDraft)) return;
    if (this.state.editSubmitting || text === this.state.draft) return;
    if (this.editing) this.editing.metadata = updateEditRanges(this.editing.metadata, this.state.draft, text);
    this.show({ draft: text });
    if (this.newDraft) this.newDraft.edited = (this.newDraft.edited || 0) + 1;
    if (this.newDraft || this.editing) return;
    this.dirtyDraft = { key: this.key('draft'), text };
    clearTimeout(this.draftTimer);
    this.draftTimer = setTimeout(() => this.flushDraft().catch(e => this.report(e)), 150);
  }
  async flushDraft() {
    if (this.newDraft) await this.saveNewDraft();
    const draft = this.dirtyDraft;
    this.cancelDraftTimer();
    if (draft) {
      await this.cache.write(draft.key, draft.text || null);
      this.markComposerDraft(draft.key);
    }
  }
  markComposerDraft([owner, host, id]) {
    if (!this.home || this.session?.id !== owner || this.state.device !== host || this.state.task !== id) return;
    const peer = this.home.peers.get(host);
    const marked = !!(this.state.draft.trim() || this.state.attachments.length);
    if (peer?.drafts) {
      if (marked) peer.drafts.add(id);
      else peer.drafts.delete(id);
    }
    if (this.state.tasks.some(row => row.id === id && !!row.localDraft !== marked)) {
      this.putHomeRows(host, this.state.tasks.map(row => row.id === id ? { ...row, localDraft: marked } : row));
    }
  }
  snapshotNew() {
    if (!this.newDraft) return;
    return { owner: this.session.id, device: this.state.device, text: this.state.draft, attachments: this.state.attachments.slice(), media: new Map(this.localMedia) };
  }
  beginNew(snapshot) {
    if (this.state.task || !this.session) return;
    this.navigationEpoch++;
    this.resetTask();
    const restored = snapshot && snapshot.owner === this.session.id && snapshot.device === this.state.device ? snapshot : null;
    this.newDraft = { hydrated: !!restored };
    if (restored) this.localMedia = new Map(restored.media);
    this.show({ ...taskView, draft: restored?.text || '', attachments: restored?.attachments || [] });
  }
  async restoreNewDraft() {
    const draft = this.newDraft;
    if (!draft || draft.hydrated || !this.state.device || !this.session) return;
    const key = this.key('new-draft', this.state.device, '');
    const saved = await this.cache.read(key);
    if (this.newDraft !== draft || this.session?.id !== key[0] || this.state.device !== key[1] || draft.hydrated) return;
    draft.hydrated = true;
    if (saved && !draft.edited && !this.state.draft && !this.state.attachments.length && !this.transfer) {
      this.show({ draft: saved.text || '', attachments: saved.attachments || [] });
    }
  }
  async saveNewDraft(discard = false) {
    const draft = this.newDraft;
    if (!draft || !this.state.device || !this.session || (!discard && !draft.edited)) return;
    const key = this.key('new-draft', this.state.device, '');
    do {
      const { draft: text, attachments } = this.state;
      const revision = draft.edited;
      await this.cache.write(key, discard || (!text && !attachments.length) ? null : { text, attachments });
      if (this.newDraft !== draft || this.session?.id !== key[0] || this.state.device !== key[1]) return;
      if (discard || draft.edited === revision) { draft.edited = 0; return; }
    } while (this.newDraft === draft);
  }
  cancelNew() {
    if (!this.newDraft) return;
    this.navigationEpoch++;
    this.resetTask();
    this.show({ ...taskView, legacyPicker: false });
  }
  async leaveNew(confirmDiscard) {
    const wait = this.createWait;
    if (!wait) {
      if (this.creating) return false;
      const draft = this.newDraft;
      await this.saveNewDraft();
      if (draft !== this.newDraft || this.creating) return false;
      this.cancelNew();
      return true;
    }
    if (wait.decision) return false;
    wait.decision = new Promise(resolve => { wait.resolve = resolve; });
    try {
      if (!await confirmDiscard() || this.createWait !== wait) return false;
      this.cancelTransfer();
      await this.saveNewDraft(true);
      if (this.createWait !== wait) return false;
      this.cancelNew();
      return true;
    } catch {
      return false;
    } finally {
      wait.resolve();
      wait.decision = null;
    }
  }
  async configureNew(engine = '') {
    const draft = this.newDraft, version = this.version;
    if (!draft || !this.state.linked) return;
    const request = {};
    this.newDefaultsRequest = request;
    this.newPermissionRequest = null;
    const current = () => this.newDraft === draft && this.newDefaultsRequest === request && this.version === version;
    if (!draft.hydrated) await this.restoreNewDraft();
    if (!current()) return;
    const defaults = await this.invoke('maker:get-new-maker-defaults', [engine || 'codex'], version);
    if (!current()) return;
    const agent = engine || defaults.selectedAgentKind || 'codex';
    const selected = !engine && agent !== 'codex'
      ? await this.invoke('maker:get-new-maker-defaults', [agent], version) : defaults;
    if (!current()) return;
    let directory, legacyPicker = false;
    try {
      directory = await this.readProviderCatalog((ch, args) => this.invoke(ch, args, version), null, current);
    } catch (error) {
      if (!missingPickerChannel(error)) throw error;
      legacyPicker = true;
    }
    if (!current()) return;
    if (!legacyPicker && !Array.isArray(directory?.providers)) throw new Error('模型目录暂不可用，请重试');
    for (const field of ['model', 'provider', 'effort', 'fastMode', 'permission', 'permissionAgent', 'agentDeviceId', 'modelGroupId', 'modelGroupName']) delete draft[field];
    draft.permissionAgent = this.newDefaultsAgent(agent);
    this.preferenceList = null;
    this.pickerSnapshot = undefined;
    this.pickerContext = undefined;
    this.pickerProviders = directory?.providers;
    this.modelVisibilityOverrides = directory?.modelVisibilityOverrides;
    this.modelOptionsAgent = agent;
    this.accountProvider = directory?.providers?.find(provider => provider.id === selected.providerId);
    this.modelOptions = directory && this.catalogOptions(directory, agent, selected.providerId, selected.model);
    this.modelQuery = undefined;
    this.show({ agent, model: selected.model || '', permission: selected.permissionMode || 'ask',
      provider: selected.providerId || '', agentDeviceId: '', modelGroupId: '', modelGroupName: '', effort: selected.effort || '', fastMode: selected.fastMode || false, legacyPicker });
  }
  async rename(title) {
    const v = this.version, task = this.state.task, value = title.trim();
    if (!this.ready || !this.state.linked || !task || !value) throw new Error('请连接任务并填写标题');
    const updated = await this.invoke('local-db:sessions:patch-meta', [task, { title: value }], v);
    const row = updated?.title ? updated : await this.invoke('local-db:sessions:get', [task], v);
    this.guard(v);
    if (row?.id !== task || !row.title) throw new Error('无法确认任务标题');
    this.home?.metadata(this.state.device, task, { title: row.title });
    if (this.taskRow?.id === task) this.taskRow = { ...this.taskRow, title: row.title };
    const tasks = this.state.tasks.map(item => item.id === task ? { ...item, title: row.title } : item);
    this.show({ tasks, ...(this.taskRow?.id === task ? { taskItem: homeTask(this.taskRow) } : {}) });
    await this.cache.write(this.key('tasks-v2', this.state.device, ''), this.cacheableTasks(this.state.device, tasks));
  }
  cacheableTasks(host, tasks) {
    const peer = this.home?.peers.get(host);
    return peer ? this.home.cacheableRows(peer, tasks) : tasks;
  }
  async changeHomeTask(host, id, action, title, confirmArchive) {
    const onTask = this.state.task && this.state.task === id && this.state.device === host && this.state.taskTools;
    if (!this.session || (this.state.task && !onTask) || !this.available(host)) throw new Error('请连接任务所在的电脑');
    if (!['pin', 'unpin', 'archive', 'restore', 'rename', 'snooze', 'unsnooze', 'delete'].includes(action)) throw new Error('不支持的任务操作');
    if (!this.home && this.state.device && this.state.device !== host && this.state.linked) this.client.closeLink(this.state.device, 'user');
    const connecting = this.state.device !== host ? this.openDevice(host) : undefined;
    const v = this.version;
    if (connecting) await connecting;
    this.guard(v);
    if (host !== this.state.device || !this.state.linked) throw new Error('请连接任务所在的电脑');
    const current = await this.invoke('local-db:sessions:get', [id], v);
    this.guard(v);
    if (current?.id !== id || current.status === 'deleted' || current.hiddenAt) throw new Error('任务已不可用');
    if ((action === 'pin' && (current.status === 'archived' || current.pinnedAt)) ||
        (action === 'unpin' && !current.pinnedAt) ||
        (action === 'archive' && current.status === 'archived') ||
        (action === 'restore' && current.status !== 'archived')) {
      await this.applyHomeMetadata(host, current);
      return;
    }
    if (action === 'rename' && !title?.trim()) throw new Error('请填写标题');
    if (action === 'archive') {
      let timeout;
      try {
        const schedules = await Promise.race([
          this.invoke('maker:schedule:list', [null, { sessionBindings: true }], v).catch(() => []),
          new Promise(resolve => { timeout = setTimeout(() => resolve([]), 1500); }),
        ]);
        this.guard(v);
        const names = normalizeScheduleList(schedules).filter(s => s.status === 'active' && s.targetSessionId === id).map(s => s.name);
        if (names.length && !await confirmArchive(names)) return;
      } finally { clearTimeout(timeout); }
    }
    if (action === 'delete') {
      if (current.orcaRole === 'worker') throw new Error('无法删除该任务');
      const target = current.sideChatPromoted ? 'task' : current.source === 'side-chat' ? 'side-chat' : undefined;
      await patchSessionWithDeleteTarget({ status: 'deleted' }, target, p => this.invoke('local-db:sessions:patch-meta', [id, p], v));
      this.guard(v);
      await this.applyHomeMetadata(host, { ...current, status: 'deleted' });
      if (onTask) await this.back();
      return;
    }
    const patch = action === 'rename' ? { title: title.trim() }
      : action === 'snooze' ? { snoozedUntil: title || null }
      : action === 'unsnooze' ? { snoozedUntil: null }
      : mobileSessionBulkPatch(action);
    const updated = await this.invoke('local-db:sessions:patch-meta', [id, patch], v);
    const matches = row => row?.id === id && Object.entries(patch).every(([key, value]) => (row[key] ?? null) === value);
    const confirmed = matches(updated) ? updated : await this.invoke('local-db:sessions:get', [id], v);
    this.guard(v);
    if (!matches(confirmed)) throw new Error('无法确认任务操作');
    await this.applyHomeMetadata(host, { ...current, ...confirmed });
  }
  async applyHomeMetadata(host, row) {
    const peer = this.home?.peers.get(host);
    const activeTask = this.state.device === host && this.state.task === row.id && this.taskRow?.id === row.id;
    if (activeTask) this.taskRow = { ...this.taskRow, ...row };
    const activePatch = activeTask ? { taskItem: homeTask(this.taskRow) } : {};
    const hidden = row.status === 'deleted'
      || (peer ? this.home.isHiddenRow(peer, { ...peer.rows.get(row.id), ...row }) : !isHomeTaskListSession(row));
    if (hidden) {
      this.home?.metadata(host, row.id, row);
      const tasks = this.state.tasks.filter(item => item.id !== row.id);
      const cached = peer ? this.home.cacheableRows(peer, tasks) : tasks;
      this.show({ ...activePatch, tasks, homeIndex: (this.state.homeIndex || []).filter(item => !(item.host === host && item.id === row.id)) });
      await this.cache.write(this.key('tasks-v2', host, ''), cached);
      return;
    }
    const mapped = homeTask(row);
    const metadata = { title: mapped.title, status: mapped.status || '', pinnedAt: mapped.pinnedAt || '',
      project: mapped.project, snoozedUntil: mapped.snoozedUntil, snoozedAt: mapped.snoozedAt,
      ...('inboxHandledAt' in mapped ? { inboxHandledAt: mapped.inboxHandledAt } : {}),
      ...(mapped.lastActivityAt ? { lastActivityAt: mapped.lastActivityAt } : {}),
      ...('archivedAt' in row ? { archivedAt: mapped.archivedAt || '' } : {}) };
    this.home?.metadata(host, row.id, row);
    const tasks = this.state.tasks.map(item => item.id === row.id ? { ...item, ...metadata } : item);
    if (!tasks.some(item => item.id === row.id)) tasks.push(mapped);
    const cached = peer ? this.home.cacheableRows(peer, tasks) : tasks;
    this.show({ ...activePatch, tasks, homeIndex: [...(this.state.homeIndex || []).filter(item => item.host !== host),
      ...tasks.map(item => ({ ...item, host }))] });
    await this.cache.write(this.key('tasks-v2', host, ''), cached);
  }
  async engines() {
    const list = await this.invoke('maker:list-available-agents', [], this.version);
    return list.filter(id => ['codex', 'claude-code', 'pi'].includes(id));
  }
  async taskFileDisplay(value) {
    const directory = this.state.taskDirectory;
    const key = this.key('file-browser-display', this.state.device, directory);
    if (value) await this.cache.write(key, value);
    const prefs = value || await this.cache.read(key);
    return { view: prefs?.view === 'list' ? 'list' : 'grid', sort: ['name','mtime','size'].includes(prefs?.sort) ? prefs.sort : 'name' };
  }
  taskFiles(path, directory) {
    if (!this.state.taskDirectory || !this.state.linked || !this.state.taskTools) throw new Error('TASK_UNAVAILABLE');
    const version = this.version;
    return readTaskFiles((ch, args) => this.invoke(ch, args, version), this.state.taskDirectory, path, directory);
  }
  taskFileSearch() {
    const version = this.version;
    if (!this.state.taskDirectory || !this.state.linked || !this.state.taskTools) throw new Error('TASK_UNAVAILABLE');
    return new TaskFileSearch((ch, args) => this.invoke(ch, args, version), this.state.taskDirectory);
  }
  taskMedia(path, kind, visible, onCancel) { return taskMedia(this, this.state.taskDirectory, path, kind, visible, onCancel); }
  deviceDesktop(host, visible) {
    const owner = this.session?.id, epoch = this.authEpoch;
    const permitted = () => !!owner && this.session?.id === owner && this.authEpoch === epoch &&
      !isSharedTaskPeer(host) && this.available(host) && !this.directoryRead?.has(host) && visible();
    if (!permitted()) throw feedbackError('action_unavailable');
    return desktopViewer(this, host, permitted);
  }
  taskDesktop() {
    if (!this.state.task || !this.state.linked || !this.state.taskTools) throw new Error('TASK_UNAVAILABLE');
    return desktopViewer(this);
  }
  async browse(path) {
    const result = await this.invoke('fs:list-dir', [{ path: path || '~' }], this.version);
    if (!result?.resolvedPath || !Array.isArray(result.entries)) throw new Error('电脑无法读取此目录');
    const dirs = result.entries.filter(e => e.path && ['dir','symlink'].includes(e.kind) && !e.name.startsWith('.'));
    return { path: result.resolvedPath, parent: result.parent || '', rows: [
      ...(result.drives || []).filter(d => !d.current), ...dirs
    ].map(e => ({ id: e.path, title: e.name })) };
  }
  catalogOptions(directory, agent, providerId, modelId) {
    const sections = buildMobileModelSections({ providers: directory.providers, agentKind: agent,
      selectedProviderId: providerId, selectedModelId: modelId,
      existingSessionRoute: !this.newDraft, visibilityOverrides: directory.modelVisibilityOverrides });
    return sections.sections.flatMap(({ provider, models }) => {
      const source = providerBrand(provider);
      const sectionTitle = providerSectionTitle(provider) || provider.name || provider.id;
      const baseTitle = providerDisplayTitle(provider) || provider.name || provider.id;
      return models.map((model, index) => ({
        id: JSON.stringify([provider.id, model.id]), kind: 'model', title: model.name || model.displayName || model.id,
        summary: sectionTitle, providerTitle: baseTitle, model: model.id, provider: provider.id,
        agent, agents: [agent], recommendedAgent: agent,
        ...modelControls(model),
        contextLabel: formatContextWindow(model.contextWindow),
        brand: modelBrand(model.icon, source), sourceBrand: source,
        sectionKind: 'provider', sectionKey: provider.id, sectionTitle,
        sectionBrand: index === 0 ? source : undefined,
        activeSource: provider.id === sections.activeSourceId,
        searchText: `${model.name || model.displayName || model.id} ${model.id} ${sectionTitle}`.toLowerCase(),
      }));
    });
  }

  async readProviderList(read, args, isCurrent) {
    for (let attempt = 0; ; attempt++) {
      try { return await read('maker:provider:list', args); }
      catch (error) {
        if (error?.code !== 'MODEL_VISIBILITY_NOT_READY' || attempt >= 2 || !isCurrent()) throw error;
        await new Promise(resolve => setTimeout(resolve, 250 * 2 ** attempt));
        if (!isCurrent()) throw error;
      }
    }
  }

  async readProviderCatalog(read, retained, isCurrent) {
    const raw = await this.readProviderList(read, providerPickerListArgs(), isCurrent);
    if (!Array.isArray(raw?.providers)) return raw;
    const base = orderProviderCatalog(raw);
    if (!retained || !isCurrent() || !needsRetainedModel(base, retained, actualSourceIdForModel, nativeDefaultSourceId)) return base;
    const extra = await this.readProviderList(read, providerPickerListArgs(retained), isCurrent);
    return Array.isArray(extra?.providers) ? mergeRetainedCatalog(base, extra, retained) : base;
  }

  async readOptions(kind, v, agent, forWorker = false, read = (ch,args) => this.invoke(ch,args,v)) {
    let options;
    if (kind === 'model') {
      let directory;
      try {
        if (!this.newDraft || !this.state.legacyPicker) {
          const retained = !this.newDraft && !forWorker ? retainedRoute(agent, this.state.provider, this.state.model) : null;
          directory = await this.readProviderCatalog(read, retained, () => this.version === v);
        }
      } catch (e) {
        if (!missingPickerChannel(e)) throw e;
        directory = null;
      }
      if (directory?.providers?.length || (this.newDraft && Array.isArray(directory?.providers))) {
        if (forWorker && this.taskRow?.remoteHostId) {
          directory = {...directory, providers:directory.providers.map(provider => ({...provider, models:{...provider.models,
            [agent]:isLocalOnlyProviderForAgent(provider,agent) ? [] : (provider.models?.[agent] || []).filter(m => !isSubscriptionDirectRoute(m.id))}}))};
        }
        if (!forWorker) {
          this.pickerProviders = directory.providers;
          this.modelVisibilityOverrides = directory.modelVisibilityOverrides;
          this.accountProvider = directory.providers.find(provider => provider.id === this.state.provider);
        }
        options = this.catalogOptions(directory, agent, this.state.provider, this.state.model);
      }
    }
    if (!options) {
      const reported = agent === 'acp' ? (kind === 'permission' ? pluginEnginePermissionModes(await read('maker:list-plugin-engines', []).catch(err => {
        if (!['CHANNEL_NOT_ALLOWED', 'DEVICE_LINK_CHANNEL_NOT_ALLOWED', 'NOT_FOUND'].includes(err?.code)) throw err;
        return [];
      }), this.state.provider || this.taskRow?.providerId) : []) : (await read('maker:get-capabilities', [agent]))?.[kind === 'model' ? 'availableModels' : 'permissionModes'];
      options = (reported || []).filter(o => o?.id && !(forWorker && this.taskRow?.remoteHostId && isSubscriptionDirectRoute(o.id))).map(o => {
        const currentSource = o.id === this.state.model && this.state.provider ? providerBrand({ id:this.state.provider }) : undefined;
        return { id: o.id, kind: kind === 'model' ? 'model' : undefined, title: o.displayName || o.label || o.id, summary: o.description || '', model: o.id,
          agent: kind === 'model' ? agent : undefined, agents: kind === 'model' ? [agent] : undefined,
          runtimeProvider: o.id === this.state.model ? this.state.provider || '' : undefined,
          ...(kind === 'model' ? modelControls(o) : {}),
          brand: kind === 'model' ? modelBrand(o.icon, currentSource) : undefined };
      });
    }
    this.guard(v);
    return options;
  }

  readModels() {
    const key = JSON.stringify([this.version, this.state.agent, this.state.provider, this.state.model]);
    if (this.modelQuery?.key === key) return this.modelQuery.promise;
    const query = { key };
    this.modelQuery = query;
    query.promise = this.readOptions('model', this.version, this.state.agent).then(options => {
      if (this.modelQuery !== query || key !== JSON.stringify([this.version, this.state.agent, this.state.provider, this.state.model])) return [];
      this.modelOptionsAgent = this.state.agent;
      this.modelOptions = options;
      this.show({ model: this.state.model });
      return options;
    }).finally(() => { if (this.modelQuery === query) this.modelQuery = undefined; });
    return query.promise;
  }

  loadComposerModel() {
    if (this.state.linked && this.state.model && !this.state.modelInfo) return this.readModels().catch(() => {});
  }

  async optionalRead(channel, args, v, fallback = null) {
    try { return await this.invoke(channel, args, v); }
    catch { return fallback; }
  }

  async readPickerPrefs() {
    const raw = await this.cache.read(this.key('model-picker-prefs', this.state.device, ''));
    return {
      presets: raw?.presets && typeof raw.presets === 'object' ? { ...raw.presets } : {},
      engineOverrides: raw?.engineOverrides && typeof raw.engineOverrides === 'object' ? { ...raw.engineOverrides } : {},
    };
  }

  async writePickerPrefs(prefs) {
    await this.cache.write(this.key('model-picker-prefs', this.state.device, ''), prefs);
  }

  async readPickerQuotas(providers, v) {
    const quotas = {};
    const reads = [];
    for (const provider of providers || []) {
      const source = mobileQuotaSource(provider);
      if (!source) continue;
      if (source === 'codex') {
        reads.push(this.optionalRead('maker:usage:codex-rate-limits', provider.id !== 'openai' ? [provider.id] : [], v).then(data => {
          if (data) quotas[provider.id] = data;
        }));
      } else if (source === 'claude') {
        reads.push(this.optionalRead('maker:usage:claude-subscription', provider.id !== 'anthropic' ? [provider.id] : [], v).then(data => {
          if (data) quotas[provider.id] = data;
        }));
      } else if (source === 'xai') {
        reads.push(this.optionalRead('maker:usage:xai-subscription', provider.id !== 'xai' ? [provider.id] : [], v).then(data => {
          if (data) quotas[provider.id] = data;
        }));
      }
    }
    if (reads.length) await Promise.all(reads);
    return quotas;
  }

  async readRemoteCatalogs(v) {
    if (!this.client || !this.state.device || isSharedTaskPeer(this.state.device)) return [];
    const peers = (this.state.devices || []).filter(d => d?.id && d.id !== this.state.device && !d.offline && !isMobilePlatform(d.platform) && !isSharedTaskPeer(d.id) && this.available(d.id));
    if (!peers.length) return [];
    const results = await Promise.all(peers.slice(0, 6).map(async peer => {
      try {
        const res = await this.client.invoke(peer.id, { channel: 'maker:provider:list', args: providerPickerListArgs() });
        if (this.version !== v || !res?.ok || !Array.isArray(res.result?.providers)) return null;
        const ordered = orderProviderCatalog(res.result);
        return { deviceId: peer.id, deviceName: peer.title || peer.name || peer.id, providers: ordered.providers, modelVisibilityOverrides: ordered.modelVisibilityOverrides };
      } catch {
        return null;
      }
    }));
    return results.filter(Boolean);
  }

  rebuildUnifiedPicker() {
    const ctx = this.pickerContext;
    if (!ctx) return null;
    const snapshot = buildUnifiedPickerCatalog({
      providers: ctx.directory.providers,
      visibilityOverrides: ctx.directory.modelVisibilityOverrides,
      availableAgents: ctx.availableAgents,
      pluginEngines: ctx.pluginEngines,
      modelGroups: ctx.modelGroups,
      remoteCatalogs: ctx.remoteCatalogs,
      pricing: ctx.pricing,
      apiKeyPresent: ctx.apiKeyPresent,
      quotas: ctx.quotas,
      favorites: normalizeFavorites(ctx.rawFavorites),
      presets: ctx.presets,
      engineOverrides: ctx.engineOverrides,
      fastCapableByAgent: ctx.fastCapableByAgent,
      existingSession: !ctx.draft,
      current: {
        agent: this.state.agent,
        provider: this.state.provider,
        model: this.state.model,
        effort: this.state.effort,
        fastMode: this.state.fastMode,
        remoteDeviceId: this.state.agentDeviceId,
        modelGroupId: this.state.modelGroupId,
      },
      locale: this.locale || 'zh-CN',
    });
    this.pickerSnapshot = snapshot;
    this.modelOptions = snapshot.options;
    this.modelOptionsAgent = this.state.agent;
    this.preferenceList = { v: ctx.v, kind: 'model', options: snapshot.options, draft: ctx.draft, task: ctx.task, agent: this.state.agent, unified: true };
    this.show({ model: this.state.model });
    return { ...snapshot, legacy: false };
  }

  modelPickerSnapshot() {
    return this.pickerSnapshot ? { ...this.pickerSnapshot, legacy: false } : null;
  }

  async loadModelPicker() {
    const v = this.version, draft = this.newDraft, task = this.state.task;
    if (this.newDraft && !this.state.agent) await this.configureNew();
    this.guard(v);
    if (draft !== this.newDraft || task !== this.state.task) return { filters: [], subTabs: [], options: [], favorites: [], legacy: false };
    if (this.state.legacyPicker) {
      const options = await this.preferences('model');
      return { filters: [], subTabs: [], options, favorites: [], legacy: true };
    }
    const read = (ch, args) => this.invoke(ch, args, v);
    let directory;
    try {
      const retained = !this.newDraft && !this.state.agentDeviceId && !this.state.modelGroupId && this.state.agent !== 'acp'
        ? retainedRoute(this.state.agent, this.state.provider, this.state.model) : null;
      directory = await this.readProviderCatalog(read, retained, () => this.version === v);
    } catch (e) {
      if (!missingPickerChannel(e)) throw e;
      const options = await this.preferences('model');
      return { filters: [], subTabs: [], options, favorites: [], legacy: true };
    }
    this.guard(v);
    if (!Array.isArray(directory?.providers)) {
      const options = await this.preferences('model');
      return { filters: [], subTabs: [], options, favorites: [], legacy: true };
    }
    const [availRaw, pluginsRaw, groupsRaw, pricingRaw, apiKeyRaw, favsRaw, bindingRaw, prefs, cachedFavs, quotas, remoteCatalogs] = await Promise.all([
      this.optionalRead('maker:list-available-agents', [], v, null),
      this.optionalRead('maker:list-plugin-engines', [], v, []),
      this.optionalRead('model-groups:get', [{ includeSourceRoutes: true }], v, null),
      this.optionalRead('maker:usage:model-pricing', [], v, null),
      this.optionalRead('maker:api-key:present', [], v, undefined),
      this.optionalRead(MODEL_FAVORITES_GET, [], v, null),
      !draft && task ? this.optionalRead('model-groups:get-session-binding', [{ sessionId: task }], v, null) : Promise.resolve(null),
      this.readPickerPrefs(),
      this.cache.read(this.key('model-favorites', this.state.device, '')),
      this.readPickerQuotas(directory.providers, v),
      this.readRemoteCatalogs(v),
    ]);
    this.guard(v);
    if (draft !== this.newDraft || task !== this.state.task) return { filters: [], subTabs: [], options: [], favorites: [], legacy: false };
    const availableAgents = Array.isArray(availRaw) && availRaw.length
      ? availRaw.filter(a => ['claude-code', 'codex', 'pi'].includes(a))
      : ['claude-code', 'codex', 'pi'];
    const capAgents = availableAgents.length ? availableAgents : ['claude-code', 'codex', 'pi'];
    const fastCapableByAgent = {};
    await Promise.all(capAgents.map(agent => this.optionalRead('maker:get-capabilities', [agent], v, null).then(caps => {
      if (caps && typeof caps.hasFastMode === 'boolean') fastCapableByAgent[agent] = caps.hasFastMode;
    })));
    this.guard(v);
    if (draft !== this.newDraft || task !== this.state.task) return { filters: [], subTabs: [], options: [], favorites: [], legacy: false };
    const pricing = pricingRaw?.pricing && typeof pricingRaw.pricing === 'object' ? pricingRaw.pricing
      : (pricingRaw && typeof pricingRaw === 'object' && !Array.isArray(pricingRaw) ? pricingRaw : null);
    const apiKeyPresent = typeof apiKeyRaw === 'boolean' ? apiKeyRaw
      : (typeof apiKeyRaw?.present === 'boolean' ? apiKeyRaw.present : undefined);
    const rawFavorites = favsRaw !== null ? safeParseFavorites(favsRaw) : safeParseFavorites(cachedFavs);
    if (favsRaw !== null) await this.cache.write(this.key('model-favorites', this.state.device, ''), rawFavorites).catch(() => {});
    const boundGroup = bindingRaw?.selection?.type === 'route' && bindingRaw.selection.id
      ? { id: bindingRaw.selection.id, name: bindingRaw.routeName || bindingRaw.selection.id } : null;
    if (!draft && boundGroup) this.show({ modelGroupId: boundGroup.id, modelGroupName: boundGroup.name });
    this.pickerProviders = directory.providers;
    this.modelVisibilityOverrides = directory.modelVisibilityOverrides;
    this.accountProvider = directory.providers.find(provider => provider.id === this.state.provider);
    this.pickerContext = {
      v, draft, task, directory,
      availableAgents: capAgents,
      pluginEngines: normalizePluginEngines(pluginsRaw),
      modelGroups: normalizeModelGroups(groupsRaw),
      remoteCatalogs,
      pricing,
      apiKeyPresent,
      quotas,
      rawFavorites,
      fastCapableByAgent,
      presets: prefs.presets,
      engineOverrides: prefs.engineOverrides,
    };
    return this.rebuildUnifiedPicker();
  }

  async preferences(kind) {
    const v = this.version, draft = this.newDraft, task = this.state.task;
    if (this.newDraft && !this.state.agent) await this.configureNew();
    this.guard(v);
    if (draft !== this.newDraft || task !== this.state.task) return [];
    const agent = this.state.agent;
    const options = kind === 'model' ? await this.readModels() : await this.readOptions(kind, v, this.state.agent);
    this.guard(v);
    if (draft !== this.newDraft || task !== this.state.task || agent !== this.state.agent) return [];
    this.preferenceList = { v, kind, options, draft, task, agent };
    return options;
  }
  preferenceOption(kind, value, list = this.preferenceList) {
    const v = this.version, task = this.state.task;
    const option = list?.options.find(o => o.id === value);
    if ((!this.newDraft && (!this.ready || !task)) || !this.state.linked || this.state.running || !option ||
        list !== this.preferenceList || list.v !== v || list.draft !== this.newDraft || list.task !== task ||
        (!list.unified && list.agent !== this.state.agent) || list.kind !== kind) throw new Error('请重新选择当前任务的选项');
    return option;
  }

  async pickerCapabilities(list, agent = list.agent) {
    list.capabilitiesByAgent ??= {};
    if (!list.capabilitiesByAgent[agent]) {
      list.capabilitiesByAgent[agent] = this.invoke('maker:get-capabilities', [agent], list.v).catch(error => {
        if (missingPickerChannel(error)) return {};
        delete list.capabilitiesByAgent[agent];
        throw error;
      });
    }
    return list.capabilitiesByAgent[agent];
  }

  optionPresetKey(option, agent) {
    if (option.kind === 'group') return JSON.stringify(['group', option.modelGroupId]);
    if (option.kind === 'plugin') return JSON.stringify(['acp', option.provider, option.model]);
    return JSON.stringify([agent || option.agent || this.state.agent, option.provider || '', option.model]);
  }

  isOptionSelected(option) {
    return selectedModel(option, this.state.model, this.state.provider, this.state.agent, this.state.agentDeviceId, this.state.modelGroupId);
  }

  async modelSettings(id, inspect = true) {
    const list = this.preferenceList, option = this.preferenceOption('model', id, list);
    const targetAgent = option.agent || list.agent;
    const presetKey = this.optionPresetKey(option, targetAgent);
    const key = this.key(JSON.stringify(['model-parameters', targetAgent, option.provider || '', option.model]), this.state.device, '');
    const savedFromCtx = this.pickerContext?.presets?.[presetKey];
    const saved = savedFromCtx || await this.cache.read(key);
    this.preferenceOption('model', id, list);
    const checkSpeed = option.supportsFast && (inspect || saved?.fastMode !== undefined) && !list.unified;
    const caps = checkSpeed ? await this.pickerCapabilities(list, targetAgent) : undefined;
    this.preferenceOption('model', id, list);
    const supportsFast = !!option.supportsFast && (!checkSpeed || caps?.hasFastMode === true);
    const active = this.isOptionSelected(option);
    const params = modelParameters({ ...option, supportsFast, supportsUltrafast: supportsFast && option.supportsUltrafast },
      saved, active ? this.state : undefined);
    return {
      ...params,
      supportsFast,
      supportsUltrafast: supportsFast && !!option.supportsUltrafast,
      key,
      presetKey,
      kind: option.kind || 'model',
      agent: targetAgent,
      agents: option.agents || (targetAgent ? [targetAgent] : []),
      recommendedAgent: option.recommendedAgent || targetAgent,
      favorite: !!option.favorite,
      favoriteUid: option.favoriteUid || '',
      contextLabel: option.contextLabel || '',
      priceLine: option.priceLine || '',
      discountLabel: option.discountLabel || '',
      quotaLabel: option.quotaLabel || '',
      providerTitle: option.providerTitle || option.summary || '',
      remoteDeviceName: option.remoteDeviceName || '',
      strategyLabel: option.strategyLabel || '',
      sourceCount: option.sourceCount || 0,
      disabledReason: option.disabledReason || '',
    };
  }

  async setModelParameter(id, change) {
    const list = this.preferenceList, option = this.preferenceOption('model', id, list);
    const settings = await this.modelSettings(id);
    this.preferenceOption('model', id, list);
    if (change.agent !== undefined) {
      if (!option.agents?.includes(change.agent)) throw feedbackError('action_unavailable');
      const nextAgent = change.agent;
      const cap = option.capabilitiesByAgent?.[nextAgent];
      const nextModel = cap?.wireModelId || option.model;
      const nextEfforts = cap?.efforts || option.efforts || [];
      const nextEffort = nextEfforts.includes(settings.effort) ? settings.effort : (cap?.defaultEffort || nextEfforts[0] || '');
      const nextFast = cap?.supportsFast ? settings.fastMode : false;
      const overrideKey = option.remoteDeviceId
        ? `${option.remoteDeviceId}:${modelKey(option.provider, option.canonicalModelId || option.model)}`
        : modelKey(option.provider, option.canonicalModelId || option.model);
      if (this.pickerContext) {
        if (nextAgent === option.recommendedAgent) delete this.pickerContext.engineOverrides[overrideKey];
        else this.pickerContext.engineOverrides[overrideKey] = nextAgent;
        await this.writePickerPrefs({ presets: this.pickerContext.presets, engineOverrides: this.pickerContext.engineOverrides });
      }
      let refreshPermission = null;
      if (this.isOptionSelected(option)) {
        if (this.newDraft) {
          const prevDefaultsAgent = this.newDefaultsAgent(this.state.modelGroupId ? '' : this.state.agent);
          Object.assign(this.newDraft, { agent: nextAgent, model: nextModel, provider: option.provider || this.state.provider, effort: nextEffort, fastMode: nextFast });
          this.show({ agent: nextAgent, model: nextModel, effort: nextEffort, fastMode: nextFast });
          refreshPermission = () => this.refreshNewPermission(nextAgent, prevDefaultsAgent, list.v);
        } else if (nextAgent !== this.state.agent || (normalizeAgent(this.taskRow?.agentKind) && nextAgent !== normalizeAgent(this.taskRow?.agentKind))) {
          await this.switchSessionAgent(this.state.task, nextAgent, nextModel, option.provider || null, nextEffort || null, nextFast, option.remoteDeviceId, list.v);
        }
      }
      if (this.pickerContext) this.rebuildUnifiedPicker();
      if (refreshPermission) await refreshPermission();
      return { ...settings, agent: nextAgent, effort: nextEffort, fastMode: nextFast };
    }
    const effort = change.effort !== undefined;
    const field = effort ? 'effort' : 'fastMode';
    if (!effort && !settings.supportsFast) throw feedbackError('action_unavailable');
    const preset = modelParameters(option, { ...settings.preset, ...change }).preset;
    if (preset[field] === undefined || preset[field] !== change[field]) throw feedbackError('action_unavailable');
    if (this.isOptionSelected(option)) {
      if (this.newDraft) {
        Object.assign(this.newDraft, { model: option.model, provider: option.provider || this.state.provider }, change);
        this.show(change);
      } else {
        const args = effort && option.kind === 'group'
          ? [this.state.task, change[field], { taskChoice: true }]
          : [this.state.task, change[field]];
        const reply = await this.invoke(effort ? 'maker:set-effort' : 'maker:set-fast-mode', args, list.v);
        this.checkModelReply(reply);
        this.preferenceOption('model', id, list);
        await this.readTaskPreferences(list.task, list.v);
        if (!this.isOptionSelected(option) || this.state[field] !== change[field]) throw feedbackError('action_unavailable');
      }
    }
    await this.cache.write(settings.key, preset);
    if (this.pickerContext) {
      this.pickerContext.presets[settings.presetKey] = preset;
      await this.writePickerPrefs({ presets: this.pickerContext.presets, engineOverrides: this.pickerContext.engineOverrides });
      this.rebuildUnifiedPicker();
    } else {
      this.preferenceOption('model', id, list);
    }
    return { ...settings, ...change, preset };
  }

  async toggleModelFavorite(id) {
    const list = this.preferenceList, option = this.preferenceOption('model', id, list);
    const ctx = this.pickerContext;
    if (!ctx) throw feedbackError('action_unavailable');
    const mode = option.favorite ? 'remove' : 'add';
    const mutation = buildFavoriteMutation(ctx.rawFavorites, option, mode, option.favoriteUid);
    if (!mutation) return { favorite: !!option.favorite, snapshot: this.modelPickerSnapshot() };
    let updated = null;
    try {
      const reply = await this.invoke(MODEL_FAVORITES_APPLY, [mutation], list.v);
      const parsed = safeParseFavorites(reply);
      if (parsed.length || Array.isArray(reply) || Array.isArray(reply?.items)) updated = parsed;
    } catch (error) {
      if (!missingPickerChannel(error)) throw error;
    }
    if (updated) {
      ctx.rawFavorites = updated;
    } else if (mode === 'remove') {
      ctx.rawFavorites = ctx.rawFavorites.filter(item => item.uid !== option.favoriteUid);
    } else {
      ctx.rawFavorites = [...ctx.rawFavorites, { ...mutation.item, uid: util.generateRandomUUID(true) }];
    }
    await this.cache.write(this.key('model-favorites', this.state.device, ''), ctx.rawFavorites).catch(() => {});
    const snapshot = this.rebuildUnifiedPicker();
    return { favorite: mode === 'add', snapshot };
  }

  async restoreModelRecommended(id) {
    const list = this.preferenceList, option = this.preferenceOption('model', id, list);
    const settings = await this.modelSettings(id, false);
    const ctx = this.pickerContext;
    const recAgent = option.recommendedAgent || option.agent || this.state.agent;
    const cap = option.capabilitiesByAgent?.[recAgent];
    const recModel = cap?.wireModelId || option.model;
    const recEffort = cap?.defaultEffort || option.defaultEffort || '';
    const recFast = false;
    await this.cache.write(settings.key, null);
    if (ctx) {
      delete ctx.presets[settings.presetKey];
      if (option.kind === 'model') {
        const overrideKey = option.remoteDeviceId
          ? `${option.remoteDeviceId}:${modelKey(option.provider, option.canonicalModelId || option.model)}`
          : modelKey(option.provider, option.canonicalModelId || option.model);
        delete ctx.engineOverrides[overrideKey];
      }
      await this.writePickerPrefs({ presets: ctx.presets, engineOverrides: ctx.engineOverrides });
    }
    let refreshPermission = null;
    if (this.isOptionSelected(option)) {
      if (this.newDraft) {
        const prevDefaultsAgent = this.newDefaultsAgent(this.state.modelGroupId ? '' : this.state.agent);
        Object.assign(this.newDraft, { agent: recAgent, model: recModel, effort: recEffort, fastMode: recFast });
        this.show({ agent: recAgent, model: recModel, effort: recEffort, fastMode: recFast });
        refreshPermission = () => this.refreshNewPermission(option.kind === 'group' ? '' : recAgent, prevDefaultsAgent, list.v);
      } else if (option.kind !== 'group' && recAgent && (recAgent !== this.state.agent || (normalizeAgent(this.taskRow?.agentKind) && recAgent !== normalizeAgent(this.taskRow?.agentKind)))) {
        await this.switchSessionAgent(this.state.task, recAgent, recModel, option.provider || null, recEffort || null, recFast, option.remoteDeviceId, list.v);
      } else {
        if (recEffort && recEffort !== this.state.effort) {
          const reply = await this.invoke('maker:set-effort', [this.state.task, recEffort], list.v);
          this.checkModelReply(reply);
        }
        if (this.state.fastMode) {
          const reply = await this.invoke('maker:set-fast-mode', [this.state.task, false], list.v);
          this.checkModelReply(reply);
        }
        await this.readTaskPreferences(list.task, list.v);
      }
    }
    const snapshot = ctx ? this.rebuildUnifiedPicker() : null;
    if (refreshPermission) await refreshPermission();
    const nextOption = snapshot?.options.find(o => o.provider === option.provider && o.model === recModel) || option;
    const nextSettings = await this.modelSettings(nextOption.id, false);
    return { settings: nextSettings, snapshot, optionId: nextOption.id };
  }

  async setComposerEffort(effort) {
    if (!effort || !this.state.linked || this.state.running) throw feedbackError('action_unavailable');
    if (this.newDraft) {
      this.newDraft.effort = effort;
      this.show({ effort });
      return;
    }
    const v = this.version, task = this.state.task;
    if (!this.ready || !task) throw feedbackError('action_unavailable');
    const args = this.state.modelGroupId ? [task, effort, { taskChoice: true }] : [task, effort];
    const reply = await this.invoke('maker:set-effort', args, v);
    this.checkModelReply(reply);
    await this.readTaskPreferences(task, v);
  }

  checkModelReply(reply) {
    const needsConfirmation = reply !== null && typeof reply === 'object' &&
      ('contextWindowConfirmationRequired' in reply || 'contextTokensForConfirmation' in reply);
    const pendingUntilSend = reply?.deferred === true && reply?.pendingUntilSend === true && reply?.superseded !== true;
    if ((reply?.deferred && !pendingUntilSend) || reply?.superseded || needsConfirmation) throw feedbackError('action_unavailable');
  }

  async readSessionAgentSwitchIntent(task, v) {
    try {
      return pendingIntentOrNull(await this.invoke('maker:get-session-agent-switch-intent', [task], v));
    } catch (error) {
      this.guard(v);
      if (missingPickerChannel(error) || error?.code === 'UNSUPPORTED_CAPABILITY') return undefined;
      throw error;
    }
  }

  async switchSessionAgent(task, targetAgent, model, providerId, effort, fastMode, remoteDeviceId, v) {
    const shared = isSharedTaskPeer(this.state.device);
    const targetDevice = shared ? '' : (remoteDeviceId || '');
    const wasRemote = !shared && !!(this.state.agentDeviceId || this.taskRow?.agentDeviceId);
    const args = targetDevice
      ? [task, targetAgent, model, providerId || null, effort || null, fastMode ?? null, { agentDeviceId: targetDevice }]
      : (wasRemote
        ? [task, targetAgent, model, providerId || null, effort || null, fastMode ?? null, { agentDeviceId: null }]
        : [task, targetAgent, model, providerId || null, effort || null, fastMode ?? null]);
    const reply = await this.invoke('maker:switch-session-agent', args, v);
    if (reply?.ok === false || reply?.error || reply?.superseded || reply?.sameEngineSuperseded) {
      throw new Error(reply.error || feedbackText('action_unavailable'));
    }
    const readTick = this.prefTick || 0;
    const readPolicyTick = this.policyTick || 0;
    const [row, liveIntent] = await Promise.all([
      this.invoke('local-db:sessions:get', [task], v),
      this.readSessionAgentSwitchIntent(task, v),
    ]);
    this.guard(v);
    if (row?.id === task && this.state.task === task) {
      if (readTick !== (this.prefTick || 0)) return reply;
      const policyChanged = readPolicyTick !== (this.policyTick || 0);
      const prevRow = this.taskRow;
      const nextRow = policyChanged && prevRow
        ? { ...row, permissionMode: prevRow.permissionMode, planModeEnabled: prevRow.planModeEnabled }
        : row;
      this.taskRow = nextRow;
      this.prefTick = readTick + 1;
      const permission = policyChanged ? this.state.permission : (nextRow.permissionMode || this.state.permission);
      const intent = liveIntent !== undefined ? liveIntent : pendingIntentOrNull(nextRow.agentSwitchIntent);
      if (intent) {
        this.switchIntent = intent;
        this.show({
          ...preferenceState(nextRow, intent),
          permission,
          canEditHistory: false,
        });
      } else if (liveIntent === undefined && reply?.deferred) {
        this.switchIntent = {
          targetAgentKind: normalizeAgent(targetAgent),
          model,
          providerId: providerId || '',
          agentDeviceId: targetDevice || null,
          effort: effort || '',
          fastMode: fastMode || false,
        };
        this.show({
          agent: normalizeAgent(targetAgent),
          model,
          provider: providerId || '',
          agentDeviceId: targetDevice,
          effort: effort || '',
          fastMode: fastMode || false,
          permission,
          canEditHistory: false,
        });
      } else {
        this.switchIntent = null;
        this.show({
          ...preferenceState(nextRow, null),
          permission,
          canEditHistory: !!nextRow.workingDir && !nextRow.agentDeviceId,
        });
      }
    } else if (readTick === (this.prefTick || 0)) {
      this.show({
        agent: normalizeAgent(targetAgent),
        model,
        provider: providerId || '',
        agentDeviceId: targetDevice,
        effort: effort || '',
        fastMode: fastMode || false,
      });
    }
    return reply;
  }

  async readTaskPreferences(task, v) {
    const readTick = this.prefTick || 0;
    const readPolicyTick = this.policyTick || 0;
    const [row, liveIntent] = await Promise.all([
      this.invoke('local-db:sessions:get', [task], v),
      this.readSessionAgentSwitchIntent(task, v),
    ]);
    if (row?.id !== task || this.state.task !== task) throw feedbackError('action_unavailable');
    if (readTick !== (this.prefTick || 0)) return this.taskRow || row;
    const policyChanged = readPolicyTick !== (this.policyTick || 0);
    const prevRow = this.taskRow;
    const nextRow = policyChanged && prevRow
      ? { ...row, permissionMode: prevRow.permissionMode, planModeEnabled: prevRow.planModeEnabled }
      : row;
    this.taskRow = nextRow;
    this.prefTick = readTick + 1;
    const permission = policyChanged ? this.state.permission : (nextRow.permissionMode || '');
    const intent = liveIntent !== undefined ? liveIntent : pendingIntentOrNull(nextRow.agentSwitchIntent);
    this.switchIntent = intent;
    this.show({
      ...preferenceState(nextRow, intent),
      permission,
      canEditHistory: !!nextRow.workingDir && !nextRow.agentDeviceId && !intent,
    });
    return nextRow;
  }

  newDefaultsAgent(agent) {
    return agent && agent !== 'acp' ? agent : 'codex';
  }

  async refreshNewPermission(agent, prevDefaultsAgent, version = this.version) {
    const draft = this.newDraft;
    if (!draft || draft.permission) return;
    const nextDefaultsAgent = this.newDefaultsAgent(agent);
    const currentDefaultsAgent = draft.permissionAgent ?? prevDefaultsAgent;
    if (nextDefaultsAgent === currentDefaultsAgent) {
      this.newPermissionRequest = null;
      return;
    }
    const request = {};
    this.newPermissionRequest = request;
    const defaults = await this.invoke('maker:get-new-maker-defaults', [nextDefaultsAgent], version);
    if (this.newDraft !== draft || this.version !== version || draft.permission || this.newPermissionRequest !== request) return;
    draft.permissionAgent = nextDefaultsAgent;
    this.show({ permission: permissionModeOrAsk(defaults?.permissionMode) });
  }

  async applyPreference(kind, value) {
    if (this.newDraft) return this.writePreference(kind, value);
    const option = this.preferenceOption(kind, value), version = this.version;
    const field = kind === 'model' ? 'choosingModel' : 'choosingPermission';
    if (!option.disabled) this.show({ [field]: kind === 'model' ? option : value });
    try { await this.writePreference(kind, value); }
    finally { if (version === this.version) this.show({ [field]: undefined }); }
  }
  async writePreference(kind, value) {
    const list = this.preferenceList, option = this.preferenceOption(kind, value, list);
    const v = list.v, task = this.state.task;
    if (kind === 'model' && option.disabled) throw new Error(option.disabledReason || feedbackText('action_unavailable'));
    if (!this.newDraft && kind === 'model' && this.isOptionSelected(option)) return;
    const settings = kind === 'model' ? await this.modelSettings(value, false) : null;
    this.preferenceOption(kind, value, list);
    if (this.newDraft) {
      if (kind === 'model') {
        const prevDefaultsAgent = this.newDefaultsAgent(this.state.modelGroupId ? '' : this.state.agent);
        if (option.kind === 'group') {
          const patch = { model: option.model, provider: MODEL_GROUPS_FILTER_ID, modelGroupId: option.modelGroupId, modelGroupName: option.title, agentDeviceId: '', effort: settings.effort, fastMode: false };
          Object.assign(this.newDraft, patch);
          this.show(patch);
          await this.refreshNewPermission('', prevDefaultsAgent, v);
        } else {
          const provider = option.provider || option.runtimeProvider || '';
          const targetAgent = option.agent || this.state.agent;
          const patch = { agent: targetAgent, model: option.model, provider, agentDeviceId: option.remoteDeviceId || '', modelGroupId: '', modelGroupName: '', effort: settings.effort, fastMode: settings.fastMode };
          Object.assign(this.newDraft, patch);
          this.show(patch);
          await this.refreshNewPermission(targetAgent, prevDefaultsAgent, v);
        }
      } else {
        this.newPermissionRequest = null;
        this.newDraft.permission = value;
        this.show({ permission: value });
      }
      return;
    }
    if (kind !== 'model') {
      this.checkModelReply(await this.invoke('maker:set-permission-mode', [task, value], v));
      await this.readTaskPreferences(task, v);
      return;
    }
    if (option.kind === 'group') {
      const resolved = await this.invoke('model-groups:resolve', [{
        selection: { type: 'route', id: option.modelGroupId },
        existingSession: true,
        ...(settings.effort ? { context: { effort: settings.effort, taskEffort: true } } : {}),
      }], v);
      this.preferenceOption(kind, value, list);
      if (resolved?.outcome !== 'routed' || !resolved.route?.model || !resolved.route?.providerId) {
        throw new Error(managementText(this.locale, 'models.modelGroups.picker.switchUnavailable', { name: option.title }) || feedbackText('action_unavailable'));
      }
      const shared = isSharedTaskPeer(this.state.device);
      const persistedAgent = normalizeAgent(this.taskRow?.agentKind);
      const persistedProvider = this.taskRow?.providerId || '';
      const route = resolved.route;
      const routeAgent = normalizeAgent(route.agentKind);
      const routeEffort = settings.effort || route.effort || '';
      const routeFast = route.fastMode || false;
      const routeDevice = route.agentDeviceId || '';
      const sameRunningAcpGroup = routeAgent === 'acp' &&
        (this.taskRow
          ? (persistedAgent === 'acp' && persistedProvider === (route.providerId || '') && (shared || routeDevice === (this.taskRow.agentDeviceId || '')))
          : (this.state.agent === 'acp' && this.state.provider === (route.providerId || '') && (shared || routeDevice === (this.state.agentDeviceId || ''))));
      const needSwitch = routeAgent !== this.state.agent ||
        (persistedAgent && routeAgent !== persistedAgent) ||
        (routeAgent === 'acp' && ((route.providerId || '') !== this.state.provider || (this.taskRow && (route.providerId || '') !== persistedProvider))) ||
        (!shared && (routeDevice !== (this.state.agentDeviceId || '') || routeDevice !== (this.taskRow?.agentDeviceId || '')));
      if (needSwitch || (sameRunningAcpGroup && this.switchIntent)) {
        await this.switchSessionAgent(task, routeAgent, route.model, route.providerId, routeEffort || null, routeFast, routeDevice, v);
      }
      if (!needSwitch || sameRunningAcpGroup) {
        this.checkModelReply(await this.invoke('maker:set-model', [task, route.model, route.providerId], v));
        if (routeEffort) this.checkModelReply(await this.invoke('maker:set-effort', [task, routeEffort, { taskChoice: true }], v));
      }
      await this.invoke('model-groups:bind-session', [{
        sessionId: task,
        selection: { type: 'route', id: option.modelGroupId },
        route: {
          agentKind: route.agentKind,
          providerId: route.providerId,
          model: route.model,
          ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
          ...(!route.agentDeviceId && route.accountId ? { accountId: route.accountId } : {}),
        },
        ...(settings.effort ? { taskEffort: true, taskEffortLevel: settings.effort } : {}),
      }], v);
      await this.readTaskPreferences(task, v);
      this.show({ modelGroupId: option.modelGroupId, modelGroupName: option.title, agentDeviceId: route.agentDeviceId || '' });
      return;
    }
    if (this.state.modelGroupId) {
      await this.optionalRead('model-groups:unbind-session', [{ sessionId: task }], v);
      this.show({ modelGroupId: '', modelGroupName: '' });
    }
    const shared = isSharedTaskPeer(this.state.device);
    const persistedAgent = normalizeAgent(this.taskRow?.agentKind);
    const persistedProvider = this.taskRow?.providerId || '';
    if (option.kind === 'plugin') {
      const sameRunningAcp = this.taskRow
        ? (persistedAgent === 'acp' && persistedProvider === option.provider && (shared || !this.taskRow.agentDeviceId))
        : (this.state.agent === 'acp' && this.state.provider === option.provider && (shared || !this.state.agentDeviceId));
      if (sameRunningAcp) {
        if (this.switchIntent || this.state.agent !== 'acp' || this.state.provider !== option.provider || (!shared && !!this.state.agentDeviceId)) {
          await this.switchSessionAgent(task, 'acp', option.model, option.provider, settings.effort || null, null, '', v);
        }
        this.checkModelReply(await this.invoke('maker:set-model', [task, option.model, option.provider], v));
        if (settings.effort) this.checkModelReply(await this.invoke('maker:set-effort', [task, settings.effort], v));
        await this.readTaskPreferences(task, v);
      } else {
        await this.switchSessionAgent(task, 'acp', option.model, option.provider, settings.effort || null, null, '', v);
      }
      return;
    }
    const targetAgent = option.agent || this.state.agent;
    const targetDevice = option.remoteDeviceId || '';
    const needSwitch = (targetAgent && (targetAgent !== this.state.agent || (persistedAgent && targetAgent !== persistedAgent))) ||
      (!shared && (targetDevice !== (this.state.agentDeviceId || '') || targetDevice !== (this.taskRow?.agentDeviceId || '')));
    if (needSwitch) {
      await this.switchSessionAgent(task, targetAgent, option.model, option.provider || null, settings.effort || null, settings.fastMode, targetDevice, v);
      return;
    }
    const tuned = Object.keys(settings.preset).length > 0;
    const atomic = tuned && (await this.pickerCapabilities(list, targetAgent))?.supportsModelWindowSwitchGuard === true;
    this.preferenceOption(kind, value, list);
    const args = atomic ? [task, option.model, option.provider || null, null, { effort: settings.effort || null, fastMode: settings.fastMode }] :
      option.provider ? [task, option.model, option.provider] : [task, option.model];
    this.checkModelReply(await this.invoke('maker:set-model', args, v));
    await this.readTaskPreferences(task, v);
    if (this.state.model !== option.model || (option.provider && this.state.provider !== option.provider)) throw feedbackError('action_unavailable');
    if (tuned && !atomic) {
      for (const [field, channel] of [['effort','maker:set-effort'], ['fastMode','maker:set-fast-mode']]) {
        const desired = settings.preset[field];
        if (desired === undefined || desired === this.state[field]) continue;
        this.preferenceOption(kind, value, list);
        this.checkModelReply(await this.invoke(channel, [task, desired], v));
        await this.readTaskPreferences(task, v);
        if (!this.isOptionSelected(option) || this.state[field] !== desired) throw feedbackError('action_unavailable');
      }
    }
    if (atomic && Object.entries(settings.preset).some(([key, expected]) => this.state[key] !== expected)) throw feedbackError('action_unavailable');
  }
  addFilePathToDraft(path) {
    if (!this.state.task || !this.state.taskDirectory || typeof path !== 'string' || !path ||
        /^[A-Za-z]:|^[\\\\/]|[\x00-\x1f]/.test(path) || path.split(/[\\\\/]/).some(part => !part || part === '..' || part === '.')) return;
    const token = serializeAtResource({type:'file',relPath:path});
    const existing=this.state.draft || '';
    if (!existing.includes(token)) this.editDraft(existing+(existing && !/\s$/.test(existing)?' ':'')+token+' ');
  }
  async pendingWorktreeCleanup() {
    if (!this.session || !this.state.device || this.state.task) return '';
    const v=this.version;
    const pending=await this.cache.read(this.key('creation'));
    this.guard(v);
    return pending?.treeRequest && !pending.treePath ? pending.treeRequest.recoveryKey : '';
  }
  async worktreeChoices(project, list = false) {
    if (!project || !this.state.linked || this.state.task) return;
    const v=this.version;
    const detection=await this.invoke('worktree:detect-cwd',[{cwd:project}],v);
    const choice=resolveWorktreeEligibility(detection || {},project);
    if (choice.status !== 'eligible') return;
    const branches=list ? (await this.invoke('worktree:list-branches',[{baseRepo:choice.baseRepo}],v))?.branches : [];
    this.guard(v);
    return {status:choice.status, baseRepo:choice.baseRepo, sourceBranch:choice.sourceBranch,
      branches:[...new Set([choice.sourceBranch,...(Array.isArray(branches)?branches.filter(branch=>typeof branch==='string' && branch):[])])]};
  }
  async canCreateWithModel(agent, providerId, modelId, isHostDefault, version) {
    if (this.state.legacyPicker) return isHostDefault;
    let catalog;
    try {
      catalog = await this.readProviderCatalog((ch, args) => this.invoke(ch, args, version), null, () => this.version === version);
    } catch (error) {
      if (missingPickerChannel(error)) return isHostDefault;
      throw error;
    }
    const sections = buildMobileModelSections({ providers: catalog?.providers || [], agentKind: agent,
      selectedProviderId: providerId, selectedModelId: modelId, visibilityOverrides: catalog?.modelVisibilityOverrides });
    return flattenProviderSections(sections.sections).some(r => r.provider.id === providerId && r.model.id === modelId);
  }
  async create(title, project = '', firstText = '', engine = '', draftOnly = false, worktree, cleanupKey) {
    if (this.creating) return this.creating;
    this.creating = this.afterUpload(() => this.createTask(title.trim(), project, firstText, engine, draftOnly, worktree, cleanupKey), true).finally(() => { this.creating = null; });
    return this.creating;
  }
  async createTask(title, project, firstText, engine, draftOnly, worktree, cleanupKey) {
    const version = this.version;
    if (!this.state.linked || this.state.task) throw new Error('请选择执行电脑');
    const key = this.key('creation');
    let intent = await this.cache.read(key);
    this.guard(version);
    const attachments = this.newDraft ? this.state.attachments.slice() : [];
    const options = {};
    if (worktree) {
      if (!project || !worktree.baseRepo || !worktree.sourceBranch) throw feedbackError('action_unavailable');
      options.worktree={baseRepo:worktree.baseRepo,sourceBranch:worktree.sourceBranch};
    }
    if (this.newDraft?.modelGroupId) Object.assign(options, { modelGroupId: this.newDraft.modelGroupId, modelGroupName: this.newDraft.modelGroupName || '' });
    if (this.newDraft?.model && !this.newDraft?.modelGroupId) Object.assign(options, { model: this.newDraft.model,
      provider: this.newDraft.provider || '', agent: this.newDraft.agent || this.state.agent,
      ...(this.newDraft.agentDeviceId ? { agentDeviceId: this.newDraft.agentDeviceId } : {}) });
    if (this.newDraft?.effort !== undefined) options.effort = this.newDraft.effort;
    if (this.newDraft?.fastMode !== undefined) options.fastMode = this.newDraft.fastMode;
    if (this.newDraft?.permission) Object.assign(options, { permission: this.newDraft.permission, agent: options.agent || this.state.agent });
    if (!intent) {
      intent = { id: util.generateRandomUUID(true), title, project, firstText, engine, attachments, options, draftOnly };
      await this.cache.write(key, intent);
    }
    let sameInput = !!intent.draftOnly === draftOnly && (intent.firstText || '') === firstText && (intent.project || '') === project && (intent.title || '') === title && (intent.engine || '') === engine &&
      JSON.stringify((intent.attachments || []).map(a => a.id)) === JSON.stringify(attachments.map(a => a.id)) &&
      JSON.stringify(intent.options || {}) === JSON.stringify(options);
    const existing = await this.invoke('local-db:sessions:get-many', [[intent.id]], version);
    const row = existing.find(r => r.id === intent.id);
    if (!row && !sameInput && intent.failed && !intent.uncertain && !intent.treeRequest && !intent.treePath) {
      intent = { id: intent.id, title, project, firstText, engine, attachments, options, draftOnly };
      await this.cache.write(key, intent);
      this.guard(version);
      sameInput = true;
    }
    if (!row) {
      const markCreateFailed = async () => {
        if (intent.uncertain || intent.treeRequest || intent.treePath) return;
        intent.failed = true;
        await this.cache.write(key, intent);
        this.guard(version);
      };
      const requested = intent.engine || intent.options?.agent || '';
      if (requested && requested !== 'acp' && !intent.options?.modelGroupId && !(await this.engines()).includes(requested)) {
        await markCreateFailed();
        throw new Error('所选引擎在当前电脑上不可用');
      }
      let defaults = await this.invoke('maker:get-new-maker-defaults', [requested && requested !== 'acp' ? requested : 'codex'], version);
      let agentKind = requested || defaults.selectedAgentKind;
      let model = intent.options?.model || defaults.model;
      let providerId = (intent.options?.model ? intent.options.provider : defaults.providerId) || undefined;
      let agentDeviceId = intent.options?.agentDeviceId || undefined;
      let resolvedGroupRoute = null;
      if (intent.options?.modelGroupId) {
        const resolved = await this.invoke('model-groups:resolve', [{
          selection: { type: 'route', id: intent.options.modelGroupId },
          ...(intent.options.effort ? { context: { effort: intent.options.effort, taskEffort: true } } : {}),
        }], version);
        if (resolved?.outcome !== 'routed' || !resolved.route?.model || !resolved.route?.providerId) {
          await this.cache.write(key, null);
          throw new Error(managementText(this.locale, 'models.modelGroups.picker.switchUnavailable', { name: intent.options.modelGroupName || intent.options.modelGroupId }) || '所选智能模型暂不可用，请重新选择');
        }
        resolvedGroupRoute = resolved.route;
        agentKind = resolvedGroupRoute.agentKind === 'cc' ? 'claude-code' : resolvedGroupRoute.agentKind;
        model = resolvedGroupRoute.model;
        providerId = resolvedGroupRoute.providerId;
        agentDeviceId = resolvedGroupRoute.agentDeviceId || undefined;
      } else {
        if (!agentKind) {
          const available = await this.invoke('maker:list-available-agents', [], version);
          agentKind = available.find(agent => ['codex','claude-code','pi'].includes(agent));
          if (!agentKind) {
            await markCreateFailed();
            throw new Error('电脑上没有可用于新任务的引擎');
          }
        }
        if (!requested && agentKind !== 'codex') defaults = await this.invoke('maker:get-new-maker-defaults', [agentKind], version);
        model = intent.options?.model || defaults.model;
        providerId = (intent.options?.model ? intent.options.provider : defaults.providerId) || undefined;
        if (!model) {
          await markCreateFailed();
          throw new Error('请先在这台电脑上选择新任务的默认模型');
        }
        const defaultModel = model === defaults.model && (!intent.options?.model || (intent.options.provider || '') === (defaults.providerId || ''));
        if (intent.options?.provider && agentKind !== 'acp' && !agentDeviceId && !await this.canCreateWithModel(agentKind, intent.options.provider, model, defaultModel, version)) {
          await this.cache.write(key, null);
          throw new Error('所选模型或来源已变更，请重新选择');
        }
      }
      if (intent.options?.worktree && !intent.treePath) {
        const selection=intent.options.worktree;
        const eligible=await this.worktreeChoices(intent.project,true);
        if (!eligible || eligible.baseRepo!==selection.baseRepo || !eligible.branches.includes(selection.sourceBranch)) {
          if (!intent.treeRequest) await this.cache.write(key,null);
          throw feedbackError('action_unavailable');
        }
        if (intent.treeRequest) {
          if (cleanupKey !== intent.treeRequest.recoveryKey) throw feedbackError('worktree_pending');
          const ack=await this.invoke('worktree:cancel-precreated',[{sessionId:intent.id,recoveryKey:intent.treeRequest.recoveryKey}],version);
          if (ack?.discarded!==true) throw feedbackError('action_unavailable');
          intent.id=util.generateRandomUUID(true);
        }
        intent.treeRequest=buildWorktreeCreateRequest({sessionId:intent.id,eligibility:eligible,sourceBranch:selection.sourceBranch,
          suggestedName:null,recoveryKey:util.generateRandomUUID(true)});
        await this.cache.write(key,intent);
        this.guard(version);
        const tree=parseWorktreeCreateResult(await this.invoke('worktree:create',[intent.treeRequest],version),intent.treeRequest);
        if (!tree) throw feedbackError('action_unavailable');
        if (!tree.ok) { await this.cache.write(key,null); throw new Error(tree.error.message); }
        intent.treePath=tree.meta.path;
        await this.cache.write(key,intent);
        this.guard(version);
      }
      const defaultModel = !resolvedGroupRoute && model === defaults.model && (!intent.options?.model || (intent.options.provider || '') === (defaults.providerId || ''));
      const createPayload = {
        id: intent.id,
        workspaceKind: intent.project ? 'project' : 'dialogue',
        ...(intent.project ? { workingDir: intent.treePath || intent.project } : {}),
        agentKind,
        model,
        providerId,
        ...(agentDeviceId ? { agentDeviceId } : {}),
        effort: intent.options?.effort ?? (resolvedGroupRoute?.effort || (defaultModel ? defaults.effort || '' : '')),
        fastMode: intent.options?.fastMode ?? (resolvedGroupRoute?.fastMode ?? (defaultModel ? defaults.fastMode : undefined)),
        permissionMode: permissionModeOrAsk(intent.options?.permission || defaults.permissionMode),
      };
      const hadUncertain = !!intent.uncertain;
      if (!intent.uncertain || intent.failed) {
        intent.uncertain = true;
        delete intent.failed;
        await this.cache.write(key, intent);
        this.guard(version);
      }
      let result;
      try {
        result = await this.invoke('maker:create-session', [createPayload], version);
      } catch (error) {
        if (this.version === version && DEFINITIVE_CREATE_FAILURE_CODES.has(error?.code) && !hadUncertain && !intent.treeRequest && !intent.treePath) {
          delete intent.uncertain;
          intent.failed = true;
          await this.cache.write(key, intent).catch(() => {});
        }
        throw error;
      }
      if (result?.sessionId !== intent.id) throw new Error('电脑返回的任务与创建请求不一致');
      if (intent.options?.modelGroupId && resolvedGroupRoute) {
        await this.optionalRead('model-groups:bind-session', [{
          sessionId: intent.id,
          selection: { type: 'route', id: intent.options.modelGroupId },
          route: {
            agentKind: resolvedGroupRoute.agentKind,
            providerId: resolvedGroupRoute.providerId,
            model: resolvedGroupRoute.model,
            ...(resolvedGroupRoute.agentDeviceId ? { agentDeviceId: resolvedGroupRoute.agentDeviceId } : {}),
            ...(!resolvedGroupRoute.agentDeviceId && resolvedGroupRoute.accountId ? { accountId: resolvedGroupRoute.accountId } : {}),
          },
          ...(intent.options.effort ? { taskEffort: true, taskEffortLevel: intent.options.effort } : {}),
        }], version);
      }
    }
    if (intent.title && row?.title !== intent.title) await this.invoke('local-db:sessions:patch-meta', [intent.id, { title: intent.title }], version);
    const createdRow = { ...row, id: intent.id, title: intent.title || row?.title || '新任务', projectDir: row?.projectDir || intent.treePath || intent.project,
      workspaceKind: intent.project ? 'project' : 'dialogue', agentKind: row?.agentKind || intent.engine || this.state.agent };
    this.home?.metadata(this.state.device, intent.id, createdRow);
    const tasks = [homeTask(createdRow), ...this.state.tasks.filter(t => t.id !== intent.id)];
    this.show({ tasks });
    await this.cache.write(this.key('tasks-v2'), this.cacheableTasks(this.state.device, tasks));
    this.guard(version);
    await this.openTask(intent.id);
    const opened = this.version;
    if (this.state.task !== intent.id || this.session?.id !== key[0] || this.state.device !== key[1]) return;
    if (intent.attachments?.length) {
      await this.setAttachments(intent.attachments);
      this.guard(opened);
    }
    if (intent.firstText) {
      this.editDraft(intent.firstText);
      await this.flushDraft();
      this.guard(opened);
    }
    if (sameInput) await this.cache.write([key[0], key[1], '', 'new-draft'], null);
    this.guard(opened);
    await this.cache.write(key, null);
    this.guard(opened);
    if (!sameInput) {
      this.show({ error: '已恢复上次创建的任务，请核对草稿和项目后发送' });
      return;
    }
    if (!intent.draftOnly && (intent.firstText || intent.attachments?.length)) await this.send(intent.firstText || '');
    return true;
  }
  async checkDelivery() {
    if (!this.ready || !this.state.linked) throw new Error('请先连接任务');
    await this.reconcile(this.version);
  }
  async retryTaskError() {
    if (!this.ready || !this.state.task || !this.state.linked) throw feedbackError('action_unavailable');
    const version = this.version;
    const starting = this.taskStop.resume();
    let result;
    try {
      result = await this.withoutTaskError('maker:input:retry-last-error', () => {
        if (this.taskStop.starting === starting) this.taskStop.clearStart();
      });
    } catch (error) {
      this.taskStop.resumed(starting, false);
      throw error;
    }
    this.taskStop.resumed(starting, true);
    if (result && typeof result === 'object') queueProjection(this, result);
    else await this.reconcile(version);
  }
  async withoutTaskError(channel, failed = () => {}) {
    const version = this.version, error = this.state.taskError;
    this.hiddenError = error?.rawError;
    this.show({ taskError: undefined });
    try {
      const result = await this.invoke(channel, [this.state.task], version);
      this.guard(version);
      this.hiddenError = undefined;
      return result;
    } catch (reason) {
      if (version === this.version) {
        this.hiddenError = undefined;
        failed();
        this.show({ taskError: this.state.taskError || error });
      }
      throw reason;
    }
  }
  async cancelUsageLimitWait() {
    if (!this.ready || !this.state.task || !this.state.linked || !this.state.taskError?.resumeAt) throw feedbackError('action_unavailable');
    const version = this.version, error = this.state.taskError;
    const projection = await this.invoke('maker:input:cancel-usage-limit-wait', [this.state.task], version);
    this.guard(version);
    if (this.state.taskError === error) queueProjection(this, projection);
  }
  async clearTaskError() {
    if (!this.ready || !this.state.task || !this.state.linked) throw feedbackError('action_unavailable');
    const result = await this.withoutTaskError('maker:input:clear-error');
    if (result && typeof result === 'object') queueProjection(this, result);
  }
  async reconcile(version) {
    const pending = this.pending;
    const task = this.state.task;
    if (pending?.awaitingRewind) {
      if (!this.state.editSubmitting) this.show({ delivery: feedbackText('edit_unconfirmed'), pendingLabel: pending.text,
        editRecoverable: true, retryable: false });
      return false;
    }
    const ids = pending ? [task, { deliveryClientIds: [pending.id] }] : [task];
    const epoch = this.queueEpoch;
    const projection = await this.invoke('maker:input:get-projection', ids, version);
    this.deliverySupported = projection?.inputDeliveryVersion === 1;
    if (epoch === this.queueEpoch) queueProjection(this,projection);
    if (!pending || this.pending !== pending) return;
    const receipt = projection?.deliveryReceipts?.find(r => r.clientId === pending.id);
    const accepted = ['accepted','pending','removed'].includes(receipt?.state) ||
      projection?.pendingQueue?.some(r => r.clientId === pending.id) ||
      this.state.messages.some(r => r.clientId === pending.id || r.id === pending.id);
    if (accepted) return this.acknowledge(pending, version);
    if (!this.deliverySupported) {
      try {
        const around = await this.invoke('local-db:messages:around-client-id', [task, pending.id, { radius: 1 }], version);
        const found = Array.isArray(around) ? around : around?.messages;
        if (found?.some(row => row.sessionId === task && row.clientId === pending.id)) return this.acknowledge(pending, version);
      } catch (error) {
        this.guard(version);
        if (!['NOT_FOUND','CHANNEL_NOT_ALLOWED'].includes(error.code)) throw error;
      }
    }
    if (this.taskStop.outgoing?.id !== pending.id) this.taskStop.uncertain(pending.id);
    const retryable = receipt?.state === 'unknown' && pending.retrySafe === true;
    this.show({ retryable, delivery: retryable ? feedbackText('send_not_received') : feedbackText('send_receipt') });
    return retryable;
  }
  async acknowledge(pending, version) {
    this.guard(version);
    this.taskStop.arrived(pending.id);
    const key = this.key('outbox');
    if (pending.restorePlan && this.state.permission === 'plan') {
      try {
        const row = await this.invoke('local-db:sessions:get',[this.state.task],version);
        if (row?.permissionMode === 'plan') {
          const restored = await this.invoke('maker:set-permission-mode',[this.state.task,pending.restorePlan],version);
          if (!(restored?.ok === false || restored?.superseded || restored?.deferred)) {
            this.legacyPlan = undefined; this.show({planEnabled:false,permission:pending.restorePlan});
          }
        }
      } catch { this.guard(version); }
    }
    if (pending.editTarget || pending.independent) {
      await this.cache.write(key, null);
      if (this.pending === pending) {
        this.pending = null;
        this.show({ retryable: false, editRecoverable: false, delivery: '', pendingLabel: '' });
      }
      return;
    }
    const sent = new Set((pending.attachments || []).map(a => a.id));
    const sameDraftFiles = this.state.attachments.length === sent.size && this.state.attachments.every(a => sent.has(a.id));
    for (const file of pending.attachments || []) {
      const uri = this.localMedia.get(file.id);
      if (uri && file.path && file.mimeType?.startsWith('image/')) {
        this.recentImages.set(file.path, uri);
        if (this.recentImages.size > 20) this.recentImages.delete(this.recentImages.keys().next().value);
      }
      this.localMedia.delete(file.id);
    }
    if (sent.size) await this.setAttachments(this.state.attachments.filter(a => !sent.has(a.id)));
    this.guard(version);
    if (this.state.draft === pending.text && sameDraftFiles) this.editDraft('');
    this.show({ retryable: false, delivery: '' });
    await this.flushDraft();
    await this.cache.write(key, null);
    if (this.pending === pending) this.pending = null;
  }
  quoteCompanion(id) {
    const row = this.visibleMessages?.find(r => r.id === id && r.actions && r.clientId);
    if (!id) return this.show({ companionQuote: undefined });
    if (this.state.taskCompanion && row && !this.editing) this.show({ companionQuote: readChatReplyQuote({ clientId: row.clientId, role: row.role, excerpt: row.messageText || row.title }) });
  }
  async send(text) {
    if (this.sending) return this.sending;
    const editing = this.editing;
    const message = editing ? undefined : this.taskStop.begin();
    this.sending = this.afterUpload(() => editing ? this.submitMessageEdit(editing, this.state.draft) : this.sendOnce(text, message))
      .finally(() => { this.sending = null; this.taskStop.finish(message); });
    return this.sending;
  }
  async afterUpload(action, creating = false) {
    const transfer = this.transfer;
    if (!transfer) return this.state.failedFile ? false : action();
    if (!this.state.uploadPending || this.state.failedFile) return false;
    const version = this.version, target = this.newDraft, draft = this.state.draft, revision = transfer.revision;
    const wait = creating && target ? {} : null;
    if (wait) { this.createWait = wait; this.show({ waitingToCreate: true }); }
    try {
      const interrupted = new Promise(resolve => { transfer.interruptWait = resolve; });
      const uploaded = await Promise.race([transfer.finished, interrupted]);
      if (wait?.decision) await wait.decision;
      if (!uploaded || transfer.revision !== revision || version !== this.version || target !== this.newDraft ||
          (target && this.state.draft !== draft) || !this.state.linked || this.transfer || this.state.failedFile) return false;
    } finally {
      transfer.interruptWait = null;
      if (wait && this.createWait === wait) { this.createWait = null; this.show({ waitingToCreate: false }); }
    }
    return action();
  }
  async retryOriginal() {
    if (this.sending || !this.pending || !this.state.retryable) return;
    const message = this.taskStop.begin();
    this.sending = this.sendOnce(this.pending.text, message, true).finally(() => { this.sending = null; this.taskStop.finish(message); });
    return this.sending;
  }
  async sendOnce(text, message, original = false) {
    if ((!original && !text.trim() && !this.state.attachments.length) || this.transfer || !this.ready || !this.state.task || !this.state.linked) throw new Error('请先连接任务');
    const version = this.version;
    const task = this.state.task;
    if (this.pending) {
      const previous = this.pending;
      const files = this.state.attachments.map(f => f.id);
      const same = previous.text === text && JSON.stringify((previous.attachments || []).map(f => f.id)) === JSON.stringify(files);
      if (original || same) this.taskStop.name(message, previous.id);
      const retry = await this.reconcile(version);
      this.guard(version);
      if (!this.pending) {
        if (original || same || this.state.draft !== text || (!text.trim() && !this.state.attachments.length)) return;
      } else if (previous !== this.pending || !retry || (!original && !same)) {
        throw new Error('上次发送结果待确认，请先核对原消息');
      }
    }
    const row = await this.sendSession(task, version);
    this.guard(version);
    const references = this.draftReferences(text);
    const pending = this.pending || { id: util.generateRandomUUID(true), text, restorePlan:this.legacyPlan?.previous, ...(references.length ? { metadata:{ agentReferences:references } } : {}), ...(this.state.companionQuote && this.state.taskCompanion ? { metadata: { replyQuote: this.state.companionQuote } } : {}), attachments: this.state.attachments.slice(), retrySafe: this.deliverySupported };
    await this.flushDraft();
    this.guard(version);
    await this.cache.write(this.key('outbox'), pending);
    this.guard(version);
    this.pending = pending;
    this.taskStop.name(message, pending.id);
    if (this.version === version && pending.metadata?.replyQuote) this.show({ companionQuote: undefined });
    return this.enqueuePending(task, version, row, pending);
  }
  async sendSession(task, version) {
    await this.validateCompanion(version);
    const needIntent = !!(this.modelVisibilityOverrides && !this.state.modelGroupId);
    if (!needIntent) {
      const row = await this.invoke('local-db:sessions:get', [task], version);
      this.validateSendSession(task, row);
      return row;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const readTick = this.prefTick || 0;
      const readPolicyTick = this.policyTick || 0;
      const [row, liveIntent] = await Promise.all([
        this.invoke('local-db:sessions:get', [task], version),
        this.readSessionAgentSwitchIntent(task, version),
      ]);
      if (readTick === (this.prefTick || 0) && readPolicyTick === (this.policyTick || 0)) {
        this.validateSendSession(task, row, liveIntent);
        return row;
      }
    }
    const row = await this.invoke('local-db:sessions:get', [task], version);
    this.validateSendSession(task, row, this.switchIntent);
    return row;
  }
  validateSendSession(task, row, liveIntent = undefined) {
    if (this.companion && (row?.source !== 'bot' || row.status !== 'active')) throw Object.assign(new Error('伙伴会话已不可用'), { code: 'COMPANION_CHANGED' });
    if (!row || row.id !== task || !row.workingDir) throw new Error('无法确认任务工作目录');
    const intent = liveIntent !== undefined ? liveIntent : (pendingIntentOrNull(row.agentSwitchIntent) || pendingIntentOrNull(this.switchIntent));
    const effAgent = normalizeAgent(intent?.targetAgentKind || row.agentKind || this.state.agent);
    const effModel = intent?.model || row.model || this.state.model;
    const effProvider = intent ? (intent.providerId || null) : (row.providerId || this.state.provider || null);
    const effRemote = intent && intent.agentDeviceId !== undefined ? intent.agentDeviceId : row.agentDeviceId;
    if (this.modelVisibilityOverrides && !this.state.modelGroupId && !effRemote && effAgent && effAgent !== 'acp' && effModel &&
        modelNeedsReselection(this.modelVisibilityOverrides, effAgent, effModel, effProvider)) {
      throw Object.assign(new Error(managementText(this.locale, 'models.modelHiddenReselect') || '当前模型已被隐藏，请先重新选择模型'), { code: 'MODEL_HIDDEN_RESELECT' });
    }
  }
  async enqueuePending(task, version, row, pending) {
    const { id: clientId, text, metadata } = pending;
    const { agentReferences, replyQuote, ...textMetadata } = metadata || {};
    const createdAt = new Date().toISOString();
    const createOpts = {
      agentKind: dbToMakerAgentKind(row.agentKind), workingDir: row.workingDir,
      model: row.model, effort: row.effort || '', permissionMode: permissionModeOrAsk(row.permissionMode),
      fastMode: row.fastMode, planMode: pending.modelText ? false : row.planMode, projectDir: row.projectDir || undefined,
      providerId: row.providerId || undefined, remoteHostId: row.remoteHostId || undefined,
      ...(row.agentDeviceId ? { agentDeviceId: row.agentDeviceId } : {}),
      resumeSessionId: row.sdkSessionId || undefined, displayReasoning: 'summarized'
    };
    const attachments = pending.attachments || [];
    const { images, files } = messageMedia(attachments);
    let agentText = pending.modelText || text;
    if (!pending.independent && !isSharedTaskPeer(this.state.device) && parseGhostCommandWord(text) && !splitGhostDirective(text)) {
      try {
        const roster = await this.invoke('ghosts:composer-list', row.workingDir ? [row.workingDir] : [],version);
        agentText = expandGhostCommand(text,Array.isArray(roster) ? roster : []);
      } catch (error) {
        if (!['CHANNEL_NOT_ALLOWED','DEVICE_LINK_CHANNEL_NOT_ALLOWED','UNSUPPORTED_CAPABILITY'].includes(error.code)) throw error;
      }
      this.guard(version);
    }
    const item = {
      ...(attachments.length ? { files: attachments } : {}),
      ...(agentReferences?.length ? { agentReferences } : {}),
      clientId, text:agentText, uiLanguage: this.locale || 'zh-CN', workingDir: row.workingDir,
      model: row.model, effort: createOpts.effort, permissionMode: createOpts.permissionMode,
      persistedContent: JSON.stringify({ text, images, files, ...metadata }),
      chatMessage: { clientId, role: 'user', content: text, ...textMetadata, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}), isStreaming: false, createdAt },
      createOpts
    };
    this.taskStop.dispatched(clientId);
    try {
      const paused = this.queuePaused === true;
      let steered = false;
      if (pending.modelText && this.state.running && !paused) {
        try { steered = await this.invoke('maker:input:steer', [task, item, { touchUserSend: true }], version); }
        catch (error) {
          if (!['CHANNEL_NOT_ALLOWED','DEVICE_LINK_CHANNEL_NOT_ALLOWED','UNSUPPORTED_CAPABILITY'].includes(error.code)) throw error;
        }
      }
      if (!steered) {
        const epoch = this.queueEpoch;
        const projection = await this.invoke('maker:input:enqueue', [task, item, { sendAtMs: Date.now() }], version);
        if (pending.modelText && projection?.pendingQueue && epoch === this.queueEpoch) queueProjection(this, projection);
        if (pending.modelText && paused && projection?.queuePaused && this.queuePaused) {
          const revision = this.queueEpoch;
          const resumed = await this.invoke('maker:input:resume', [task], version);
          if (revision === this.queueEpoch) queueProjection(this, resumed);
        }
      }
    } catch (error) {
      if (version === this.version) {
        this.taskStop.uncertain(clientId, isTransientRemoteError(error));
        this.show({ retryable: false, delivery: feedbackText('send_receipt'), pendingLabel: pending.text || pending.attachments?.[0]?.name || '附件' });
      }
      throw error;
    }
    await this.acknowledge(pending, version);

  }
  external(event) {
    if (event.relayInvitation) {
      this.clearDeferredSharedLink();
      this.settings.relays.invitation = event.relayInvitation;
      this.show({ relayInvitationRevision: (this.state.relayInvitationRevision || 0) + 1 });
      return;
    }
    if (event.agentNetInvitation) { this.report(feedbackError('guest_agent_net')); return; }
    if(event.invitation) {
      if(event.invitation.server!==sharedTaskInvitationServer(deviceLinkApiBaseUrl)) { this.report(feedbackError('guest_invalid')); return; }
      this.clearDeferredSharedLink();
      this.invitation=event.invitation.invitation;
      this.show({invitationRevision:(this.state.invitationRevision||0)+1}); return;
    }
    if (event.error) { this.show({ error: event.error }); return; }
    if (event.share) {
      this.navigationEpoch++;
      this.clearDeferredSharedLink();
      this.notification = null;
      this.share = event.share;
      const files = event.share.uris.map(uri => displayName(uri) || '附件');
      this.show({ shareVersion: (this.state.shareVersion || 0) + 1, shareText: event.share.text || '', shareFiles: files,
        shareLabel: event.share.text.slice(0, 60) || files[0] || '' });
      return;
    }
    if (event.taskLink) {
      this.navigationEpoch++;
      this.clearDeferredSharedLink();
      this.notification = { ...event.taskLink, fromLink: true, owner: this.session?.id };
      if (this.session && this.state.relay === 'online') this.openNotification().catch(e => this.report(e));
      return;
    }
    if (!event.target) return;
    if (!this.session) { this.notification = event.target; return; }
    if (!event.target.chatActorId && event.target.owner !== this.session.id) {
      this.show({ error: '通知所属账号与当前登录账号不匹配' }); return;
    }
    this.navigationEpoch++;
    this.clearDeferredSharedLink();
    this.notification = event.target;
    if (event.target.chatActorId ? this.companions : this.state.relay === 'online') this.openNotification().catch(e => this.report(e));
  }
  openNotification() {
    if (!this.routeFlight) {
      this.routeFlight = this.drainNotifications().finally(() => { this.routeFlight = null; });
    }
    return this.routeFlight;
  }
  async drainNotifications() {
    while (this.notification && this.session) {
      const target = this.notification;
      this.notification = null;
      this.clearDeferredSharedLink();
      if (target.chatActorId) {
        await this.routeChatNotification(target);
      } else if (target.owner !== this.session.id && !(target.fromLink && !target.owner)) {
        this.show({ error: '通知所属账号与当前登录账号不匹配' });
        await this.devices();
      } else {
        await this.routeNotification(target);
      }
    }
  }
  notificationOpened() {
    this.show({ notificationRevision: (this.state.notificationRevision || 0) + 1 });
  }
  notificationGuard() {
    const roster = this.companions, epoch = this.authEpoch, navigation = this.navigationEpoch;
    return () => roster === this.companions && epoch === this.authEpoch && navigation === this.navigationEpoch && !this.notification;
  }
  async routeChatNotification(target) {
    const roster = this.companions, current = this.notificationGuard();
    try {
      const actor = await roster.refresh();
      if (!current()) return;
      if (!actor) throw feedbackError('room_history_invalid');
      if (actor !== target.chatActorId) {
        this.show({ error: '通知所属账号与当前登录账号不匹配' });
        return;
      }
      const row = roster.notificationRow(target);
      if (!row) throw feedbackError('room_unavailable');
      const root = target.thread ? await roster.notificationRoot(target) : undefined;
      if (!current()) return;
      if (this.state.task) await this.leaveView(current);
      if (!current() || roster.notificationRow(target)?.key !== row.key) return;
      this.notificationOpened();
      await roster.openRoom(row, target, root);
    } catch (error) {
      if (current()) throw error;
    }
  }
  takeRoomFocus(key, thread) {
    const room = this.companions?.open;
    if (!room || room.key !== key || (room.thread || '') !== thread || !room.focus || !room.messages.has(room.focus)) return '';
    const focus = room.focus;
    room.focus = '';
    return focus;
  }
  async notificationCompanion(target, row, version, current) {
    if (row.source !== 'bot' || row.status !== 'active' || !this.companions) throw feedbackError('room_unavailable');
    const bots = this.home?.peers.get(target.host)?.bots;
    const listed = () => bots?.rows.some(item => item.id === target.botId);
    if (!listed()) await bots?.refresh();
    if (!current() || version !== this.version) return;
    if (!listed()) throw feedbackError('room_unavailable');
    const sessionId = await resolveCompanion((ch, args) => this.invoke(ch, args, version), target.botId, this.locale);
    if (!current() || version !== this.version) return;
    const buddy = this.companions.rows().find(item =>
      !item.actor && !item.group && item.host === target.host && item.id === target.botId);
    if (!buddy || sessionId !== row.id) throw feedbackError('room_unavailable');
    return buddy;
  }
  crossAccountSharingPending() {
    if (!this.settings.relays.route) return false;
    const cross = this.client?.crossAccountConnection?.();
    return !!cross && cross !== this.client && cross.getStatus?.() !== 'online' && !cross.hasServerCapability?.(SHARED_TASK_CAPABILITY);
  }
  clearDeferredSharedLink() {
    const pending = this.deferredSharedLink;
    if (!pending) return;
    this.deferredSharedLink = undefined;
    clearTimeout(pending.timer);
  }
  isDeferredSharedLinkActive(pending) {
    return this.client === pending.client &&
      this.authEpoch === pending.epoch &&
      this.navigationEpoch === pending.navigation &&
      !this.notification &&
      this.session?.id === pending.owner;
  }
  deferSharedLink(target) {
    this.clearDeferredSharedLink();
    const pending = {
      target: { ...target },
      client: this.client,
      epoch: this.authEpoch,
      navigation: this.navigationEpoch,
      owner: this.session?.id,
    };
    pending.timer = setTimeout(() => {
      if (this.deferredSharedLink !== pending) return;
      this.clearDeferredSharedLink();
      if (this.isDeferredSharedLinkActive(pending)) this.report(feedbackError('network_retry'));
    }, SHARED_LINK_WAIT_MS);
    this.deferredSharedLink = pending;
  }
  resumeDeferredSharedLink(client) {
    const pending = this.deferredSharedLink;
    if (!pending) return;
    if (!this.isDeferredSharedLinkActive(pending)) {
      this.clearDeferredSharedLink();
      return;
    }
    if (client.crossAccountConnection?.()?.hasServerCapability?.(SHARED_TASK_CAPABILITY) !== true) return;
    this.clearDeferredSharedLink();
    void this.openDeferredSharedLink(pending);
  }
  async openDeferredSharedLink(pending) {
    try {
      const guest = await this.guestTasks.linkTarget(pending.target);
      if (!this.isDeferredSharedLinkActive(pending)) return;
      this.guestTarget = guest;
      this.show({ invitationRevision: (this.state.invitationRevision || 0) + 1 });
    } catch (error) {
      if (this.isDeferredSharedLinkActive(pending)) this.report(error);
    }
  }
  async routeNotification(target) {
    if (this.settings.relays.route && !target.fromLink) return;
    const current = this.notificationGuard(), version = this.version;
    const openShared = guest => {
      if (!current() || version !== this.version) return;
      this.guestTarget = guest;
      this.show({ invitationRevision: (this.state.invitationRevision || 0) + 1 });
    };
    if (target.fromLink && isSharedTaskPeer(target.host)) {
      if (this.crossAccountSharingPending()) return this.deferSharedLink(target);
      return openShared(await this.guestTasks.linkTarget(target));
    }
    const hostlessMessage = target.fromLink && !target.host && target.message;
    const skippedHostlessShared = hostlessMessage && this.crossAccountSharingPending();
    if (hostlessMessage && !skippedHostlessShared) {
      const guest = await this.guestTasks.linkTarget(target, { allowMissing: true });
      if (!current() || version !== this.version) return;
      if (guest) return openShared(guest);
    }
    await this.devices(false);
    if (!current() || version !== this.version) return;
    if (target.fromLink && !target.host) {
      const hosts = new Set(this.state.homeIndex?.filter(row => row.id === target.task).map(row => row.host));
      if (!hosts.size) {
        const devices = this.state.devices.filter(row => this.available(row.id));
        const probe = async ({ id }) => {
          const check = () => {
            if (!current() || version !== this.version || !this.available(id)) throw feedbackError('action_unavailable');
          };
          try {
            check();
            const row = await this.settings.invokePeerWithOptions(id, 'local-db:sessions:get', [target.task], { preSend: check });
            check();
            if (row?.id === target.task && !row.hiddenAt && row.status !== 'deleted') hosts.add(id);
          } catch {}
        };
        for (let i = 0; i < devices.length && hosts.size < 2; i += 3) {
          await Promise.all(devices.slice(i, i + 3).map(probe));
          if (!current() || version !== this.version) return;
        }
      }
      if (!hosts.size) {
        if (this.crossAccountSharingPending()) return this.deferSharedLink(target);
        if (hostlessMessage && !skippedHostlessShared) throw feedbackError('guest_closed');
        return openShared(await this.guestTasks.linkTarget(target));
      }
      if (hosts.size !== 1) throw feedbackError('action_unavailable');
      target.host = [...hosts][0];
    }
    if (!this.available(target.host)) throw new Error('通知对应的电脑离线或已撤权');
    await this.flushDraft();
    if (!current()) return;
    this.guard(version);
    if (this.state.device !== target.host || !this.state.linked) {
      if (!this.home && this.state.device && this.state.device !== target.host && this.state.linked) this.client.closeLink(this.state.device, 'user');
      await this.openDevice(target.host, { automatic: true });
      if (!current()) return;
    }
    const before = this.version;
    if (target.localGroup) {
      const roster = this.companions;
      await this.home?.peers.get(target.host)?.groups?.refresh();
      if (!current() || !roster || before !== this.version) return;
      const row = roster.rows().find(item => item.group && item.host === target.host && item.id === target.localGroup);
      if (!row) throw feedbackError('room_unavailable');
      if (this.state.task) await this.leaveView(current);
      if (current()) {
        this.notificationOpened();
        await this.openCompanion(row.key);
      }
      return;
    }
    const row = await this.invoke('local-db:sessions:get', [target.task], before);
    if (!current()) return;
    if (!row || row.id !== target.task || row.hiddenAt || row.status === 'deleted') throw new Error('通知对应的任务已不可访问');
    const buddy = target.botId ? await this.notificationCompanion(target, row, before, current) : undefined;
    if (!current() || before !== this.version) return;
    if (this.state.task === row.id && (!buddy || this.companion?.key === buddy.key)) {
      this.notificationOpened();
      await this.history(before);
      if (current() && target.message) await this.focusHistory(target.message, current);
      return;
    }
    if (this.state.task) await this.leaveView(current);
    if (!current() || this.state.device !== target.host || !this.state.linked) return;
    this.notificationOpened();
    this.companions?.close();
    this.home?.metadata(target.host, row.id, row);
    if (isHomeTaskListSession(row) && !this.state.tasks.some(r => r.id === row.id)) this.show({ tasks: [homeTask(row), ...this.state.tasks] });
    const entering = this.enterTask(row.id, buddy);
    const entered = this.notificationGuard();
    await entering;
    if (entered() && target.message && this.state.task === row.id && this.state.device === target.host) {
      await this.focusHistory(target.message, entered);
    }
  }
  async focusHistory(message, current = () => true) {
    const version = this.version, task = this.state.task;
    const active = () => task && this.version === version && this.state.task === task && current();
    if (!message || !active()) return;
    for (let i = 0; i < 2 && this.state.hasOlder && !this.revealQuestionMessage(message); i++) {
      const before = this.state.messages[0]?.id;
      await this.older();
      if (!active()) return;
      if (this.state.messages[0]?.id === before) break;
    }
    let context = [];
    if (active() && this.state.hasOlder && !this.revealQuestionMessage(message)) {
      for (const channel of ['local-db:messages:around-client-id', 'local-db:messages:around']) {
        try {
          const rows = await this.invoke(channel, [task, message, {radius: 4}], version);
          if (!active()) return;
          const boundary = this.taskRow?.source === 'side-chat' || this.taskRow?.sideChatPromoted ? Date.parse(this.taskRow.createdAt) : 0;
          const safe = rows.filter(row => row.sessionId === task && (!boundary || Date.parse(row.createdAt) >= boundary));
          const page = taskPage(safe, task, { ...this.historyOrigin, accountId:this.session?.id, remoteDeviceId:this.state.device });
          if (page.some(row => row.clientId === message || row.id === message)) {
            context = page;
            break;
          }
        } catch { if (!active()) return; }
      }
    }
    if (active()) this.show({ focusClientId: message, focusContext: context, focusRevision: (this.state.focusRevision || 0) + 1 });
  }
  async openSearchResult(hit) {
    if (!this.session || !this.available(hit.host)) throw feedbackError('action_unavailable');
    this.navigationEpoch++;
    this.clearDeferredSharedLink();
    await this.routeNotification({ task: hit.id, host: hit.host, message: hit.clientId });
  }
  async searchHistory(text, scope, status, task) {
    const query = text.trim(), owner = this.session, epoch = this.authEpoch;
    if (!owner || !query || this.settings.relays.route || (task && (scope !== this.state.device || task !== this.state.task))) return [];
    const current = () => owner === this.session && epoch === this.authEpoch;
    const hosts = this.state.devices.filter(row => (!scope || scope === row.id) && this.available(row.id));
    const pages = await Promise.all(hosts.map(async row => {
      const host = row.id;
      const request = { query, semanticMode: 'keyword', limit: 24,
        filters: { status: task ? 'all' : status, ...(task ? { sessionIds: [task] } : {}) } };
      try {
        const reply = await this.settings.invokePeerWithOptions(host, 'local-db:conversations:search', [request], {
          preSend: () => { if (!current() || !this.available(host)) throw feedbackError('action_unavailable'); }
        });
        if (!current() || !this.available(host) || !Array.isArray(reply?.results)) return [];
        const hits = [];
        for (const item of reply.results) {
          const session = item?.session;
          if (!session?.id || (task && task !== session.id) || session.status === 'deleted' || session.hiddenAt) continue;
          if (!task && status !== 'all' && (status === 'archived') !== (session.status === 'archived')) continue;
          for (const hit of item.contentHits?.length ? item.contentHits : [item.contentHit]) {
            if (!hit?.messageClientId && !hit?.messageId) continue;
            hits.push({ host, id: session.id, title: session.title || session.id, clientId: hit.messageClientId || hit.messageId,
              summary: (hit.snippet || hit.preview || '').slice(0, 200), rank: hit.score || item.rankScore || 0 });
          }
        }
        return hits;
      } catch { return []; }
    }));
    if (!current()) return [];
    return pages.flat().filter(hit => this.available(hit.host)).sort((a,b) => b.rank - a.rank).slice(0, 80);
  }
  setBackgrounded(backgrounded) {
    if (this.backgrounded === backgrounded) return;
    this.backgrounded = backgrounded;
    if (this.state.backgrounded !== backgrounded) this.show({ backgrounded });
    const version = this.version;
    const watch = this.taskWatch;
    if (!this.state.task || !this.state.linked || watch?.version !== version) return;
    const transition = {};
    watch.transition = transition;
    const current = () => this.version === version && this.state.linked &&
      this.taskWatch === watch && watch.transition === transition;
    return this.syncTaskWatch(version).catch(async error => {
      if (!current() || !isTransientRemoteError(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
      if (current()) await this.syncTaskWatch(version);
    }).catch(error => {
      if (current() && !backgrounded) this.report(error);
    });
  }
  background() {
    this.setBackgrounded(true);
    this.peerRecovery?.pause();
    this.cancelDiscovery();
    this.cancelVoice();
    this.callController?.pauseForBackground?.().catch(() => {});
  }
  refreshHomeOnReturn() {
    if (!this.home || !this.directoryReady || this.state.relay !== 'online' || this.homeReturn) return;
    const client = this.client;
    const read = this.devices(false).then(ok => {
      if (ok === false || this.client !== client || this.backgrounded) return;
      const syncing = this.home.sync(true, false);
      if (this.state.device && !this.state.linked) this.requestPeerRecovery(this.state.device);
      return syncing;
    }).catch(error => { if (this.client === client) this.report(error); }).finally(() => { if (this.homeReturn === read) this.homeReturn = undefined; });
    this.homeReturn = read;
    return read;
  }
  foreground() {
    const restoring = this.setBackgrounded(false);
    if (this.context) this.native?.cleanExpiredShares?.(this.context).catch(() => {});
    this.peerRecovery?.resume();
    if (this.state.task && this.state.linked) this.refreshAfterTask = true;
    else this.refreshHomeOnReturn();
    if (this.companions && !this.state.task) {
      if (this.companions.open) this.companions.readRoom();
      else this.refreshCompanions().catch(() => {});
    }
    const version = this.version;
    if (!this.session || this.state.relay !== 'online' || !this.state.linked || !this.state.task ||
        !this.ready || this.foregroundRead?.version === version) return;
    const read = { version };
    this.foregroundRead = read;
    void Promise.resolve(restoring).then(() => {
      if (version === this.version && !this.backgrounded) return this.attachTask(version, false);
    })
      .catch(error => { if (version === this.version) this.report(error); })
      .finally(() => { if (this.foregroundRead === read) this.foregroundRead = null; });
  }
  async publishSelfName(name) {
    this.nameRevision++;
    if (this.state.selfName === name) return;
    const key = this.key('self-device-name', this.id, '');
    const client = this.client;
    this.show({ selfName: name });
    try { await this.cache.write(key, name); }
    catch (error) { if (client === this.client) this.report(error); }
  }
  async renameSelf(name) {
    const owner = this.session?.id, epoch = this.authEpoch, device = this.id;
    if (!owner || !device || this.renamingSelf) throw feedbackError('device_not_ready');
    const value = name === null ? null : name.trim();
    if (value !== null && (!value || value.length > 64)) throw feedbackError('device_invalid_name');
    const current = () => this.authEpoch === epoch && this.session?.id === owner && this.id === device;
    const operation = {};
    this.renamingSelf = operation;
    this.nameRevision++;
    try {
      const relays = this.settings.relays;
      const token = relays.route ? null : await this.token();
      if (!current()) throw feedbackError('login_signed_out');
      const result = relays.route ? await relays.directory('PATCH', device, value) : await patchSelfName(device, value, token);
      if (!current()) throw feedbackError('login_signed_out');
      if (result?.deviceId !== device || !result.name?.trim()) throw feedbackError('device_name_receipt');
      await this.publishSelfName(result.name);
    } finally {
      if (this.renamingSelf === operation) this.renamingSelf = undefined;
    }
  }
  async changePushPreview(enabled) {
    const epoch = this.authEpoch;
    if (!this.state.pushEnabled || !this.session) return;
    await this.native.savePushPreview(this.context, enabled);
    this.show({ pushPreview: enabled });
    if (this.authEpoch === epoch && this.state.pushEnabled) await this.refreshPush();
  }
  async notificationSettings() {
    await this.native.notificationSettings(this.context);
    if (this.state.pushEnabled) await this.refreshPush();
  }
  refreshPush(rotatedToken) {
    if (!this.native || !this.session) return;
    return this.changePush(true, false, rotatedToken).catch(e => this.report(e));
  }
  changePush(enable, prompt = true, rotatedToken) {
    const owner = this.session?.id, epoch = this.authEpoch;
    const current = () => !!owner && owner === this.session?.id && epoch === this.authEpoch;
    const run = async () => {
      if (!current()) return;
      try {
        let enabled = enable, access = this.access;
        if (enable && !prompt) {
          const registration = await this.native.restorePush(owner);
          if (!current() || registration === 'disabled') return;
          if (registration === 'pending') {
            enabled = false;
            access = await this.token().catch(() => null);
            if (!current()) return;
          }
        }
        const status = enabled ? await this.native.enablePush(this, owner, prompt, rotatedToken) :
          await this.native.disablePush(owner, access);
        if (current()) this.show({ pushEnabled: enabled, pushStatus: status || '', pushDetail: '' });
      } catch (e) {
        if (!current()) return;
        const enabled = !['push_permission','push_token'].includes(e.feedbackKey) &&
          e.code !== 1000900010 && await this.native.restorePush(owner) === 'enabled';
        if (!current()) return;
        const status = e.code === 1000900010 ? 'push_signature' :
          e.httpStatus === 400 || e.httpStatus === 503 ? 'push_unconfigured' :
          typeof e.code === 'number' ? 'push_code' : e.feedbackKey?.startsWith('push_') ? e.feedbackKey : 'push_unavailable';
        this.show({ pushEnabled: enabled, pushStatus: status, pushDetail: status === 'push_code' ? String(e.code) : '' });
      }
    };
    return this.pushQueue = (this.pushQueue || Promise.resolve()).then(run, run);
  }
  async setAttachments(attachments, patch = {}) {
    const key = this.key('attachments');
    if (this.newDraft) this.newDraft.edited = (this.newDraft.edited || 0) + 1;
    this.show({ ...patch, attachments });
    if (!this.newDraft && !this.editing) {
      await this.cache.write(key, attachments.length ? attachments : null);
      this.markComposerDraft(key);
    }
  }
  localPreview(id) {
    return this.localMedia.get(id) || this.recentImages.get(id) || '';
  }
  cachedThumbnail(path) {
    const hit = this.historyThumbnails.get(path);
    return hit?.until > Date.now() ? hit.uri : '';
  }
  thumbnail(file, visible, refresh = false) {
    const version = this.version;
    const read = async () => {
      if (!visible() || version !== this.version || !this.state.task || !file.mimeType?.startsWith('image/')) return '';
      const path = file.path;
      const local = !refresh && this.localPreview(path);
      if (local) return local;
      if (refresh) this.historyThumbnails.delete(path);
      const ref = typeof path === 'string' && parseAttachmentOssRef(path);
      if (ref && !(file.size > 0 && file.size <= 2 * 1024 * 1024)) return '';
      const cached = this.cachedThumbnail(path);
      if (cached) return cached;
      try {
        const result = await this.resolveTaskMedia(path, true, version, false, refresh);
        this.guard(version);
        this.historyThumbnails.set(path, result);
        if (this.historyThumbnails.size > 20) this.historyThumbnails.delete(this.historyThumbnails.keys().next().value);
        return visible() ? result.uri : '';
      } catch { return ''; }
    };
    return this.thumbnailQueue = this.thumbnailQueue.then(read, read);
  }
  async previewMedia(path, preferInline = true) {
    const draft = this.newDraft;
    if (draft && !this.state.task) {
      const owner = this.session?.id, device = this.state.device;
      const check = () => {
        if (!owner || !device || this.newDraft !== draft || this.session?.id !== owner || this.state.device !== device ||
            !this.state.attachments.some(file => file.path === path)) throw feedbackError('action_unavailable');
      };
      check();
      return this.signedAttachment(path, check);
    }
    if (!this.state.task) throw new Error('请先连接任务');
    return this.resolveTaskMedia(path, false, this.version, preferInline);
  }
  async previewUrl(path, preferInline = true) {
    return (await this.previewMedia(path, preferInline)).uri;
  }
  resolveTaskMedia(path, thumbnail, version, preferInline = false, refresh = false) {
    return this.resolveMediaReference(path, thumbnail, () => this.guard(version), () => this.state.linked,
      args => this.invoke(DEVICE_LINK_MEDIA_FETCH_CHANNEL, [args], version), preferInline, refresh);
  }
  async resolveMediaReference(path, thumbnail, check, connected, fetchMedia, preferInline = false, refresh = false) {
    check();
    if (typeof path === 'string' && (/^https:\/\//i.test(path) || /^data:image\/[\w.+-]+;base64,/i.test(path))) {
      return { uri: path, until: Infinity };
    }
    if (!connected()) throw new Error('请先连接任务');
    if (isPayloadDesktopLocalMediaUrl(path)) {
      const fetch = prepareOnly => fetchMedia({ url: path, thumbnail, prepareOnly, ...(refresh ? { skipCache: true } : {}) });
      let media = await fetch(preferInline);
      if (preferInline && media?.transferRequired) media = await fetch(false);
      check();
      if (thumbnail && !media?.mimeType?.startsWith('image/')) throw new Error('附件预览不可用');
      if (typeof media?.inlineBase64 === 'string') {
        const mime = (media.mimeType || '').split(';')[0].trim().toLowerCase();
        const image = /^image\/[\w.+-]+$/.test(mime);
        if ((!image && !preferInline) || !/^[\w.+-]+\/[\w.+-]+$/.test(mime)) throw new Error('附件预览不可用');
        const data = media.inlineBase64;
        const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
        if (!Number.isSafeInteger(media.size) || media.size <= 0 || data.length > 1024 * 1024 ||
            data.length !== 4 * Math.ceil(media.size / 3) || data.length / 4 * 3 - padding !== media.size ||
            !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error('附件预览不可用');
        return { uri: 'data:' + (image ? mime : 'application/octet-stream') + ';base64,' + data, until: Infinity, size: media.size, mimeType: mime };
      }
      if (typeof media?.ossKey !== 'string' || !media.ossKey) throw new Error('附件预览不可用');
      const signed = await this.signedAttachment(buildLegacyAttachmentOssRef({ ossKey: media.ossKey }), check);
      return { ...signed, size: media.size, mimeType: media.mimeType };
    }
    return this.signedAttachment(path, check);
  }
  async attachmentUrl(path, check) {
    return (await this.signedAttachment(path, check)).uri;
  }
  async signedAttachment(path, check) {
    const ref = typeof path === 'string' && parseAttachmentOssRef(path);
    if (!ref || isSharedTaskMediaKey(ref.ossKey)) throw new Error('此附件需在电脑上打开');
    const relayMedia = this.settings.relays.media();
    const token = relayMedia ? null : await this.token();
    check();
    const result = relayMedia ? await relayMedia('get', { key: ref.ossKey }) :
      await request(deviceLinkApiBaseUrl + '/api/device-link/media/presign-get', { key: ref.ossKey }, token);
    check();
    if (!relayMedia && !/^https:\/\//i.test(result?.getUrl || '')) throw new Error('附件预览不可用');
    const expiry = Date.parse(result.expiresAt || '');
    return { uri: result.getUrl, until: Math.min(Date.now() + 60000, Number.isFinite(expiry) ? expiry : Infinity),
      size: ref.size, mimeType: ref.mimeType };
  }
  async removeFile(id) {
    if (this.creating && this.newDraft) return;
    this.localMedia.delete(id);
    return this.setAttachments(this.state.attachments.filter(f => f.id !== id));
  }
  cancelTransfer() {
    const transfer = this.transfer;
    if (!transfer) return;
    transfer.cancelled = true;
    this.transfer = null;
    for (const item of transfer.items || []) {
      if (item.active) { item.active.cancelled = true; item.active.abort?.(); }
    }
    transfer.abort?.();
    if (transfer.share) { this.show({ transfer: '' }); return; }
    transfer.settle(false);
    this.uploadBatch = null;
    this.show({ transfer: '', pendingUploads: [], uploadPending: false, pickingFiles: false, failedFile: '' });
  }
  discardFailed() { this.uploadBatch = null; this.show({ pendingUploads: [], failedFile: '' }); }
  uploadStatus(batch) {
    const pendingUploads = batch.items.filter(item => !item.fileId && !item.removed)
      .map(item => ({ id: item.id, title: item.name, previewUri: item.previewUri, failed: !!item.error, uploading: !!item.active }));
    const uploadPending = pendingUploads.some(item => !item.failed) || batch.items.some(item => item.active && !item.removed && !item.error);
    return { pendingUploads, pickingFiles: batch.picking, uploadPending,
      transfer: uploadPending ? feedbackText('uploading') : batch.picking ? feedbackText('picking') : '',
      failedFile: pendingUploads.find(item => item.failed)?.title || '' };
  }
  beginUploads(batch) {
    if (this.transfer !== batch) {
      batch.finished = new Promise(resolve => { batch.settle = resolve; });
      this.transfer = batch;
    }
    return batch.finished;
  }
  drainUploads(batch) {
    if (this.uploadBatch !== batch) return;
    const active = batch.items.filter(item => item.active);
    for (const item of batch.items) {
      if (active.length >= 2) break;
      if (item.fileId || item.error || item.removed || item.active) continue;
      if (active.some(other => other.name === item.name)) continue;
      item.active = { tickets: this.uploadTickets, cancelled: false };
      active.push(item);
      this.uploadItem(batch, item);
    }
    if (!active.length && !batch.picking) {
      this.transfer = null;
      const failed = batch.items.some(item => !item.removed && item.error);
      if (!failed) this.uploadBatch = null;
      batch.settle(!failed && !batch.cancelled);
    }
    this.show(this.uploadStatus(batch));
  }
  async uploadItem(batch, item) {
    try {
      const uploaded = await this.native.uploadFile(this.context, item.uri, () => this.token(), item.active, this.state.attachments, undefined, item.prepared?.name);
      const result = item.prepared?.annotated ? { ...uploaded, annotated: true, ...(item.prepared.regions?.length ? {annotationRegions:item.prepared.regions} : {}) } : uploaded;
      const file = item.prepared?.annotation ? {...result,annotation:item.prepared.annotation} : result;
      const publish = async () => {
        if (this.uploadBatch !== batch || item.removed) return;
        const before = this.state.attachments;
        const replaceId = item.prepared?.replaceId;
        const replaceAt = replaceId ? before.findIndex(f => f.id === replaceId) : -1;
        if (replaceId && replaceAt < 0) throw feedbackError('action_unavailable');
        if (replaceId && replaceId !== file.id && before.some(f => f.id === file.id)) throw feedbackError('duplicate_picture');
        item.fileId = file.id;
        const oldUri = this.localMedia.get(file.id);
        this.localMedia.set(file.id, item.uri);
        if (!replaceId && before.some(f => f.id === file.id)) return;
        const later = new Set(batch.items.slice(batch.items.indexOf(item) + 1).filter(other => other.inserted).map(other => other.fileId));
        const files = this.state.attachments.slice();
        const next = files.findIndex(f => later.has(f.id));
        if (replaceAt >= 0) {
          files.splice(replaceAt,1,file);
        } else files.splice(next < 0 ? files.length : next, 0, file);
        try {
          await this.setAttachments(files, this.uploadStatus(batch));
          item.inserted = true;
          if (replaceId && file.id !== replaceId) this.localMedia.delete(replaceId);
        } catch (error) {
          if (this.uploadBatch === batch) {
            if (oldUri) this.localMedia.set(file.id,oldUri); else this.localMedia.delete(file.id);
            item.fileId = null;
            const restored = this.state.attachments.filter(f => f.id !== file.id);
            if (replaceAt >= 0) restored.splice(Math.min(replaceAt,restored.length),0,before[replaceAt]);
            this.show({ ...this.uploadStatus(batch), attachments:restored });
          }
          throw error;
        }
      };
      batch.publish = batch.publish.then(publish, publish);
      await batch.publish;
    } catch (error) {
      if (this.uploadBatch === batch && !item.removed) {
        item.error = error;
        batch.revision++;
        batch.interruptWait?.(false);
      }
    } finally {
      item.active = null;
      this.drainUploads(batch);
    }
  }
  removeUpload(id) {
    const batch = this.uploadBatch;
    const item = batch?.items.find(entry => entry.id === id);
    if (!item || item.removed || item.fileId || (this.newDraft && this.creating)) return;
    item.removed = true;
    batch.revision++;
    batch.interruptWait?.(false);
    if (this.transfer !== batch) {
      const failed = batch.items.find(entry => !entry.removed && entry.error);
      if (!failed) this.discardFailed();
      else this.show({ pendingUploads: this.uploadStatus(batch).pendingUploads, failedFile: failed.name });
      return;
    }
    if (!batch.picking && batch.items.every(entry => entry.removed)) {
      this.cancelTransfer();
      return;
    }
    if (item.active) { item.active.cancelled = true; item.active.abort?.(); }
    this.drainUploads(batch);
  }
  async retryFile(id) {
    const batch = this.uploadBatch;
    const item = batch?.items.find(entry => !entry.removed && entry.error && (!id || entry.id === id));
    if (!item || item.active || (this.transfer && this.transfer !== batch) || this.sending || this.creating || !this.state.linked) return false;
    item.error = null;
    const finished = this.beginUploads(batch);
    this.drainUploads(batch);
    await finished;
    if (item.error) throw item.error;
    return !!item.fileId && !batch.cancelled;
  }
  remainingAttachmentSlots(files = this.state.attachments) {
    const reserved = this.uploadBatch?.items.filter(item => !item.fileId && !item.removed).length || 0;
    return 20 - files.length - reserved;
  }
  async addPicture(prepared, replaceId) {
    const input = replaceId ? {...prepared, replaceId} : prepared;
    this.pictureAssets.set(prepared.uri, prepared);
    try { return await this.addFile('image', input); }
    catch (error) {
      const failed = replaceId && this.uploadBatch?.items.find(item => item.prepared === input && item.error);
      if (failed) this.removeUpload(failed.id);
      throw error;
    } finally {
      const retained = this.uploadBatch?.items.some(item => !item.removed && item.uri === prepared.uri) ||
        [...this.localMedia.values(), ...this.recentImages.values()].includes(prepared.uri);
      if (!retained && this.pictureAssets.delete(prepared.uri)) await prepared.dispose();
    }
  }
  async addFile(kind, prepared) {
    if ((!this.newDraft && (!this.ready || !this.state.task)) || !this.state.linked || this.transfer?.share ||
        this.uploadBatch?.picking || this.sending || this.creating) throw new Error('请先打开任务');
    const batch = this.uploadBatch || { items: [], revision: 0, cancelled: false, publish: Promise.resolve() };
    const replacing = prepared?.replaceId && this.state.attachments.some(file => file.id === prepared.replaceId);
    if (prepared?.replaceId && !replacing) throw feedbackError('action_unavailable');
    const remaining = this.remainingAttachmentSlots() + (replacing ? 1 : 0);
    if (remaining <= 0) throw new Error('每条消息最多可添加 20 个附件');
    this.uploadBatch = batch;
    const finished = this.beginUploads(batch);
    batch.picking = true;
    this.show(this.uploadStatus(batch));
    let added = [];
    try {
      if (this.recording && await this.finishVoice() === undefined) return false;
      if (this.uploadBatch !== batch) return false;
      const selection = prepared ? [prepared.uri] : await this.native.pickFile(this.context, kind === 'image', remaining, kind === 'camera');
      if (this.uploadBatch !== batch) return false;
      added = (selection || []).filter(Boolean).slice(0, Math.max(0, Math.min(remaining, this.remainingAttachmentSlots() + (replacing ? 1 : 0)))).map(uri => {
        const name = prepared?.name || displayName(uri, 255) || (kind === 'image' ? '图片' : '文件');
        const previewUri = /\.(png|jpe?g|webp|gif|heic|heif|bmp|avif)$/i.test(name) ? uri : '';
        return { id: util.generateRandomUUID(true), uri, name, previewUri, prepared };
      });
      batch.items.push(...added);
    } catch (error) {
      if (this.uploadBatch !== batch || error?.code === 13900042) return false;
      throw error;
    } finally {
      batch.picking = false;
      if (this.uploadBatch === batch) this.drainUploads(batch);
    }
    if (!added.length) return false;
    await finished;
    const failed = added.find(item => item.error && !item.removed);
    if (failed) throw failed.error;
    return !batch.cancelled && added.every(item => !!item.fileId && !item.removed);
  }
  shareImage(index) {
    const uri = this.share?.uris[index];
    return uri && /\.(png|jpe?g|webp|gif|heic)$/i.test(displayName(uri)) ? uri : '';
  }
  dismissShare() { if (this.share && this.transfer?.share === this.share) this.cancelTransfer(); this.share = null; this.show({ shareLabel: '', shareText: '', shareFiles: [] }); }
  async acceptShare() {
    const share = this.share;
    if (!share || !this.ready || !this.state.task) throw new Error('请先选择接收分享的任务');
    const v = this.version;
    if (this.transfer) return;
    const files = [...this.state.attachments];
    const transfer = { cancelled: false, tickets: this.uploadTickets, share };
    if (share.uris.length) {
      this.transfer = transfer;
      this.show({ transfer: feedbackText('uploading') });
      try {
        share.prepared ||= new Map();
        for (const uri of share.uris) {
          if (this.share !== share || transfer.cancelled) return;
          this.guard(v);
          let file = share.prepared.get(uri);
          if (!file) {
            file = await this.native.uploadFile(this.context, uri, () => this.token(), transfer, files);
            if (this.share !== share || transfer.cancelled) return;
            this.guard(v);
            share.prepared.set(uri, file);
          }
          this.localMedia.set(file.id, uri);
          if (!files.some(f => f.id === file.id)) files.push(file);
        }
        if (this.remainingAttachmentSlots(files) < 0) throw new Error('每条消息最多可添加 20 个附件');
        await this.setAttachments(files);
        this.guard(v);
      } finally {
        if (this.transfer === transfer) { this.transfer = null; this.show({ transfer: '' }); }
      }
    }
    if (this.share !== share) return;
    if (share.text) this.editDraft([this.state.draft,share.text].filter(Boolean).join('\n'));
    this.dismissShare();
    await this.flushDraft();
  }
  startHeldVoice() {
    if (this.recording || !this.session || this.backgrounded || this.state.cards.length || this.state.transfer || this.state.delivery) return false;
    const empty = !this.state.draft && !this.state.attachments.length && !this.state.uploadPending && !this.editing;
    this.startVoice();
    if (!this.recording) return false;
    this.heldVoice = { take: this.voiceTake, version: this.version, owner: this.session.id, epoch: this.authEpoch,
      task: this.state.task, host: this.state.device, empty, started: this.state.voice === '录音中' };
    return true;
  }
  async finishHeldVoice(autoSend, submit) {
    const held = this.heldVoice;
    if (!held || !this.recording || this.voiceTake !== held.take || this.voiceFinished || held.finishing) return;
    held.finishing = true;
    const ready = held.started && held.empty && !this.state.draft;
    if (!await this.finishVoice() || !autoSend || !ready || !held.text || held.text !== this.state.draft || held.text.startsWith('/')) return;
    if (held.take === this.voiceTake && held.version === this.version && held.owner === this.session?.id && held.epoch === this.authEpoch &&
        held.task === this.state.task && held.host === this.state.device && this.state.linked && !this.backgrounded &&
        !this.state.attachments.length && !this.state.transfer && !this.state.uploadPending && !this.state.delivery &&
        !this.state.cards.length && !this.editing && !this.state.shareLabel) await submit();
  }
  startVoice(start = this.state.draft.length, end = start) {
    if ((!this.newDraft && (!this.ready || !this.state.task)) || !this.state.linked || this.recording) return;
    const v = this.version, take = ++this.voiceTake, epoch = this.authEpoch, owner = this.session?.id;
    const current = () => {
      if (take !== this.voiceTake) return false;
      if (v === this.version && epoch === this.authEpoch && owner === this.session?.id) return true;
      this.cancelVoice();
      return false;
    };
    const original = this.state.draft;
    const from = Math.max(0, Math.min(start, end, original.length));
    const to = Math.max(from, Math.min(Math.max(start, end), original.length));
    let partial = '';
    const insert = text => {
      const current = this.state.draft;
      if (!text) return { voicePreview: current, voiceCaret: current === original ? to : current.length };
      const at = current === original ? from : current.length;
      const after = current === original ? to : current.length;
      return { voicePreview: current.slice(0, at) + text + current.slice(after), voiceCaret: at + text.length };
    };
    const starting = { voice: '准备录音', ...insert('') };
    if (this.errorSource === 'dictation') starting.error = '';
    this.show(starting);
    const commit = (final, error) => {
      if (!current()) return;
      this.recording = null;
      if (this.heldVoice?.take === take) {
        if (this.state.draft === original && !error) this.heldVoice.text = final;
        this.heldVoice = undefined;
      }
      const result = insert(final);
      if (final) this.editDraft(result.voicePreview);
      const finished = { voice: '', voicePreview: '', voiceCaret: result.voiceCaret };
      if (error) finished.error = error;
      this.show(finished, 'dictation');
      this.settleVoice(!!final && !error);
    };
    this.recording = this.native.dictation(this.context, (voice, preview) => {
      if (!current()) return;
      if (voice === '录音中' && this.heldVoice?.take === take) this.heldVoice.started = true;
      if (preview !== undefined) partial = preview.trim();
      this.show({ voice, ...insert(partial) });
    }, (text, error) => {
      if (!current()) return;
      const final = text?.trim() || (error ? partial : '');
      if (this.heldVoice?.take === take && !this.voiceFinished && final && !error) {
        this.heldVoice.commit = () => commit(final, '');
        this.show({ voice: '正在转写', ...insert(final) });
        return;
      }
      commit(final, error);
    });
  }
  finishVoice() {
    if (!this.recording) return Promise.resolve(false);
    if (this.voiceFinished) return this.voiceFinished;
    const finished = new Promise(resolve => { this.voiceFinishReply = resolve; });
    this.voiceFinished = finished;
    if (this.heldVoice?.commit) this.heldVoice.commit();
    else this.recording.finish();
    return finished;
  }
  async finishVoiceForSend() {
    return !this.voiceFinished && (await this.finishVoice()) === true;
  }
  settleVoice(result) {
    this.voiceFinished = null;
    this.voiceFinishReply?.(result);
    this.voiceFinishReply = null;
  }
  cancelVoice() {
    this.heldVoice = undefined;
    const recording = this.recording;
    if (!recording) return;
    this.voiceTake++;
    this.recording = null;
    this.settleVoice(undefined);
    recording.cancel();
    this.show({ voice: '', voicePreview: '', voiceCaret: undefined });
  }
  back() {
    this.navigationEpoch++;
    this.clearDeferredSharedLink();
    return this.leaveView();
  }
  async leaveView(current) {
    const before = this.version;
    await this.flushDraft();
    if (before !== this.version) return;
    if (current && !current()) return;
    const { task, device, linked } = this.state;
    const version = ++this.version;
    this.resetTask();
    if (task) {
      this.show({ ...taskView, error: '' });
      if (this.refreshAfterTask || Date.now() - this.homeCoveredAt >= HOME_LIST_FOCUS_REUSE_MAX_MS) this.refreshHomeOnReturn();
      this.refreshAfterTask = false;
      if (linked) await this.invoke('device-link:unsubscribe', [{ topics: ['session:' + task] }], version);
    } else if (device) {
      if (!this.home && linked) this.client.closeLink(device, 'user');
      this.show({ ...hostView, error: '' });
    }
  }
  async clearAccount(waitForPush = true, keepLocal = false) {
    const owner = this.session?.id;
    const access = this.access;
    if (this.callController) {
      await this.endCompanionCall();
      if (this.session?.id !== owner) return;
    }
    this.native?.invalidateExternal?.();
    this.share = null;
    this.notification = null;
    this.clearDeferredSharedLink();
    this.guestTasks.close(); this.invitation=undefined; this.guestTarget=undefined;
    this.authEpoch++;
    this.nameRevision++; this.renamingSelf = undefined;
    this.companions = null;
    this.version++;
    const client = this.client;
    this.cancelDiscovery();
    this.peerRecovery?.clear();
    this.homeReturn = undefined;
    this.refreshAfterTask = false;
    this.directoryRead = this.directoryFlight = this.accessCheck = undefined;
    this.homeAccess = new HomeAccess();
    if (this.home) this.home.status = 'active';
    this.home?.clear(false);
    this.directoryReady = false;
    this.client = null;
    this.session = null;
    this.access = null;
    this.cancelDraftTimer();
    this.resetTask();
    client?.stop();
    this.show({ ...hostView, ...companionDisplayDefaults, companions: [], companionError: false, cloudCompanion: undefined, cloudProfile: undefined, cloudMessages: [], cloudOlder: false, cloudLoading: false, cloudError: false, shareLabel: '', shareText: '', shareFiles: [], pushEnabled: false, pushStatus: '', selfName: '', accounts: [], account: '', accountEmail: '', accountAvatar: '', accountOrg: '', accountOrgLogo: '', relay: '', devices: [], error: '' });
    await Promise.all([
      this.storeSession(null),
      this.settings.relays.reset(owner, keepLocal),
      owner && !keepLocal && this.cache.forget(owner),
      this.context && this.native?.cleanExpiredShares?.(this.context, Date.now(), 0).catch(() => {}),
    ]);
    if (owner && this.native) {
      const disable = () => this.native.disablePush(owner, access);
      this.pushQueue = (this.pushQueue || Promise.resolve()).then(disable, disable);
      if (waitForPush) await this.pushQueue;
      else this.pushQueue.catch(e => this.report(e));
    }
  }
  async logout() { const id=this.session?.id; await this.clearAccount();if(id)await this.forgetParked(id);this.showSavedAccounts(); }
}
