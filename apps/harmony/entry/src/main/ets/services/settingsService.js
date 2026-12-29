import { RelaySettings } from './relaySettings';
import { ComputerSettings } from './computerSettings';
import { accountUrl, request } from './platform';
import { openControllerLink } from './controllerLink';
import { feedbackError, feedbackText } from './interfaceFeedback';
import { managementText } from './homeManagement';
import {
  giftCardAmountLabel,
  giftCardCodeFromInput,
  giftCardCodeRegion,
  giftCardFaceName,
  projectGiftCardPreview,
  projectGiftCardRedemption,
  formatShareExpiry,
  shareableProviders,
} from './protocol.generated';

const VOICE_DICT_MUTATE = 'device-link:voice:dictionary:mutate';
const PROVIDER_GROUP_REMOTE = 'provider-group:remote';

function giftCardCurrency(code) {
  const region = giftCardCodeRegion(code);
  if (region === 'cn') return 'CNY';
  if (region === 'global') return 'USD';
  return /\.cn(?:\/|$)/i.test(String(accountUrl || '')) ? 'CNY' : 'USD';
}

function formatGiftCardAmount(amount, code) {
  return giftCardAmountLabel(amount, giftCardCurrency(code)) || amount;
}

function cleanAliases(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const t = String(item || '').trim();
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
    if (out.length >= 8) break;
  }
  return out;
}

const LINK_ID = /^[a-f0-9]{64}$/;

function unusedLinks(links) {
  if (!Array.isArray(links)) return [];
  const valid = new Map();
  for (const row of links) {
    if (typeof row?.linkId !== 'string' || !LINK_ID.test(row.linkId) ||
        typeof row.createdAt !== 'string' || typeof row.expiresAt !== 'string') continue;
    const createdAt = Date.parse(row.createdAt), expiresAt = Date.parse(row.expiresAt);
    if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt) || expiresAt <= createdAt) continue;
    valid.set(row.linkId, { linkId: row.linkId, createdAt, expiresAt });
  }
  return [...valid.values()].sort((a, b) => b.createdAt - a.createdAt);
}

export function shareExpiry(locale, remaining) {
  return formatShareExpiry(remaining, (key, values) => managementText(locale, key, values));
}

export class SettingsService {
  constructor(app) {
    this.relays = new RelaySettings(app);
    this.app = app;
    this.events = [];
  }

  setDiagnostics(enabled) {
    if (this.diagnostics === enabled) return;
    this.diagnostics = enabled;
    if (enabled) this.recordChanges({}, this.app.state);
  }

  currentEvents() {
    if (this.logEpoch !== this.app.authEpoch || this.logOwner !== this.app.session?.id) {
      this.events = [];
      this.logEpoch = this.app.authEpoch;
      this.logOwner = this.app.session?.id;
    }
    return this.events;
  }

  recordChanges(previous, patch) {
    if (!this.diagnostics) return;
    const events = this.currentEvents();
    if (!this.logOwner) return;
    const add = code => {
      const last = events.at(-1);
      const time = Date.now();
      if (last?.code === code && time - last.time < 1000) return;
      events.push({ time, code });
      if (events.length > 64) events.shift();
    };
    if (patch.relay !== previous.relay && ['online', 'connecting', 'offline'].includes(patch.relay)) add('relay.' + patch.relay);
    if (typeof patch.linked === 'boolean' && patch.linked !== previous.linked) add(patch.linked ? 'host.connected' : 'host.disconnected');
    if (typeof patch.backgrounded === 'boolean' && patch.backgrounded !== previous.backgrounded) add(patch.backgrounded ? 'app.background' : 'app.foreground');
    if (patch.pushStatus && patch.pushStatus !== previous.pushStatus) {
      add(['push_enabled','push_chat_only','push_task_only','push_permission','push_token','push_unconfigured','push_signature']
        .includes(patch.pushStatus) ? patch.pushStatus : 'push.unavailable');
    }
    if (patch.error && patch.error !== previous.error) add('operation.failed');
  }

