import util from '@ohos.util';
import { chatCursor, chatId, cloudMessageBody, hostGroups, lostRoom } from './groupChats';
import { groupChoices, groupEdits, groupMembership, settingChange } from './groupSettings';
import { feedbackError } from './interfaceFeedback';
import { publicAvatar } from './companionAvatar';

const validRevision = value => Number.isSafeInteger(value) && value > 0;
const unavailable = () => { throw feedbackError('action_unavailable'); };
const uuid = () => util.generateRandomUUID(true);

export class GroupManagement {
  constructor(roster, room) {
    this.roster = roster;
    this.room = room;
    this.path = '/conversations/' + room.id;
  }
  current() {
    this.roster.actions.current(this.room);
    if (!this.room.group || this.room.thread) unavailable();
  }
  profile() {
    this.current();
    const profile = this.roster.groupProfile(this.room);
    if (!profile || !!this.room.host !== !!profile.local) unavailable();
    return profile;
  }
  revision() { return this.profile().revision; }
  pending(id) { return this.pendingRequests?.has(id) === true; }
  async refresh() {
    this.current();
    const { roster, room } = this;
    if (room.host) return roster.readRoom();
    const groups = roster.groups;
    if (!groups.identity) return roster.refresh();
    const generation = room.settingsRead = (room.settingsRead || 0) + 1;
    const identity = groups.self;
    const guard = () => {
      this.current();
      if (generation !== room.settingsRead || identity !== groups.self) throw feedbackError('room_switched');
    };
    let snapshot;
    try {
      snapshot = await roster.api(this.path + '/snapshot');
    } catch (error) {
      guard();
      if (lostRoom(error)) {
        groups.rows.delete(room.id);
        roster.publish();
      }
      throw error;
    }
    guard();
    if (snapshot?.room?.id !== room.id || snapshot.room.kind !== 'group' || !Array.isArray(snapshot.members) ||
      !Array.isArray(snapshot.messages)) throw feedbackError('room_history_invalid');
    if (roster.flight) await roster.flight;
    guard();
    const row = groups.rows.get(room.id);
    if (!row) throw feedbackError('room_unavailable');
    if (snapshot.room.archived || (snapshot.room.state && snapshot.room.state !== 'joined')) {
      groups.rows.delete(room.id);
    } else if (!(row.profile?.revision > snapshot.room.revision)) {
      const next = { ...row };
      groups.applySnapshot(next, snapshot, true);
      next.revision = snapshot.room.revision;
      groups.rows.set(room.id, next);
    }
    roster.publish();
  }
  async requests() {
    const p = this.profile();
    if (!groupChoices(p).includes('requests')) unavailable();
    const result = await this.roster.api(this.path + '/join-requests?status=pending&limit=50', undefined, 'GET', p.managerId);
    if (this.profile().managerId !== p.managerId || !Array.isArray(result?.requests)) unavailable();
    this.requestManager = p.managerId;
    this.pendingRequests = new Set();
    return result.requests.flatMap(r => {
      if (!chatId(r?.id) || !chatId(r.actorId) || (r.groupId && r.groupId !== this.room.id) || (r.status && r.status !== 'pending')) return [];
      this.pendingRequests.add(r.id);
      return [{ id: r.id, title: r.displayName || r.orgName || '', detail: [r.department || r.orgName, r.note].filter(Boolean).join(' · '), external: r.external === true }];
    });
  }
  async mentions(before = '') {
    const p = this.profile();
    if (!groupChoices(p).includes('mentions') || (before && !chatCursor(before))) unavailable();
    const result = await this.roster.api(this.path + '/mentions?limit=100&scope=personal-history' + (before ? '&before=' + before : ''));
    this.current();
    if (!Array.isArray(result?.messages)) throw feedbackError('room_history_invalid');
    const messages = result.messages;
    const last = messages[messages.length - 1]?.seq;
    return { rows: messages.filter(m => chatId(m?.id) && !m.deleted).map(m => ({
      id: m.id, title: m.author?.name || '', detail: cloudMessageBody(m), reply: m.reply && cloudMessageBody(m.reply),
    })), before: result.hasMore && chatCursor(last) && last !== before ? last : '' };
  }
  invitees() {
    const p = this.profile();
    if (!groupChoices(p).includes('inviteBot')) return [];
    const ids = new Set(p.members.map(m => m.id));
    const candidates = p.local
      ? this.roster.app.home.peers.get(this.room.host)?.bots?.rows || this.roster.hosted.get(this.room.host)?.bots || []
      : this.roster.actors;
    return candidates.filter(m => !ids.has(m.id) && !m.disabled && (p.local || m.kind === 'bot'))
      .map(m => ({ id: m.id, title: p.local ? m.title : m.name }));
  }
  async invite() {
    this.current();
    const link = await this.roster.actions.invitation(this.room);
    this.current();
    return { link, ...this.room.inviteDetails };
  }
  revoke(link) {
    this.current();
    if (!link || this.room.inviteDetails?.link !== link) unavailable();
    return this.roster.actions.revokeInvitation(this.room);
  }
  pickAvatar(picture) {
    this.current();
    return this.roster.actions.pickGroupAvatar(this.room, picture);
  }
  async save(action, target = '', value = '', draft) {
    const { roster, room } = this;
    const p = this.profile();
    if (room.managing || p.settingsStale) unavailable();
    const choices = groupChoices(p);
    const actions = target ? groupChoices(p, target) : choices;
    const member = target && p.members.find(m => m.id === target);
    const locale = roster.app.locale;
    if (action === 'invite') {
      if (!this.invitees().some(m => m.id === target)) unavailable();
    } else if (action === 'decide') {
      if (!choices.includes('requests') || p.managerId !== this.requestManager || !this.pending(target) || !['approve','reject','reject_and_ban'].includes(value)) unavailable();
    } else if (action === 'transferLeave') {
      if (!choices.includes(action) || !groupMembership(p).transferCandidates.some(m => m.actorId === target)) unavailable();
    } else if (action !== 'control' && !actions.includes(action)) unavailable();
    let actor = p.managerId, route = '', body, method = 'POST';
    if (action === 'control') {
      const change = settingChange(p, target, value, locale);
      route = change.route || '';
      if (route) actor = undefined;
      body = change.body;
    } else if (action === 'edit') {
      body = groupEdits(draft);
      if (!Object.keys(body).length) return;
    } else if (['rename', 'topic', 'description'].includes(action)) {
      if (action === 'rename' && (!value.trim() || value.trim().length > 40)) unavailable();
      body = { [action === 'rename' ? 'name' : action]: value.trim() };
    } else if (action === 'assistant') {
      body = settingChange(p, action, value, locale).body;
    } else if (action === 'picture') {
      if (value && !publicAvatar(value)) unavailable();
      body = { avatar: value || null };
    } else if (action === 'nickname' || action === 'avatar') {
      if ((action === 'avatar' && value && !publicAvatar(value)) || (action === 'nickname' && value.trim().length > 40)) unavailable();
      route = '/nickname';
      actor = undefined;
      body = { actorId: p.self, [action]: value.trim() || null };
    } else if (action === 'access') {
      if (!['none', 'chat', 'tools'].includes(value)) unavailable();
      actor = undefined;
      route = '/bot-access';
      body = { actorId: target, access: value, expectedRevision: member.accessRevision };
    } else if (action === 'archive') {
      body = { archived: true };
    } else if (action === 'decide') {
      route = '/join-requests/' + target + '/decide';
      body = { decision: value };
    } else if (action === 'transfer') {
      if (!chatId(target)) unavailable();
      route = '/transfer';
      body = { actorId: target };
    } else if (['invite', 'remove', 'promote', 'demote'].includes(action)) {
      if (!p.local && !chatId(target)) unavailable();
      route = '/members';
      const mine = action === 'remove' && member.owned && member.kind === 'bot';
      if (mine || action === 'invite') actor = mine ? target : undefined;
      body = { actorId: target, action: mine ? 'leave' : action };
      if (action === 'promote' || action === 'demote') {
        body.action = 'role';
        body.role = action === 'promote' ? 'admin' : 'member';
      }
    } else if (!['delete','leave','transferLeave','dissolve','leaveAndDissolve','hide'].includes(action)) unavailable();
    if (!route && body && !p.local) {
      const expectedRevision = draft?.revision ?? p.revision;
      if (!validRevision(expectedRevision)) unavailable();
      method = 'PATCH';
      body.expectedRevision = expectedRevision;
    }
    const key = JSON.stringify([actor || p.self, action, target, body, !body && p.revision]);
    if (room.manageRetry?.key !== key) room.manageRetry = { key, id: uuid() };
    const operationId = room.manageRetry.id;
    room.managing = true;
    try {
      if (p.local) return await this.hostSave(p, action, target, body);
      if (!body) return await this.lifecycle(p, action, target, operationId);
      await roster.api(this.path + route, { operationId, ...body }, method, actor);
      this.current();
      room.manageRetry = undefined;
      if (action === 'decide') this.pendingRequests.delete(target);
      if (action === 'archive') return this.removeFromList();
      const row = roster.groups.rows.get(room.id);
      if (row) {
        row.revision = undefined;
        if (target === 'notificationMode' && action === 'control') {
          row.profile = { ...row.profile, notificationMode: value, notificationModeInherited: false };
          roster.publish();
        }
      }
      try { await this.refresh(); }
      catch {
        this.current();
        const latest = roster.groups.rows.get(room.id);
        if (latest?.profile) {
          latest.profile = { ...latest.profile, settingsStale: true };
          roster.publish();
        }
      }
    } catch (error) {
      if ([400,403,404,409,422].includes(error.httpStatus) && roster.open === room && roster.app.companions === roster) {
        room.manageRetry = undefined;
        if (action === 'decide' && error.code === 'JOIN_REQUEST_ALREADY_DECIDED') this.pendingRequests.delete(target);
        await this.refresh();
      }
      throw error;
    } finally { room.managing = false; }
  }
  async hostSave(p, action, target, body) {
    const { roster, room } = this;
    const peer = roster.app.home.peers.get(room.host);
    if (!p.writable) unavailable();
    let id = 'update', input = body;
    if (action === 'invite' || action === 'remove') {
      const ids = p.members.map(m => m.id);
      id = 'set-members';
      input = { botIds: action === 'invite' ? [...ids, target] : ids.filter(key => key !== target) };
    } else if (action === 'delete') {
      id = 'delete';
      input = {};
    }
    const guard = () => {
      this.current();
      if (roster.app.home.peers.get(room.host) !== peer) unavailable();
    };
    await roster.invokeHostGroup(room, id, input, guard);
    guard();
    room.manageRetry = undefined;
    if (action === 'delete') {
      const hosted = roster.hosted.get(room.host);
      if (peer?.groups) peer.groups.rows = peer.groups.rows.filter(row => row.id !== room.id);
      else if (hosted) hosted.groups = hosted.groups.filter(row => row.id !== room.id);
      roster.publish();
    } else await roster.readRoom();
    if (peer?.groups) return peer.groups.refresh();
    if (action === 'delete' || roster.open !== room) return;
    const call = (channel, args) => roster.hostCall(room.host, channel, args, guard);
    const rows = await hostGroups(call, { id: room.host, hasGroups: true }, roster.app.locale).catch(() => undefined);
    const hosted = roster.hosted.get(room.host);
    if (rows && hosted && roster.open === room && roster.app.companions === roster && !roster.app.home.peers.get(room.host)?.groups) {
      hosted.groups = rows;
      roster.publish();
    }
  }
  removeFromList() {
    this.current();
    this.roster.groups.rows.delete(this.room.id);
    this.roster.publish();
  }
  async lifecycle(p, action, target, operationId) {
    const { roster, room } = this;
    const request = (path, method, body) => {
      this.current();
      return roster.api(path, body, method);
    };
    const hide = id => roster.groups.personal.setHidden(request, room.id, true, id);
    if (action === 'hide') {
      await hide(operationId);
    } else {
      await this.refresh();
      const fresh = this.profile();
      if (fresh.managerId !== p.managerId || fresh.self !== p.self || !groupChoices(fresh).includes(action)) unavailable();
      if (action === 'dissolve' || action === 'leaveAndDissolve') {
        if (!validRevision(p.revision) || p.revision !== fresh.revision) unavailable();
        const receipt = await roster.api(this.path + '/dissolve', { operationId, expectedRevision: p.revision,
          ...(fresh.supportsDissolveHide ? { hideFromList: true } : {}) }, 'POST', fresh.managerId);
        this.current();
        if (!validRevision(receipt?.revision) || !Number.isFinite(Date.parse(receipt.dissolvedAt)) || !chatId(receipt.dissolvedBy)) unavailable();
        if (receipt.listState?.conversationId === room.id && receipt.listState.hidden === true && validRevision(receipt.listState.revision)) {
          roster.groups.personal.merge(receipt.listState);
        }
        if (fresh.supportsHide && !roster.groups.personal.hidden(room.id)) {
          try { await hide(operationId + ':hide'); } catch { this.current(); await roster.refresh(); return; }
        }
      } else {
        const payload = { operationId, actorId: fresh.self, action: 'leave' };
        if (action === 'transferLeave') {
          const membership = groupMembership(fresh);
          if (!membership.transferCandidates.some(m => m.actorId === target)) unavailable();
          if (fresh.supportsTransferLeave && membership.self.role === 'owner') payload.transferOwnerTo = target;
          else {
            await roster.api(this.path + '/transfer', { operationId: operationId + ':transfer', actorId: target }, 'POST', fresh.managerId);
            this.current();
          }
        }
        try { await roster.api(this.path + '/members', payload, 'POST'); }
        catch (error) {
          if (action !== 'transferLeave' || payload.transferOwnerTo || (error.httpStatus >= 400 && error.httpStatus < 500)) throw error;
          this.current();
          await roster.api(this.path + '/members', payload, 'POST');
        }
      }
    }
    this.removeFromList();
  }
}
