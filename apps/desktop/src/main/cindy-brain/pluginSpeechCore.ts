import type { GhostManager } from './GhostManager.js';
import type { PluginRetirement } from './pluginRetirement.js';
import { normalizeVoiceConversationSelection, type VoiceConversationSelection } from '../../shared/voiceConversation.js';
import { resolveSpeechConnection, type SpeechCatalogDeps } from '../voice-conversation/models.js';
import { SpeechSynthesisSession, type SpeechConnection } from '../voice-conversation/speech.js';
import { SpeechError } from '../voice-conversation/speechError.js';

const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_LENGTH = 500;
const TIMEOUT_MS = 30_000;

type Sources = {
  selection(): unknown;
  catalog(): SpeechCatalogDeps;
  fetch: typeof fetch;
};
type Failure = 'INVALID_INPUT' | 'PERMISSION_DENIED' | 'UNAVAILABLE' | 'BUSY' | 'CANCELLED' | 'TIMEOUT' | 'FAILED';
const failure = (errorCode: Failure) => ({ ok: false as const, errorCode });
type Job = { requestId: string; stop(reason: Failure): void };

function route(sources: Sources) {
  const selection = normalizeVoiceConversationSelection(sources.selection());
  if (!selection?.providerId || selection.providerId === 'xd') return null;
  const deps = sources.catalog();
  const provider = deps.catalog.providers.find(item => item.id === selection.providerId);
  if (provider?.source !== 'user' || provider.auth.method !== 'apiKey') return null;
  const connection = resolveSpeechConnection(deps, selection);
  if (selection.protocol && selection.protocol !== connection.protocol) return null;
  return { selection, connection };
}

async function audio(session: SpeechSynthesisSession, selection: VoiceConversationSelection, requestId: string, text: string) {
  const result = await session.start({ ...selection, requestId, text });
  if ('data' in result) {
    if (!result.data.byteLength || result.data.byteLength > MAX_AUDIO_BYTES) throw new SpeechError('format');
    return { format: 'mp3' as const, bytes: Buffer.from(result.data) };
  }
  const bytes = Buffer.alloc(MAX_AUDIO_BYTES);
  let size = 0;
  for (;;) {
    const { pcm, done } = await session.read(requestId);
    if (size + pcm.byteLength > MAX_AUDIO_BYTES) throw new SpeechError('format');
    bytes.set(new Uint8Array(pcm), size);
    size += pcm.byteLength;
    if (done) break;
  }
  return { format: 'pcm_s16le' as const, sampleRate: result.sampleRate, bytes: bytes.subarray(0, size) };
}

function containsSecret(bytes: Buffer, connection: SpeechConnection) {
  return Object.values(connection.headers).some(value => {
    const secret = value.replace(/^Bearer\s+/i, '');
    return secret.length >= 8 && bytes.includes(secret);
  });
}

export class PluginSpeech {
  private readonly jobs = new Map<string, Job>();

  constructor(private readonly sources: Sources) {}

  invalidate(instance: string) {
    this.jobs.get(instance)?.stop('PERMISSION_DENIED');
  }

  async handle(instance: string, payload: unknown, current: () => boolean) {
    if (!current()) return failure('PERMISSION_DENIED');
    const input = payload as Record<string, unknown> | null;
    if (input?.type !== 'cindy-request' || input.kind !== 'speech_synthesis') return failure('INVALID_INPUT');
    const { operation, requestId, text } = input;
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(requestId)) return failure('INVALID_INPUT');
    const allowed = ['type', 'kind', 'operation', 'requestId'];
    if (operation === 'synthesize') allowed.push('text');
    if (Object.keys(input).some(key => !allowed.includes(key))) return failure('INVALID_INPUT');
    const active = this.jobs.get(instance);
    if (operation === 'cancel') {
      const cancelled = active?.requestId === requestId;
      if (active && cancelled) active.stop('CANCELLED');
      return { ok: true as const, cancelled };
    }
    if (operation !== 'synthesize' || typeof text !== 'string' || text.length > MAX_TEXT_LENGTH || !text.trim())
      return failure('INVALID_INPUT');
    if (active || this.jobs.size >= 4) return failure('BUSY');

    let initial: ReturnType<typeof route>;
    try { initial = route(this.sources); } catch { return failure('UNAVAILABLE'); }
    if (!initial) return failure('UNAVAILABLE');
    const { selection, connection } = initial;
    const fingerprint = JSON.stringify(initial);
    let stopped: Failure | undefined;
    const validate = () => {
      if (stopped) return stopped;
      try {
        if (!current()) return 'PERMISSION_DENIED';
        if (JSON.stringify(route(this.sources)) !== fingerprint) return 'UNAVAILABLE';
      } catch { return 'UNAVAILABLE'; }
      return undefined;
    };
    const session = new SpeechSynthesisSession({
      connection: () => connection,
      assertCurrent: () => {
        if (stopped) throw new SpeechError('cancelled');
      },
      fetch: (url, options) => {
        const reason = validate();
        if (reason) {
          stopped = reason;
          throw new SpeechError('cancelled');
        }
        return this.sources.fetch(url, options);
      },
    });
    const abort = Promise.withResolvers<ReturnType<typeof failure>>();
    const stop = (reason: Failure) => {
      stopped ??= reason;
      abort.resolve(failure(stopped));
      session.cancel();
    };
    this.jobs.set(instance, { requestId, stop });
    const timeout = setTimeout(() => stop('TIMEOUT'), TIMEOUT_MS);
    const guard = setInterval(() => {
      const reason = validate();
      if (reason) stop(reason);
    }, 500);
    try {
      const result = await Promise.race([audio(session, selection, requestId, text), abort.promise]);
      const reason = validate();
      if (reason) return failure(reason);
      if ('errorCode' in result) return result;
      if (containsSecret(result.bytes, connection)) return failure('FAILED');
      const { bytes, ...metadata } = result;
      return { ok: true as const, ...metadata, audioBase64: bytes.toString('base64') };
    } catch (error) {
      return failure(validate() ?? (error instanceof SpeechError && error.code === 'timeout' ? 'TIMEOUT' : 'FAILED'));
    } finally {
      clearInterval(guard);
      clearTimeout(timeout);
      session.cancel();
      this.jobs.delete(instance);
    }
  }
}

let service: PluginSpeech | undefined;

export function registerPluginSpeech(sources: Sources) {
  service = new PluginSpeech(sources);
}

export function pluginSpeech() {
  return service;
}

export async function handlePluginSpeech(
  id: string,
  payload: unknown,
  current: () => boolean,
  manager: Pick<GhostManager, 'readInstalledInstanceTarget' | 'readApprovedInstallReceipt'>,
  lifecycle: Pick<PluginRetirement, 'run'>,
) {
  const speech = pluginSpeech();
  if (!speech) return failure('UNAVAILABLE');
  const authorized = () => {
    if (!current()) return false;
    const target = manager.readInstalledInstanceTarget(id);
    if (!target?.enabled || target.instanceKey !== id || !target.manifest.cindy?.models?.includes('speech_synthesis')) return false;
    const receipt = manager.readApprovedInstallReceipt(id, target.approval.revision);
    return receipt?.enabled === true && receipt.approvedCindyModelActions?.includes('speech_synthesis') === true;
  };
  try {
    return await lifecycle.run(id, authorized, valid => speech.handle(id, payload, valid));
  } catch {
    return failure('PERMISSION_DENIED');
  }
}
