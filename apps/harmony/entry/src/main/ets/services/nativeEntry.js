import { feedbackError } from './interfaceFeedback';
import bundleManager from '@ohos.bundle.bundleManager';
import systemShare from '@hms.collaboration.systemShare';
import pushService from '@hms.core.push.pushService';
import notification from '@ohos.notificationManager';
import { notificationTarget, taskLink } from './media';
import { receiveWant } from './sso';
import { cleanStaging, cleanExpiredShares, pickFile, uploadFile, uploadPublicAvatarFile, stageFilePreview, readPreviewBytes, downloadFilePreview } from './nativeMedia';
import { callAudio, callPermission } from './callAudio';
import { dictation } from './dictation';
import { readSession, saveSession, request, notificationPreferences } from './platform';
import { parseSharedTaskInvitationIntent, parseAgentNetSharingInvitation, deviceLinkApiBaseUrl, agentNetApiBaseUrl, chatApiBaseUrl, shareBaseUrl } from './protocol.generated';

let ability, listener, queued, sequence = 0;
function deliver(event) { if (listener) listener(event); else queued = event; }
function isAllowedIncomingFileUri(uri, own) {
  if (typeof uri !== 'string' || typeof own !== 'string' || !own) return false;
  const match = /^file:\/\/([A-Za-z0-9_.-]+)(\/[^?#]*)(?:\?[^#]*)?$/.exec(uri);
  if (!match) return false;
  const authority = match[1];
  if (authority.toLowerCase() === own.toLowerCase()) return false;
  if (authority !== 'media' && authority !== 'docs' && !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(authority)) {
    return false;
  }
  try {
    return !decodeURIComponent(match[2]).split('/').some(part => part === '..' || part === '.');
  } catch {
    return false;
  }
}
function collectViewDataFileUris(want) {
  const candidates = [];
  if (typeof want?.uri === 'string' && want.uri) candidates.push(want.uri);
  const stream = want?.parameters?.['ability.params.stream'];
  if (Array.isArray(stream)) {
    for (const item of stream) {
      if (typeof item === 'string' && item) candidates.push(item);
    }
  }
  return candidates.filter(uri => /^file:/i.test(uri)).slice(0, 20);
}
export function launch(want, owner) {
  ability = owner;
  receiveWant(want.uri || '');
  const generation = ++sequence;
  if (want.uri?.startsWith('cindycn://relay/join?') && want.uri.length <= 8192) {
    deliver({ relayInvitation: want.uri });
    return;
  }
  if (typeof want.uri==='string' && (/^cindy(?:cn)?:\/\/(?:public-group|chat-invite)(?:[/?#]|$)/.test(want.uri) ||
      /^cindycn:\/\/(?:gift|provider-share)(?:[/?#]|$)/.test(want.uri) ||
      (want.uri.startsWith(shareBaseUrl+'/') && /^\/(?:gift[?#]|g\/|chat-invite\/)/.test(want.uri.slice(shareBaseUrl.length))) ||
      want.uri.startsWith(deviceLinkApiBaseUrl+'/provider-share/join#') ||
      want.uri.startsWith(deviceLinkApiBaseUrl+'/api/agent-net/provider-share/join#') ||
      want.uri.startsWith(agentNetApiBaseUrl+'/api/agent-net/provider-share/join#'))) {
    deliver({ incomingLink:want.uri.length<=8192 ? want.uri : '' });
    return;
  }
  const invitation = want.uri?.startsWith('cindycn:') && parseSharedTaskInvitationIntent(want.uri);
  if (invitation) { deliver({ invitation }); return; }
  if (want.uri?.startsWith('cindycn:') && parseAgentNetSharingInvitation(want.uri, 'shared-task')) {
    deliver({ agentNetInvitation: true });
    return;
  }
  const link = taskLink(want.uri);
  if (link) { deliver({ taskLink: link }); return; }
  const target = notificationTarget(want.parameters);
  if (target) { deliver({ target }); return; }
  if (want.action === 'ohos.want.action.viewData') {
    const fileCandidates = collectViewDataFileUris(want);
    if (!fileCandidates.length) return;
    const own = owner?.context?.abilityInfo?.bundleName;
    const uris = [...new Set(fileCandidates.filter(uri => isAllowedIncomingFileUri(uri, own)))];
    if (uris.length) deliver({ share: { text: '', uris } });
    else deliver({ error: '这个文件无法读取，请从系统文件选择器添加' });
    return;
  }
  if (want.action !== 'ohos.want.action.sendData' && want.action !== 'ohos.want.action.sendMultipleData') return;
  systemShare.getSharedData(want).then(data => {
    if (generation !== sequence) return;
    const texts = [], uris = [];
    const own = owner.context.abilityInfo.bundleName;
    const records = data.getRecords();
    const single = records.length === 1 ? records[0] : undefined;
    if ((single?.utd === 'general.hyperlink' || single?.utd === 'general.plain-text') &&
        typeof single.content === 'string' && !single.uri) {
      const link = single.content.trim();
      if (/^https?:\/\/[^\s?#\\]+\/api\/agent-net\/provider-share\/join#/.test(link)) {
        deliver({ incomingLink: link.length <= 8192 ? link : '', sharedProvider: true });
        return;
      }
    }
    for (const record of records.slice(0,20)) {
      if (typeof record.content === 'string' && record.content) texts.push(record.content.slice(0,32768));
      if (isAllowedIncomingFileUri(record.uri, own)) uris.push(record.uri);
    }
    if (texts.length || uris.length) deliver({ share: { text: texts.join('\n').slice(0,65536), uris: [...new Set(uris)] } });
    else deliver({ error: '这个分享项目无法读取，请从系统文件选择器添加' });
  }).catch(() => { if (generation === sequence) deliver({ error: '系统分享已失效，请重新分享' }); });
}

const pushUrls = [deviceLinkApiBaseUrl + '/api/device-link/push-token', chatApiBaseUrl + '/v1/push-token'];
const validPushToken = token => typeof token === 'string' && /^[!-~]{1,512}$/.test(token);
function pushRegistration(stored) {
  if (stored?.confirmed === false && stored.token) return 'pending';
  return stored?.enabled === true && validPushToken(stored.token) ? 'enabled' : 'disabled';
}
async function unbindPush(token, access) {
  if (!access || !token) return false;
  const [tasks, chat] = await Promise.allSettled(pushUrls.map(url => request(url, { token }, access, 'DELETE')));
  return tasks.status === 'fulfilled' && tasks.value?.deleted === true &&
    chat.status === 'fulfilled' && chat.value?.registered === false;
}
const setting = id => 'cn.push.' + id;
let lifecycle, onRotation;
export function foreground(active) { lifecycle?.(active); }

function readAppVersion() {
  try {
    const info = bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT);
    return typeof info?.versionName === 'string' && info.versionName.trim() ? info.versionName.trim() : '';
  } catch {
    return '';
  }
}

export function installInputs(workspace) {
  workspace.native = {
    cleanStaging, cleanExpiredShares, pickFile, uploadPublicAvatar: uploadPublicAvatarFile, stageFilePreview, readPreviewBytes, downloadFilePreview, dictation, callAudio, callPermission, readAppVersion,
    uploadFile(ctx, uri, token, transfer, existing, chatApi, name, sharedTaskId) {
      const media = chatApi || sharedTaskId ? undefined : workspace.settings?.relays?.media();
      return uploadFile(ctx, uri, token, transfer, existing, chatApi, name, sharedTaskId, media);
    },
    invalidateExternal() { sequence++; queued = null; },
    listen(fn) { listener = fn; if (queued) { const e = queued; queued = null; fn(e); } },
    async notificationSettings(context) {
      if (typeof notification.openNotificationSettings !== 'function') throw feedbackError('push_system');
      await notification.openNotificationSettings(context);
    },
    readPushPreview(context) { return notificationPreferences(context).getSync('preview', true) === true; },
    async savePushPreview(context, value) {
      const prefs = notificationPreferences(context);
      const previous = prefs.getSync('preview', true);
      prefs.putSync('preview', value);
      try { await prefs.flush(); }
      catch (error) { prefs.putSync('preview', previous); throw error; }
    },
    async restorePush(owner) {
      return pushRegistration(await readSession(setting(owner)));
    },
    async enablePush(ws, owner, prompt, rotatedToken) {
      if (prompt) {
        try { await notification.requestEnableNotification(ws.context); }
        catch (error) { if (await notification.isNotificationEnabled()) throw error; }
      }
      if (!await notification.isNotificationEnabled()) {
        if (ws.session?.id === owner) await this.disablePush(owner, ws.access);
        throw feedbackError('push_permission');
      }
      if (ws.session?.id !== owner) return;
      const pushToken = typeof rotatedToken === 'string' && rotatedToken ? rotatedToken : await pushService.getToken();
      if (!validPushToken(pushToken)) throw feedbackError('push_token');
      if (ws.session?.id !== owner) return;
      const access = await ws.token();
      const previous = await readSession(setting(owner));
      if (ws.session?.id !== owner) return;
      const body = { token: pushToken, platform: 'harmonyos', provider: 'huawei', appVariant: 'cn', preview: this.readPushPreview(ws.context) };
      const active = pushRegistration(previous) === 'enabled';
      const registration = active ? { ...previous, token: pushToken } : { enabled: false, confirmed: false, token: pushToken };
      await saveSession(registration, setting(owner));
      if (ws.session?.id !== owner) return;
      const custom = !!ws.settings?.relays?.route;
      const replies = await Promise.allSettled(pushUrls.map((url, index) => custom && index === 0
        ? request(url, { token: pushToken }, access, 'DELETE')
        : request(url, body, access, 'PUT')));
      const [tasks, chat] = replies.map(reply => reply.status === 'fulfilled' &&
        reply.value?.registered === true && reply.value.deliveryConfigured === true);
      if (ws.session?.id !== owner) return;
      if (active && previous.preview !== false && !body.preview &&
        replies.some((reply, index) => reply.status !== 'fulfilled' ||
          (custom && index === 0 ? reply.value?.deleted !== true : reply.value?.registered !== true))) {
        await this.disablePush(owner, access);
        throw feedbackError('push_unavailable');
      }
      if (!tasks && !chat) {
        if (!active) await this.disablePush(owner, access);
        if (replies.some(reply => reply.status === 'fulfilled' && reply.value?.deliveryConfigured === false ||
          reply.status === 'rejected' && [400, 503].includes(reply.reason?.httpStatus))) throw feedbackError('push_unconfigured');
        throw feedbackError('push_unavailable');
      }
      if (registration.confirmed !== true || body.preview !== registration.preview) {
        try { await saveSession({ enabled: true, confirmed: true, token: pushToken, preview: body.preview }, setting(owner)); }
        catch (error) { await this.disablePush(owner, access); throw error; }
      }
      return tasks && chat ? 'push_enabled' : tasks ? 'push_task_only' : 'push_chat_only';
    },
    async disablePush(owner, access) {
      const stored = await readSession(setting(owner));
      if (!stored) return;
      const removed = await unbindPush(stored.token, access);
      let invalidated = false;
      try { await pushService.deleteToken(); invalidated = true; } catch {}
      if (stored.token && !removed && !invalidated) throw feedbackError('push_retry');
      await saveSession(null, setting(owner));
    }
  };
  lifecycle = active => {
    workspace.guestTasks.setForeground(active);
    if (active) workspace.foreground();
    else workspace.background();
  };
  if (onRotation) { try { pushService.off('tokenUpdate', onRotation); } catch {} }
  onRotation = token => workspace.refreshPush(token);
  try { pushService.on('tokenUpdate', ability, onRotation); } catch {}
}
