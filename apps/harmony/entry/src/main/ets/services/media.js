import { buildLegacyAttachmentOssRef, parseSharedTaskPeer } from './protocol.generated';

export function uploadedFile(meta, key) {
  const { name, size, sha256, mimeType, ext } = meta;
  const path = buildLegacyAttachmentOssRef({ ossKey: key, mimeType, originalName: name, size, sha256 });
  const category = mimeType.startsWith('image/') ? 'image' : ext === '.pdf' ? 'pdf' :
    mimeType.startsWith('text/') ? 'text' : 'file';
  return { id: 'mobile-upload:' + key, name, size, sha256, mimeType, ext, path, category,
    originalName: name, ...(category === 'image' ? { url: path } : {}) };
}

export function messageMedia(attachments) {
  const images = [], files = [];
  for (const { name, path, size, sha256, mimeType, category, base64, annotated, annotationRegions } of attachments) {
    if (category === 'image') images.push({ originalName: name, ...(base64 ? { base64 } : { url: path }), mimeType, size, sha256, ...(annotated ? { annotated: true, ...(annotationRegions?.length ? {annotationRegions} : {}) } : {}) });
    else files.push({ name, path, size, sha256 });
  }
  return { images, files };
}

const chatId = id => typeof id === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
export function taskLink(uri) {
  if (typeof uri !== 'string' || uri.length > 2048 || /\s/.test(uri)) return;
  const match = /^(?:cindy(?:cn)?|xdt-maker):\/\/session\/([^/?#]+)(?:\?([^#]+))?$/.exec(uri);
  if (!match) return;
  try {
    const valid = value => /^[a-zA-Z0-9_.:@~ \/-]{1,256}$/.test(value) &&
      value.split('/').every(part => part.trim() && part.trim() !== '.' && part.trim() !== '..');
    const task = decodeURIComponent(match[1]);
    if (!valid(task)) return;
    const params = new Map();
    for (const pair of match[2]?.split('&') || []) {
      const [key, encoded, extra] = pair.split('=');
      if (!encoded || extra !== undefined || !['device', 'message'].includes(key) || params.has(key)) return;
      const value = decodeURIComponent(encoded);
      if (!valid(value) && !(key === 'device' && parseSharedTaskPeer(value)?.role === 'host')) return;
      params.set(key, value);
    }
    return { task, host: params.get('device') || '', message: params.get('message') || '' };
  } catch { return; }
}

export function notificationTarget(parameters) {
  const { accountId: owner, deepLink, chatActorId } = parameters || {};
  if (typeof deepLink !== 'string' || deepLink.length > 1000) return null;
  if (chatActorId !== undefined) {
    if (owner !== undefined || !chatId(chatActorId)) return null;
    const room = /^\/companions\/groups\/([^/?]+)\?messageId=([^&]+)(?:&threadRootId=([^&]+))?$/.exec(deepLink);
    if (!room || !chatId(room[1]) || !chatId(room[2]) || (room[3] && !chatId(room[3]))) return null;
    return { chatActorId, conversation: room[1], message: room[2], thread: room[3] || '' };
  }
  if (typeof owner !== 'string' || !/^[\w-]{1,128}$/.test(owner)) return null;
  const task = /^\/sessions\/([\w-]{1,128})\?deviceId=([\w-]{1,128})(?:&resourceCollectionId=teammates&resourceId=([\w.%~!'()*-]{1,384})&resourceKind=bot)?$/.exec(deepLink);
  if (task?.[3]) {
    try {
      const botId = decodeURIComponent(task[3]);
      if (!botId.trim() || /[\u0000-\u001f\u007f]/.test(botId)) return null;
      return { owner, task: task[1], host: task[2], botId };
    } catch { return null; }
  }
  if (task) return { owner, task: task[1], host: task[2] };
  const group = /^\/companions\/groups\/([\w-]{1,128})\?deviceId=([\w-]{1,128})$/.exec(deepLink);
  return group ? { owner, localGroup: group[1], host: group[2] } : null;
}
