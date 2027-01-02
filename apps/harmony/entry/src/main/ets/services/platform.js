import { feedbackError } from './interfaceFeedback';
import rcp from '@hms.collaboration.rcp';
import http from '@ohos.net.http';
import webSocket from '@ohos.net.webSocket';
import asset from '@ohos.security.asset';
import util from '@ohos.util';
import preferences from '@ohos.data.preferences';
import { BOT_AVATAR_MAX_BYTES, authApiBaseUrl, deviceLinkApiBaseUrl, chatApiBaseUrl } from './protocol.generated';

export const relayUrl = deviceLinkApiBaseUrl.replace(/^https:/, 'wss:') + '/api/device-link/ws';
export const accountUrl = authApiBaseUrl;
export const directoryUrl = deviceLinkApiBaseUrl + '/api/device-link/devices';

function retryDeadline(header) {
  const fields = new Map(Object.entries(header || {}).map(([name, value]) => [name.toLowerCase(), String(value)]));
  const value = fields.get('retry-after')?.trim();
  if (!value) return;
  const now = Date.now();
  const server = Date.parse(fields.get('date') || '');
  const delay = /^\d+$/.test(value) ? Number(value) * 1000
    : /[A-Za-z]{3}/.test(value) ? Date.parse(value) - (Number.isFinite(server) ? server : now) : NaN;
  const deadline = now + Math.max(0, delay);
  if (Number.isSafeInteger(deadline) && deadline <= 8.64e15) return deadline;
}

export async function request(url, body, token, method, chatActor) {
  const client = http.createHttp();
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (url.startsWith(chatApiBaseUrl + '/v1/conversations/')) headers['X-Chat-Join-Control'] = '1';
    if (chatActor) headers['X-Chat-Actor'] = chatActor;
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await client.request(url, {
      method: method || (body ? http.RequestMethod.POST : http.RequestMethod.GET),
      header: headers,
      extraData: body ? JSON.stringify(body) : undefined,
      connectTimeout: 12000, readTimeout: 15000,
      maxRedirects: 0, usingCache: false, maxLimit: 2 * 1024 * 1024
    });
    if (response.responseCode < 200 || response.responseCode >= 300) {
      const error = feedbackError('http_error', String(response.responseCode));
      error.httpStatus = response.responseCode;
      if (error.httpStatus === 429 || error.httpStatus === 503) {
        error.retryAt = retryDeadline(response.header);
      }
      try {
        const body = JSON.parse(response.result);
        const code = body?.error?.code ?? body?.code;
        if (code === 'HOME_DEVICE_CONFLICT') error.homeDeviceId = body?.error?.details?.homeDeviceId ?? body?.details?.homeDeviceId;
        if (typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code)) error.code = code;
      } catch { }
      throw error;
    }
    return response.result ? JSON.parse(response.result) : {};
  } finally {
    client.destroy();
  }
}

export async function relayFetch(url, init) {
  const client = http.createHttp();
  const signal = init.signal;
  let destroyed = false;
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    client.destroy();
  };
  if (signal) signal.abort = destroy;
  try {
    if (signal?.aborted) throw feedbackError('relay_failed');
    const response = await client.request(url, {
      method: init.method, header: init.headers || {}, extraData: init.body,
      connectTimeout: 10000, readTimeout: 25000, maxRedirects: 0, usingCache: false, maxLimit: 2 * 1024 * 1024
    });
    const status = response.responseCode;
    return { status, ok: status >= 200 && status < 300, json: async () => response.result ? JSON.parse(response.result) : {} };
  } finally {
    if (signal) signal.abort = undefined;
    destroy();
  }
}

export async function downloadAvatarBytes(address) {
  const client = http.createHttp();
  try {
    const response = await client.request(address, {
      expectDataType: http.HttpDataType.ARRAY_BUFFER, maxLimit: BOT_AVATAR_MAX_BYTES,
      maxRedirects: 0, usingCache: false, connectTimeout: 8000, readTimeout: 12000
    });
    if (response.responseCode !== 200) {
      throw Object.assign(new Error('Avatar download failed'), { httpStatus: response.responseCode });
    }
    if (!(response.result instanceof ArrayBuffer)) return null;
    return new Uint8Array(response.result);
  } finally { client.destroy(); }
}

export async function readSession(key = 'cn.session') {
  const alias = new util.TextEncoder().encodeInto(key);
  try {
    const rows = await asset.query(new Map([[asset.Tag.ALIAS, alias], [asset.Tag.RETURN_TYPE, asset.ReturnType.ALL]]));
    return JSON.parse(util.TextDecoder.create('utf-8').decodeWithStream(rows[0].get(asset.Tag.SECRET)));
  } catch (error) {
    if (error.code === asset.ErrorCode.NOT_FOUND) return null;
    throw new Error('无法读取安全存储');
  }
}

export async function saveSession(value, key = 'cn.session') {
  const alias = new util.TextEncoder().encodeInto(key);
  const query = new Map([[asset.Tag.ALIAS, alias]]);
  if (!value) {
    try { await asset.remove(query); }
    catch (error) { if (error.code !== asset.ErrorCode.NOT_FOUND) throw error; }
    return;
  }
  query.set(asset.Tag.SECRET, new util.TextEncoder().encodeInto(JSON.stringify(value)));
  query.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_UNLOCKED);
  query.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.OVERWRITE);
  await asset.add(query);
}

export async function patchSelfName(deviceId, name, token) {
  const session = rcp.createSession();
  try {
    const req = new rcp.Request(directoryUrl + '/' + encodeURIComponent(deviceId), 'PATCH',
      { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, JSON.stringify({ name }));
    req.configuration = { transfer: { autoRedirect: false, timeout: { connectMs: 12000, transferMs: 12000 } } };
    const response = await session.fetch(req);
    if (response.statusCode !== 200) {
      const error = feedbackError('http_error', String(response.statusCode));
      error.httpStatus = response.statusCode;
      throw error;
    }
    return response.toJSON();
  } finally { session.close(); }
}

export function notificationPreferences(context) {
  return preferences.getPreferencesSync(context, { name: 'notification_display' });
}

export function homeDisplayPreferences(context) {
  return preferences.getPreferencesSync(context, { name: 'home_display' });
}

export async function deviceIdentity(context) {
  const prefs = await preferences.getPreferences(context, 'device');
  let id = await prefs.get('id', '');
  if (!id) {
    id = util.generateRandomUUID(true);
    await prefs.put('id', id);
    await prefs.flush();
  }
  return id;
}

export function createSocket(url, headers) {
  const socket = webSocket.createWebSocket();
  const handlers = new Map();
  const emit = (name, ...args) => (handlers.get(name) || []).forEach(fn => fn(...args));
  let closed = false;
  const finish = (code, reason) => {
    if (closed) return;
    closed = true;
    emit('close', code, reason);
  };
  socket.on('open', () => emit('open'));
  socket.on('message', (_, data) => { if (typeof data === 'string') emit('message', data); });
  socket.on('close', (_, result) => finish(result?.code, result?.reason));
  socket.on('error', () => emit('error', feedbackError('relay_error')));
  socket.connect(url, { header: headers }).catch(() => {
    emit('error', feedbackError('relay_failed'));
    finish(1006, 'connection failed');
  });
  return {
    on(name, fn) { handlers.set(name, [...(handlers.get(name) || []), fn]); },
    send(data) { socket.send(data).catch(() => socket.close().catch(() => {})); },
    close() { socket.close().catch(() => {}); },
    terminate() { socket.close().catch(() => {}); }
  };
}
