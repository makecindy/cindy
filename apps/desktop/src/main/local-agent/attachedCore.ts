import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcProxy } from '../host-ipc-proxy.js';
import type { LocalAgentConfirmation } from '../../shared/localAgent.js';
import { throwIpcError } from '../utils/ipcValidate.js';

type Document = { id: string; signal: AbortSignal };
interface OriginalWindow {
  current(): boolean;
  changed(): void;
  confirm(copy: Omit<LocalAgentConfirmation, 'requestId'>, signal: AbortSignal, register: (check: () => boolean) => void): Promise<boolean>;
}

const answer = 'local-agent:confirmation:answer';

export function localAgentRegistration(entries: readonly HostIpcEntry[], attached: boolean) {
  if (!attached) return { desktop: true, proxy: [], control: undefined };
  const contract = entries.filter(entry => entry.channel.startsWith('local-agent:'));
  const keys = new Set(contract.map(entry => entry.channel));
  const control = contract.find(entry => entry.channel === answer);
  if (!control || contract.length !== 5 || keys.size !== 5 ||
      !keys.has('local-agent:connections') || !keys.has('local-agent:developer-connection') ||
      !keys.has('local-agent:revoke') || !keys.has('local-agent:set-create-visible-sessions') ||
      contract.some(entry => !entry.nativeOnly || entry.documentScope !== 'connection' ||
        entry.audience.length !== 1 || entry.audience[0] !== 'local'))
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Incomplete local agent contract');
  return { desktop: false, proxy: contract.filter(entry => entry !== control), control };
}

export async function relayLocalAgentConfirmations(
  proxy: Pick<HostIpcProxy, 'invoke'>, control: HostIpcEntry, document: Document, window: OriginalWindow,
) {
  if (control.channel !== answer || !control.nativeOnly || control.documentScope !== 'connection')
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
        !('cancelText' in response) || typeof response.cancelText !== 'string')
      throwIpcError('PERMISSION_DENIED', 'Invalid local agent confirmation');
    const { ticket, title, message, detail, confirmText, cancelText } = response;
    let authorized: (() => boolean) | undefined;
    const approved = await window.confirm({ title, message, detail, confirmText, cancelText },
      document.signal, check => { authorized = check; });
    if (!current()) return;
    await proxy.invoke(control, [{ ticket, accepted: approved && authorized?.() === true }], document);
  }
}
