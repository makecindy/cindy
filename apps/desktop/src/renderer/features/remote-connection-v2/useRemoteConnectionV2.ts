import { useCallback, useEffect, useState } from 'react';

import type {
  AgentNetCredentialResetOutcome,
  SelfHostedRelayState,
} from '../../../shared/selfHostedRelay';

export type AgentNetRemoteChange = NonNullable<SelfHostedRelayState['agentNetChangedBy']>;
export type AgentNetIdentityRefusedReason = NonNullable<SelfHostedRelayState['agentNetIdentityRefusedReason']>;
export type AgentNetLocalCredentialsUnreadable = NonNullable<SelfHostedRelayState['agentNetLocalCredentialsUnreadable']>;

const STORAGE_KEY = 'remoteConnection.v2';

let memoryValue: boolean | null = null;
let onlyEncryptedValue = false;
let changedByValue: AgentNetRemoteChange | null = null;
let removedValue = false;
let identityRefusedValue = false;
let identityRefusedReasonValue: AgentNetIdentityRefusedReason | null = null;
let localCredentialsUnreadableValue: AgentNetLocalCredentialsUnreadable | null = null;
export function getRemoteConnectionOnlyEncrypted(): boolean { return onlyEncryptedValue; }
const listeners = new Set<() => void>();
let storageSubscribed = false;
let offHost: (() => void) | null = null;
let hostEpoch = 0;

export function getRemoteConnectionV2Enabled(): boolean {
  if (memoryValue !== null) return memoryValue;
  try {
    return (memoryValue = localStorage.getItem(STORAGE_KEY) !== 'off');
  } catch {
    return true;
  }
}

function notify(): void {
  listeners.forEach((fn) => fn());
}

function onStorage(e: StorageEvent): void {
  if (e.key !== STORAGE_KEY) return;
  const api = window.electronAPI?.selfHostedRelay;
  if (api) {
    const epoch = hostEpoch;
    void api.command({ type: 'state' }).then((result) => {
      if (epoch === hostEpoch) applyState(result.state);
    }).catch(() => undefined);
    return;
  }
  memoryValue = e.newValue !== 'off';
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!storageSubscribed) {
    window.addEventListener('storage', onStorage);
    storageSubscribed = true;
    const api = window.electronAPI?.selfHostedRelay;
    if (api) {
      const epoch = hostEpoch;
      void api.command({ type: 'state' }).then((result) => {
        if (epoch === hostEpoch && listeners.size) applyState(result.state);
      }).catch(() => undefined);
      offHost = api.onChanged((state) => { hostEpoch++; applyState(state); });
    }
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && storageSubscribed) {
      window.removeEventListener('storage', onStorage);
      storageSubscribed = false;
      offHost?.(); offHost = null; hostEpoch++;
    }
  };
}

function applyState(state: SelfHostedRelayState): void {
  changedByValue = state.agentNetChangedBy ?? null;
  removedValue = state.agentNetRemoved === true;
  identityRefusedValue = state.agentNetIdentityRefused === true;
  identityRefusedReasonValue = state.agentNetIdentityRefused === true
    ? (state.agentNetIdentityRefusedReason ?? 'refused')
    : null;
  localCredentialsUnreadableValue = state.agentNetLocalCredentialsUnreadable ?? null;
  applyView(state.agentNetEnabled === true, state.agentNetOnlyEncrypted === true);
}

function applyView(next: boolean, onlyEncrypted = onlyEncryptedValue): void {
  memoryValue = next;
  onlyEncryptedValue = onlyEncrypted;
  try {
    if (!next) localStorage.setItem(STORAGE_KEY, 'off');
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
  }
  notify();
}

class AgentNetPreferenceError extends Error {
  readonly port?: number;

  constructor(code: string, state: SelfHostedRelayState) {
    super(code);
    if (code === 'PORT_IN_USE') this.port = state.host.port;
  }
}

function reportPreferenceError(error: unknown) {
  const code = error instanceof Error ? error.message : 'FAILED';
  const port = error instanceof AgentNetPreferenceError ? error.port : undefined;
  window.dispatchEvent(new CustomEvent('agent-net-preference-error', { detail: { code, port } }));
}

