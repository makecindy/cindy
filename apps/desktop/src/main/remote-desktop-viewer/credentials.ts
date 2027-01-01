import type { RemoteCredentialRequest } from '@cindy/device-link';
import type { RemoteViewerCredentialState } from '../../shared/remoteDesktopViewer';
import { RemoteCredentialHost, remoteCredentialHost } from '../remote-desktop/credentialHost';
import { getResolvedMainLocale } from '../i18n.desktop';
import { nativeTheme } from 'electron';
import { getActiveAttachedClientData } from '../attachedClientDataCore';

export const VIEWER_CREDENTIAL_NOTES = Object.freeze([
  'After the switch the saved-password identity stays in the folder that Host owns, and the first use creates it. Viewers therefore use it only while Host is connected: a file created while Host is stopped would make the next start ask for a computer restart.',
]);

const unavailable: RemoteViewerCredentialState = {
  available: false,
  autoUnlock: false,
  biometricAvailable: false,
  biometricVerification: false,
};

let idleNative: RemoteCredentialHost | null = null;
let hostConnected = false;
const running = new Set<ViewerCredentials>();

export function disposeIdleViewerCredentials(): void {
  idleNative?.dispose();
  idleNative = null;
}

export function setViewerHostConnected(connected: boolean): void {
  hostConnected = connected;
  if (connected) return;
  disposeIdleViewerCredentials();
  for (const viewer of [...running]) viewer.dispose();
}

