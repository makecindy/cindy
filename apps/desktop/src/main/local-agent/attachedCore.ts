import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcProxy } from '../host-ipc-proxy.js';
import {
  isLocalAgentConfirmationApproved,
  type LocalAgentConfirmation,
  type LocalAgentConfirmationAnswer,
} from '../../shared/localAgent.js';
import { throwIpcError } from '../utils/ipcValidate.js';

type Document = { id: string; signal: AbortSignal };
interface OriginalWindow {
  current(): boolean;
  changed(): void;
  confirm(
    copy: Omit<LocalAgentConfirmation, 'requestId'>,
    signal: AbortSignal,
    register: (check: () => boolean) => void,
  ): Promise<LocalAgentConfirmationAnswer>;
}

const answerLegacy = 'local-agent:confirmation:answer';
const answerV2 = 'local-agent:confirmation:answer:v2';
const baseChannels = new Set([
  'local-agent:connections',
  'local-agent:developer-connection',
  'local-agent:revoke',
  'local-agent:set-create-visible-sessions',
]);

export function localAgentRegistration(entries: readonly HostIpcEntry[], attached: boolean) {
  if (!attached) return { desktop: true, proxy: [], control: undefined, controls: [] };
  const contract = entries.filter(entry => entry.channel.startsWith('local-agent:'));
  const keys = new Set(contract.map(entry => entry.channel));
  const legacy = contract.find(entry => entry.channel === answerLegacy);
  const v2 = contract.find(entry => entry.channel === answerV2);
  const control = v2 ?? legacy;
  const controls = contract.filter(entry => entry.channel === answerLegacy || entry.channel === answerV2);
  const allowed = new Set([...baseChannels, answerLegacy, answerV2]);
  if (!control || keys.size !== contract.length ||
      [...baseChannels].some(channel => !keys.has(channel)) ||
      [...keys].some(channel => !allowed.has(channel)) ||
      contract.some(entry => !entry.nativeOnly || entry.documentScope !== 'connection' ||
        entry.audience.length !== 1 || entry.audience[0] !== 'local'))
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Incomplete local agent contract');
  return {
    desktop: false,
    proxy: contract.filter(entry => entry.channel !== answerLegacy && entry.channel !== answerV2),
    control,
    controls,
  };
}

export async function relayLocalAgentConfirmations(
  proxy: Pick<HostIpcProxy, 'invoke'>, control: HostIpcEntry, document: Document, window: OriginalWindow,
) {
  const isV2 = control.channel === answerV2;
  if ((!isV2 && control.channel !== answerLegacy) || !control.nativeOnly || control.documentScope !== 'connection')
    throwIpcError('PERMISSION_DENIED', 'Invalid local agent control');
  const current = () => !document.signal.aborted && window.current();
  while (current()) {
    const response = await proxy.invoke(control, [{ wait: true }], document);
    if (!current()) return;
    if (typeof response === 'boolean') {
      if (response) window.changed();
      continue;
    }
    if (!response || typeof response !== 'object' || !('ticket' in response) ||
        typeof response.ticket !== 'string' || !('title' in response) || typeof response.title !== 'string' ||
        !('message' in response) || typeof response.message !== 'string' ||
        !('detail' in response) || typeof response.detail !== 'string' ||
        !('confirmText' in response) || typeof response.confirmText !== 'string' ||
        !('cancelText' in response) || typeof response.cancelText !== 'string' ||
        ('tertiaryText' in response && response.tertiaryText !== undefined && typeof response.tertiaryText !== 'string'))
      throwIpcError('PERMISSION_DENIED', 'Invalid local agent confirmation');
    const prompt = response as Record<string, unknown>;
    const ticket = prompt.ticket as string;
    const copy: Omit<LocalAgentConfirmation, 'requestId'> = {
      title: prompt.title as string,
      message: prompt.message as string,
      detail: prompt.detail as string,
      confirmText: prompt.confirmText as string,
      cancelText: prompt.cancelText as string,
      ...(typeof prompt.tertiaryText === 'string' ? { tertiaryText: prompt.tertiaryText } : {}),
    };
    let authorized: (() => boolean) | undefined;
    const decision = await window.confirm(copy, document.signal, check => { authorized = check; });
    if (!current()) return;
    const valid = authorized?.() === true;
    const payload = !isV2
      ? { ticket, accepted: valid && isLocalAgentConfirmationApproved(decision) }
      : typeof decision === 'boolean'
        ? { ticket, accepted: decision && valid }
        : !valid || decision.decision === 'deny'
          ? { ticket, decision: 'deny' as const }
          : { ticket, decision: decision.decision };
    await proxy.invoke(control, [payload], document);
  }
}
