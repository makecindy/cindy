const PR_REFS_READ_CHANNEL = 'git-context:pr-refs:list';
const PR_STATUS_READ_CHANNEL = 'git-context:pr-status';
const MR_STATUS_READ_CHANNEL = 'git-context:mr-status';
const GITHUB_READ_CHANNEL = 'git-context:github-read';

const PR_READ_CHANNELS = new Set<string>([
  PR_REFS_READ_CHANNEL,
  PR_STATUS_READ_CHANNEL,
  MR_STATUS_READ_CHANNEL,
  GITHUB_READ_CHANNEL,
]);

export type PrReadChannel =
  | typeof PR_REFS_READ_CHANNEL
  | typeof PR_STATUS_READ_CHANNEL
  | typeof MR_STATUS_READ_CHANNEL
  | typeof GITHUB_READ_CHANNEL;

const REFUSAL_CODES = new Set(['CHANNEL_NOT_ALLOWED', 'DEVICE_LINK_CHANNEL_NOT_ALLOWED']);
const TAGGED_REFUSAL = /\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\]\s*channel '([^']+)' not allowed remotely/;
const BARE_REFUSAL = /^channel '([^']+)' not allowed remotely$/;
const GITHUB_READ_UNSUPPORTED = /(?:^|[\s:\]])GITHUB_READ_UNSUPPORTED(?::|$)/;

function isPrReadChannel(channel: string): channel is PrReadChannel {
  return PR_READ_CHANNELS.has(channel);
}

function errorText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return '';
}

function errorCode(error: unknown): string | undefined {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : undefined;
}

export function refusedPrReadChannel(error: unknown): PrReadChannel | null {
  const message = errorText(error).trim();
  if (GITHUB_READ_UNSUPPORTED.test(message)) return GITHUB_READ_CHANNEL;
  const code = errorCode(error);
  const channel = TAGGED_REFUSAL.exec(message)?.[1]
    ?? (code && REFUSAL_CODES.has(code) ? BARE_REFUSAL.exec(message)?.[1] : undefined);
  return channel && isPrReadChannel(channel) ? channel : null;
}

function refusalFor(channel: PrReadChannel): Error & { code: string } {
  return Object.assign(new Error(`[CHANNEL_NOT_ALLOWED] channel '${channel}' not allowed remotely`), {
    code: 'CHANNEL_NOT_ALLOWED',
  });
}

export interface PrReadSupport {
  isRefused(deviceId: string, linkGeneration: string, channel: PrReadChannel): boolean;
  noteFailure(deviceId: string, linkGeneration: string, error: unknown): PrReadChannel | null;
  guard<T>(deviceId: string, linkGeneration: string, channel: string, read: () => Promise<T>): Promise<T>;
  forget(deviceId?: string): boolean;
}

export function createPrReadSupport(): PrReadSupport {
  const refused = new Map<string, Set<PrReadChannel>>();
  const generations = new Map<string, string>();
  const observe = (deviceId: string, linkGeneration: string): void => {
    if (generations.get(deviceId) === linkGeneration) return;
    generations.set(deviceId, linkGeneration);
    refused.delete(deviceId);
  };
  const support: PrReadSupport = {
    isRefused(deviceId, linkGeneration, channel) {
      observe(deviceId, linkGeneration);
      return refused.get(deviceId)?.has(channel) === true;
    },
    noteFailure(deviceId, linkGeneration, error) {
      const channel = refusedPrReadChannel(error);
      if (!channel || generations.get(deviceId) !== linkGeneration) return channel;
      const channels = refused.get(deviceId) ?? new Set<PrReadChannel>();
      channels.add(channel);
      refused.set(deviceId, channels);
      return channel;
    },
    guard(deviceId, linkGeneration, channel, read) {
      if (!isPrReadChannel(channel)) return read();
      if (support.isRefused(deviceId, linkGeneration, channel)) return Promise.reject(refusalFor(channel));
      return read().catch((error: unknown) => {
        support.noteFailure(deviceId, linkGeneration, error);
        throw error;
      });
    },
    forget(deviceId) {
      if (deviceId === undefined) {
        const held = refused.size > 0;
        refused.clear();
        generations.clear();
        return held;
      }
      generations.delete(deviceId);
      return refused.delete(deviceId);
    },
  };
  return support;
}