export class ViewerCredentials {
  private native: RemoteCredentialHost | null = null;
  private revision = 0;
  constructor(
    private readonly deps: {
      request<T>(
        message:
          | RemoteCredentialRequest
          | { op: 'credential'; version: 1; kind: 'status' | 'prepare'; setup?: boolean },
        check: () => void,
      ): Promise<T>;
    },
  ) {}
  dispose(): void {
    this.revision++;
    this.native?.dispose();
    this.native = null;
    running.delete(this);
  }
  async run(
    target: string,
    hostPlatform: string | undefined,
    action: unknown,
    enabled: unknown,
    check: () => void,
  ): Promise<RemoteViewerCredentialState> {
    check();
    if (process.platform !== 'darwin' || hostPlatform !== 'darwin') return { ...unavailable };
    if (
      !['settings', 'enable', 'disable', 'unlock', 'biometric'].includes(String(action)) ||
      (action === 'biometric' && typeof enabled !== 'boolean')
    )
      throw new Error('CREDENTIAL_INVALID_MESSAGE');
    if (this.native) throw new Error('CREDENTIAL_AUTHENTICATION_BUSY');
    if (getActiveAttachedClientData() && !hostConnected) throw new Error('CREDENTIAL_UNAVAILABLE');
    const credentials = remoteCredentialHost.currentIdentity?.();
    if (!credentials) throw new Error('CREDENTIAL_INVALID_IDENTITY');
    const native = idleNative ?? new RemoteCredentialHost();
    idleNative = null;
    this.native = native;
    running.add(this);
    const revision = this.revision;
    const current = () => {
      check();
      const identity = remoteCredentialHost.currentIdentity?.();
      if (revision !== this.revision || identity?.realm !== credentials.realm ||
          identity.membership !== credentials.membership || identity.authDevice !== credentials.authDevice)
        throw new Error('CREDENTIAL_CANCELLED');
    };
    const args = { ...credentials, target };
    const call = async <T>(method: string, values: Record<string, unknown> = {}): Promise<T> => {
      current();
      const result = await native.viewerCall(credentials.realm, method, values);
      current();
      return result as T;
    };
    let local: { handle: string; offer: string; descriptor: string } | undefined;
    let host: { handle: string; offer: string } | undefined;
    try {
      let biometricPreferred = true;
      const settings = async (): Promise<RemoteViewerCredentialState> => {
        const value = await call<Record<string, boolean>>('viewerSettings', args);
        biometricPreferred = value.biometricPreferred !== false;
        return {
          available: true,
          autoUnlock: value.autoUnlock === true,
          biometricAvailable: value.biometricAvailable === true,
          biometricVerification: value.biometricVerification === true,
        };
      };
      if (action === 'disable') {
        await call('viewerForget', args);
        return await settings();
      }
      if (action === 'biometric') {
        await call('viewerBiometric', { ...args, enabled, locale: getResolvedMainLocale() });
        return await settings();
      }
      const state = await settings();
      if (action === 'settings' || (action === 'unlock' && !state.autoUnlock)) return state;
      if (action === 'unlock') {
        const status = await this.deps.request<{ version: number; state: string }>(
          { op: 'credential', version: 1, kind: 'status' },
          current,
        );
        current();
        if (status.version !== 1 || status.state !== 'locked') return state;
      }
      const [configured, preparation] = await Promise.allSettled([
        call('viewerConfigure', { ...args, token: '' }),
        this.deps.request<{ version: number; ready: boolean; descriptor: string }>(
          { op: 'credential', version: 1, kind: 'prepare', setup: action === 'enable' },
          current,
        ),
      ]);
      current();
      if (configured.status === 'rejected') throw configured.reason;
      if (preparation.status === 'rejected') throw preparation.reason;
      const prepared = preparation.value;
      if (prepared.version !== 1 || !prepared.ready || typeof prepared.descriptor !== 'string')
        throw new Error('CREDENTIAL_UNAVAILABLE');
      local = await call<{ handle: string; offer: string; descriptor: string }>('viewerBegin', {
        target,
        descriptor: prepared.descriptor,
        setup: action === 'enable',
        biometric: biometricPreferred && state.biometricAvailable,
      });
      host = await this.deps.request<{ handle: string; offer: string }>(
        {
          op: 'credential',
          version: 1,
          kind: 'open',
          offer: local.offer,
          descriptor: local.descriptor,
        },
        current,
      );
      current();
      const exchange = async (ciphertext: string) => {
        const reply = await this.deps.request<{ ciphertext: string }>(
          { op: 'credential', version: 1, kind: 'exchange', handle: host!.handle, ciphertext },
          current,
        );
        current();
        const json = await call<string>('viewerReceive', {
          handle: local!.handle,
          ciphertext: reply.ciphertext,
        });
        return JSON.parse(json) as { kind: string; saved?: boolean; accepted?: boolean };
      };
      const ready = await exchange(
        await call<string>('viewerAccept', { handle: local.handle, offer: host.offer }),
      );
      if (ready.kind !== 'ready') throw new Error('CREDENTIAL_INVALID_MESSAGE');
      const ciphertext = await call<string>('viewerPassword', {
        handle: local.handle,
        saved: action !== 'enable' && ready.saved === true,
        locale: getResolvedMainLocale(),
        theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
      });
      let result;
      try {
        result = await exchange(ciphertext);
      } catch (error) {
        if (!(error instanceof Error) || !['INVOKE_TIMEOUT', 'DEVICE_LINK_TIMEOUT'].includes(error.message)) throw error;
        result = await exchange(
          await call<string>('viewerAuthenticationStatus', { handle: local.handle }),
        );
      }
      if (result.kind !== 'authenticated' || !result.accepted)
        throw new Error('CREDENTIAL_PASSWORD_REJECTED');
      return await settings();
    } finally {
      if (local && revision === this.revision) {
        try {
          const ciphertext = await call<string>('viewerEnd', { handle: local.handle });
          if (ciphertext && host)
            await this.deps.request(
              { op: 'credential', version: 1, kind: 'exchange', handle: host.handle, ciphertext },
              current,
            );
        } catch {
        }
      }
      if (revision === this.revision) {
        let reusable = true;
        if (action !== 'settings') {
          try {
            await native.resetViewer(credentials.realm);
          } catch {
            reusable = false;
          }
        }
        if (this.native === native) {
          this.native = null;
          running.delete(this);
          if (reusable && !idleNative) idleNative = native;
          else native.dispose();
        }
      }
    }
  }
}