  diagnosticLog() {
    return this.currentEvents().map(event => new Date(event.time).toISOString() + ' ' + event.code).join('\n');
  }

  clearDiagnostics() { this.events = []; }

  async invokePeer(hostId, channel, args) {
    return this.invokePeerWithOptions(hostId, channel, args, {});
  }

  async invokePeerWithOptions(hostId, channel, args, options) {
    const app = this.app;
    if (!app.session || !app.client || !hostId || !app.available(hostId)) {
      throw feedbackError('action_unavailable');
    }
    const owner = app.session.id;
    const epoch = app.authEpoch;
    const client = app.client;
    const guard = () => {
      if (app.session?.id !== owner || app.authEpoch !== epoch || app.client !== client) {
        throw feedbackError('action_unavailable');
      }
    };
    if (!client.isLinkReady?.(hostId)) await openControllerLink(client, hostId);
    guard();
    const reply = await client.invoke(hostId, { channel, args }, undefined, {
      preSend: options.preSend, noResultCache: options.noResultCache, onRequestWritten: options.onRequestWritten,
      beforeDispatch: () => { guard(); options.preSend?.(); }
    });
    guard();
    if (!reply?.ok) {
      const err = new Error(reply?.error?.message || '请求失败');
      err.code = reply?.error?.code || 'IPC_ERROR';
      throw err;
    }
    return reply.result;
  }

  computerSettings() {
    return new ComputerSettings(this);
  }

  async defaultPermission() {
    const app = this.app, owner = app.session;
    if (!owner || !app.cache?.read) return '';
    const value = await app.cache.read(app.key('new-task-permission','',''));
    if (owner !== app.session) throw feedbackError('action_unavailable');
    if (value && !['auto','bypassPermissions'].includes(value)) throw feedbackError('action_unavailable');
    return value || '';
  }
  async setDefaultPermission(mode) {
    const app = this.app, owner = app.session;
    if (!owner || !['','auto','bypassPermissions'].includes(mode)) throw feedbackError('action_unavailable');
    await app.cache.write(app.key('new-task-permission','',''),mode || null);
    if (owner !== app.session) throw feedbackError('action_unavailable');
  }
  async rememberPermission(mode) {
    if (!this.app.session || !['ask','auto','bypassPermissions','acceptEdits'].includes(mode)) return;
    return this.app.cache.write(this.app.key('last-task-permission','',''),mode);
  }
  async startingPermission(fallback) {
    const app = this.app, owner = app.session;
    try {
      const fixed = await this.defaultPermission();
      if (owner !== app.session) throw feedbackError('action_unavailable');
      if (fixed || !owner || !app.cache?.read) return fixed;
      const last = await app.cache.read(app.key('last-task-permission','',''));
      if (owner !== app.session) throw feedbackError('action_unavailable');
      return ['ask','auto','bypassPermissions','acceptEdits'].includes(last) ? last : '';
    } catch { return fallback === 'bypassPermissions' ? 'auto' : 'ask'; }
  }

  onlineHosts() {
    const app = this.app;
    return (app.state.devices || []).filter(d => d && !d.offline).map(d => ({
      id: d.id,
      name: d.title || d.id,
      version: d.appVersion || d.version || '',
      platform: d.platform || '',
    }));
  }

  pairedDesktopVersions() {
    return (this.app.state.devices || []).map(d => ({
      id: d.id,
      name: d.title || d.id,
      version: d.appVersion || d.version || '',
      platform: d.platform || '',
      offline: !!d.offline,
    }));
  }

