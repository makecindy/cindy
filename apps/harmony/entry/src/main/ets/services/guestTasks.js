import { CONTROLLER_CAPABILITIES, openControllerLink } from './controllerLink';
import util from '@ohos.util';
import {
  createSharedTaskApi,
  startSharedTaskAccessWatch,
  sharedTaskHostPeer,
  parseSharedTaskInvitation,
  parseAgentNetSharingInvitation,
  sharedTaskAccountName,
  sharedTaskErrorKey,
  SHARED_TASK_CAPABILITY,
  deviceLinkApiBaseUrl,
  filterCindyMakeSharedTasks,
  isCindyMakeSource,
  dbToMakerAgentKind, dbToMakerEngineKind,
} from './protocol.generated';
import { request } from './platform';
import { feedbackError } from './interfaceFeedback';
import { questionFollowUpInput } from './taskQuestions';
import { decisionFor, hasMessageContent, presentCards, taskPage } from './taskModel';
import { messageMedia } from './media';
import { StopRequest, outgoingMessage, stopFailure } from './taskStop';

const unavailable = new Set([
  'FORBIDDEN',
  'NOT_FOUND',
  'UNAUTHORIZED',
  'SHARED_TASK_CLOSED',
  'SHARED_TASK_REVOKED',
  'PERMISSION_DENIED',
  'DEVICE_REVOKED',
  'LINK_REVOKED',
  'ACCESS_REVOKED',
  'REMOTE_DISABLED',
  'CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
]);

const invitationFeedback = {
  'sharedTask.invitationUnavailable': 'guest_invite_unavailable',
  'sharedTask.invitationRenew': 'guest_invite_renew',
};

function supportsSharing(client) {
  return (client?.crossAccountConnection?.() ?? client)?.hasServerCapability(SHARED_TASK_CAPABILITY) === true;
}

