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
import { readSession, saveSession, sessionKeys, request, notificationPreferences } from './platform';
import { parseSharedTaskInvitationIntent, parseAgentNetSharingInvitation, deviceLinkApiBaseUrl, chatApiBaseUrl } from './protocol.generated';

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
    for (const record of data.getRecords().slice(0,20)) {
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
const pendingUnbinds = new Map();
const deviceBinding = 'cn.push-device';
let bindingQueue = Promise.resolve();
function updateDeviceBinding(change) {
  const update = bindingQueue.then(async () => {
    const previous = await readSession(deviceBinding);
    const next = await change(previous);
    if (next !== previous) await saveSession(next, deviceBinding);
    return next;
  });
  bindingQueue = update.catch(() => {});
  return update;
}
async function unbindPush(owner, token, access) {
  if (!validPushToken(token)) return false;
  await updateDeviceBinding(binding => binding || { owner, token });
  if (!access) return false;
  const [tasks, chat] = await Promise.allSettled(pushUrls.map(url => request(url, { token }, access, 'DELETE')));
  const removed = tasks.status === 'fulfilled' && tasks.value?.deleted === true &&
    chat.status === 'fulfilled' && chat.value?.registered === false;
  if (removed) {
    await updateDeviceBinding(binding => binding?.owner === owner && binding.token === token ? null : binding);
  }
  return removed;
}
async function deleteDeviceToken() {
  try { await pushService.deleteToken(); return true; }
  catch { return false; }
}
const setting = id => 'cn.push.' + id;
let activeWorkspace, rotation, tokenDeletion;
function invalidatePushToken() {
  tokenDeletion ??= deleteDeviceToken().finally(() => { tokenDeletion = undefined; });
  return tokenDeletion;
}
async function otherPushTokens(owner, binding, current) {
  const tokens = new Set();
  if (binding && binding.owner !== owner) tokens.add(binding.token);
  try {
    for (const key of await sessionKeys(setting(''))) {
      if (!current()) break;
      if (key === setting(owner)) continue;
      const stored = await readSession(key);
      if (validPushToken(stored?.token)) tokens.add(stored.token);
    }
  } catch {
    throw feedbackError('push_retry');
  }
  return tokens;
}
async function registrationToken(owner, rotatedToken, current) {
  let token = typeof rotatedToken === 'string' && rotatedToken ? rotatedToken : await pushService.getToken();
  if (!current()) return;
  if (!validPushToken(token)) throw feedbackError('push_token');
  const unbinding = pendingUnbinds.get(token);
  if (unbinding) await unbinding;
  const result = await updateDeviceBinding(async binding => {
    if (!current()) return binding;
    if (binding?.owner === owner && binding.token === token) return binding;
    const foreign = await otherPushTokens(owner, binding, current);
    if (!current()) return binding;
    if (rotation?.owner === owner && foreign.size) rotation.retiredTokens = foreign;
    if (rotatedToken && foreign.has(token)) token = await pushService.getToken();
    if (!current()) return binding;
    if (foreign.has(token)) {
      const deleted = await invalidatePushToken();
      if (!current()) return binding;
      if (!deleted) throw feedbackError('push_retry');
      token = await pushService.getToken();
    }
    if (!validPushToken(token)) throw feedbackError('push_token');
    if (foreign.has(token) || rotation?.retiredTokens?.has(token)) throw feedbackError('push_retry');
    return current() ? { owner, token } : binding;
  });
  return result?.token;
}
export function foreground(active) {
  const workspace = activeWorkspace;
  if (!workspace) return;
  workspace.guestTasks.setForeground(active);
  if (active) workspace.foreground();
  else workspace.background();
}

function stopRotation() {
  if (!rotation) return;
  const { callback } = rotation;
  rotation = undefined;
  try { pushService.off('tokenUpdate', callback); } catch {}
}

function watchRotation(workspace, owner) {
  const epoch = workspace.authEpoch;
  if (rotation?.owner === owner && rotation.epoch === epoch) return;
  stopRotation();
  const callback = token => {
    if (rotation?.callback === callback && !rotation.retiredTokens?.has(token) &&
      workspace.session?.id === owner && workspace.authEpoch === epoch) {
      workspace.refreshPush(token);
    }
  };
  rotation = { owner, epoch, callback };
  try { pushService.on('tokenUpdate', ability, callback); }
  catch { rotation = undefined; }
}

function readAppVersion() {
  try {
    const info = bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT);
    return typeof info?.versionName === 'string' && info.versionName.trim() ? info.versionName.trim() : '';
  } catch {
    return '';
  }
}