  async mutateVoiceDictionary(hostId, input) {
    const action = input?.action;
    if (!['add', 'edit', 'delete'].includes(action)) throw feedbackError('action_unavailable');
    const target = hostId || this.onlineHosts()[0]?.id;
    if (!target) throw feedbackError('action_unavailable');
    const payload = { action };
    if (action === 'add' || action === 'edit') {
      const text = String(input.text || '').trim();
      if (!text) throw new Error('词条不能为空');
      payload.text = text;
      payload.aliases = cleanAliases(input.aliases);
    }
    if (action === 'edit' || action === 'delete') {
      const originalText = String(input.originalText || input.text || '').trim();
      if (!originalText) throw new Error('词条不能为空');
      payload.originalText = originalText;
      if (action === 'delete') payload.text = originalText;
    }
    const res = await this.invokePeer(target, VOICE_DICT_MUTATE, [payload]);
    if (res && res.ok === false) throw new Error(res.error || '保存词条失败');
    return this.app.voiceDictionary(
      res?.snapshot?.ok && Array.isArray(res.snapshot.entries) ? { id: target, snapshot: res.snapshot } : undefined,
    );
  }

  async accountDeletionAvailability() {
    const token = await this.app.token();
    const raw = await request(accountUrl + '/api/auth/account/deletion', undefined, token, 'GET');
    return {
      available: raw?.available === true,
      reason: String(raw?.reason || raw?.code || ''),
      maskedTarget: String(raw?.verification?.maskedTarget || raw?.maskedTarget || ''),
      manualRevocationRequired: !!raw?.manualAppleRevocationRequired,
    };
  }

  async requestAccountDeletionChallenge() {
    const token = await this.app.token();
    const raw = await request(
      accountUrl + '/api/auth/account/deletion/challenge',
      { locale: this.app.locale || 'zh-CN' },
      token,
      'POST',
    );
    if (!raw?.challengeId || !raw?.receiptToken) throw new Error('验证码发送失败');
    return {
      challengeId: String(raw.challengeId),
      receiptToken: String(raw.receiptToken),
      maskedTarget: String(raw.maskedTarget || ''),
      resendAfterSeconds: Number(raw.resendAfterSeconds || 60),
    };
  }

  async confirmAccountDeletion(challengeId, receiptToken, code) {
    const cleanCode = String(code || '').trim();
    if (!challengeId || !receiptToken || cleanCode.length < 4) throw new Error('请输入有效验证码');
    const token = await this.app.token();
    const raw = await request(
      accountUrl + '/api/auth/account/deletion/confirm',
      { challengeId, receiptToken, code: cleanCode, acknowledged: true },
      token,
      'POST',
    );
    await this.app.logout();
    return { status: String(raw?.status || 'deleted') };
  }

  async previewGiftCard(code) {
    const trimmed = String(code || '').trim();
    if (!trimmed) throw new Error('请输入兑换码');
    const normalized = giftCardCodeFromInput(trimmed) || trimmed;
    const token = await this.app.token();
    const raw = await request(accountUrl + '/api/gift-cards/preview', { code: normalized }, token, 'POST');
    const { card } = projectGiftCardPreview(raw);
    const locale = this.app.locale || 'zh-CN';
    const faceTitle = card.face ? giftCardFaceName(card.face.names, locale) : null;
    const senderNote = card.senderName ? managementText(locale, 'giftCard.from', { sender: card.senderName }) : '';
    const note = [senderNote, card.message || ''].filter(Boolean).join(' · ');
    return {
      code: normalized,
      title: faceTitle || managementText(locale, 'giftCard.title') || 'Cindy 礼品卡',
      amountLabel: formatGiftCardAmount(card.amount, normalized),
      status: card.status,
      note,
      senderName: card.senderName,
      message: card.message || '',
      destination: card.destination,
    };
  }

