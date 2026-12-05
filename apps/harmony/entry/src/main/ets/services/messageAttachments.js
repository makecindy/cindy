import { getFileVisualKind, isPayloadDesktopLocalMediaUrl, parseAttachmentOssRef, resolveChatAbsPath, toWorkdirRel } from './protocol.generated';

export function fileVisual(file) {
  return getFileVisualKind({ name: file.name, mimeType: file.mimeType });
}

export function prefersInline(file) {
  return file.image === true || ['image', 'text', 'code', 'pdf'].includes(fileVisual(file));
}

export function historyFileReference(source, task, origin) {
  if (!source || typeof source !== 'string' || !task || /[\u0000-\u001f]/.test(source) ||
      /^[a-z][a-z0-9+.-]*:/i.test(source) && !/^[a-z]:[\\/]/i.test(source)) return undefined;
  const normalized = source.replace(/\\/g, '/');
  const cached = /(?:^|\/)cc-agent\/images\/([^/]+)\/([^/]+)$/.exec(normalized);
  if (cached) {
    if (cached[1] !== task || !/^[a-z0-9_-]+$/i.test(task) || cached[2] === '.' || cached[2] === '..') return undefined;
    return 'xdt-image://' + task + '/' + encodeURIComponent(cached[2]);
  }
  if (!origin?.workdir) return undefined;
  const abs = resolveChatAbsPath(source, origin.workdir);
  const rel = toWorkdirRel(origin.workdir, abs);
  if (!rel) return undefined;
  const root = encodeURIComponent(origin.workdir);
  const url = 'xdt-file://open?path=' + encodeURIComponent(abs) + '&baseDir=' + root;
  return origin.ssh ? url + '&sessionId=' + encodeURIComponent(task) + '&remoteHostId=' + encodeURIComponent(origin.ssh) + '&workdir=' + root : url;
}

export function messageAttachments(row, room = false) {
  const entries = [];
  for (const [slot, file] of (row.media || []).entries()) {
    const source = file.previewPath || file.path || file.url || '';
    const mime = (file.mimeType || '').split(';')[0].trim().toLowerCase();
    const svg = mime === 'image/svg+xml' || /\.svg$/i.test(file.name);
    // Only promote SVGs with an existing media reference. A name alone does not authorize a host path.
    const referenced = !source ? !!file.id : /^(https:\/\/|data:image\/)/i.test(source) ||
      isPayloadDesktopLocalMediaUrl(source) || !!parseAttachmentOssRef(source);
    const desktopOnly = room && !source && (!!file.category || !file.id);
    const image = !file.state && !desktopOnly && (file.image === true || (svg && referenced) ||
      (file.image === undefined && (file.category === 'image' || mime.startsWith('image/') ||
        ((!mime || mime === 'application/octet-stream') && fileVisual(file) === 'image'))));
    const entry = { ...file, ...(source ? {path: source} : {}), messageId: row.id, slot, image, desktopOnly };
    if (image && !mime.startsWith('image/')) entry.mimeType = svg ? 'image/svg+xml' : 'image/*';
    entries.push(entry);
  }
  return room ? entries : [...entries.filter(file => file.image), ...entries.filter(file => !file.image)];
}

export function resolvedAttachment(file, details) {
  return { ...file, name: details.name || file.name, mimeType: details.mimeType || file.mimeType,
    size: details.size ?? file.size, url: details.url || file.url };
}

export function galleryItems(rows, room = false) {
  return rows.flatMap(row => messageAttachments(row, room).filter(file => file.image));
}

// Keep the measured frame across list recycling without retaining data URLs or signed download URLs.
export class AttachmentSizes {
  constructor() { this.frames = new Map(); }
  key(file) { return JSON.stringify([file.messageId, file.slot, file.id || file.name]); }
  get(file) { return this.frames.get(this.key(file)); }
  remember(file, width, height) {
    if (!(width > 0 && height > 0)) return;
    const key = this.key(file);
    this.frames.delete(key);
    this.frames.set(key, { width, height });
    if (this.frames.size > 500) this.frames.delete(this.frames.keys().next().value);
  }
}
