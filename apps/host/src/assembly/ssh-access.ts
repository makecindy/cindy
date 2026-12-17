import type {
  SshAccessApi, SshAccessLocalState, SshAccessSessionCleanup,
} from '../../../desktop/src/shared/sshAccess.js';
import type { ResultFields } from '../ipc-bindings/index.js';

const required = 'required';
type Endpoint = NonNullable<SshAccessLocalState['endpoint']>;
const sessions = {
  at: required, supported: required, terminated: required, unmapped: required,
} as const satisfies ResultFields<SshAccessSessionCleanup>;

function state(path: string) {
  return {
    [path]: {
      supported: required, remoteControlEnabled: required, setting: required, defaultSetting: required,
      customized: required, cloudGuest: required, enabled: required, blocked: required, endpoint: required,
      devices: required, manualKeys: required, recordUnreadable: required, lastSessionCleanup: required,
      endsDeviceSessions: required,
    } satisfies ResultFields<SshAccessLocalState>,
    [path + '.lastSessionCleanup']: sessions,
    [path + '.endpoint']: {
      user: required, port: required, addresses: required, hostKeys: required,
    } satisfies ResultFields<Endpoint>,
    [path + '.endpoint.addresses[]']: { kind: required, host: required } satisfies ResultFields<Endpoint['addresses'][number]>,
    [path + '.devices[]']: {
      deviceId: required, deviceName: 'optional', fingerprint: required, enrolledAt: required, active: required,
    } satisfies ResultFields<SshAccessLocalState['devices'][number]>,
    [path + '.manualKeys[]']: {
      fingerprint: required, label: required, addedAt: required, active: required,
    } satisfies ResultFields<SshAccessLocalState['manualKeys'][number]>,
  } as const;
}

type Reply<K extends keyof SshAccessApi> = ResultFields<Awaited<ReturnType<SshAccessApi[K]>>>;
export const sshAccessFields = {
  ...state('result|0'),
  'result|1': { state: required, fingerprint: required } satisfies Reply<'addKey'>,
  ...state('result|1.state'),
  'result|2': { state: required, revoked: required, sessions: required, pending: 'optional' } satisfies Reply<'removeDevice'>,
  ...state('result|2.state'),
  'result|2.sessions': sessions,
  'result|3': { state: required, sessions: required } satisfies Reply<'endAllSessions'>,
  ...state('result|3.state'),
  'result|3.sessions': sessions,
} as const;
