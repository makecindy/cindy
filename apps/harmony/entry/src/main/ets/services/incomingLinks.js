import util from '@ohos.util';
import { request } from './platform';
import { shareBaseUrl, deviceLinkApiBaseUrl, agentNetApiBaseUrl, parseChatInvitationShareId, parseProviderShareLink, parseChatInvitationToken, parseGroupPublicAddress, parseAgentNetSharingInvitation, buildAgentNetSharingInvitation,
  parseProviderShareInvitationIntent, buildProviderShareLink, PROVIDER_SHARE_LINK_TTL_MS, giftCardCodeFromInput } from './protocol.generated';
import { chatId } from './groupChats';
import { feedbackError } from './interfaceFeedback';

function parseLink(uri, sharedProvider) {
  if (typeof uri !== 'string' || uri.length > 8192 || /[\s\\]/.test(uri)) return;
  if (sharedProvider || uri.startsWith(agentNetApiBaseUrl + '/api/agent-net/provider-share/join#') ||
      uri.startsWith(deviceLinkApiBaseUrl + '/api/agent-net/provider-share/join#')) {
    const net = parseAgentNetSharingInvitation(uri, 'provider-share');
    if (net) return { kind: 'provider', link: buildAgentNetSharingInvitation(net.receipt, net.server, 'cindycn') };
    return;
  }
  if (uri.startsWith(shareBaseUrl+'/')) {
    const path=uri.slice(shareBaseUrl.length);
    if (/^\/gift(?:\?face=[a-zA-Z0-9_-]+)?#[a-zA-Z0-9-]+$/.test(path)) {
      const code=giftCardCodeFromInput(uri);
      if (code) return {kind:'gift',code};
    }
    if (/^\/chat-invite\/[A-Za-z0-9_-]{32}$/.test(path)) {
      const shareId=parseChatInvitationShareId(uri);
      if (shareId) return {kind:'group',shareId};
    }
    if (/^\/g\/[a-z0-9-]+$/.test(path)) {
      const address=parseGroupPublicAddress(uri);
      if (address) return {kind:'group',address};
    }
    return;
  }
  if (uri.startsWith(deviceLinkApiBaseUrl+'/provider-share/join#')) {
    const target=parseProviderShareLink(uri);
    if (target) return {kind:'provider',link:buildProviderShareLink(target.invitation,target.server,'cindycn')};
    return;
  }
  if (/^cindy(?:cn)?:\/\/(?:chat-invite|public-group)\/[^/?#]+$/.test(uri)) {
    const token = parseChatInvitationToken(uri);
    if (token) return { kind:'group', token };
    const address = parseGroupPublicAddress(uri);
    if (address) return { kind:'group', address };
    return;
  }
  if (/^cindycn:\/\/gift\/(?:[a-zA-Z0-9-]+|#[a-zA-Z0-9-]+)$/.test(uri)) {
    const code = giftCardCodeFromInput(uri);
    if (code) return { kind:'gift', code };
  }
  if (!uri.startsWith('cindycn://provider-share/join?')) return;
  const net = parseAgentNetSharingInvitation(uri,'provider-share');
  const parsed = parseProviderShareInvitationIntent(uri);
  const link = net ? buildAgentNetSharingInvitation(net.receipt,net.server,'cindycn')
    : parsed ? buildProviderShareLink(parsed.invitation,parsed.server,'cindycn') : '';
  if (link) return { kind:'provider', link };
}

export class IncomingLinks {
  constructor(app) { this.app = app; }
  receive(uri, sharedProvider = false) {
    if (this.intent) throw feedbackError('action_unavailable');
    let input;
    try { input = parseLink(uri, sharedProvider); } catch {}
    if (!input) throw feedbackError('guest_invalid');
    this.intent = { ...input, created:Date.now(), owner:this.app.session?.id };
    this.app.show({ incomingLinkRevision:(this.app.state.incomingLinkRevision || 0)+1 });
  }
  get kind() { return this.intent?.kind || ''; }
  get gift() { return this.intent?.code || ''; }
  clear() { this.intent = undefined; }
  failurePhase(action) {
    const item = this.intent;
    return action === 'confirm' && item?.kind === 'provider' && item.submitted ? 'uncertain' : 'failed';
  }
  async run(action, value = '') {
    const app = this.app, item = this.intent;
    const owner = app.session?.id, epoch = app.authEpoch;
    if (!owner || !item || item.busy || (item.owner && item.owner !== owner)) throw feedbackError('action_unavailable');
    item.owner = owner;
    const current = () => this.intent === item && owner === app.session?.id && epoch === app.authEpoch;
    const guard = () => { if (!current()) throw feedbackError('action_unavailable'); };
    item.busy = true;
    try {
      if (item.kind === 'group') return await this.group(item,action,value,current,guard);
      if (item.kind === 'provider') return await this.provider(item,action,value,guard);
      throw feedbackError('action_unavailable');
    } finally { item.busy = false; }
  }
  async group(item,action,note,current,guard) {
    const app=this.app, roster=app.companions;
    if (action==='start' && item.shareId) {
      const resolved=await request(shareBaseUrl+'/api/chat-invites/'+item.shareId+'/token',undefined,undefined,'POST');
      guard();
      if (typeof resolved?.token!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(resolved.token)) return {phase:'invalid'};
      item.token=resolved.token;
    }
    const path=item.address ? '/public-addresses/' : '/invite-links/';
    const body=item.address ? { address:item.address } : { token:item.token };
    if (action === 'start') {
      const data=await roster.api(path+'preview',body,'POST');
      guard();
      if (!chatId(data?.groupId) || !data.name || typeof data.name !== 'string' || typeof data.joined !== 'boolean' ||
        (data.requiresApproval !== undefined && typeof data.requiresApproval !== 'boolean') ||
        (data.expiresAt != null && !(Date.parse(data.expiresAt)>Date.now()))) return { phase:'invalid' };
      if (item.withdrawId && !data.pendingRequest) {
        item.submitted=false;
        item.operationId=undefined;
        item.withdrawId=undefined;
      }
      item.preview=data;
      return { phase:data.joined ? 'joined' : data.pendingRequest ? 'waiting' : data.requiresApproval ? 'request' : 'join',
        name:data.name, inviter:data.inviterName || '' };
    }
    const data=item.preview;
    if (action==='withdraw' && data && !data.joined && (data.pendingRequest || item.submitted)) {
      item.withdrawId ??= util.generateRandomUUID(true);
      await roster.api('/conversations/'+data.groupId+'/join-requests/mine',{operationId:item.withdrawId},'DELETE');
      guard();
      item.preview=undefined;
      return this.group(item,'start','',current,guard);
    }
    if (action !== 'confirm' || !data || data.pendingRequest || item.submitted) throw feedbackError('action_unavailable');
    if (!data.joined) {
      if (data.expiresAt && Date.parse(data.expiresAt)<=Date.now()) return {phase:'invalid'};
      item.operationId ??= util.generateRandomUUID(true);
      const operation=data.requiresApproval ? 'request' : item.address ? 'join' : 'accept';
      const reply=await roster.api(path+operation,{...body,operationId:item.operationId,
        ...(data.requiresApproval && note.trim() ? {note:note.trim()} : {})},'POST');
      guard();
      if (reply?.groupId !== data.groupId || (reply.status && !['joined','pending'].includes(reply.status))) throw feedbackError('room_unavailable');
      if (reply.status==='pending') { item.submitted=true; return { phase:'waiting', name:data.name }; }
      data.joined=true;
    }
    await roster.refresh();
    guard();
    const lookup=()=>roster.rows().find(row=>row.group && !row.host && row.id===data.groupId);
    const personal=roster.groups?.personal;
    if (!lookup() && personal?.hidden(data.groupId)) {
      const revision=personal.revision(data.groupId);
      const request=(route,method,payload)=>{
        guard();
        if (app.companions!==roster) throw feedbackError('room_unavailable');
        return roster.api(route,payload,method);
      };
      await personal.restoreHiddenGroup(request,data.groupId,revision,util.generateRandomUUID(true));
      guard();
      if (app.companions!==roster) throw feedbackError('room_unavailable');
      await roster.refresh();
      guard();
    }
    const row=lookup();
    if (!row) throw feedbackError('room_unavailable');
    if (app.state.task) await app.leaveView(current);
    guard();
    if (roster!==app.companions || lookup()?.key!==row.key) throw feedbackError('room_unavailable');
    await app.openCompanion(row.key);
    return { phase:'opened' };
  }
  async provider(item,action,value,guard) {
    const settings=this.app.settings;
    const hosts=settings.onlineHosts();
    if (item.terminal) return {phase:item.terminal};
    if (action==='start' && item.submitted) return item.request ? {phase:'pending',code:item.code} : {phase:'uncertain'};
    if (action==='start') return {phase:hosts.length ? 'choose' : 'offline',hosts};
    if (!item.request && Date.now()-item.created >= PROVIDER_SHARE_LINK_TTL_MS) return {phase:'invalid'};
    if (action==='preview' && !item.submitted) {
      item.host=value;
      item.preview=undefined;
    } else if (action==='confirm' && item.preview && !item.submitted) {
      item.submitted=true;
    } else if (action!=='status' || !item.request) throw feedbackError('action_unavailable');
    const host=hosts.find(row=>row.id===item.host);
    if (!host) {
      if (action==='confirm') item.submitted=false;
      return {phase:'offline'};
    }
    const operation=action==='confirm' ? 'accept' : action;
    const preSend=()=>{
      guard();
      if (!settings.onlineHosts().some(row=>row.id===host.id)) throw feedbackError('action_unavailable');
    };
    const cmd={action:'receive-share',operation,...(action==='status' ? {requestId:item.request} : {link:item.link})};
    let written=false, result;
    try {
      result=await settings.invokePeerWithOptions(host.id,'provider-group:remote',[cmd],{
        preSend, noResultCache:true, onRequestWritten:()=>{ written=true; },
      });
    } catch (error) {
      if (operation==='accept' && !written && !error?.inFlight) item.submitted=false;
      throw error;
    }
    preSend();
    const device=host.name;
    if (operation==='preview' && result?.status==='preview' && typeof result.owner==='string' && result.owner.trim() &&
      typeof result.provider==='string' && result.provider.trim()) {
      item.preview=true;
      return {phase:'share',owner:result.owner,provider:result.provider,device};
    }
    if (result?.status==='member' || result?.status==='approved') return {phase:'approved',device};
    if (result?.status==='pending' && item.submitted) {
      if (operation==='accept' && typeof result.requestId==='string' && result.requestId.length<=128 &&
        typeof result.pairingCode==='string' && /^\d{4}$/.test(result.pairingCode) && Date.parse(result.expiresAt)>Date.now()) {
        item.request=result.requestId;
        item.code=result.pairingCode;
        item.link=undefined;
      }
      if (item.request) return {phase:'pending',code:item.code,device};
    }
    if (result?.status==='withdrawn') {
      item.terminal='withdrawn';
      item.code=undefined;
      item.request=undefined;
      item.link=undefined;
      return {phase:'withdrawn'};
    }
    if (result?.status==='self') return {phase:'self'};
    return {phase:['expired','invalid','rejected','revoked'].includes(result?.status) ? 'invalid' : 'uncertain'};
  }
}
