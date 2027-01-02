import { clearManagedRequestDeltas } from '@cindy/anthropic-compat-proxy';
import fs from 'node:fs';
import path from 'node:path';

import { createLogger } from '../logger.js';
import { getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import type { ModelAccessCredentialSource } from '../../shared/modelAccess.js';

const log = createLogger('modelAccessStore');

interface PersistedState {
  source: ModelAccessCredentialSource;
  endpoint?: string;
}

export interface ModelAccessCredentialsStore {
  getSource(): ModelAccessCredentialSource | null;
  getServerEndpoint(): string | null;
  setServerCredentials(endpoint: string): void;
  setManualSource(): void;
  clear(): void;
}

export interface CredentialsStoreIo {
  read(): string | null;
  write(text: string): void;
  remove(): void;
}

function defaultIo(): CredentialsStoreIo {
  const file = () => ownerScopedUserDataPath('model-access-credentials.json');
  return {
    read() {
      try {
        return fs.readFileSync(file(), 'utf-8');
      } catch {
        return null;
      }
    },
    write(text) {
      fs.mkdirSync(path.dirname(file()), { recursive: true });
      fs.writeFileSync(file(), text, 'utf-8');
    },
    remove() {
      try {
        fs.unlinkSync(file());
      } catch {
      }
    },
  };
}

export function createModelAccessCredentialsStore(
  io?: CredentialsStoreIo,
  ownerIdProvider?: () => string | null,
): ModelAccessCredentialsStore {
  const resolvedIo = io ?? defaultIo();
  const resolveOwnerId = ownerIdProvider ?? (io ? () => null : () => getActiveAppSession().dataOwnerId);
  let cached: PersistedState | null | undefined;

  let cachedOwnerId: string | null | undefined;

  const load = (): PersistedState | null => {
    const ownerId = resolveOwnerId();
    if (cachedOwnerId !== ownerId) {
      cached = undefined;
      cachedOwnerId = ownerId;
    }
    if (cached !== undefined) return cached;
    const raw = resolvedIo.read();
    if (!raw) {
      cached = null;
      return cached;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      if (parsed.source === 'server' && typeof parsed.endpoint === 'string' && parsed.endpoint) {
        cached = {
          source: 'server',
          endpoint: parsed.endpoint.replace(/\/+$/, ''),
        };
      } else if (parsed.source === 'manual') {
        cached = { source: 'manual' };
      } else {
        cached = null;
      }
    } catch {
      log.warn('model-access credentials meta file corrupted, ignoring');
      cached = null;
    }
    return cached;
  };

  const persist = (state: PersistedState | null): void => {
    const previous = load();
    if (previous?.source !== state?.source || previous?.endpoint !== state?.endpoint) clearManagedRequestDeltas();
    cachedOwnerId = resolveOwnerId();
    cached = state;
    try {
      if (state === null) resolvedIo.remove();
      else resolvedIo.write(JSON.stringify(state));
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'persist model-access credentials meta failed',
      );
    }
  };

  return {
    getSource() {
      return load()?.source ?? null;
    },
    getServerEndpoint() {
      const state = load();
      return state?.source === 'server' ? (state.endpoint ?? null) : null;
    },
    setServerCredentials(endpoint) {
      persist({
        source: 'server',
        endpoint: endpoint.replace(/\/+$/, ''),
      });
    },
    setManualSource() {
      persist({ source: 'manual' });
    },
    clear() {
      persist(null);
    },
  };
}

let singleton: ModelAccessCredentialsStore | null = null;

export function getModelAccessCredentialsStore(): ModelAccessCredentialsStore {
  if (!singleton) singleton = createModelAccessCredentialsStore();
  return singleton;
}