export function installInputs(workspace) {
  stopRotation();
  activeWorkspace = workspace;
  workspace.native = {
    cleanStaging, cleanExpiredShares, pickFile, uploadPublicAvatar: uploadPublicAvatarFile, stageFilePreview, readPreviewBytes, downloadFilePreview, dictation, callAudio, callPermission, readAppVersion,
    uploadFile(ctx, uri, token, transfer, existing, chatApi, name, sharedTaskId) {
      const media = chatApi || sharedTaskId ? undefined : workspace.settings?.relays?.media();
      return uploadFile(ctx, uri, token, transfer, existing, chatApi, name, sharedTaskId, media);
    },
    invalidateExternal() {
      sequence++;
      queued = null;
      if (activeWorkspace === workspace) stopRotation();
    },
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
      const epoch = ws.authEpoch;
      const current = () => activeWorkspace === ws && ws.native === this && ws.session?.id === owner && ws.authEpoch === epoch;
      if (!owner || !current()) return;
      if (rotatedToken && rotation?.owner === owner && rotation.retiredTokens?.has(rotatedToken)) return;
      if (tokenDeletion) {
        await tokenDeletion;
        if (!current()) return;
        rotatedToken = undefined;
      }
      if (prompt) {
        try { await notification.requestEnableNotification(ws.context); }
        catch (error) { if (await notification.isNotificationEnabled()) throw error; }
      }
      const allowed = await notification.isNotificationEnabled();
      if (!current()) return;
      if (!allowed) {
        await this.disablePush(owner, ws.access);
        throw feedbackError('push_permission');
      }
      const previous = await readSession(setting(owner));
      if (!current()) return;
      const active = pushRegistration(previous) === 'enabled';
      if (!prompt && !active) return;
      watchRotation(ws, owner);
      let pushToken, access;
      try {
        pushToken = await registrationToken(owner, rotatedToken, current);
        if (!current()) return;
        access = await ws.token();
        if (!current()) return;
        const registration = active ? { ...previous, token: pushToken } : { enabled: false, confirmed: false, token: pushToken };
        await saveSession(registration, setting(owner));
      } catch (error) {
        if (!active && current()) stopRotation();
        throw error;
      }
      if (!current()) return;
      const body = { token: pushToken, platform: 'harmonyos', provider: 'huawei', appVariant: 'cn', preview: this.readPushPreview(ws.context) };
      const custom = !!ws.settings?.relays?.route;
      const replies = await Promise.allSettled(pushUrls.map((url, index) => custom && index === 0
        ? request(url, { token: pushToken }, access, 'DELETE')
        : request(url, body, access, 'PUT')));
      const [tasks, chat] = replies.map(reply => reply.status === 'fulfilled' &&
        reply.value?.registered === true && reply.value.deliveryConfigured === true);
      if (!current()) return;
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
      if (!active || previous.confirmed !== true || body.preview !== previous.preview) {
        try { await saveSession({ enabled: true, confirmed: true, token: pushToken, preview: body.preview }, setting(owner)); }
        catch (error) { await this.disablePush(owner, access); throw error; }
      }
      return tasks && chat ? 'push_enabled' : tasks ? 'push_task_only' : 'push_chat_only';
    },
    async disablePush(owner, access) {
      const watching = activeWorkspace?.native === this && rotation?.owner === owner ? rotation : undefined;
      const ownsDeviceToken = () => activeWorkspace?.native === this && (!rotation || rotation === watching) &&
        (!workspace.session || workspace.session.id === owner);
      const sameOwnerReplaced = () => !ownsDeviceToken() && (activeWorkspace?.session?.id === owner || rotation?.owner === owner);
      const stored = await readSession(setting(owner));
      let retry = false;
      if (stored) {
        if (sameOwnerReplaced()) return;
        const unbinding = unbindPush(owner, stored.token, access);
        pendingUnbinds.set(stored.token, unbinding);
        let removed;
        try { removed = await unbinding; }
        finally {
          if (pendingUnbinds.get(stored.token) === unbinding) pendingUnbinds.delete(stored.token);
        }
        if (sameOwnerReplaced()) return;
        const invalidated = ownsDeviceToken() && await invalidatePushToken();
        if (sameOwnerReplaced()) return;
        retry = !!stored.token && !removed && !invalidated;
      }
      if (watching && rotation === watching && (!retry || pushRegistration(stored) !== 'enabled')) stopRotation();
      if (retry) throw feedbackError('push_retry');
      if (stored) await saveSession(null, setting(owner));
    }
  };
}