  async redeemGiftCard(code) {
    const trimmed = String(code || '').trim();
    if (!trimmed) throw new Error('请输入兑换码');
    const normalized = giftCardCodeFromInput(trimmed) || trimmed;
    const token = await this.app.token();
    const raw = await request(accountUrl + '/api/gift-cards/redeem', { code: normalized }, token, 'POST');
    const { card, credit } = projectGiftCardRedemption(raw);
    const locale = this.app.locale || 'zh-CN';
    const amountLabel = formatGiftCardAmount(credit.amount, normalized);
    const purchased = card.destination === 'PURCHASED';
    const pending = credit.state === 'PENDING';
    const title = pending
      ? managementText(locale, 'giftCard.pendingTitle')
      : managementText(locale, 'giftCard.doneTitle', { amount: amountLabel });
    const message = pending
      ? managementText(locale, purchased ? 'giftCard.pendingDescriptionPurchased' : 'giftCard.pendingDescription', { amount: amountLabel })
      : managementText(locale, purchased ? 'giftCard.doneDescriptionPurchased' : 'giftCard.doneDescriptionNoDate');
    return {
      ok: true,
      state: credit.state,
      amountLabel,
      title,
      message,
      expiresAt: credit.expiresAt || '',
      destination: card.destination,
    };
  }

  async listProviderShares() {
    const hosts = this.onlineHosts();
    const groups = [];
    for (const host of hosts) {
      try {
        const reply = await this.invokePeer(host.id, PROVIDER_GROUP_REMOTE, [
          { action: 'manage-share', command: { action: 'owned', range: '7d', includeUsage: false } },
        ]);
        const owned = reply?.result || reply;
        if (owned?.ready === false || !Array.isArray(owned?.shares)) throw feedbackError('network_retry');
        const shares = owned.shares.map(s => ({
          deviceId: host.id,
          deviceName: host.name,
          shareId: String(s.shareId || s.id || ''),
          providerId: String(s.providerId || ''),
          providerName: String(s.providerName || s.providerLabel || s.providerId || ''),
          status: String(s.status || 'active'),
          links: unusedLinks(s.links),
          members: Array.isArray(s.members)
            ? s.members.map(m => ({
                id: String(m.memberId || m.id || ''),
                name: String(m.displayName || m.name || m.memberId || ''),
                status: String(m.status || 'active'),
                runningTasks: Number(m.runningTasks || 0),
              }))
            : [],
          requests: Array.isArray(s.requests)
            ? s.requests.map(r => ({
                id: String(r.requestId || r.id || ''),
                name: String(r.displayName || r.name || ''),
                pairingCode: String(r.pairingCode || ''),
              }))
            : [],
        })).filter(s => !!s.shareId);
        groups.push({ deviceId: host.id, deviceName: host.name, shares, unsupported: false });
      } catch (err) {
        const reason = `${err?.code} ${err?.message}`;
        const unsupported = /CHANNEL_NOT_ALLOWED|UNSUPPORTED_CAPABILITY|unknown provider group action|\[INVALID_PARAMS\] Unknown command/.test(reason);
        const error = unsupported ? '' : feedbackText(reason.includes('[PERMISSION_DENIED]') ? 'action_unavailable' : 'network_retry');
        groups.push({ deviceId: host.id, deviceName: host.name, shares: [], unsupported, error });
      }
    }
    return groups;
  }

