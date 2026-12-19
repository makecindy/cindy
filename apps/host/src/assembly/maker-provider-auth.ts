import {
  MAKER_PROVIDER_AUTH_RESULT_FIELDS, makerProviderAuthIpcBindings, type MakerProviderAuthDeps,
} from '../ipc-bindings/maker-provider-auth.js';
import type { createProviderAuthorization } from '../agent/wave4/providerAuthorizationCore.js';
import type { createImportAccess } from '../agent/wave4/providerImportAccessCore.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export type HostClaudeOAuthAssemblyPorts = MakerProviderAuthDeps['claudeOAuth'];

declare module './family-ports.js' {
  interface HostFamilySources { readonly claudeOAuth: HostClaudeOAuthAssemblyPorts; }
}

type Authorization = ReturnType<typeof createProviderAuthorization>;
type Login = Awaited<ReturnType<Authorization['login']>>;
type Logout = Awaited<ReturnType<Authorization['logout']>>;
type Imports = ReturnType<typeof createImportAccess>;
type Selection = Awaited<ReturnType<Imports['select']>>;
type Confirmation = Awaited<ReturnType<Imports['commit']>>;
const req = 'required';
const opt = 'optional';

export const makerProviderAuthFamily = {
  ports: { claudeOAuth: 'lazy' },
  family: 'maker-provider-auth',
  resultFields: {
    ...MAKER_PROVIDER_AUTH_RESULT_FIELDS,
    'maker:provider:oauth:login': {
      'result|0': { ticket: req } satisfies ResultFields<Extract<Login, { ticket: string }>>,
      'result|1': { ok: req, reason: opt } satisfies ResultFields<Extract<Login, { ok: boolean }>>,
      'result|2': {
        phase: req, userCode: req, verificationUrl: req, expiresAt: req,
      } satisfies ResultFields<Extract<Login, { phase: 'device-code' }>>,
      'result|3': { phase: req, url: req } satisfies ResultFields<Extract<Login, { phase: 'browser-url' }>>,
      'result|4': { ended: req } satisfies ResultFields<Extract<Login, { ended: true }>>,
      'result|5': { accepted: req } satisfies ResultFields<Extract<Login, { accepted: true }>>,
      'result|6': { ready: req } satisfies ResultFields<Extract<Login, { ready: true }>>,
    },
    'maker:provider:oauth:cancel': { result: { ok: req } satisfies ResultFields<ReturnType<Authorization['cancel']>> },
    'maker:provider:oauth:logout': {
      'result|0': { ok: req } satisfies ResultFields<Extract<Logout, { ok: true }>>,
      'result|1': {
        ok: req, confirmationRequired: req, busyCount: req,
      } satisfies ResultFields<Extract<Logout, { ok: false }>>,
    },
    'maker:provider:import:confirm': {
      'result|0': {
        ticket: req, providerId: req, action: req, destination: opt,
      } satisfies ResultFields<Extract<Confirmation, { ticket: string }>>,
      'result|1': {
        ok: req, providerId: req, authMethod: req, modelsPending: opt,
      } satisfies ResultFields<Extract<Confirmation, { ok: true }>>,
      'result|2': {
        ok: req, confirmationRequired: req, busyCount: req,
      } satisfies ResultFields<Extract<Confirmation, { ok: false }>>,
    },
    'maker:provider:import:file': {
      'result|0': { ticket: req } satisfies ResultFields<Extract<Selection, { ticket: string }>>,
      'result|1': { ids: req } satisfies ResultFields<Extract<Selection, { ids: string[] }>>,
    },
  },
  bind: ctx => ({
    ...makerProviderAuthIpcBindings({ claudeOAuth: ctx.claudeOAuth }),
    'maker:provider:oauth:login': ([input], caller) =>
      ctx.providerDocument(caller).authorization().login(caller, input as Parameters<Authorization['login']>[1]),
    'maker:provider:oauth:cancel': ([input], caller) =>
      ctx.providerDocument(caller).authorization().cancel(caller, input as Parameters<Authorization['cancel']>[1]),
    'maker:provider:oauth:logout': ([input], caller) =>
      ctx.providerDocument(caller).authorization().logout(caller, input as Parameters<Authorization['logout']>[1]),
    'maker:provider:import:file': ([raw], caller) => {
      const imports = ctx.providerDocument(caller).imports();
      return imports.select(caller, raw as Parameters<typeof imports.select>[1]);
    },
    'maker:provider:import:confirm': ([raw], caller) => {
      const imports = ctx.providerDocument(caller).imports();
      return imports.commit(caller, raw as Parameters<typeof imports.commit>[1]);
    },
  }),
  replyChannels: ['maker:claude-oauth:status', 'maker:provider:import:confirm', 'maker:provider:import:file',
    'maker:provider:oauth:login', 'maker:provider:oauth:cancel', 'maker:provider:oauth:logout'],
  replyScope: () => captureReplyIdentity(),
} satisfies HostFamilyAssembly;
