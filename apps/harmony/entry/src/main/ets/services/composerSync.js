import { COMPOSER_DRAFT_GET_CHANNEL, COMPOSER_DRAFT_MUTATE_CHANNEL, parseComposerDraftChangedEvent,
  parseComposerDraftGetResult, parseComposerDraftMutateResult, isValidComposerDraftRemoteRef } from './protocol.generated';
import { feedbackError } from './interfaceFeedback';

function localState(app) {
  return { text: app.state.draft || '', attachments: [...app.state.attachments] };
}

function remoteState(record) {
  return { text: record?.text || '', attachments: (record?.attachments || []).map(file => ({
    id: file.id, name: file.name, size: file.size, ext: file.ext, mimeType: file.mimeType,
    category: ['image','pdf','text'].includes(file.category) ? file.category : 'file',
    path: file.stagedPath || file.mediaUrl, ...(file.mediaUrl ? {url:file.mediaUrl} : {}),
    originalName: file.originalName || file.name,
  })) };
}

function signature(value) {
  return JSON.stringify([value.text, value.attachments.map(file => file.id)]);
}

function nextChange(remote, local) {
  const present = new Set(remote.attachments.map(file => file.id));
  const wanted = new Set(local.attachments.map(file => file.id));
  if (!local.text && !wanted.size && (remote.text || present.size)) return {op:'clear',reason:'manual'};
  if (local.text !== remote.text) return {op:'setText',text:local.text};
  const removed = remote.attachments.find(file => !wanted.has(file.id));
  if (removed) return {op:'removeAttachment',attachmentId:removed.id};
  for (const file of local.attachments) {
    if (present.has(file.id)) continue;
    const remoteRef = [file.url,file.path].find(isValidComposerDraftRemoteRef);
    if (remoteRef) {
      const { id, name, size, ext, category, mimeType, originalName } = file;
      return {op:'addAttachment',attachment:{id,name,size,ext,category,mimeType,originalName,remoteRef}};
    }
  }
}

export class ComposerSync {
  constructor(app, task) {
    this.app = app;
    this.task = task;
    this.owner = app.session;
    this.host = app.state.device;
    this.version = app.version;
    this.key = app.key('composer-revision');
    this.revision = -1;
    this.serial = 0;
    this.chain = Promise.resolve();
  }

  active() {
    const app = this.app;
    return app.composerSync === this && this.version === app.version && app.session === this.owner &&
      app.state.device === this.host && app.state.task === this.task && !app.editing && !app.newDraft && app.state.linked;
  }

  schedule(work) {
    const job = this.chain.then(async () => { if (this.active()) await work(); });
    this.chain = job.catch(() => {});
    return job;
  }

  start() {
    return this.schedule(async () => {
      const baseline = await this.app.cache.read(this.key);
      if (!this.active()) return;
      const reply = parseComposerDraftGetResult(await this.app.invoke(COMPOSER_DRAFT_GET_CHANNEL,[this.task],this.version));
      if (!reply || !this.active() || reply.sessionKey !== this.task) return;
      this.baseline = baseline;
      await this.accept(reply);
    });
  }

  receive(payload) {
    const event = parseComposerDraftChangedEvent(payload);
    if (event?.sessionKey === this.task) this.schedule(() => this.accept(event));
  }

  async accept(reply) {
    if (!this.active() || reply.revision <= this.revision || (reply.draft && reply.draft.sessionKey !== this.task)) return;
    const local = localState(this.app), remote = remoteState(reply.draft);
    const previous = this.baseline;
    this.revision = reply.revision;
    this.remote = remote;
    const equal = signature(remote) === signature(local);
    if (equal) {
      this.blocked = false;
      if (this.app.state.draftConflict) this.app.show({draftConflict:false,remotePreview:''});
      return this.remember();
    }
    if (previous && previous.revision === reply.revision && previous.signature === signature(remote)) return this.send();
    const unchanged = previous ? previous.signature === signature(local) : !local.text && !local.attachments.length;
    if (!this.serial && unchanged && !this.app.pending && !this.app.dirtyDraft && !this.app.transfer && !this.app.sending) return this.restore();
    if (!previous && !reply.draft && !reply.clearedAt && reply.revision === 0) return this.send();
    this.conflict();
  }

  conflict() {
    this.blocked = true;
    this.app.show({draftConflict: true, remotePreview: this.remote.text.slice(0,120) ||
      this.remote.attachments.map(file => file.name).join(', ').slice(0,120)});
  }

  async remember() {
    this.baseline = {revision:this.revision,signature:signature(this.remote)};
    if (signature(localState(this.app)) === this.baseline.signature) this.serial = 0;
    await this.app.cache.write(this.key,this.baseline);
  }

  async restore() {
    const app = this.app;
    if (!this.active() || app.pending || app.transfer || app.sending) throw feedbackError('action_unavailable');
    const {text,attachments} = this.remote;
    app.cancelDraftTimer();
    app.show({draft:text,attachments,draftConflict:false,remotePreview:''});
    this.serial = 0;
    this.blocked = false;
    const key = app.key('draft');
    await Promise.all([app.cache.write(key,text || null),app.cache.write(app.key('attachments'),attachments.length ? attachments : null)]);
    if (!this.active()) return;
    app.markComposerDraft(key);
    await this.remember();
  }

  resolve(useRemote) {
    const revision = this.revision;
    return this.schedule(async () => {
      if (!this.blocked || this.revision !== revision) throw feedbackError('action_unavailable');
      if (useRemote) return this.restore();
      this.blocked = false;
      this.app.show({draftConflict:false,remotePreview:''});
      try { await this.send(); } catch (error) { if (this.active()) this.conflict(); throw error; }
    });
  }

  changed() {
    if (this.active()) this.serial++;
  }

  save() {
    if (!this.active() || this.blocked || !this.serial) return;
    this.schedule(() => this.send());
  }

  async send() {
    const app = this.app;
    if (!this.active() || !this.remote || this.blocked) return;
    for (let i = 0; i < 43 && this.active(); i++) {
      const change = nextChange(this.remote,localState(app));
      if (!change) return this.remember();
      const mutation = { ...change, sessionKey:this.task, baseRevision:this.revision, updatedAt:Date.now(), sourceDeviceId:app.id };
      const reply = parseComposerDraftMutateResult(await app.invoke(COMPOSER_DRAFT_MUTATE_CHANNEL,[mutation],this.version));
      if (!reply || !this.active() || (reply.draft && reply.draft.sessionKey !== this.task)) return;
      if (!reply.applied || reply.revision <= this.revision) {
        if (reply.revision >= this.revision) {
          this.revision = reply.revision;
          this.remote = remoteState(reply.draft);
        }
        if (signature(this.remote) === signature(localState(app))) return this.remember();
        this.conflict();
        return;
      }
      this.revision = reply.revision;
      this.remote = remoteState(reply.draft);
      await this.remember();
    }
  }
}
