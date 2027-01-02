import { publishGroupInvite, shareBaseUrl } from './protocol.generated';
import { request } from './platform';
import { feedbackError } from './interfaceFeedback';
import util from '@ohos.util';
import { botGroupQuoteFromMessage, buildBotGroupQuoteCard, chatGroupMemberName, isMobilePlatform, DEVICE_LINK_MEDIA_FETCH_CHANNEL, parseAttachmentOssRef } from './protocol.generated';
import { prefersInline } from './messageAttachments';
import { GroupManagement } from './groupManagement';
import { groupChoices } from './groupSettings';
import { chatId } from './groupChats';
import { serverMessage } from './companionTimeline';

const HOST_SEND_REFUSALS = [
  'NOT_FOUND',
  'PERMISSION_DENIED',
  'FORBIDDEN',
  'PRECONDITION_FAILED',
  'UNSUPPORTED_CAPABILITY',
  'CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
  'PAYLOAD_TOO_LARGE',
];

const HOST_INVALID_PARAM_REASONS = [
  'INVALID_PARAMS',
  'INVALID_ATTACHMENT',
  'ATTACHMENT_TOO_LARGE',
  'ALL_BOTS_MENTION_DISABLED',
  'ALL_HUMANS_MENTION_FORBIDDEN',
  'PLAN_OPEN',
  'MEMBER_UNAVAILABLE',
  'MENTION_UNAVAILABLE',
  'GROUP_ARCHIVED',
  'GROUP_DISSOLVED',
  'PERMISSION_DENIED',
  'PRECONDITION_FAILED',
  'QUOTE_UNAVAILABLE',
  'TOPIC_POST_FORBIDDEN',
  'THREAD_SHARE_FORBIDDEN',
  'TOPIC_ROOT_DELETED',
  'TOPIC_LOCKED',
  'TOPIC_TITLE_REQUIRED',
];

