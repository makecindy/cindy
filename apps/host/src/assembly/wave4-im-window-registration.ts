import type { OfficialActionOpenProvider } from '../../../desktop/src/main/im/hostOfficialActionOpen.js';
import type { ProviderOpenAction } from '../../../desktop/src/shared/hookControlIpc.js';
import type { ImWindowRegistrationChannel } from '../agent/wave4/imWindowRegistrationCore.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';

const required = 'required' as const;
const optional = 'optional' as const;

const feishuBeginFields = {
  result: {
    ok: required,
    deviceCode: optional,
    userCode: optional,
    verificationUrl: optional,
    expiresIn: optional,
    interval: optional,
    runId: optional,
    error: optional,
  },
} as const;

const okFields = {
  result: { ok: required } satisfies ResultFields<{ ok: true }>,
} as const;

const providerOpenActionFields = {
  result: {
    ok: required,
    provider: required,
    action: required,
    url: required,
  } satisfies ResultFields<{ ok: true; provider: OfficialActionOpenProvider; action: ProviderOpenAction; url: string }>,
} as const;

const resultFields = {
  'feishuBot:registration-begin': feishuBeginFields,
  'feishuBot:registration-cancel': okFields,
  'maker:hook-control:provider-open-action': providerOpenActionFields,
} as const;

export const wave4ImWindowRegistrationFamily = {
  family: 'wave4-im-window-registration',
  ports: { captureImWindowRegistration: 'lazy' },
  resultFields,
  bind(ctx) {
    const bind = (channel: ImWindowRegistrationChannel): HostIpcBinding => (args, request) => {
      getHostDocumentLifetime(request);
      return ctx.captureImWindowRegistration(request, channel)(args);
    };
    return Object.fromEntries(
      (Object.keys(resultFields) as ImWindowRegistrationChannel[]).map(channel => [channel, bind(channel)]),
    );
  },
} satisfies HostFamilyAssembly;
