import util from '@ohos.util';
import url from '@ohos.url';
import {
  HTML_SNAPSHOT_CSP,
  withSnapshotHtmlCsp,
  HTML_SNAPSHOT_MAX_ENTRIES,
  HTML_SNAPSHOT_MAX_BYTES,
} from './protocol.generated';
import { readTaskFiles, taskMedia } from './taskTools';

const types = {
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  json: 'application/json',
};
const validPart = (part) => part && !/^[.]|[\\/:?#%\u0000-\u001f]/.test(part);
const denied = () => {
  throw Error('PREVIEW_CLOSED');
};

// ArkWeb receives only the guarded document and assets from its original directory.
// Each open gets an isolated origin. The page has no native bridge or account credentials.
export class HtmlPreview {
  constructor(ws, path, entry, visible) {
    const parts = path.split('/');
    if (!parts.every(validPart) || !/\.html?$/i.test(path)) denied();
    this.file = parts.pop();
    this.ws = ws;
    this.version = ws.version;
    this.workdir = ws.state.taskDirectory;
    this.visible = visible;
    if (!this.workdir) denied();
    this.directory = [this.workdir.replace(/[\\/]$/, ''), ...parts].join('/');
    this.origin = 'https://' + util.generateRandomUUID(true) + '.preview.invalid';
    this.url = this.origin + '/' + encodeURIComponent(this.file);
    this.policy = HTML_SNAPSHOT_CSP;
    this.entry = entry;
    this.cache = new Map();
    this.bytes = 0;
    this.slots = Array.from({ length: 3 }, () => Promise.resolve());
    this.next = 0;
    this.cancels = new Set();
  }
  target(address) {
    try {
      const u = new url.URL(address);
      if (u.origin !== this.origin || u.username || u.password || !u.pathname.startsWith('/')) return;
      const parts = u.pathname.slice(1).split('/').map(decodeURIComponent);
      if (!parts.at(-1)) parts[parts.length - 1] = 'index.html';
      if (!parts.every(validPart)) return;
      const path = parts.join('/'),
        ext = path.split('.').pop().toLowerCase();
      if (Object.prototype.hasOwnProperty.call(types, ext)) return { path, mime: types[ext] };
    } catch {}
  }
  permits(address, document) {
    const item = this.target(address);
    return !this.closed && !!item && (!document || item.mime === 'text/html');
  }
  guard() {
    this.ws.guard(this.version);
    if (this.closed || !this.visible() || !this.ws.state.taskTools || this.ws.state.taskDirectory !== this.workdir)
      denied();
  }
  async read(address, method) {
    this.guard();
    const item = this.target(address);
    if (method !== 'GET' || !item) denied();
    const cached = this.cache.get(item.path);
    if (cached) return cached;
    if (this.cache.size >= HTML_SNAPSHOT_MAX_ENTRIES) throw Error('PREVIEW_TOO_LARGE');
    const slot = this.next++ % this.slots.length;
    const work = this.slots[slot].then(async () => {
      this.guard();
      let data;
      const limit = Math.min(HTML_SNAPSHOT_MAX_BYTES - this.bytes, 16 * 1024 * 1024);
      if (limit <= 0) throw Error('PREVIEW_TOO_LARGE');
      if (
        item.path === this.file ||
        item.mime.startsWith('text/') ||
        item.mime === 'image/svg+xml' ||
        item.mime === 'application/json'
      ) {
        if (item.path === this.file) data = this.entry;
        else {
          const content = await readTaskFiles(
            (channel, args) => {
              this.guard();
              return this.ws.invoke(channel, args, this.version);
            },
            this.directory,
            item.path,
            false,
          );
          if (content.truncated) throw Error('PREVIEW_TOO_LARGE');
          data = content.text;
        }
        if (item.mime === 'text/html') data = withSnapshotHtmlCsp(data);
      } else {
        let cancel;
        const asset = await taskMedia(
          this.ws,
          this.workdir,
          item.path,
          'document',
          () => !this.closed && this.visible(),
          (cb) => {
            cancel = cb;
            if (this.closed) cb();
            else this.cancels.add(cb);
          },
          { directory: this.directory, maxBytes: limit },
        ).finally(() => this.cancels.delete(cancel));
        try {
          this.guard();
          data = await this.ws.native.readPreviewBytes(asset.path, limit);
        } finally {
          await asset.dispose?.();
        }
      }
      this.guard();
      const bytes = typeof data === 'string' ? new util.TextEncoder().encodeInto(data).byteLength : data.byteLength;
      if (this.bytes + bytes > HTML_SNAPSHOT_MAX_BYTES) throw Error('PREVIEW_TOO_LARGE');
      this.bytes += bytes;
      return { mime: item.mime, data };
    });
    this.slots[slot] = work.catch(() => {});
    this.cache.set(item.path, work);
    return work;
  }
  close() {
    this.closed = true;
    for (const stop of this.cancels) stop();
    this.cancels.clear();
    this.cache.clear();
    this.entry = '';
  }
}
