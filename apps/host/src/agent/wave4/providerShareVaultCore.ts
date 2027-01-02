import type { SharingVaultCodec } from '../../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';

interface VaultGrant {
  readonly owner: string;
  check(): void;
  receipt(): void;
}

export interface ShareWriteView {
  capture(): VaultGrant;
  release(): void;
  isOpen(): boolean;
}

interface VaultWriter {
  openView(): ShareWriteView;
  state(): { phase: string; generation: number };
  transact<T>(
    file: string, work: (tx: VaultTransaction & { committed(value: T): void }) => Promise<T>, options: { view: ShareWriteView },
  ): Promise<{ reply(): T }>;
}

export type VaultCheck = () => void;

export interface ShareVaultEpoch {
  readonly owner: string;
  readonly ownerGeneration: number;
  readonly device: string;
  readonly codec: SharingVaultCodec;
  readonly signal: AbortSignal;
}

export interface ShareVaultSources {
  writer: VaultWriter;
  current(): ShareVaultEpoch | null;
}

export interface VaultTransaction {
  check(): void;
  signal: AbortSignal;
}

export function vaultUnavailable(): never {
  throw new Error('AGENT_NET_SHARING_VAULT_UNAVAILABLE');
}

export function guardedVaultCodec(codec: SharingVaultCodec, check: VaultCheck): SharingVaultCodec {
  return {
    encrypt(plain) {
      check();
      let cipher: string;
      try {
        cipher = codec.encrypt(plain);
        if (!cipher || codec.decrypt(cipher) !== plain) vaultUnavailable();
      } catch {
        throw new Error('AGENT_NET_SHARING_VAULT_UNREADABLE');
      }
      check();
      return cipher;
    },
    decrypt(cipher) {
      check();
      const plain = codec.decrypt(cipher);
      check();
      return plain;
    },
  };
}

export function createShareVaultSession(sources: ShareVaultSources) {
  const { writer } = sources;
  const epoch = sources.current() ?? vaultUnavailable();
  const { owner, ownerGeneration, device, codec, signal } = epoch;
  if (!owner || !device || !codec || !Number.isSafeInteger(ownerGeneration) || ownerGeneration < 0) vaultUnavailable();
  const scope = JSON.stringify([owner, ownerGeneration]);
  const generation = writer.state().generation;
  const controller = new AbortController();
  const retire = () => {
    signal.removeEventListener('abort', retire);
    controller.abort();
  };

  function identity() {
    if (signal.aborted || sources.current() !== epoch
      || epoch.owner !== owner || epoch.ownerGeneration !== ownerGeneration
      || epoch.device !== device || epoch.codec !== codec || epoch.signal !== signal) {
      retire();
      vaultUnavailable();
    }
  }

  function current() {
    identity();
    if (controller.signal.aborted || writer.state().generation !== generation || writer.state().phase !== 'open') {
      retire();
      vaultUnavailable();
    }
  }

  current();
  const local = writer.openView();
  signal.addEventListener('abort', retire, { once: true });
  controller.signal.addEventListener('abort', () => local.release(), { once: true });

  function capture(caller: VaultCheck, view: ShareWriteView = local) {
    current();
    caller();
    const grant = view.capture();
    if (grant.owner !== scope) vaultUnavailable();
    grant.check();
    current();
    return grant;
  }

  async function transact<T>(
    file: string, caller: VaultCheck, work: (tx: VaultTransaction) => Promise<T>, view: ShareWriteView = local,
  ): Promise<T> {
    const grant = capture(caller, view);
    const receipt = await writer.transact<T>(file, async tx => {
      const check = () => {
        caller();
        grant.check();
        tx.check();
        current();
      };
      check();
      const result = await work({ check, signal: AbortSignal.any([tx.signal, controller.signal]) });
      tx.committed(result);
      return result;
    }, { view });
    const value = receipt.reply();
    grant.receipt();
    current();
    return value;
  }

  return { epoch, owner, device, codec, afterHandover: generation !== 0, signal: controller.signal, identity, current, retire, capture, transact };
}

export type ShareVaultSession = ReturnType<typeof createShareVaultSession>;