export class RoomActions {
  constructor(roster) { this.roster = roster; this.app = roster.app; this.sends = new Map(); this.images = Promise.resolve(); }
  current(room) {
    if (!room || this.app.companions !== this.roster || this.roster.open !== room) throw feedbackError('room_switched');
  }
  writable(room) {
    this.current(room);
    const profile = this.roster.groupProfile(room);
    if (!room.group || !profile?.writable || (room.host && !this.app.available(room.host))) throw feedbackError('room_readonly');
    return profile;
  }
  async pick(room, kind, files, added) {
    const profile = this.writable(room);
    if (!profile.attachments || room.transfer) throw feedbackError('room_attachments');
    const remaining = 20 - files.length;
    if (remaining <= 0) throw feedbackError('room_file_type');
    const transfer = { tickets: new Map(), cancelled: false };
    room.transfer = transfer;
    try {
      const uris = await this.app.native.pickFile(this.app.context, kind === 'image', remaining, kind === 'camera');
      const seen = new Set(files.map(file => file.id));
      const api = (path, body) => { this.writable(room); return this.roster.api('/conversations/' + room.id + path, body); };
      for (const uri of [...new Set(uris || [])].slice(0, remaining)) {
        this.writable(room);
        const file = await this.app.native.uploadFile(this.app.context, uri, room.host ? () => this.app.token() : null,
          transfer, [], room.host ? undefined : api);
        this.writable(room);
        if (file && !seen.has(file.id)) { seen.add(file.id); added(file); }
      }
    } finally { if (room.transfer === transfer) room.transfer = null; }
  }
  async media(room, messageId, fileId, thumbnail = false, refresh = false) {
    this.current(room);
    const root = room.thread === messageId;
    const rows = root ? room.parent?.messages : room.messages;
    const file = rows?.get(messageId)?.media?.find(f => (f.id || f.path) === fileId);
    if (!file) throw feedbackError('room_file');
    if (room.group && room.host) {
      const path = file.url || file.path;
      if (!path) throw feedbackError('room_host_file');
      if (thumbnail && parseAttachmentOssRef(path) && !(file.size > 0 && file.size <= 2 * 1024 * 1024)) throw feedbackError('room_preview');
      const host = room.host, peer = this.app.home.peers.get(host);
      const check = () => {
        this.current(room);
        if (peer && this.app.home.peers.get(host) !== peer) throw feedbackError('room_switched');
      };
      const resolved = await this.app.resolveMediaReference(path, thumbnail, check, () => this.app.available(host),
        args => this.roster.hostCall(host, DEVICE_LINK_MEDIA_FETCH_CHANNEL, [args], check), !thumbnail && prefersInline(file), refresh);
      check();
      return { ...file, mimeType: resolved.mimeType || file.mimeType, size: resolved.size ?? file.size, url: resolved.uri, until: resolved.until };
    }
    if (!chatId(file.id)) throw feedbackError('room_file');
    const media = await this.roster.api('/conversations/' + room.id + '/media/' + file.id);
    this.current(room);
    if (typeof media.url !== 'string' || !/^https:\/\/[^\s@/]+\//i.test(media.url)) throw feedbackError('room_url');
    if (!Number.isSafeInteger(Number(media.size)) || Number(media.size) < 0 || typeof media.type !== 'string') throw feedbackError('room_metadata');
    const metadata = { name: media.name || file.name, mimeType: media.type, size: Number(media.size) };
    this.rememberMetadata(room, messageId, fileId, metadata);
    return { ...file, ...metadata, url: media.url };
  }
  rememberMetadata(room, messageId, fileId, metadata) {
    const root = room.thread === messageId;
    const currentRows = root ? room.parent?.messages : room.messages;
    const row = currentRows?.get(messageId);
    const latest = row?.media?.find(f => f.id === fileId);
    if (latest && (latest.name !== metadata.name || latest.mimeType !== metadata.mimeType || latest.size !== metadata.size)) {
      const updated = { ...row, media: row.media.map(f => f.id === fileId ? { ...f, ...metadata } : f) };
      currentRows.set(messageId, updated);
      if (root) this.app.show({ cloudRoot: updated });
      else this.roster.present(room);
    }
  }
  thumbnail(room, message, id, visible, refresh = false) {
    const read = async () => {
      if (!visible() || this.roster.open !== room) return '';
      const cache = room.thumbnails ||= new Map();
      const key = JSON.stringify([message, id]);
      const hit = cache.get(key);
      if (!refresh && hit?.until > Date.now()) {
        if (hit.metadata) this.rememberMetadata(room, message, id, hit.metadata);
        return hit.url;
      }
      const file = await this.media(room, message, id, true, refresh);
      const url = file.mimeType?.startsWith('image/') ? file.url : '';
      const metadata = room.host ? undefined : { name: file.name, mimeType: file.mimeType, size: file.size };
      cache.set(key, { url, metadata, until: Math.min(file.until ?? Infinity, Date.now() + 60000) });
      if (cache.size > 20) cache.delete(cache.keys().next().value);
      return visible() ? url : '';
    };
    return this.images = this.images.then(read, read).catch(() => '');
  }
  async send(room, text, mentionIds, files, quoteId) {
    this.writable(room);
    if (!text.trim() && !files.length) return;
    const signature = JSON.stringify([text, [...new Set(mentionIds)], files.map(f => f.id), quoteId]);
    const key = [this.app.session.id, room.host, room.id, 'group-send:' + (room.thread || '')];
    const scope = JSON.stringify(key);
    const flight = this.sends.get(scope);
    if (flight) {
      if (flight.signature !== signature) throw feedbackError('room_sending');
      return flight.promise;
    }
    const promise = this.sendOnce(room, key, signature, text, mentionIds, files, quoteId);
    this.sends.set(scope, { signature, promise });
    try { await promise; } finally { this.sends.delete(scope); }
  }
  async sendOnce(room, key, signature, text, mentionIds, files, quoteId) {
    let pending = await this.app.cache.read(key);
    const profile = this.writable(room);
    if (pending && pending.signature !== signature) throw feedbackError('room_retry');
    if (!pending) {
      const operationId = util.generateRandomUUID(true);
      const content = text ? [{ type: 'text', text }] : [];
      const all = mentionIds.includes('@all'), allBots = mentionIds.includes('@bots');
      if ((all && !profile.allowAll) || (allBots && !profile.allowBots)) throw feedbackError('room_readonly');
      const mentions = [...new Set(mentionIds)].filter(id => profile.members.some(m => m.id === id));
      if (files.length && (!profile.attachments || (!room.host && files.some(f => !chatId(f.id))))) throw feedbackError('room_file_type');
      if (quoteId) {
        if (!room.messages.get(quoteId)?.interactive || room.host || room.thread || !chatId(quoteId)) throw feedbackError('room_quote');
        const path = '/conversations/' + room.id;
        const [original, members] = await Promise.all([this.roster.api(path + '/messages/' + quoteId), this.roster.api(path + '/members')]);
        this.writable(room);
        if (original?.id !== quoteId || original.deleted || original.threadRootId || !Array.isArray(members)) throw feedbackError('room_quote');
        const quote = serverMessage(original, room, this.roster.groups.self);
        if (!quote?.interactive) throw feedbackError('room_quote');
        const member = members.find(m => m.id === quote.authorId);
        const view = botGroupQuoteFromMessage({ id: quote.id, sequence: Number(quote.seq), authorKind: quote.bot ? 'bot' : 'user',
          authorName: member ? chatGroupMemberName(member, members) : quote.author, content: quote.title, task: quote.taskCard, attachments: quote.media });
        content.unshift(buildBotGroupQuoteCard(view));
        if (!all && !allBots && member?.kind === 'bot' && member.state === 'joined' && !mentions.includes(member.id)) mentions.push(member.id);
      }
      content.push(...files.map(file => ({ type: 'media', mediaId: file.id, caption: file.name })));
      const named = mentions.slice();
      if (all && !room.host && !profile.audiences && !mentions.length) mentions.push(this.roster.groups.self);
      const audience = allBots ? (all ? 'everyone' : 'bots') : all ? 'humans' : undefined;
      const body = room.host ? { text, clientId: operationId, mentions: { all, ...(allBots ? { allBots } : {}), botIds: mentions }, attachments: files } :
        { operationId, content, mentions,
          ...(profile.audiences && audience ? { mentionAudience: audience } : {}),
          ...(profile.personalMentions && all && named.length ? { namedMentions: named } : {}),
          ...(room.thread ? { threadRootId: room.thread } : {}),
          ...(this.roster.independentReplies ? { independentReplies: true } : {}) };
      const tracked = room.draft?.text === text ? room.draft.tracked : undefined;
      pending = { signature, body, text, mentionIds, files, quoteId, tracked };
      await this.app.cache.write(key, pending);
    }
    this.writable(room);
    try {
      if (room.host) await this.roster.invokeHostGroup(room, 'send', pending.body);
      else await this.roster.api('/conversations/' + room.id + '/messages', pending.body);
    } catch (error) {
      if (this.app.companions !== this.roster) throw error;
      const definitive = [400, 403, 404, 409, 413, 422].includes(error.httpStatus) ||
        (!!room.host && (HOST_SEND_REFUSALS.includes(error.code) ||
          (error.code === 'INVALID_PARAMS' && HOST_INVALID_PARAM_REASONS.includes(error.remoteDetail))));
      if (definitive) await this.app.cache.write(key, null);
      if (this.sameScope(room)) {
        const current = this.roster.open;
        if (definitive) {
          current.draft = { text, mentionIds, files, quoteId, tracked: pending.tracked || [] };
        }
        this.app.show({ cloudPending: definitive ? current.draft : pending });
      }
      throw error;
    }
    if (this.app.companions !== this.roster) return;
    await this.app.cache.write(key, null);
    if (this.sameScope(room)) {
      this.roster.open.draft = undefined;
      this.app.show({ cloudPending: undefined });
      await this.roster.readRoom();
    }
  }
  sameScope(room) {
    const open = this.roster.open;
    return this.app.companions === this.roster && open?.key === room.key && open.thread === room.thread;
  }
  async react(room, id, emoji, present) {
    this.writable(room);
    if (room.host || !room.messages.get(id)?.interactive || !chatId(id)) throw feedbackError('action_unavailable');
    await this.roster.api('/conversations/' + room.id + '/messages/' + id + '/reactions',
      { operationId: util.generateRandomUUID(true), emoji, present });
    this.current(room);
    await this.roster.readRoom();
  }
  groupChoices(room, memberId) {
    this.current(room);
    if (!room.group || room.thread) return [];
    return groupChoices(this.roster.groupProfile(room), memberId);
  }
  inviteCandidates(room) {
    return new GroupManagement(this.roster, room).invitees();
  }
  async invitation(room) {
    const actor = () => {
      if (!this.groupChoices(room).includes('invite')) throw feedbackError('room_readonly');
      const profile = this.roster.groupProfile(room);
      return profile.invitationActor || profile.managerId || profile.self;
    };
    const issuer = actor();
    const address = this.roster.groupProfile(room).publicAddress;
    if (address) {
      const link = shareBaseUrl.replace(/\/$/, '') + '/g/' + address;
      room.inviteDetails = { link, publicAddress: true };
      room.lastInviteToken = undefined;
      return link;
    }
    const check = () => { if (!issuer || actor() !== issuer) throw feedbackError('room_switched'); };
    if (!room.inviteRequest || room.inviteRequest.actor !== issuer)
      room.inviteRequest = { actor:issuer, id:util.generateRandomUUID(true) };
    const pending = room.inviteRequest;
    const invite = await this.roster.api('/conversations/'+room.id+'/invite-links',{operationId:pending.id},'POST',issuer);
    check();
    if (typeof invite?.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(invite.token) ||
        !(typeof invite.expiresAt === 'string' && Number.isFinite(Date.parse(invite.expiresAt)) || invite.expiresAt === null && invite.reusable === true))
      throw feedbackError('room_unavailable');
    const link = await publishGroupInvite(room.id, invite.token, issuer, 'cn', async (path, body) => {
      const token = await this.app.token();
      check();
      const value = await request(shareBaseUrl+path, {...body,authRealm:'cn'}, token, 'POST');
      check();
      return {base:shareBaseUrl,value};
    });
    check();
    room.inviteRequest = undefined;
    room.lastInviteToken = invite.token;
    room.inviteDetails = { link, issuer, reusable: invite.reusable === true, expiresAt: invite.expiresAt };
    return link;
  }
  async revokeInvitation(room) {
    this.current(room);
    if (!this.groupChoices(room).includes('invite') || !room.lastInviteToken) throw feedbackError('action_unavailable');
    const profile = this.roster.groupProfile(room);
    const issuer = profile.invitationActor || profile.managerId || profile.self;
    if (room.inviteDetails && room.inviteDetails.issuer !== issuer) throw feedbackError('action_unavailable');
    const token = room.lastInviteToken;
    const receipt = await this.roster.api(
      '/conversations/' + room.id + '/invite-links/revoke',
      { token: room.lastInviteToken, operationId: util.generateRandomUUID(true) },
      'POST',
      issuer,
    );
    this.current(room);
    if (receipt?.revoked !== true || room.lastInviteToken !== token) throw feedbackError('room_unavailable');
    room.lastInviteToken = undefined;
    room.inviteDetails = undefined;
  }
  async pickGroupAvatar(room, picture = false) {
    const action = picture ? 'picture' : 'avatar';
    const allowed = () => this.roster.open === room && this.app.companions === this.roster && this.groupChoices(room).includes(action);
    if (!allowed() || !this.app.native?.pickFile || !this.app.native?.uploadPublicAvatar) {
      throw feedbackError('action_unavailable');
    }
    const uris = await this.app.native.pickFile(this.app.context, true, 1, false);
    if (!Array.isArray(uris) || !uris.length) return false;
    if (!allowed()) throw feedbackError('room_switched');
    const publicUrl = await this.app.native.uploadPublicAvatar(
      this.app.context,
      uris[0],
      () => this.app.token(),
      allowed,
    );
    this.current(room);
    if (typeof publicUrl !== 'string' || !/^https:\/\//i.test(publicUrl)) throw feedbackError('action_unavailable');
    await this.manage(room, action, '', publicUrl);
    return true;
  }
  async manage(room, action, memberId, value) {
    return new GroupManagement(this.roster, room).save(action, memberId, value);
  }
  async targets(room) {
    this.current(room);
    const fresh = await this.app.devices(false);
    if (fresh === false) throw feedbackError('room_roster');
    this.current(room);
    return this.app.state.devices.filter(d => !d.offline && !isMobilePlatform(d.platform) && d.id !== room.host && d.id !== this.app.id);
  }
  async takeOver(room, target, waitOnly = false) {
    this.current(room);
    if (room.group || !chatId(room.actor)) throw feedbackError('room_move');
    const devices = await this.targets(room);
    if (!devices.some(d => d.id === target)) throw feedbackError('room_target');
    if (waitOnly && room.moving !== target) throw feedbackError('room_choose');
    room.moving = target;
    if (!waitOnly) {
      try {
        const updated = await this.roster.api('/actors/' + room.actor, { homeDeviceId: target, expectedHomeDeviceId: room.host }, 'PATCH');
        if (updated?.homeDeviceId && updated.homeDeviceId !== target) throw Object.assign(feedbackError('room_changed'), { code: 'HOME_DEVICE_CONFLICT' });
      } catch (error) {
        if (error.code !== 'HOME_DEVICE_CONFLICT' || error.homeDeviceId !== target) {
          room.moving = undefined;
          if (error.code === 'HOME_DEVICE_CONFLICT') {
            await this.roster.refresh();
            const conflict = feedbackError('room_reopen');
            if (!this.roster.open && this.app.companions === this.roster) this.app.report(conflict);
            throw conflict;
          }
          throw error;
        }
      }
    }
    this.current(room);
    clearTimeout(room.timer);
    const deadline = Date.now() + 90000;
    const current = () => this.roster.open === room && this.app.companions === this.roster && room.moving === target;
    const tick = async () => {
      if (!current()) return;
      try {
        if (!this.app.home.peers.get(target)?.bots) await this.app.home.load(target);
        const list = this.app.home.peers.get(target)?.bots;
        if (list?.flight) await list.flight;
        if (!current()) return;
        await list?.refresh();
        if (!current()) return;
        if (!list?.error && list?.rows.some(r => r.id === room.botId)) {
          await this.roster.refresh();
          if (!current()) return;
          const row = this.roster.rows().find(r => r.host === target && r.id === room.botId && !r.actor && !r.group);
          if (row) { await this.app.openCompanion(row.key); if (current()) this.roster.close(); return; }
        }
      } catch (e) { if (!current()) return; }
      if (!current()) return;
      if (Date.now() >= deadline) { this.app.show({ homeMove: 'timeout' }); return; }
      room.timer = setTimeout(tick, 5000);
    };
    this.app.show({ homeMove: 'waiting', homeTarget: target }); void tick();
  }
}
