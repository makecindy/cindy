import type { RemoteAgentErrorInfo } from '@cindy/device-link';
import { PROVIDER_GROUP_COOLING_REASON, providerGroupCoolingMessage, readProviderGroupCoolingInfo } from '../../shared/providerGroup.js';

const modelUnavailable = 'REMOTE_AGENT_MODEL_UNAVAILABLE';
const coolingCode = 'REMOTE_AGENT_GROUP_COOLING';
const legacyCoolingMessage = '[' + modelUnavailable + '] ' + PROVIDER_GROUP_COOLING_REASON;

export function remoteAgentErrorInfo(error: unknown): RemoteAgentErrorInfo {
  const err = error instanceof Error ? error : new Error(String(error));
  const rawCode = (err as { code?: unknown }).code;
  if (err.name === 'NotSupportedError' && (err as { capability?: unknown }).capability === 'manualCompact') {
    return { code: 'UNSUPPORTED_CAPABILITY', name: err.name, message: err.message.slice(0, 2048) };
  }
  const code = /^\[([A-Z][A-Z0-9_]+)\]/.exec(err.message)?.[1]
    ?? (typeof rawCode === 'string' && rawCode ? rawCode : 'AGENT_ERROR');
  if (code === coolingCode) {
    const details = /\nmodel=([^\r\n]{1,512})\nresetAtMs=(\d{1,16})$/.exec(err.message);
    const cooling = details && readProviderGroupCoolingInfo({ model: details[1], resetAtMs: Number(details[2]) });
    return {
      code: modelUnavailable, message: legacyCoolingMessage, name: err.name,
      ...(cooling && providerGroupCoolingMessage(cooling) === err.message && { providerGroupCooling: cooling }),
    };
  }
  return { code: code.slice(0, 128), message: err.message.slice(0, 2048), name: err.name };
}

export function readRemoteAgentErrorInfo(info: RemoteAgentErrorInfo): RemoteAgentErrorInfo {
  if (info.code === 'AGENT_ERROR' && info.name === 'NotSupportedError'
    && info.message.startsWith("Capability 'manualCompact' not supported")) {
    return { ...info, code: 'UNSUPPORTED_CAPABILITY' };
  }
  if (info.code === 'REMOTE_AGENT_UNSUPPORTED'
    && info.message === '[REMOTE_AGENT_UNSUPPORTED] compactSession is not supported by this agent') {
    return { ...info, code: 'UNSUPPORTED_CAPABILITY' };
  }
  if (info.code !== modelUnavailable || info.message !== legacyCoolingMessage) return info;
  const cooling = readProviderGroupCoolingInfo(info.providerGroupCooling);
  if (!cooling) return info;
  return { code: coolingCode, message: providerGroupCoolingMessage(cooling), name: info.name };
}
