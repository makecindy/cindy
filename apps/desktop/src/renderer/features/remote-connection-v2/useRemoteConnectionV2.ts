import { useCallback, useEffect, useState } from 'react';

import type { SelfHostedRelayState } from '../../../shared/selfHostedRelay';

export type AgentNetRemoteChange = NonNullable<SelfHostedRelayState['agentNetChangedBy']>;

const STORAGE_KEY = 'remoteConnection.v2';

let memoryValue: boolean | null = null;
let onlyEncryptedValue = false;
let changedByValue: AgentNetRemoteChange | null = null;
let removedValue = false;
let identityRefusedValue = false;
let identityRefusedReasonValue: 'reenrollment-approval' | 'refused' | null = null;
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
export function setRemoteConnectionV2Enabled(next: boolean): Promise<void> {
  const api = window.electronAPI?.selfHostedRelay;
  if (!api) { applyView(next); return Promise.resolve(); }
  const epoch = ++hostEpoch;
  return api.command({ type: 'set-agent-net', enabled: next }).then((result) => {
    if (result.rejoin) window.dispatchEvent(new CustomEvent('agent-net-rejoin-result', { detail: { result: result.rejoin } }));
    if (result.error) throw new Error(result.error);
    if (epoch === hostEpoch) applyState(result.state);
  });
}

export function setRemoteConnectionOnlyEncrypted(next: boolean): Promise<void> {
  const api = window.electronAPI?.selfHostedRelay;
  if (!api) { applyView(getRemoteConnectionV2Enabled(), next); return Promise.resolve(); }
  const epoch = ++hostEpoch;
  return api.command({ type: 'set-agent-net-encryption', enabled: next }).then((result) => {
    if (result.error) throw new Error(result.error);
    if (epoch === hostEpoch) applyState(result.state);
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
  identityRefusedReason: 'reenrollment-approval' | 'refused' | null;
} {
  const [enabled, setState] = useState<boolean>(getRemoteConnectionV2Enabled);
  const [onlyEncrypted, setOnlyEncryptedState] = useState(getRemoteConnectionOnlyEncrypted);
  const [changedBy, setChangedBy] = useState<AgentNetRemoteChange | null>(changedByValue);
  const [removed, setRemoved] = useState(removedValue);
  const [identityRefused, setIdentityRefused] = useState(identityRefusedValue);
  const [identityRefusedReason, setIdentityRefusedReason] = useState<'reenrollment-approval' | 'refused' | null>(
    identityRefusedReasonValue,
  );
  useEffect(() => subscribe(() => {
    setState(getRemoteConnectionV2Enabled());
    setOnlyEncryptedState(getRemoteConnectionOnlyEncrypted());
    setChangedBy(changedByValue);
    setRemoved(removedValue);
    setIdentityRefused(identityRefusedValue);
    setIdentityRefusedReason(identityRefusedReasonValue);
  }), []);
  const setEnabled = useCallback((next: boolean) => {
    void setRemoteConnectionV2Enabled(next).catch((error) => {
      window.dispatchEvent(new CustomEvent('agent-net-preference-error', { detail: { code: error instanceof Error ? error.message : 'FAILED' } }));
    });
  }, []);
  const setOnlyEncrypted = useCallback((next: boolean) => {
    void setRemoteConnectionOnlyEncrypted(next).catch((error) => {
      window.dispatchEvent(new CustomEvent('agent-net-preference-error', { detail: { code: error instanceof Error ? error.message : 'FAILED' } }));
    });
  }, []);
  return {
    enabled,
    setEnabled,
    onlyEncrypted,
    setOnlyEncrypted,
    changedBy,
    removed,
    identityRefused,
    identityRefusedReason,
  };
}

export function _resetRemoteConnectionV2ForTests(): void {
  memoryValue = null;
  onlyEncryptedValue = false;
  changedByValue = null;
  removedValue = false;
  identityRefusedValue = false;
  identityRefusedReasonValue = null;
  listeners.clear();
  offHost?.(); offHost = null; hostEpoch++;
  if (storageSubscribed) {
    window.removeEventListener('storage', onStorage);
    storageSubscribed = false;
  }
}