export function setRemoteConnectionV2Enabled(next: boolean): Promise<void> {
  const api = window.electronAPI?.selfHostedRelay;
  if (!api) { applyView(next); return Promise.resolve(); }
  const epoch = ++hostEpoch;
  return api.command({ type: 'set-agent-net', enabled: next }).then((result) => {
    if (result.rejoin) window.dispatchEvent(new CustomEvent('agent-net-rejoin-result', { detail: { result: result.rejoin } }));
    if (result.error) throw new AgentNetPreferenceError(result.error, result.state);
    if (epoch === hostEpoch) applyState(result.state);
  });
}

export function setRemoteConnectionOnlyEncrypted(next: boolean): Promise<void> {
  const api = window.electronAPI?.selfHostedRelay;
  if (!api) { applyView(getRemoteConnectionV2Enabled(), next); return Promise.resolve(); }
  const epoch = ++hostEpoch;
  return api.command({ type: 'set-agent-net-encryption', enabled: next }).then((result) => {
    if (result.error) throw new AgentNetPreferenceError(result.error, result.state);
    if (epoch === hostEpoch) applyState(result.state);
  });
}
export function resetUnreadableAgentNetCredentials(): Promise<AgentNetCredentialResetOutcome> {
  const api = window.electronAPI?.selfHostedRelay;
  if (!api) return Promise.resolve('reconnecting');
  const epoch = ++hostEpoch;
  return api.command({ type: 'reset-unreadable-agent-net-credentials' }).then((result) => {
    if (epoch === hostEpoch) applyState(result.state);
    return result.credentialReset ?? 'reconnecting';
  });
}

export function useRemoteConnectionV2(): {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
  onlyEncrypted: boolean;
  setOnlyEncrypted: (next: boolean) => void;
  changedBy: AgentNetRemoteChange | null;
  removed: boolean;
  identityRefused: boolean;
  identityRefusedReason: AgentNetIdentityRefusedReason | null;
  localCredentialsUnreadable: AgentNetLocalCredentialsUnreadable | null;
  resetUnreadableCredentials: () => Promise<AgentNetCredentialResetOutcome>;
} {
  const [enabled, setState] = useState<boolean>(getRemoteConnectionV2Enabled);
  const [onlyEncrypted, setOnlyEncryptedState] = useState(getRemoteConnectionOnlyEncrypted);
  const [changedBy, setChangedBy] = useState<AgentNetRemoteChange | null>(changedByValue);
  const [removed, setRemoved] = useState(removedValue);
  const [identityRefused, setIdentityRefused] = useState(identityRefusedValue);
  const [identityRefusedReason, setIdentityRefusedReason] = useState<AgentNetIdentityRefusedReason | null>(
    identityRefusedReasonValue,
  );
  const [localCredentialsUnreadable, setLocalCredentialsUnreadable] = useState<AgentNetLocalCredentialsUnreadable | null>(
    localCredentialsUnreadableValue,
  );
  useEffect(() => subscribe(() => {
    setState(getRemoteConnectionV2Enabled());
    setOnlyEncryptedState(getRemoteConnectionOnlyEncrypted());
    setChangedBy(changedByValue);
    setRemoved(removedValue);
    setIdentityRefused(identityRefusedValue);
    setIdentityRefusedReason(identityRefusedReasonValue);
    setLocalCredentialsUnreadable(localCredentialsUnreadableValue);
  }), []);
  const setEnabled = useCallback((next: boolean) => {
    void setRemoteConnectionV2Enabled(next).catch(reportPreferenceError);
  }, []);
  const setOnlyEncrypted = useCallback((next: boolean) => {
    void setRemoteConnectionOnlyEncrypted(next).catch(reportPreferenceError);
  }, []);
  const resetUnreadableCredentials = useCallback(() => resetUnreadableAgentNetCredentials(), []);
  return {
    enabled,
    setEnabled,
    onlyEncrypted,
    setOnlyEncrypted,
    changedBy,
    removed,
    identityRefused,
    identityRefusedReason,
    localCredentialsUnreadable,
    resetUnreadableCredentials,
  };
}

export function _resetRemoteConnectionV2ForTests(): void {
  memoryValue = null;
  onlyEncryptedValue = false;
  changedByValue = null;
  removedValue = false;
  identityRefusedValue = false;
  identityRefusedReasonValue = null;
  localCredentialsUnreadableValue = null;
  listeners.clear();
  offHost?.(); offHost = null; hostEpoch++;
  if (storageSubscribed) {
    window.removeEventListener('storage', onStorage);
    storageSubscribed = false;
  }
}
