import { feedbackError } from './interfaceFeedback';
import bundleManager from '@ohos.bundle.bundleManager';
import systemShare from '@hms.collaboration.systemShare';
import pushService from '@hms.core.push.pushService';
import notification from '@ohos.notificationManager';
import { taskTarget } from './media';
import { receiveWant } from './sso';
import { cleanStaging, cleanExpiredShares, pickFile, uploadFile, uploadPublicAvatarFile, stageFilePreview, readPreviewBytes, downloadFilePreview } from './nativeMedia';
import { callAudio, callPermission } from './callAudio';
import { dictation } from './dictation';
import { readSession, saveSession, request, notificationPreferences } from './platform';
import { parseSharedTaskInvitationIntent, parseAgentNetSharingInvitation, deviceLinkApiBaseUrl } from './protocol.generated';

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
  const invitation = want.uri?.startsWith('cindycn:') && parseSharedTaskInvitationIntent(want.uri);
  if (invitation) { deliver({ invitation }); return; }
  if (want.uri?.startsWith('cindycn:') && parseAgentNetSharingInvitation(want.uri, 'shared-task')) {
    deliver({ agentNetInvitation: true });
    return;
  }
  const target = taskTarget(want.parameters);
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
    for (const record of data.getRecords().slice(0,20)) {
      if (typeof record.content === 'string' && record.content) texts.push(record.content.slice(0,32768));
      if (isAllowedIncomingFileUri(record.uri, own)) uris.push(record.uri);
    }
    if (texts.length || uris.length) deliver({ share: { text: texts.join('\n').slice(0,65536), uris: [...new Set(uris)] } });
    else deliver({ error: '这个分享项目无法读取，请从系统文件选择器添加' });
  }).catch(() => { if (generation === sequence) deliver({ error: '系统分享已失效，请重新分享' }); });
}

const pushUrl = deviceLinkApiBaseUrl + '/api/device-link/push-token';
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
    cleanStaging, cleanExpiredShares, pickFile, uploadFile, uploadPublicAvatar: uploadPublicAvatarFile, stageFilePreview, readPreviewBytes, downloadFilePreview, dictation, callAudio, callPermission, readAppVersion,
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
    async restorePush(owner) { return !!await readSession(setting(owner)); },
    async enablePush(ws, owner, prompt, rotatedToken) {
      if (prompt) {
        try { await notification.requestEnableNotification(ws.context); }
        catch (error) { if (await notification.isNotificationEnabled()) throw error; }
      }
      if (!await notification.isNotificationEnabled()) throw feedbackError('push_permission');
      if (ws.session?.id !== owner) return;
      if (!await readSession(setting(owner))) await saveSession({ enabled: true }, setting(owner));
      const pushToken = typeof rotatedToken === 'string' && rotatedToken ? rotatedToken : await pushService.getToken();
      if (!pushToken || ws.session?.id !== owner) throw feedbackError('push_token');
      const access = await ws.token();
      if (ws.session?.id !== owner) return;
      await saveSession({ enabled: true, token: pushToken }, setting(owner));
      const result = await request(pushUrl, { token: pushToken, platform: 'harmonyos', provider: 'huawei', appVariant: 'cn', preview: this.readPushPreview(ws.context) }, access, 'PUT');
      if (!result.registered || !result.deliveryConfigured) throw feedbackError('push_server');
    },
    async disablePush(owner, access) {
      const stored = await readSession(setting(owner));
      if (!stored) return;
      let removed = false;
      if (access && stored.token) {
        try { const receipt = await request(pushUrl, { token: stored.token }, access, 'DELETE'); removed = receipt.deleted === true; } catch {}
      }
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