  async listShareableProviders(deviceId) {
    const raw = await this.invokePeer(deviceId, 'maker:provider:list', []);
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.providers) ? raw.providers : []);
    return shareableProviders(list.filter(p => p && typeof p.id === 'string' && p.id))
      .map(p => ({
        id: String(p.id),
        name: String(p.name || p.id),
      }));
  }

  createProviderSharePicker() {
    let seq = 0;
    let activeToken = 0;
    let disposed = false;
    const stale = (empty) => ({ current: false, ...empty, error: '' });
    const isCurrent = (token, owner, epoch) =>
      !disposed && token === seq && this.app.session?.id === owner && this.app.authEpoch === epoch;
    const cancel = () => { seq += 1; const was = activeToken !== 0; activeToken = 0; return was; };
    const dispose = () => { disposed = true; return cancel(); };
    const run = async (empty, task) => {
      const token = ++seq;
      const owner = this.app.session?.id;
      const epoch = this.app.authEpoch;
      activeToken = token;
      const current = () => isCurrent(token, owner, epoch);
      try {
        const out = await task(current);
        return out && current() ? { current: true, ...out, error: '' } : stale(empty);
      } catch (err) {
        return current() ? { current: true, ...empty, error: String(err?.message || '') } : stale(empty);
      } finally {
        if (activeToken === token) activeToken = 0;
      }
    };
    const load = (deviceId) => (disposed
      ? Promise.resolve(stale({ providers: [] }))
      : run({ providers: [] }, async () => ({ providers: await this.listShareableProviders(deviceId) })));
    const createLink = (deviceId, providerId, effects) => (disposed || activeToken !== 0 || !deviceId
      ? Promise.resolve(stale({ link: '' }))
      : run({ link: '' }, async (current) => {
        const res = await this.createProviderShareLink(deviceId, providerId);
        if (!current()) return null;
        const expiresAt = res.expiresAt ? Date.parse(res.expiresAt) : 0;
        if (res.expiresAt && (!Number.isFinite(expiresAt) || expiresAt <= 0)) throw feedbackError('network_retry');
        const expired = expiresAt > 0 && expiresAt <= Date.now();
        effects?.onLink?.(expired ? '' : res.link, expiresAt);
        if (expired) return { link: '' };
        if (effects?.copyLink) await effects.copyLink(res.link);
        if (!current()) return null;
        effects?.onCopied?.();
        if (effects?.refresh) await effects.refresh();
        return current() ? { link: res.link } : null;
      }));
    return { load, createLink, cancel, dispose };
  }

  async createProviderShareLink(deviceId, providerId) {
    const reply = await this.invokePeer(deviceId, PROVIDER_GROUP_REMOTE, [
      { action: 'manage-share', command: { action: 'create-link', providerId } },
    ]);
    const res = reply?.result || reply;
    if (res?.ok === false || typeof res?.link !== 'string' || !res.link) throw feedbackError('network_retry');
    return { link: String(res.link), linkId: String(res.linkId || ''), expiresAt: String(res.expiresAt || '') };
  }

  async changeShare(deviceId, command) {
    const reply = await this.invokePeer(deviceId, PROVIDER_GROUP_REMOTE, [{ action: 'manage-share', command }]);
    if (reply?.result?.ok !== true) throw feedbackError('network_retry');
  }

  async revokeProviderShareLink(deviceId, linkId) {
    if (typeof linkId !== 'string' || !LINK_ID.test(linkId)) throw feedbackError('action_unavailable');
    await this.changeShare(deviceId, { action: 'revoke-link', linkId });
  }

  async decideProviderShareRequest(deviceId, requestId, decision) {
    if (!requestId || !['approve', 'reject'].includes(decision)) throw feedbackError('action_unavailable');
    await this.changeShare(deviceId, { action: decision, requestId });
  }

  async updateProviderShareMember(deviceId, shareId, memberId, action) {
    const statusMap = { 'pause-member': 'pause', 'resume-member': 'resume', 'remove-member': 'remove' };
    const status = statusMap[action];
    if (!shareId || !memberId || typeof status !== 'string') throw feedbackError('action_unavailable');
    await this.changeShare(deviceId, { action: 'set-member', memberId, status });
  }

  diagnosticSummary() {
    const app = this.app;
    return [
      { label: 'Account ID', value: app.session?.id || '—' },
      { label: 'Relay', value: app.state.relay || 'offline' },
      { label: 'Device Name', value: app.state.selfName || 'Cindy HarmonyOS' },
      { label: 'Online Computers', value: String(this.onlineHosts().length) },
      { label: 'Locale', value: app.locale || 'zh-CN' },
      { label: 'Account API', value: accountUrl },
    ];
  }

  async clearLocalCache() {
    const owner = this.app.session?.id;
    if (!owner || !this.app.cache) throw feedbackError('action_unavailable');
    await this.app.cache.clearRebuildable(owner);
  }
}
