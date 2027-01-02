import util from '@ohos.util';
import url from '@ohos.url';
import { BOT_AVATAR_MAX_BYTES, DEVICE_LINK_MEDIA_FETCH_CHANNEL, HomeDeviceSyncLimiter,
  deviceLinkApiBaseUrl, isManagedBotAvatarUrl, isSharedTaskMediaKey, sniffMediaMime } from './protocol.generated';
import { downloadAvatarBytes, request } from './platform';

export function publicAvatar(value, limit = 2048) {
  if (typeof value !== 'string' || value.length > limit || !value.startsWith('https://')) return '';
  try {
    const parsed = new url.URL(value);
    return parsed.hostname && !parsed.username && !parsed.password ? value : '';
  } catch { return ''; }
}

export function portraitFields(name, value) {
  const preset = ['cindy', 'dash', 'lizi'].find(id => value === 'cindy://avatar/preset/' + id);
  const glyph = typeof value === 'string' && value.length <= 16 && !/[A-Za-z0-9/:\s]/.test(value) ? value : '';
  return { avatar: glyph || Array.from(name.trim())[0] || 'C', preset,
    cloudImage: publicAvatar(value) || undefined, avatarImage: isManagedBotAvatarUrl(value) ? value : undefined };
}

function imageData(bytes) {
  if (!bytes?.length || bytes.length > BOT_AVATAR_MAX_BYTES) return '';
  const mime = sniffMediaMime(bytes);
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) return '';
  return 'data:' + mime + ';base64,' + new util.Base64Helper().encodeToStringSync(bytes);
}

const transientAvatarErrors = new Set([2300006, 2300007, 2300018, 2300028, 2300052, 2300055, 2300056,
  'LINK_NOT_OPEN', 'INVOKE_TIMEOUT']);

export class CompanionAvatars {
  constructor(app) {
    this.app = app;
    this.pool = new HomeDeviceSyncLimiter(2);
    this.flights = new Map();
  }
  async load(row, visible, cachedOnly = false) {
    for (const source of [row.avatarImage, row.cloudImage]) {
      if (!source || !visible()) continue;
      const owner = this.app.session?.id;
      const host = isManagedBotAvatarUrl(source) ? row.host : '';
      const key = [owner, host, source, 'companion-avatar'];
      const sameSource = item => item && (!host || host === item.host) && (source === item.avatarImage || source === item.cloudImage);
      const listed = exact => {
        const matches = candidate => sameSource(candidate) && (!exact || candidate.key === row.key);
        return this.app.state.companions?.some(item => matches(item) || item.faces?.some(matches)) ||
          this.app.state.cloudProfile?.members.some(matches);
      };
      const current = () => owner && this.app.session?.id === owner && this.app.companions?.avatars === this;
      const check = () => {
        if (!current() || !listed(false)) throw new Error('Avatar changed');
      };
      const identity = JSON.stringify(key);
      let flight = this.flights.get(identity);
      if (cachedOnly) flight = { promise: this.cached(key, check) };
      else if (!flight) {
        const consumers = new Set([visible]);
        const promise = this.readVisible(key, check, consumers)
          .catch(() => '').finally(() => this.flights.delete(identity));
        flight = { consumers, promise };
        this.flights.set(identity, flight);
      } else {
        flight.consumers.add(visible);
      }
      const uri = await flight.promise;
      if (!current() || !visible() || !listed(true)) return '';
      if (uri) return uri;
    }
    return '';
  }
  async cached(key, check) {
    try {
      check();
      const uri = await this.app.cache.read(key);
      check();
      return uri || '';
    } catch { return ''; }
  }
  async readVisible(key, check, consumers) {
    for (const delay of [0, 1000, 3000]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      try {
        return await this.pool.run(async () => {
          if (![...consumers].some(onScreen => onScreen())) return '';
          return this.read(key, check);
        });
      } catch (error) {
        if (!transientAvatarErrors.has(error?.code) && ![408, 502, 504].includes(error?.httpStatus)) throw error;
      }
    }
    return '';
  }
  async read(key, check) {
    check();
    const cached = await this.app.cache.read(key).catch(() => '');
    check();
    if (cached) return cached;
    const [, host, source] = key;
    let bytes;
    if (host) {
      const app = this.app, peer = app.home.peers.get(host);
      if (!app.available(host) || (!peer && !app.companions)) return '';
      const onHost = () => {
        check();
        if (!app.available(host) || (peer && (app.home.peers.get(host) !== peer || peer.client !== app.client))) throw new Error('Avatar host changed');
      };
      const args = [{ url: source, thumbnail: true, prepareOnly: false }];
      const result = peer
        ? await app.requestHost(peer.client, host, DEVICE_LINK_MEDIA_FETCH_CHANNEL, args, onHost)
        : await app.companions.hostCall(host, DEVICE_LINK_MEDIA_FETCH_CHANNEL, args, check);
      if (!Number.isSafeInteger(result?.size) || result.size < 1 || result.size > BOT_AVATAR_MAX_BYTES || !result.mimeType?.startsWith('image/')) return '';
      if (typeof result.inlineBase64 === 'string') {
        if (result.inlineBase64.length !== 4 * Math.ceil(result.size / 3)) return '';
        bytes = new util.Base64Helper().decodeSync(result.inlineBase64);
        if (bytes.length !== result.size) return '';
      } else if (typeof result.ossKey === 'string' && result.ossKey && !isSharedTaskMediaKey(result.ossKey)) {
        const token = await app.token();
        onHost();
        const signed = await request(deviceLinkApiBaseUrl + '/api/device-link/media/presign-get', { key: result.ossKey }, token);
        onHost();
        if (!publicAvatar(signed?.getUrl, 16384)) return '';
        bytes = await downloadAvatarBytes(signed.getUrl);
        onHost();
      }
    } else if (publicAvatar(source)) {
      bytes = await downloadAvatarBytes(source);
    }
    check();
    const data = imageData(bytes);
    if (data) await this.app.cache.write(key, data).catch(() => {});
    check();
    return data;
  }
}
