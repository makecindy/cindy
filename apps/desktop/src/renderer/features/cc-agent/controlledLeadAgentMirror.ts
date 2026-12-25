import { useLayoutEffect, useState } from 'react';

import { sanitizeAgentDeviceId } from '../../../shared/agentDeviceId';
import type { RemoteDraftDefaults } from './deviceLinkDraftDefaults';

export interface ControlledLeadAgentDeviceDefault {
  deviceId: string;
  providerId: string | null;
  model: string;
  effort: string;
  fastMode: boolean | 'ultrafast';
}

export interface ControlledLeadAgentMirror {
  deviceId: string;
  lead: string | null;
  status: 'following' | 'passed' | 'manual';
}

export type ControlledLeadAgentMirrorStep =
  | { kind: 'keep' }
  | { kind: 'wait' }
  | { kind: 'takeover' }
  | { kind: 'follow'; lead: string }
  | { kind: 'release' };

export function controlledLeadAgentDeviceDefault(
  remoteDraft: RemoteDraftDefaults | null | undefined,
): ControlledLeadAgentDeviceDefault | null {
  const raw = remoteDraft?.selectedAgentDevice;
  if (!raw || typeof raw !== 'object') return null;
  const deviceId = sanitizeAgentDeviceId(raw.deviceId);
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (!deviceId || !model) return null;
  const providerId = typeof raw.providerId === 'string' && raw.providerId.trim()
    ? raw.providerId.trim()
    : null;
  return {
    deviceId,
    providerId,
    model,
    effort: typeof raw.effort === 'string' ? raw.effort : '',
    fastMode: raw.fastMode === 'ultrafast' ? 'ultrafast' : raw.fastMode === true,
  };
}

export function controlledAgentDeviceDraftDefaults(
  agentDeviceId: string | null | undefined,
  remoteDraft: RemoteDraftDefaults | null | undefined,
): RemoteDraftDefaults | null {
  const served = controlledLeadAgentDeviceDefault(remoteDraft);
  if (!agentDeviceId || !served || served.deviceId !== agentDeviceId) return null;
  return {
    model: served.model,
    providerId: served.providerId,
    effort: served.effort || null,
    fastMode: served.fastMode,
    modelChosenByUser: true,
  };
}

export function nextControlledLeadAgentMirrorStep(input: {
  mirroredLead: string | null;
  current: ControlledLeadAgentMirror;
  draftAgentDeviceId: string | null;
  readable: boolean;
  agentDevicesLoaded: boolean;
  manualTakeover?: boolean;
}): ControlledLeadAgentMirrorStep {
  const { current } = input;
  if (current.status === 'manual') return { kind: 'keep' };
  if (input.manualTakeover) return { kind: 'takeover' };
  const followedLead = current.status === 'following' ? current.lead : null;
  if (input.draftAgentDeviceId !== followedLead) return { kind: 'takeover' };
  if (followedLead === input.mirroredLead) return { kind: 'keep' };
  if (current.status === 'passed' && current.lead === input.mirroredLead && !input.readable) {
    return { kind: 'keep' };
  }
  if (input.mirroredLead !== null && !input.readable && !input.agentDevicesLoaded) {
    return { kind: 'wait' };
  }
  return input.mirroredLead !== null && input.readable
    ? { kind: 'follow', lead: input.mirroredLead }
    : { kind: 'release' };
}

export function isControlledLeadAgentMirrorPending(input: {
  mirroredLead: string | null | undefined;
  current: ControlledLeadAgentMirror | null;
  manualTakeover?: boolean;
}): boolean {
  if (input.manualTakeover) return false;
  return input.mirroredLead != null && !(
    input.current && (input.current.status === 'manual' || input.current.lead === input.mirroredLead)
  );
}

export interface ControlledLeadAgentMirrorInput {
  enabled: boolean;
  deviceId: string | undefined;
  remoteDraftStatus: 'idle' | 'loading' | 'ready' | 'error';
  remoteDraft: RemoteDraftDefaults | null;
  draftAgentDeviceId: string | null;
  remoteAgentDevices: readonly { deviceId: string; name: string }[] | undefined;
  agentDevicesLoaded: boolean;
  manualTakeover?: boolean;
  onLeadChange: (lead: string | null, agentDeviceName: string | null) => void;
}

export function useControlledLeadAgentMirror(input: ControlledLeadAgentMirrorInput): { pending: boolean } {
  const { deviceId, remoteAgentDevices, onLeadChange } = input;
  const mirroredLead = input.enabled && input.remoteDraftStatus === 'ready'
    ? controlledLeadAgentDeviceDefault(input.remoteDraft)?.deviceId ?? null
    : undefined;
  const [mirror, setMirror] = useState<ControlledLeadAgentMirror | null>(null);
  const current = mirror?.deviceId === deviceId ? mirror : null;
  const pending = isControlledLeadAgentMirrorPending({
    mirroredLead,
    current,
    manualTakeover: input.manualTakeover,
  });

  useLayoutEffect(() => {
    if (!deviceId || mirroredLead === undefined) return;
    const step = nextControlledLeadAgentMirrorStep({
      mirroredLead,
      current: current ?? { deviceId, lead: null, status: 'passed' },
      draftAgentDeviceId: input.draftAgentDeviceId,
      readable: remoteAgentDevices?.some((device) => device.deviceId === mirroredLead) === true,
      agentDevicesLoaded: input.agentDevicesLoaded,
      manualTakeover: input.manualTakeover,
    });
    if (step.kind === 'keep' || step.kind === 'wait') return;
    if (step.kind === 'takeover') {
      setMirror({ deviceId, lead: null, status: 'manual' });
      return;
    }
    const lead = step.kind === 'follow' ? step.lead : null;
    setMirror({
      deviceId,
      lead: step.kind === 'follow' ? step.lead : mirroredLead,
      status: step.kind === 'follow' ? 'following' : 'passed',
    });
    if (lead !== input.draftAgentDeviceId) {
      onLeadChange(lead, lead ? remoteAgentDevices?.find((device) => device.deviceId === lead)?.name ?? null : null);
    }
  }, [
    deviceId,
    mirroredLead,
    current,
    input.draftAgentDeviceId,
    remoteAgentDevices,
    input.agentDevicesLoaded,
    input.manualTakeover,
    onLeadChange,
  ]);

  return { pending };
}