export class GuestTasks {
  constructor(app) {
    this.app = app;
    this.foreground = true;
    this.api = createSharedTaskApi({
      captureScope: () => {
        const owner = app.session?.id,
          epoch = app.authEpoch,
          client = app.client;
        return {
          isCurrent: () =>
            !!owner &&
            app.session?.id === owner &&
            epoch === app.authEpoch &&
            client === app.client &&
            supportsSharing(client),
        };
      },
      request: async (path, options) => {
        const token = await app.token();
        if (!options.isCurrent()) throw feedbackError('action_unavailable');
        return request(deviceLinkApiBaseUrl + path, options.body, token, options.method);
      },
    });
  }
  async list() {
    if (!supportsSharing(this.app.client)) throw feedbackError('action_unavailable');
    const client = this.app.client,
      epoch = this.app.authEpoch,
      owner = this.app.session?.id;
    const current = () => this.app.client === client && this.app.authEpoch === epoch && this.app.session?.id === owner;
    const listed = await this.api.list(),
      items = [];
    for (let i = 0; i < listed.length && current(); i += 3) {
      items.push(
        ...(await filterCindyMakeSharedTasks(listed.slice(i, i + 3), {
          isCurrent: current,
          knownSession: () => undefined,
          readSession: async (task) => {
            const guest = task.ownerAccountId !== owner;
            if (!guest && !this.app.available(task.hostDeviceId)) return null;
            const peer = guest ? sharedTaskHostPeer(task.sharedTaskId, task.hostDeviceId) : task.hostDeviceId;
            if (!client.isLinkReady?.(peer)) await openControllerLink(client, peer);
            try {
              const reply = await client.invoke(
                peer,
                { channel: 'local-db:sessions:get', args: [task.sessionId] },
                undefined,
                {
                  beforeDispatch: () => {
                    if (!current()) throw feedbackError('guest_closed');
                  },
                },
              );
              return current() && reply.ok ? reply.result : null;
            } finally {
              if (guest && this.active?.peer !== peer) await client.closeLink(peer, 'user');
            }
          },
        })),
      );
    }
    if (!current()) throw feedbackError('guest_closed');
    return items.map((t) => ({ id: t.sharedTaskId, title: t.title }));
  }
  async join(input) {
    const receipt = parseSharedTaskInvitation(input, deviceLinkApiBaseUrl);
    if (!receipt.ok) {
      if (parseAgentNetSharingInvitation(input, 'shared-task')) throw feedbackError('guest_agent_net');
      throw feedbackError('guest_invalid');
    }
    try {
      const joined = await this.api.join(receipt.invitation, sharedTaskAccountName(this.app.session?.name));
      return joined.sharedTaskId;
    } catch (error) {
      const failure = !error?.code && [404, 410].includes(error?.httpStatus) ? { code: 'NOT_FOUND' } : error;
      const key = invitationFeedback[sharedTaskErrorKey(failure, 'join')];
      if (!key) throw error;
      throw Object.assign(feedbackError(key), { code: error.code, httpStatus: error.httpStatus });
    }
  }
  setForeground(visible) {
    if (visible === this.foreground) return;
    this.foreground = visible;
    if (visible) this.watchAccess();
    else if (this.active) {
      this.active.stopWatching?.();
      this.active.stopWatching = undefined;
    }
  }
  watchAccess() {
    const active = this.active;
    if (!this.foreground || !active?.guest || !active.opened || active.stopWatching) return;
    active.stopWatching = startSharedTaskAccessWatch({
      sharedTaskId: active.id,
      sessionId: active.task,
      read: () => this.api.get(active.id),
      isCurrent: () => this.active === active && this.foreground && this.app.client === active.client &&
        this.app.authEpoch === active.epoch && this.app.session?.id === active.owner,
      isGone: error => error?.httpStatus === 404 && error.code === 'NOT_FOUND',
      onRevoked: () => this.lost(),
    });
  }
  close() {
    const active = this.active;
    this.active = undefined;
    this.generation = (this.generation || 0) + 1;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    if (!active) return;
    active.stopWatching?.();
    const stopping = active.stopping?.visible;
    active.stopping?.end();
    if (stopping) this.app.show({ guestStopping: false });
    if (active.guest) {
      Promise.resolve(active.client.closeLink(active.peer, 'user')).catch(() => {});
    } else if (
      active.subscribed &&
      this.app.session?.id === active.owner &&
      this.app.client === active.client &&
      !(this.app.state.device === active.peer && this.app.state.task === active.task)
    ) {
      active.client
        .invoke(
          active.peer,
          { channel: 'device-link:unsubscribe', args: [{ topics: ['session:' + active.task] }] },
          undefined,
          {
            beforeDispatch: () => {
              if (
                this.app.client !== active.client ||
                this.app.session?.id !== active.owner ||
                this.active?.task === active.task
              )
                throw feedbackError('guest_closed');
            },
          },
        )
        .catch(() => {});
    }
  }
  lost() {
    if (!this.active) return;
    this.close();
    this.app.show({ guestLost: (this.app.state.guestLost || 0) + 1 });
  }
  changed(peer, channel, payload) {
    const active = this.active;
    if (
      !active ||
      peer !== active.peer ||
      payload?.sessionId !== active.task ||
      ![
        'local-db:messages:created',
        'local-db:messages:updated',
        'local-db:messages:deleted',
        'maker:done',
        'maker:interaction-request',
        'maker:interaction-dismissed',
      ].includes(channel)
    )
      return;
    if (channel === 'maker:done' && active.stopping?.visible) {
      active.stopping.settle();
      this.showStopping(active);
    }
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (this.active === active) this.app.show({ guestRevision: (this.app.state.guestRevision || 0) + 1 });
    }, 150);
  }
  async linkTarget({ task, host, message }, { allowMissing = false } = {}) {
    if (allowMissing && !supportsSharing(this.app.client)) return;
    const matches = (await this.api.list()).filter(row =>
      row.sessionId === task && !isCindyMakeSource(row.sessionSource) &&
      (host ? sharedTaskHostPeer(row.sharedTaskId, row.hostDeviceId) === host : row.ownerAccountId !== this.app.session?.id));
    if (allowMissing && !matches.length) return;
    if (matches.length !== 1) throw feedbackError('guest_closed');
    const match = matches[0];
    return { id: match.sharedTaskId, task, host: match.hostDeviceId, message: message || '' };
  }
  async open(id, expected) {
    this.close();
    const generation = this.generation;
    const listed = (await this.api.list()).find((t) => t.sharedTaskId === id && !isCindyMakeSource(t.sessionSource));
    if (!listed || generation !== this.generation || (expected &&
        (id !== expected.id || listed.hostDeviceId !== expected.host || listed.sessionId !== expected.task))) {
      throw feedbackError('guest_closed');
    }
    const guest = listed.ownerAccountId !== this.app.session.id;
    if (!guest && !this.app.available(listed.hostDeviceId)) throw feedbackError('guest_closed');
    const peer = guest ? sharedTaskHostPeer(id, listed.hostDeviceId) : listed.hostDeviceId;
    const active = {
      id,
      peer,
      guest,
      client: this.app.client,
      task: listed.sessionId,
      host: listed.hostDeviceId,
      owner: this.app.session.id,
      epoch: this.app.authEpoch,
      title: listed.title,
      questions: new Map(),
    };
    this.active = active;
    try {
      if (!active.client.isLinkReady?.(peer)) await openControllerLink(active.client, peer);
      const session = await this.invoke(active, 'local-db:sessions:get', [active.task]);
      if (session?.id !== active.task || isCindyMakeSource(session.source)) throw feedbackError('guest_closed');
      active.agentKind = dbToMakerEngineKind(session.agentKind);
      await this.invoke(active, 'device-link:subscribe', [
        { topics: ['session:' + active.task], controllerName: 'Cindy HarmonyOS', capabilities: CONTROLLER_CAPABILITIES },
      ]);
      active.subscribed = true;
      const latest = await this.history();
      if (this.active !== active) throw feedbackError('guest_closed');
      const page = expected?.message ? await this.historyForLink(expected, latest) : latest;
      if (this.active !== active) throw feedbackError('guest_closed');
      active.opened = true;
      this.watchAccess();
      return page;
    } catch (e) {
      if (this.active === active) this.close();
      throw e;
    }
  }
  async historyForLink(target, page, current = () => true) {
    const active = this.active;
    const checkAccess = () => {
      if (!active || this.active !== active || active.id !== target.id || active.host !== target.host ||
          active.task !== target.task || active.client !== this.app.client || active.epoch !== this.app.authEpoch ||
          active.owner !== this.app.session?.id) throw feedbackError('guest_closed');
    };
    checkAccess();
    const matches = row => row.id === target.message || row.clientId === target.message;
    if (!target.message || !page.before || page.rows.some(matches)) return page;
    const visited = new Set();
    const known = new Set(page.rows.map(row => row.id));
    const pages = [page.rows];
    let before = page.before;
    while (before && this.foreground && current()) {
      visited.add(before);
      const older = await this.history(before);
      checkAccess();
      if (!current()) return page;
      const rows = older.rows.filter(row => {
        if (known.has(row.id)) return false;
        known.add(row.id);
        return true;
      });
      pages.push(rows);
      before = visited.has(older.before) ? '' : older.before;
      if (rows.some(matches)) break;
    }
    return { ...page, rows: pages.reverse().flat(), before };
  }
  async invoke(active, channel, args) {
    const guard = () => {
      if (
        !active ||
        this.active !== active ||
        this.app.client !== active.client ||
        this.app.session?.id !== active.owner
      )
        throw feedbackError('guest_closed');
    };
    guard();
    try {
      const reply = await active.client.invoke(active.peer, { channel, args }, undefined, { beforeDispatch: guard });
      guard();
      if (reply.ok) return reply.result;
      const { code, message } = reply.error || {};
      const nested = code === 'IPC_ERROR' && /^\[([A-Z_]+)\]/.exec(message || '');
      throw Object.assign(feedbackError('action_unavailable'), { code: nested ? nested[1] : code });
    } catch (error) {
      guard();
      if (unavailable.has(error.code)) {
        this.lost();
        throw Object.assign(feedbackError('guest_closed'), { code: error.code });
      }
      throw error;
    }
  }
  async history(before) {
    const a = this.active;
    if (!a) throw feedbackError('guest_closed');
    let limit = 60;
    for (;;) {
      let raw;
      try {
        raw = await this.invoke(a, 'local-db:messages:list', [a.task, { limit, ...(before ? { before } : {}) }]);
      } catch (error) {
        if (error.code !== 'PAYLOAD_TOO_LARGE' || limit === 1) throw error;
        limit = Math.max(1, Math.floor(limit / 2));
        continue;
      }
      if (!Array.isArray(raw) || raw.some((r) => r?.sessionId !== a.task || typeof r.id !== 'string')) {
        throw feedbackError('guest_closed');
      }
      const rows = taskPage(raw, a.task, { accountId: a.owner, remoteDeviceId: a.peer })
        .filter(row => hasMessageContent(row) && !row.questionHistory?.pending);
      for (const row of raw) a.questions.delete(row.id);
      for (const row of rows) if (row.questionHistory?.canFollowUp) a.questions.set(row.id, row.questionHistory);
      return {
        title: a.title, rows, guest: !!a.guest,
        before: raw.length === limit ? raw.at(-1).id : '',
      };
    }
  }
  async detail(id) {
    const target = id || this.active?.id;
    if (!target) throw feedbackError('guest_closed');
    const info = await this.api.get(target);
    const owner = info.ownerAccountId === this.app.session?.id;
    const members = (info.memberLabels || []).map((m) => ({
      id: m.memberId,
      name: m.displayName || m.memberId,
      joinedAt: m.joinedAt || 0,
    }));
    return { id: target, title: info.title || this.active?.title || '', guest: !owner, owner, members };
  }
  async leave(id) {
    const target = id || this.active?.id;
    if (!target) throw feedbackError('guest_closed');
    await this.api.leave(target);
    if (this.active?.id === target) this.close();
  }
  async stopSharing(id) {
    const target = id || this.active?.id;
    if (!target) throw feedbackError('guest_closed');
    await this.api.close(target);
    if (this.active?.id === target) this.close();
  }
  async removeMember(id, memberId) {
    const target = id || this.active?.id;
    if (!target || !memberId) throw feedbackError('action_unavailable');
    await this.api.remove(target, memberId);
  }
  async createInvite(id) {
    const target = id || this.active?.id;
    if (!target) throw feedbackError('action_unavailable');
    const res = await this.api.invite(target);
    return res.invitation;
  }
  async stop() {
    const a = this.active;
    if (!a) throw feedbackError('guest_closed');
    a.stopping ??= new StopRequest(async () => {
      try { await this.invoke(a, 'maker:input:stop', [a.task, { keepQueue: true, pauseQueue: true }]); }
      catch (error) { throw stopFailure(error); }
    }, () => this.showStopping(a));
    await a.stopping.press(a.outgoing ? [a.outgoing] : [], true);
  }
  showStopping(active) {
    if (this.active === active) this.app.show({ guestStopping: active.stopping.visible });
  }
  async pendingApprovals() {
    const a = this.active;
    if (!a) return [];
    try {
      const rows = await this.invoke(a, 'maker:get-pending-interactions', [a.task]);
      const entries = Array.isArray(rows) ? rows.filter((entry) => entry?.request?.requestId) : [];
      a.requests = entries;
      return this.approvals();
    } catch {
      return [];
    }
  }
  approvals() {
    const a = this.active;
    return presentCards((a?.requests || []).filter((entry) => !a.deciding?.has(entry.request.requestId)), new Map(), new Map())
      .filter((card) => card.kind === 'permission' || card.kind === 'plan_review')
      .map((card) => ({
        id: card.id,
        title: card.title || 'Approval',
        detail: [card.detail, card.code].filter(Boolean).join('\n'),
        ...(card.risk ? { risk: card.risk } : {}),
        ...(card.approvalKey ? { approvalKey: card.approvalKey } : {}),
      }));
  }
  async resolveApproval(requestId, approved, confirmedKey) {
    const a = this.active;
    if (!a || !requestId) throw feedbackError('guest_closed');
    a.deciding ??= new Set();
    if (a.deciding.has(requestId)) return;
    const entry = (a.requests || []).find((item) => item?.request?.requestId === requestId);
    const req = entry?.request;
    if (approved && entry) {
      const card = presentCards([entry], new Map(), new Map())[0];
      if (card?.approvalKey && confirmedKey !== card.approvalKey) throw feedbackError('action_unavailable');
    }
    const choice = approved ? 'allow' : 'deny';
    const decision = req ? decisionFor(req, undefined, choice) : { kind: 'permission', behavior: choice };
    a.deciding.add(requestId);
    try {
      const receipt = await this.invoke(a, 'maker:resolve-interaction', [requestId, decision]);
      a.requests = (a.requests || []).filter((item) => item?.request?.requestId !== requestId);
      if (receipt?.accepted === false) throw feedbackError('request_closed');
    } finally { a.deciding.delete(requestId); }
  }
  async pickAttachments(kind, existing = []) {
    const a = this.active;
    if (!a || !this.app.native?.pickFile || !this.app.native?.uploadFile) throw feedbackError('action_unavailable');
    const remaining = Math.max(0, 20 - existing.length);
    if (remaining <= 0) throw feedbackError('action_unavailable');
    const uris = await this.app.native.pickFile(this.app.context, kind === 'image', remaining, kind === 'camera');
    if (!Array.isArray(uris) || !uris.length) return [];
    const uploaded = [];
    const files = [...existing];
    const transfer = { cancelled: false, tickets: new Map() };
    for (const uri of uris.slice(0, remaining)) {
      if (this.active !== a) throw feedbackError('guest_closed');
      const item = await this.app.native.uploadFile(
        this.app.context, uri, () => this.app.token(), transfer, files, undefined, undefined, a.guest ? a.id : undefined,
      );
      if (this.active !== a) throw feedbackError('guest_closed');
      if (item && !files.some((f) => f.id === item.id)) {
        files.push(item);
        uploaded.push(item);
      }
    }
    return uploaded;
  }
  async followUp(task, rowId, drafts) {
    const a = this.active;
    if (!a || a.id !== task) throw feedbackError('guest_closed');
    const input = questionFollowUpInput(a.questions.get(rowId), drafts);
    if (!input) throw feedbackError('action_unavailable');
    return this.send(input.text, input);
  }
  async send(text, followUp, attachments = []) {
    const a = this.active;
    text = (text || '').trim();
    const selected = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
    const attachmentKey = selected.map((f) => String(f.id || f.path || f.name || '')).join('\0');
    if (!a?.agentKind || (!text && !selected.length) || a.sending || (a.pending &&
        (a.pending.text !== text || a.pending.followUpId !== followUp?.id || a.pending.attachmentKey !== attachmentKey))) {
      throw feedbackError('action_unavailable');
    }
    if (!a.pending) {
      const clientId = followUp?.id || util.generateRandomUUID(true);
      const createdAt = new Date().toISOString();
      const { images, files } = messageMedia(selected);
      a.pending = {
        text,
        followUpId: followUp?.id,
        attachmentKey,
        payload: {
          ...(selected.length ? { files: selected } : {}),
          clientId,
          text: followUp?.modelText || text,
          uiLanguage: this.app.locale || 'zh-CN',
          createOpts: { agentKind: dbToMakerAgentKind(a.agentKind) },
          persistedContent: JSON.stringify(selected.length ? { text, images, files } : { text }),
          chatMessage: {
            clientId,
            role: 'user',
            content: text,
            ...(images.length ? { images } : {}),
            ...(files.length ? { files } : {}),
            isStreaming: false,
            createdAt,
          },
        },
      };
    }
    a.sending = true;
    const message = outgoingMessage(a.pending.payload.clientId);
    a.outgoing = message;
    a.stopping?.hide();
    if (a.stopping) this.showStopping(a);
    try {
      await this.invoke(a, 'maker:input:enqueue', [
        a.task,
        a.pending.payload,
        { sendAtMs: Date.now() },
      ]);
      a.pending = undefined;
    } finally {
      a.sending = false;
      a.outgoing = undefined;
      message.settle(true);
    }
  }
}
