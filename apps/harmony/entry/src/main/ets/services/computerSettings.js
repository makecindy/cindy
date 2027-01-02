import util from '@ohos.util';
import {
  isMobilePlatform, isSharedTaskPeer, inferMcpDefaultsFromUrl, isValidMcpHeaderName, listRemoteMcpForDevice,
  runRemoteMcpAction, parseRemoteVoiceSettingsResult, isRemoteVoiceSettingsV2, classifyRemoteVoiceSettingsError,
} from './protocol.generated';
import { VoiceConfiguration } from './voiceConfiguration';

const mcpErrors = {
  'host-unsupported': 'hostUnsupported', 'update-required': 'updateRequired', revoked: 'revoked',
  unsupported: 'updateRequired', changed: 'changed', expired: 'expired', 'invalid-input': 'invalidInput',
  'clear-credentials-first': 'clearCredentialsFirst', unknown: 'unknownOutcome', failed: 'actionFailed'
};

function mcpValues(kind, input, server, action) {
  let values = {};
  if (kind === 'create' || kind === 'edit') {
    const url = inferMcpDefaultsFromUrl(input.url);
    if ((kind === 'create' || input.url.trim()) && !url.valid) throw new Error('invalidUrl');
    if (!input.name.trim()) throw new Error('nameRequired');
    if (kind === 'edit' && input.url.trim() && input.url.trim() !== server.url &&
        (server.hasToken || server.headerNames.length)) throw new Error('clearCredentialsFirst');
    values = { name: input.name.trim(), transport: input.transport };
    if (input.url.trim()) values.url = kind === 'create' ? url.normalizedUrl : input.url.trim();
  } else if (kind === 'setToken') {
    if (!input.secret.trim()) throw new Error('tokenRequired');
    values = { bearerToken: input.secret.trim() };
  } else if (kind === 'setHeader') {
    if (!isValidMcpHeaderName(input.header)) throw new Error('invalidHeaderName');
    if (!input.secret.trim()) throw new Error('headerValueRequired');
    values = { headerName: input.header.trim(), headerValue: input.secret };
  } else if (kind === 'removeHeader') {
    if (!server.headerNames.includes(input.header)) throw new Error('changed');
    values = { headerName: input.header };
  }
  if (Object.values(values).some(value => /[\r\n\0]/.test(value)) || action.fields.some(field =>
    (field.required && !values[field.name]) || values[field.name]?.length > field.maxLength ||
    (field.options?.length && !field.options.some(option => option.value === values[field.name])))) {
    throw new Error('invalidInput');
  }
  return values;
}

export class ComputerSettings {
  constructor(service) {
    this.service = service;
    this.client = service.app.client;
    this.owner = service.app.session?.id;
    this.epoch = service.app.authEpoch;
    this.generation = 0;
  }

  hosts() {
    const app = this.service.app;
    if (this.disposed || !this.owner || app.session?.id !== this.owner || this.epoch !== app.authEpoch ||
        !this.client || this.client !== app.client) return [];
    return this.service.onlineHosts().filter(h => h.id && !isMobilePlatform(h.platform) &&
      !isSharedTaskPeer(h.id) && !h.id.startsWith('cloud-device-') && app.available(h.id));
  }

  dispose() {
    this.disposed = true;
    this.generation++;
    this.mcp = this.voice = undefined;
  }

  target(host) {
    const generation = ++this.generation;
    this.mcp = this.voice = undefined;
    this.host = host;
    const guard = () => {
      if (generation !== this.generation || !this.hosts().some(h => h.id === host)) throw new Error('revoked');
    };
    this.invoke = (id, channel, args, options = {}) => {
      guard();
      return this.service.invokePeerWithOptions(id, channel, args, { ...options, preSend: guard });
    };
    this.guard = guard;
    guard();
  }

  infer(url) { return inferMcpDefaultsFromUrl(url); }

  async loadMcp(host) {
    this.target(host);
    const guard = this.guard;
    const snapshot = await listRemoteMcpForDevice(this.invoke, host, { preSend: guard });
    guard();
    this.mcp = snapshot;
    return { servers: snapshot.servers, create: !!snapshot.createAction,
      error: snapshot.status === 'supported' ? '' : 'mcp.errors.' + (mcpErrors[snapshot.status] || 'unavailable') };
  }

  async changeMcp(kind, id, input) {
    const server = this.mcp?.servers.find(row => row.itemId === id);
    const action = kind === 'create' ? this.mcp?.createAction : server?.actions[kind];
    if (!action?.id || this.saving) return 'mcp.errors.changed';
    if (action.expiresAt <= Date.now()) return 'mcp.errors.expired';
    let values;
    try { values = mcpValues(kind, input, server, action); }
    catch (e) { return 'mcp.errors.' + e.message; }
    const guard = this.guard;
    this.saving = true;
    try {
      guard();
      const result = await runRemoteMcpAction(this.invoke, this.host, action.id, values,
        { operationId: util.generateRandomUUID(true), preSend: guard });
      guard();
      if (result.ok || ['unknown','expired','changed','revoked'].includes(result.reason)) this.mcp = undefined;
      return result.ok ? '' : 'mcp.errors.' + (mcpErrors[result.reason] || 'actionFailed');
    } finally { this.saving = false; }
  }

  async loadVoice(host) {
    this.target(host);
    const guard = this.guard;
    const invoke = this.invoke;
    const call = payload => invoke(host, 'device-link:voice:call', [payload], { noResultCache: true });
    const voice = new VoiceConfiguration(call, guard);
    try {
      const data = parseRemoteVoiceSettingsResult(await call({ op: 'get-settings' }));
      guard();
      if (!data || !isRemoteVoiceSettingsV2(data)) return { error: 'callSettings.hostUpgrade' };
      this.voice = voice;
      return await voice.update(data);
    } catch (error) {
      return { error: classifyRemoteVoiceSettingsError(error) === 'unsupported_host'
        ? 'callSettings.hostUpgrade' : 'callSettings.loadFailed' };
    }
  }

  async changeVoice(key, value) {
    if (!this.voice || this.saving) throw new Error('unavailable');
    this.saving = true;
    try { return await this.voice.change(key, value); }
    finally { this.saving = false; }
  }
}
