import {
  MAKER_PROVIDER_AUTH_RESULT_FIELDS, makerProviderAuthIpcBindings, type MakerProviderAuthDeps,
} from '../ipc-bindings/maker-provider-auth.js';
import type { createImportAccess } from '../agent/wave4/providerImportAccessCore.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export type HostClaudeOAuthAssemblyPorts = MakerProviderAuthDeps['claudeOAuth'];

declare module './family-ports.js' {
  interface HostFamilySources { readonly claudeOAuth: HostClaudeOAuthAssemblyPorts; }
}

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
    'maker:provider:import:file': ([raw], caller) => {
      const imports = ctx.providerDocument(caller).imports();
      return imports.select(caller, raw as Parameters<typeof imports.select>[1]);
    },
    'maker:provider:import:confirm': ([raw], caller) => {
      const imports = ctx.providerDocument(caller).imports();
      return imports.commit(caller, raw as Parameters<typeof imports.commit>[1]);
    },
  }),
  replyChannels: ['maker:claude-oauth:status', 'maker:provider:import:confirm', 'maker:provider:import:file'],
  replyScope: () => captureReplyIdentity(),
} satisfies HostFamilyAssembly;
