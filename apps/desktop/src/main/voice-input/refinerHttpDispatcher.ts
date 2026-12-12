import { Agent, type Dispatcher } from 'undici';

import { createLogger } from '../logger.js';
import { resolveOutboundDispatcher } from '../maker-host/outbound-fetch.desktop.js';

const log = createLogger('voice-input:refine-dispatcher');

const DEFAULT_KEEPALIVE_MS = 60_000;
const DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS = 2_500;

export type RefinerHttpDispatcherOptions = {
  keepAliveMs: number;
  connectAttemptTimeoutMs: number;
};

export function resolveRefinerHttpDispatcherOptions(
  env: Record<string, string | undefined> = process.env,
): RefinerHttpDispatcherOptions {
  return {
    keepAliveMs: readPositiveIntegerEnv(env, 'XDT_VOICE_INPUT_REFINER_KEEPALIVE_MS', DEFAULT_KEEPALIVE_MS),
    connectAttemptTimeoutMs: readPositiveIntegerEnv(
      env,
      'XDT_VOICE_INPUT_REFINER_CONNECT_ATTEMPT_TIMEOUT_MS',
      DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS,
    ),
  };
}

export function createRefinerHttpDispatcher(): Agent {
  return new Agent(refinerAgentOptions(resolveRefinerHttpDispatcherOptions()));
}

function refinerAgentOptions(options: RefinerHttpDispatcherOptions): Agent.Options {
  return {
    allowH2: false,
    keepAliveTimeout: options.keepAliveMs,
    keepAliveMaxTimeout: 600_000,
    connections: 4,
    connect: {
      autoSelectFamilyAttemptTimeout: options.connectAttemptTimeoutMs,
    },
  };
}

export async function resolveRefinerDispatcher(url: string, direct: Agent): Promise<Dispatcher> {
  const resolved = await resolveOutboundDispatcher(url, {
    fallback: direct,
    agentOptions: refinerAgentOptions(resolveRefinerHttpDispatcherOptions()),
  });
  return resolved ?? direct;
}

function readPositiveIntegerEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    log.debug('invalid numeric env, using fallback', { name, value: raw, fallback });
    return fallback;
  }
  return parsed;
}
